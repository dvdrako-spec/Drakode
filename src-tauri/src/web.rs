//! Web en una pestaña (1.5): un navegador dentro de Drakode (WebView2 en
//! Windows) colocado encima de la pestaña.
//!
//! - Va por el SSH del cliente si la conexión lo indica (proxy SOCKS local),
//!   así se ven las webs que solo existen en la red del cliente.
//! - Cada cliente tiene su propia carpeta de datos: cookies y sesiones no se
//!   mezclan entre clientes.
//! - Certificado autofirmado: se pregunta la primera vez y se recuerda su
//!   huella por equipo (known_web.json); si cambia, se vuelve a preguntar.
//! - Descargas y capturas van a la carpeta del cliente.
//! - Entrar con el usuario guardado: la contraseña se pide una vez y queda
//!   en memoria mientras la pestaña está abierta.

use crate::error::{lock, CmdResult, E};
use crate::secrets::Secret;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl};

struct Login {
    host: String,
    user: String,
    pass: Secret,
    /// Intentos automáticos que quedan (para no repetir con una contraseña mala).
    tries: u32,
}

#[derive(Default)]
pub struct Webs {
    next: AtomicU32,
    /// Contraseña para entrar en la web, por conexión (se olvida al cerrar Drakode).
    logins: Mutex<HashMap<String, Login>>,
    /// Pestaña → conexión.
    conns: Mutex<HashMap<String, String>>,
    /// Carpeta de descargas de cada pestaña.
    dirs: Mutex<HashMap<String, PathBuf>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct WebEvent {
    label: String,
    /// "nav" | "title" | "loaded" | "cert" | "download"
    kind: &'static str,
    text: String,
    extra: String,
    ok: bool,
}

fn emit(app: &AppHandle, label: &str, kind: &'static str, text: String, extra: String, ok: bool) {
    let _ = app.emit("web", WebEvent { label: label.to_string(), kind, text, extra, ok });
}

/// Nombre válido como carpeta («CLIENTE EJEMPLO» → «CLIENTE EJEMPLO»; quita / \ : …).
pub fn safe_name(s: &str) -> String {
    let t: String = s.chars().map(|c| if c.is_alphanumeric() || " -_.".contains(c) { c } else { '_' }).collect();
    let t = t.trim().trim_matches('.').to_string();
    if t.is_empty() {
        "web".into()
    } else {
        t.chars().take(60).collect()
    }
}

/// Carpeta de descargas del cliente (la de Ajustes, o Descargas\\Drakode).
pub fn downloads_for(app: &AppHandle, downloads: &str, conn: &crate::sftp::Conn) -> CmdResult<PathBuf> {
    let base = if downloads.trim().is_empty() {
        app.path().download_dir().or_else(|_| app.path().home_dir()).map_err(|e| E::msg(e.to_string()))?.join("Drakode")
    } else {
        PathBuf::from(downloads.trim())
    };
    Ok(base.join(safe_name(&client_of(&conn.group, &conn.name))))
}

/// Cliente de la conexión: la primera carpeta de su grupo, o su nombre.
pub fn client_of(group: &str, name: &str) -> String {
    let g = group.split('/').map(str::trim).find(|x| !x.is_empty()).unwrap_or("");
    if g.is_empty() {
        name.to_string()
    } else {
        g.to_string()
    }
}

/// Nombre para un archivo descargado: como `safe_name`, sin perder la
/// extensión al recortar los nombres largos.
fn file_name(s: &str) -> String {
    let s = crate::fsops::local_name(s.trim());
    if s.chars().count() <= 120 {
        return s;
    }
    let ext = s.rsplit_once('.').map(|(_, e)| e).filter(|e| !e.is_empty() && e.chars().count() <= 10);
    let stem: String = s.chars().take(100).collect();
    match ext {
        Some(e) => format!("{}.{e}", stem.trim_end_matches(['.', ' '])),
        None => stem,
    }
}

/// Protocolos de Windows que una web no debe poder lanzar.
fn blocked_scheme(s: &str) -> bool {
    ["ms-msdt", "search-ms", "search", "ms-officecmd", "ms-appinstaller", "ms-settings", "shell", "javascript", "vbscript", "ldap"]
        .contains(&s.to_ascii_lowercase().as_str())
}

/// El cliente de la conexión de una pestaña (para recordar sus certificados).
fn tab_client(app: &AppHandle, label: &str) -> String {
    let id = lock(&app.state::<Webs>().conns).get(label).cloned().unwrap_or_default();
    crate::sftp::conn_by_id(app, &id).map(|c| crate::known::client_of(&c.group)).unwrap_or_default()
}

#[cfg(windows)]
fn host_port(u: &Url) -> String {
    format!("{}:{}", u.host_str().unwrap_or(""), u.port_or_known_default().unwrap_or(443))
}

/// Nombre libre en la carpeta: «informe.pdf», «informe (2).pdf»…
fn unique(dir: &Path, name: &str) -> PathBuf {
    let p = dir.join(name);
    if !p.exists() {
        return p;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (name.to_string(), String::new()),
    };
    for i in 2..1000 {
        let p = dir.join(format!("{stem} ({i}){ext}"));
        if !p.exists() {
            return p;
        }
    }
    p
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebOpened {
    label: String,
    url: String,
    client: String,
    downloads: String,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn web_open(
    app: AppHandle,
    window: tauri::Window,
    webs: tauri::State<'_, Webs>,
    conn_id: String,
    via: Option<String>,
    url: Option<String>,
    downloads: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    devtools: Option<bool>,
) -> CmdResult<WebOpened> {
    let conn = crate::sftp::conn_by_id(&app, &conn_id).ok_or_else(|| E::msg("La conexión ya no existe"))?;
    let mut target = url.filter(|u| !u.trim().is_empty()).unwrap_or_else(|| if conn.url.trim().is_empty() { conn.host.clone() } else { conn.url.clone() });
    if !target.contains("://") {
        target = format!("https://{target}");
    }
    let target = Url::parse(target.trim()).map_err(|e| E::msg(format!("Dirección no válida: {e}")))?;
    let client = client_of(&conn.group, &conn.name);
    // Por qué SSH sale: el indicado (web de un equipo SSH) o el de la conexión web.
    let via = via.unwrap_or_else(|| conn.via.clone());
    let n = webs.next.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("web-{n}");

    // Datos (cookies, sesiones) separados por cliente y por camino de red.
    let base = match crate::store::portable_root() {
        Some(p) => p,
        None => app.path().app_local_data_dir().map_err(|e| E::msg(e.to_string()))?,
    };
    let data_dir = base.join("web").join(format!("{}{}", safe_name(&client), if via.is_empty() { String::new() } else { format!("-{}", safe_name(&via)) }));
    let _ = std::fs::create_dir_all(&data_dir);
    let dl_dir = downloads_for(&app, &downloads, &conn)?;
    lock(&webs.dirs).insert(label.clone(), dl_dir.clone());
    lock(&webs.conns).insert(label.clone(), conn_id.clone());

    let start = if cfg!(windows) { Url::parse("about:blank").expect("url fija") } else { target.clone() };
    let mut b = WebviewBuilder::new(&label, WebviewUrl::External(start)).data_directory(data_dir).devtools(devtools.unwrap_or(false));
    if !via.trim().is_empty() {
        let p = match crate::tunnels::socks_local(&app, &via).await {
            Ok(p) => p,
            Err(e) => {
                forget(&webs, &label);
                return Err(e);
            }
        };
        b = b.proxy_url(Url::parse(&format!("socks5://127.0.0.1:{p}")).expect("url fija"));
    }
    let (a1, l1) = (app.clone(), label.clone());
    b = b.on_navigation(move |u| {
        // 2.0: enlaces a programas (fortinet://, globalprotect://, msteams:…) los abre
        // Windows con su programa; dentro de la pestaña no se podían abrir.
        if !matches!(u.scheme(), "http" | "https" | "about" | "data" | "blob" | "file") {
            if blocked_scheme(u.scheme()) {
                return false;
            }
            let _ = tauri_plugin_opener::open_url(u.as_str(), None::<&str>);
            emit(&a1, &l1, "external", u.to_string(), String::new(), true);
            return false;
        }
        emit(&a1, &l1, "nav", u.to_string(), String::new(), true);
        true
    });
    let (a2, l2) = (app.clone(), label.clone());
    b = b.on_document_title_changed(move |_w, t| emit(&a2, &l2, "title", t, String::new(), true));
    let (a3, l3) = (app.clone(), label.clone());
    b = b.on_page_load(move |w, p| {
        if p.event() != PageLoadEvent::Finished {
            return;
        }
        emit(&a3, &l3, "loaded", p.url().to_string(), String::new(), true);
        auto_login(&a3, &w, p.url());
    });
    let (a4, l4, d4) = (app.clone(), label.clone(), dl_dir.clone());
    b = b.on_download(move |_w, ev| {
        match ev {
            DownloadEvent::Requested { url, destination } => {
                let name = destination
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .filter(|n| !n.is_empty())
                    .or_else(|| url.path_segments().and_then(|mut s| s.next_back().map(str::to_string)).filter(|n| !n.is_empty()))
                    .unwrap_or_else(|| "descarga".into());
                let _ = std::fs::create_dir_all(&d4);
                *destination = unique(&d4, &file_name(&name));
            }
            DownloadEvent::Finished { url, path, success } => {
                emit(&a4, &l4, "download", path.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(), url.to_string(), success);
            }
            _ => {}
        }
        true
    });
    // 2.0: ventanas nuevas (popups de login, formularios con target=_blank,
    // ventanas rellenadas por script) se abren como ventanitas reales de Drakode
    // con la MISMA sesión (cookies) y window.opener: antes se abrían con GET en
    // la misma pestaña y los portales VPN perdían usuario y contraseña.
    let (a5, l5, d5) = (app.clone(), label.clone(), dl_dir.clone());
    b = b.on_new_window(move |u, features| match popup(&a5, &l5, &d5, &u, features) {
        Some(window) => NewWindowResponse::Create { window },
        None => {
            // Si no se pudo crear la ventana, como antes: en la misma pestaña.
            let (a, l) = (a5.clone(), l5.clone());
            tauri::async_runtime::spawn(async move {
                if let Some(w) = a.get_webview(&l) {
                    let _ = w.navigate(u);
                }
            });
            NewWindowResponse::Deny
        }
    });

    let wv = window.add_child(b, LogicalPosition::new(x, y), LogicalSize::new(width.max(1.0), height.max(1.0))).map_err(|e| {
        forget(&webs, &label);
        E::msg(format!("No se pudo abrir el navegador: {e}"))
    })?;
    #[cfg(windows)]
    win::setup(&app, &wv, &label, target.clone());
    #[cfg(not(windows))]
    let _ = &wv;
    Ok(WebOpened { label, url: target.to_string(), client, downloads: dl_dir.to_string_lossy().into_owned() })
}

/// 2.0: ventanita para un popup de la web (misma sesión que la pestaña).
fn popup(app: &AppHandle, parent: &str, dl: &Path, url: &Url, features: tauri::webview::NewWindowFeatures) -> Option<tauri::WebviewWindow> {
    static N: AtomicU32 = AtomicU32::new(0);
    let label = format!("{parent}-pop-{}", N.fetch_add(1, Ordering::Relaxed) + 1);
    let has_size = features.size().is_some();
    let (a1, p1) = (app.clone(), parent.to_string());
    let d1 = dl.to_path_buf();
    let mut b = tauri::WebviewWindowBuilder::new(app, &label, WebviewUrl::External(Url::parse("about:blank").expect("url fija")))
        .window_features(features)
        .title(url.host_str().unwrap_or("Drakode"))
        .on_document_title_changed(|w, t| {
            let _ = w.set_title(&t);
        })
        .on_download(move |_w, ev| {
            match ev {
                DownloadEvent::Requested { url, destination } => {
                    let name = destination
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .filter(|n| !n.is_empty())
                        .or_else(|| url.path_segments().and_then(|mut s| s.next_back().map(str::to_string)).filter(|n| !n.is_empty()))
                        .unwrap_or_else(|| "descarga".into());
                    let _ = std::fs::create_dir_all(&d1);
                    *destination = unique(&d1, &file_name(&name));
                }
                DownloadEvent::Finished { url, path, success } => {
                    emit(&a1, &p1, "download", path.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(), url.to_string(), success);
                }
                _ => {}
            }
            true
        });
    if !has_size {
        b = b.inner_size(960.0, 720.0).center();
    }
    let w = b.build().ok()?;
    #[cfg(windows)]
    win::setup_popup(app, &w, parent);
    Some(w)
}

fn webview(app: &AppHandle, label: &str) -> CmdResult<tauri::Webview> {
    app.get_webview(label).ok_or_else(|| E::code("closed", "La pestaña web ya está cerrada"))
}

/// Coloca el navegador encima del hueco de la pestaña (coordenadas lógicas).
#[tauri::command]
pub async fn web_bounds(app: AppHandle, label: String, x: f64, y: f64, width: f64, height: f64) -> CmdResult<()> {
    let w = webview(&app, &label)?;
    w.set_position(LogicalPosition::new(x, y)).map_err(|e| E::msg(e.to_string()))?;
    w.set_size(LogicalSize::new(width.max(1.0), height.max(1.0))).map_err(|e| E::msg(e.to_string()))
}

#[tauri::command]
pub async fn web_visible(app: AppHandle, label: String, visible: bool) -> CmdResult<()> {
    let w = webview(&app, &label)?;
    if visible { w.show() } else { w.hide() }.map_err(|e| E::msg(e.to_string()))
}

/// "back" | "forward" | "reload" | "go" (con `url`).
#[tauri::command]
pub async fn web_nav(app: AppHandle, label: String, action: String, url: Option<String>) -> CmdResult<()> {
    let w = webview(&app, &label)?;
    let r = match action.as_str() {
        "back" => w.eval("history.back()"),
        "forward" => w.eval("history.forward()"),
        "reload" => w.reload(),
        "go" => {
            let mut u = url.unwrap_or_default().trim().to_string();
            if !u.contains("://") {
                u = format!("https://{u}");
            }
            w.navigate(Url::parse(&u).map_err(|e| E::msg(format!("Dirección no válida: {e}")))?)
        }
        _ => return Err(E::msg("Acción no válida")),
    };
    r.map_err(|e| E::msg(e.to_string()))
}

fn forget(webs: &Webs, label: &str) {
    lock(&webs.conns).remove(label);
    lock(&webs.dirs).remove(label);
}

#[tauri::command]
pub async fn web_close(app: AppHandle, webs: tauri::State<'_, Webs>, label: String) -> CmdResult<()> {
    forget(&webs, &label);
    if let Some(w) = app.get_webview(&label) {
        let _ = w.close();
    }
    // 2.0: y las ventanitas que abrió.
    let prefix = format!("{label}-pop-");
    for (l, w) in app.webview_windows() {
        if l.starts_with(&prefix) {
            let _ = w.close();
        }
    }
    Ok(())
}

/// Herramientas de desarrollador (también con F12 dentro de la página).
#[tauri::command]
pub async fn web_devtools(app: AppHandle, label: String) -> CmdResult<()> {
    webview(&app, &label)?.open_devtools();
    Ok(())
}

/// Acepta el certificado de un equipo (equipo:puerto). 2.0: en vez de recargar
/// la página (que tras el login volvía al formulario: bucle), va a la dirección
/// que se cortó, en la pestaña o en la ventanita donde ocurrió.
#[tauri::command]
pub async fn web_cert_accept(app: AppHandle, label: String, host: String, fingerprint: String, uri: Option<String>, target: Option<String>) -> CmdResult<()> {
    crate::known::remember(crate::known::WEB, &host, &tab_client(&app, &label), &fingerprint)?;
    let w = match target.as_deref().filter(|t| !t.is_empty()).and_then(|t| app.get_webview(t)) {
        Some(w) => w,
        None => webview(&app, &label)?,
    };
    match uri.as_deref().and_then(|u| Url::parse(u).ok()) {
        // Solo si era una página (no un recurso suelto): ir a ella.
        Some(u) if w.url().map(|cur| cur != u).unwrap_or(true) => w.navigate(u),
        _ => w.reload(),
    }
    .map_err(|e| E::msg(e.to_string()))
}

/// Entra con el usuario guardado del equipo: rellena el formulario y lo envía.
/// La contraseña queda en memoria para las siguientes veces (sesión caducada,
/// otra pestaña del mismo equipo). Sin `password` se usa la recordada.
#[tauri::command]
pub async fn web_login(app: AppHandle, webs: tauri::State<'_, Webs>, label: String, user: String, password: Option<String>) -> CmdResult<()> {
    let w = webview(&app, &label)?;
    let url = w.url().map_err(|e| E::msg(e.to_string()))?;
    let host = url.host_str().unwrap_or("").to_string();
    let conn = lock(&webs.conns).get(&label).cloned().unwrap_or_default();
    let mut password = password.map(Secret::new);
    if password.is_none() && !lock(&webs.logins).contains_key(&conn) {
        // 1.5.5: la contraseña de Bitwarden, si la bóveda está desbloqueada. Se
        // busca sin tener cogido `logins`: `bw` tarda segundos y la ventana lo
        // necesita en cada carga de página (se quedaba congelada).
        password = match crate::sftp::conn_by_id(&app, &conn) {
            Some(c) => crate::secrets::lookup_async(&c).await,
            None => None,
        };
        if password.is_none() {
            return Err(E::code("need_secret", "Escribe la contraseña"));
        }
    }
    {
        let mut logins = lock(&webs.logins);
        match password {
            Some(pass) => {
                logins.insert(conn, Login { host, user, pass, tries: 1 });
            }
            None => {
                let l = logins.get_mut(&conn).ok_or_else(|| E::code("need_secret", "Escribe la contraseña"))?;
                l.host = host;
                l.user = user;
                // 2.0: un solo intento por clic en «Entrar» (antes 2 y en cada
                // carga de página: en el 2.º paso metía la contraseña en el token).
                l.tries = 1;
            }
        }
    }
    auto_login(&app, &w, &url);
    Ok(())
}

/// La contraseña con la que se entró (en memoria).
pub fn remembered(app: &AppHandle, conn_id: &str) -> Option<Secret> {
    lock(&app.state::<Webs>().logins).get(conn_id).map(|l| l.pass.clone())
}

pub fn forget_login(app: &AppHandle, conn_id: &str) {
    lock(&app.state::<Webs>().logins).remove(conn_id);
}

/// ¿Hay contraseña recordada para la conexión de esta pestaña?
#[tauri::command]
pub async fn web_has_login(webs: tauri::State<'_, Webs>, label: String) -> CmdResult<bool> {
    let conn = lock(&webs.conns).get(&label).cloned().unwrap_or_default();
    Ok(lock(&webs.logins).contains_key(&conn))
}

fn auto_login(app: &AppHandle, w: &tauri::Webview, url: &Url) {
    let webs = app.state::<Webs>();
    let Some(conn) = lock(&webs.conns).get(w.label()).cloned() else { return };
    let mut logins = lock(&webs.logins);
    let Some(l) = logins.get_mut(&conn) else { return };
    // Solo en el propio equipo, nunca en otra web a la que se haya saltado.
    if url.host_str().unwrap_or("") != l.host || l.tries == 0 {
        return;
    }
    l.tries -= 1;
    let js = fill_script(&l.user, l.pass.as_str());
    let _ = w.eval(js);
}

/// Rellena usuario y contraseña del formulario visible y lo envía. Muchas
/// webs (Cockpit, consolas de equipos, páginas con React…) dibujan el
/// formulario con JavaScript después de cargar: se espera hasta 15 s a que
/// aparezca un campo de contraseña visible.
pub fn fill_script(user: &str, pass: &str) -> String {
    let u = serde_json::to_string(user).unwrap_or_else(|_| "\"\"".into());
    let p = serde_json::to_string(pass).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function(u,p){{
if(window.__drakodeFill)clearInterval(window.__drakodeFill);
const vis=e=>e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden'&&!e.disabled&&!e.readOnly;
const set=(e,v)=>{{e.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,v);e.dispatchEvent(new Event('input',{{bubbles:true}}));e.dispatchEvent(new Event('change',{{bubbles:true}}));}};
const fill=()=>{{
const pw=[...document.querySelectorAll('input[type=password]')].find(vis);
if(!pw)return false;
const otp=/token|otp|one.?time|passcode|2fa|mfa|verif|c[oó]digo|code|pin/i;
if(pw.autocomplete==='one-time-code'||otp.test((pw.name||'')+' '+(pw.id||'')+' '+(pw.placeholder||'')+' '+(pw.getAttribute('aria-label')||''))){{clearInterval(window.__drakodeFill);return true;}}
const scope=pw.form||document;
let user=null;
for(const e of scope.querySelectorAll('input:not([type=hidden]):not([type=password]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button])')){{if(vis(e)&&(e.compareDocumentPosition(pw)&Node.DOCUMENT_POSITION_FOLLOWING))user=e;}}
if(user&&u)set(user,u);
set(pw,p);
setTimeout(()=>{{
const re=/log ?in|sign ?in|entrar|iniciar|acceder|aceptar|conectar|^ok$/i;
const b=(pw.form&&[...pw.form.querySelectorAll('button[type=submit],input[type=submit],button:not([type])')].find(vis))||[...document.querySelectorAll('button,input[type=submit],a,[role=button]')].find(x=>vis(x)&&re.test(((x.textContent||'')+' '+(x.value||'')).trim()));
if(b)b.click();
else if(pw.form){{pw.form.requestSubmit?pw.form.requestSubmit():pw.form.submit();}}
else pw.dispatchEvent(new KeyboardEvent('keydown',{{key:'Enter',code:'Enter',keyCode:13,bubbles:true}}));
}},200);
return true;
}};
if(fill())return;
let n=0;
window.__drakodeFill=setInterval(()=>{{if(fill()||++n>50){{clearInterval(window.__drakodeFill);window.__drakodeFill=0;}}}},300);
}})({u},{p});"#
    )
}

/// ¿Se ve un formulario de entrada (un campo de contraseña visible)?
/// "form", "none" o "unknown" (fuera de Windows no se puede preguntar a la página).
#[tauri::command]
pub async fn web_login_state(app: AppHandle, label: String) -> CmdResult<String> {
    let w = webview(&app, &label)?;
    #[cfg(windows)]
    {
        let js = "(()=>{const vis=e=>e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';return [...document.querySelectorAll('input[type=password]')].some(vis)?'form':'none';})()";
        let out = win::eval(&w, js).await?;
        Ok(serde_json::from_str::<String>(&out).unwrap_or_else(|_| "unknown".into()))
    }
    #[cfg(not(windows))]
    {
        let _ = w;
        Ok("unknown".into())
    }
}

/// Captura de la página (PNG) en la carpeta del cliente. Devuelve la ruta.
#[tauri::command]
pub async fn web_capture(app: AppHandle, webs: tauri::State<'_, Webs>, label: String) -> CmdResult<String> {
    let w = webview(&app, &label)?;
    let dir = lock(&webs.dirs).get(&label).cloned().ok_or_else(|| E::msg("La pestaña web ya está cerrada"))?;
    #[cfg(windows)]
    {
        let png = win::capture(&w).await?;
        std::fs::create_dir_all(&dir).map_err(|e| E::msg(e.to_string()))?;
        let host = w.url().ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_else(|| "web".into());
        let name = format!("captura {} {}.png", safe_name(&host), chrono::Local::now().format("%Y-%m-%d %H.%M.%S"));
        let path = unique(&dir, &name);
        std::fs::write(&path, png).map_err(|e| E::msg(format!("No se pudo guardar la captura: {e}")))?;
        Ok(path.to_string_lossy().into_owned())
    }
    #[cfg(not(windows))]
    {
        let _ = (w, dir);
        Err(E::msg("La captura de página solo está disponible en Windows"))
    }
}

/// ¿Responde la web? (conexión TCP al puerto, directa o por el SSH del cliente).
#[tauri::command]
pub async fn web_ping(app: AppHandle, conn_id: String, via: Option<String>, url: String) -> CmdResult<bool> {
    let conn = crate::sftp::conn_by_id(&app, &conn_id).ok_or_else(|| E::msg("La conexión ya no existe"))?;
    let via = via.unwrap_or(conn.via);
    let u = Url::parse(&url).map_err(|e| E::msg(e.to_string()))?;
    let host = u.host_str().unwrap_or("").to_string();
    let port = u.port_or_known_default().unwrap_or(443);
    let wait = std::time::Duration::from_secs(8);
    if via.trim().is_empty() {
        return Ok(matches!(tokio::time::timeout(wait, tokio::net::TcpStream::connect((host.as_str(), port))).await, Ok(Ok(_))));
    }
    let live = app.state::<crate::sftp::Sftp>().get(&via).await?;
    let r = tokio::time::timeout(wait, live.handle.channel_open_direct_tcpip(host, port as u32, "127.0.0.1", 0)).await;
    Ok(match r {
        Ok(Ok(ch)) => {
            let _ = ch.close().await;
            true
        }
        _ => false,
    })
}

// ---------- 1.8: botón «Captura» de las sesiones ----------

/// Recorte en píxeles CSS de la ventana (el hueco de la terminal o del escritorio).
#[derive(serde::Deserialize, Debug, Clone, Copy)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Clip {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Captura SOLO la sesión: una pestaña web entera (`label`) o un recorte de la
/// ventana de Drakode (`clip`, para terminal y escritorio remoto). Devuelve el
/// PNG en base64 (la interfaz lo copia al portapapeles y lo guarda).
#[tauri::command]
pub async fn session_capture(app: AppHandle, me: tauri::Webview, label: Option<String>, clip: Option<Clip>) -> CmdResult<String> {
    let target = match label.as_deref().filter(|l| !l.is_empty()) {
        Some(l) => webview(&app, l)?,
        None => me,
    };
    #[cfg(windows)]
    {
        let params = match clip {
            Some(c) => serde_json::json!({"format": "png", "captureBeyondViewport": false, "clip": {"x": c.x, "y": c.y, "width": c.width, "height": c.height, "scale": 1}}).to_string(),
            None => r#"{"format":"png"}"#.to_string(),
        };
        let png = win::capture_with(&target, params).await?;
        use base64::Engine;
        Ok(base64::engine::general_purpose::STANDARD.encode(png))
    }
    #[cfg(not(windows))]
    {
        let _ = (target, clip);
        Err(E::msg("La captura solo está disponible en Windows"))
    }
}

/// Guarda una captura en Documentos\Drakode\capturas\CLIENTE\equipo fecha.png.
#[tauri::command]
pub async fn capture_save(client: String, name: String, png: String) -> CmdResult<String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(png.trim()).map_err(|e| E::msg(e.to_string()))?;
    let base = dirs::document_dir().unwrap_or_else(|| PathBuf::from(".")).join("Drakode").join("capturas");
    let client = safe_name(client.trim());
    let dir = base.join(if client.is_empty() { "sin cliente".to_string() } else { client });
    std::fs::create_dir_all(&dir).map_err(|e| E::io(&dir.to_string_lossy(), e))?;
    let file = format!("{} {}.png", safe_name(name.trim()), chrono::Local::now().format("%Y-%m-%d %H.%M.%S"));
    let path = unique(&dir, &file);
    std::fs::write(&path, bytes).map_err(|e| E::msg(format!("No se pudo guardar la captura: {e}")))?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(windows)]
mod win {
    //! Lo que solo da WebView2: certificados autofirmados y captura.
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, ContainsFullScreenElementChangedEventHandler, ExecuteScriptCompletedHandler,
        ServerCertificateErrorDetectedEventHandler,
    };
    use windows_core::{Interface, HSTRING, PWSTR};

    /// Certificados autofirmados: se aceptan solos si su huella ya se aceptó
    /// para ese equipo:puerto; si no, se cancela y se pregunta en la pestaña
    /// `label` (la ventanita `target` es donde ocurrió; vacía = la pestaña).
    fn cert_handler(app: &AppHandle, core: &ICoreWebView2, label: &str, target: &str) {
        // SAFETY: llamadas COM de WebView2 en el hilo de la interfaz, como en `setup`.
        unsafe {
            let Ok(c14) = core.cast::<ICoreWebView2_14>() else { return };
            let (app2, label2, target2) = (app.clone(), label.to_string(), target.to_string());
            let handler = ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_s, args| {
                let Some(args) = args else { return Ok(()) };
                let mut uri = PWSTR::null();
                args.RequestUri(&mut uri)?;
                let uri = webview2_com::take_pwstr(uri);
                let cert = args.ServerCertificate()?;
                let mut pem = PWSTR::null();
                cert.ToPemEncoding(&mut pem)?;
                let fp = pem_fingerprint(&webview2_com::take_pwstr(pem));
                let host = Url::parse(&uri).map(|u| host_port(&u)).unwrap_or_default();
                let seen = crate::known::check(crate::known::WEB, &host, &tab_client(&app2, &label2), &fp);
                if seen.ok() {
                    args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW)?;
                } else {
                    args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL)?;
                    emit(
                        &app2,
                        &label2,
                        "cert",
                        host,
                        {
                            let (old, other) = seen.parts();
                            format!("{fp}|{old}|{uri}|{target2}|{other}")
                        },
                        false,
                    );
                }
                Ok(())
            }));
            let mut token = 0i64;
            let _ = c14.add_ServerCertificateErrorDetected(&handler, &mut token);
        }
    }

    /// 2.0: la ventanita de un popup también acepta los certificados ya aceptados.
    pub fn setup_popup(app: &AppHandle, w: &tauri::WebviewWindow, parent: &str) {
        let (app, parent, me) = (app.clone(), parent.to_string(), w.label().to_string());
        let _ = w.with_webview(move |pw| unsafe {
            if let Ok(core) = pw.controller().CoreWebView2() {
                cert_handler(&app, &core, &parent, &me);
            }
        });
    }

    pub fn setup(app: &AppHandle, wv: &tauri::Webview, label: &str, target: Url) {
        let (app, label) = (app.clone(), label.to_string());
        let _ = wv.with_webview(move |pw| unsafe {
            let Ok(core) = pw.controller().CoreWebView2() else { return };
            cert_handler(&app, &core, &label, "");
            // 1.6.2: si la página pide pantalla completa (Fullscreen API, p. ej.
            // Windows 365), Tauri pone en pantalla completa TODA la ventana de
            // Drakode y se queda enorme. Se avisa a la interfaz, que devuelve la
            // ventana a su modo; la página llena solo el hueco de su pestaña.
            let (app3, label3) = (app.clone(), label.clone());
            let fs = ContainsFullScreenElementChangedEventHandler::create(Box::new(move |sender, _| {
                let mut on = windows_core::BOOL::default();
                if let Some(s) = sender {
                    let _ = s.ContainsFullScreenElement(&mut on);
                }
                emit(&app3, &label3, "fullscreen", String::new(), String::new(), on.as_bool());
                Ok(())
            }));
            let mut token = 0i64;
            let _ = core.add_ContainsFullScreenElementChanged(&fs, &mut token);
            let _ = core.Navigate(&HSTRING::from(target.as_str()));
        });
    }

    fn pem_fingerprint(pem: &str) -> String {
        use base64::Engine;
        let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
        let der = base64::engine::general_purpose::STANDARD.decode(body.trim()).unwrap_or_default();
        crate::rdp::cert_fingerprint(&der)
    }

    /// Ejecuta JavaScript en la página y devuelve el resultado en JSON.
    pub async fn eval(wv: &tauri::Webview, js: &str) -> CmdResult<String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
        let tx = std::sync::Arc::new(Mutex::new(Some(tx)));
        let js = js.to_string();
        wv.with_webview(move |pw| unsafe {
            let send = |r: Result<String, String>| {
                if let Some(t) = lock(&tx).take() {
                    let _ = t.send(r);
                }
            };
            let core = match pw.controller().CoreWebView2() {
                Ok(c) => c,
                Err(e) => return send(Err(e.to_string())),
            };
            let tx2 = tx.clone();
            let handler = ExecuteScriptCompletedHandler::create(Box::new(move |hr, json| {
                let r = hr.map(|_| json).map_err(|e| e.to_string());
                if let Some(t) = lock(&tx2).take() {
                    let _ = t.send(r);
                }
                Ok(())
            }));
            if let Err(e) = core.ExecuteScript(&HSTRING::from(js.as_str()), &handler) {
                send(Err(e.to_string()));
            }
        })
        .map_err(|e| E::msg(e.to_string()))?;
        tokio::time::timeout(std::time::Duration::from_secs(10), rx)
            .await
            .map_err(|_| E::msg("La página no respondió"))?
            .map_err(|_| E::msg("Sin respuesta del navegador"))?
            .map_err(E::msg)
    }

    pub async fn capture(wv: &tauri::Webview) -> CmdResult<Vec<u8>> {
        capture_with(wv, r#"{"format":"png"}"#.to_string()).await
    }

    /// Captura con parámetros de Page.captureScreenshot (p. ej. un recorte).
    pub async fn capture_with(wv: &tauri::Webview, params: String) -> CmdResult<Vec<u8>> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
        let tx = std::sync::Arc::new(Mutex::new(Some(tx)));
        wv.with_webview(move |pw| unsafe {
            let send = |r: Result<String, String>| {
                if let Some(t) = lock(&tx).take() {
                    let _ = t.send(r);
                }
            };
            let core = match pw.controller().CoreWebView2() {
                Ok(c) => c,
                Err(e) => return send(Err(e.to_string())),
            };
            let tx2 = tx.clone();
            let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json| {
                let r = hr.map(|_| json).map_err(|e| e.to_string());
                if let Some(t) = lock(&tx2).take() {
                    let _ = t.send(r);
                }
                Ok(())
            }));
            if let Err(e) = core.CallDevToolsProtocolMethod(&HSTRING::from("Page.captureScreenshot"), &HSTRING::from(params.as_str()), &handler) {
                send(Err(e.to_string()));
            }
        })
        .map_err(|e| E::msg(e.to_string()))?;
        let json = tokio::time::timeout(std::time::Duration::from_secs(15), rx)
            .await
            .map_err(|_| E::msg("La captura tardó demasiado"))?
            .map_err(|_| E::msg("Sin respuesta del navegador"))?
            .map_err(|e| E::msg(format!("No se pudo capturar: {e}")))?;
        let v: serde_json::Value = serde_json::from_str(&json).map_err(|e| E::msg(e.to_string()))?;
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.decode(v["data"].as_str().unwrap_or("")).map_err(|e| E::msg(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_from_group() {
        assert_eq!(client_of("CLIENTE EJEMPLO/Sede norte", "SBC"), "CLIENTE EJEMPLO");
        assert_eq!(client_of("", "SBC"), "SBC");
    }

    #[test]
    fn folder_names() {
        assert_eq!(safe_name("ACME: sede/1"), "ACME_ sede_1");
        assert_eq!(safe_name(".."), "web");
        let long = file_name(&format!("{}.pdf", "informe ".repeat(40)));
        assert!(long.ends_with(".pdf") && long.chars().count() < 120, "{long}");
        assert_eq!(file_name("informe (1).pdf"), "informe (1).pdf");
        assert!(blocked_scheme("ms-msdt") && !blocked_scheme("fortinet"));
    }

    #[test]
    fn script_escapes_quotes() {
        let s = fill_script("adm\"in", "p'a\\ss</script>");
        assert!(s.contains(r#"("adm\"in","p'a\\ss</script>")"#));
    }

    #[test]
    fn unique_names() {
        let d = std::env::temp_dir().join(format!("drakode-web-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("a.txt"), "x").unwrap();
        assert_eq!(unique(&d, "a.txt").file_name().unwrap(), "a (2).txt");
        assert_eq!(unique(&d, "b.txt").file_name().unwrap(), "b.txt");
        let _ = std::fs::remove_dir_all(&d);
    }
}

/// 2.1: días que le quedan al certificado de una web https (para avisar si
/// caduca en menos de 30). Solo mira la fecha: no valida ni guarda nada.
/// `None` si no es https, no responde o no se puede leer.
#[tauri::command]
pub async fn web_cert_days(url: String) -> CmdResult<Option<i64>> {
    let Ok(u) = Url::parse(&url) else { return Ok(None) };
    if u.scheme() != "https" {
        return Ok(None);
    }
    let Some(host) = u.host_str().map(|h| h.trim_matches(['[', ']']).to_string()) else { return Ok(None) };
    let port = u.port_or_known_default().unwrap_or(443);
    Ok(cert_days(&host, port).await)
}

#[cfg(windows)]
async fn cert_days(host: &str, port: u16) -> Option<i64> {
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use tokio_native_tls::native_tls::TlsConnector;
    use x509_cert::der::Decode as _;
    let tcp = tokio::time::timeout(Duration::from_secs(5), tokio::net::TcpStream::connect((host, port))).await.ok()?.ok()?;
    let c = TlsConnector::builder().danger_accept_invalid_certs(true).danger_accept_invalid_hostnames(true).build().ok()?;
    let s = tokio::time::timeout(Duration::from_secs(5), tokio_native_tls::TlsConnector::from(c).connect(host, tcp)).await.ok()?.ok()?;
    let der = s.get_ref().peer_certificate().ok()??.to_der().ok()?;
    let cert = x509_cert::Certificate::from_der(&der).ok()?;
    let end = cert.tbs_certificate().validity().not_after.to_unix_duration().as_secs() as i64;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
    Some((end - now).div_euclid(86_400))
}

#[cfg(not(windows))]
async fn cert_days(_host: &str, _port: u16) -> Option<i64> {
    None
}
