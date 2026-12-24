//! 2.4: guardar en Bitwarden lo que se guarda en Drakode, y cambiar de cuenta.
//!
//! SOLO escribe en una cuenta personal de bitwarden.com o bitwarden.eu, y solo
//! en entradas que no sean de una organización. En un servidor propio (el de la
//! empresa) Drakode sigue sin escribir nunca. Se comprueba aquí justo antes de
//! cada cambio, no en la interfaz.
//!
//! Sin red, `bw` no puede guardar: el cambio espera EN MEMORIA y se guarda en la
//! siguiente sincronización buena. Si se cierra Drakode antes, se pierde: las
//! contraseñas no se escriben nunca en el disco.

use crate::bitwarden as bw;
use crate::error::{lock, CmdResult, E};
use crate::secrets::Secret;
use crate::sftp::Conn;
use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(40);

/// Un cambio para la bóveda. `password` None: solo el usuario y la dirección.
#[derive(Clone)]
struct Change {
    conn: Conn,
    password: Option<Secret>,
}

static PENDING: Mutex<Option<HashMap<String, Change>>> = Mutex::new(None);

pub fn pending() -> usize {
    lock(&PENDING).as_ref().map(HashMap::len).unwrap_or(0)
}

fn queue(c: Change) {
    lock(&PENDING).get_or_insert_with(Default::default).insert(c.conn.id.clone(), c);
}

#[derive(Serialize, Default, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BwAccount {
    /// Vacío si no hay ninguna cuenta abierta.
    pub email: String,
    pub server: String,
    /// Drakode puede guardar en ella (cuenta personal de Bitwarden).
    pub writable: bool,
}

/// ¿Es el servicio de Bitwarden (no un servidor propio)?
fn official(server: &str) -> bool {
    let s = bw::norm_url(server);
    let host = s.strip_prefix("https://").unwrap_or("").split('/').next().unwrap_or("");
    matches!(host, "vault.bitwarden.com" | "bitwarden.com" | "vault.bitwarden.eu" | "bitwarden.eu")
}

fn account_of(status: &Value) -> BwAccount {
    let g = |k: &str| status.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
    if g("status") == "unauthenticated" || g("userEmail").is_empty() {
        return BwAccount::default();
    }
    let server = bw::norm_url(&g("serverUrl"));
    BwAccount { email: g("userEmail"), writable: official(&server), server }
}

/// La cuenta que tiene abierta la `bw` de Drakode (tarda: pregunta a `bw`).
#[tauri::command]
pub async fn bw_account(cli: String) -> CmdResult<BwAccount> {
    let Some(path) = bw::find_bw(&cli) else { return Ok(BwAccount::default()) };
    let out = bw::run_bw(false, &path, &["status"]).await?;
    Ok(account_of(&bw::last_json(&out).unwrap_or_default()))
}

/// Cierra la sesión de la cuenta para poder abrir otra. Se olvida lo que
/// hubiera pendiente de guardar: era para esta cuenta.
#[tauri::command]
pub async fn bw_logout(cli: String, team: Option<bool>) -> CmdResult<()> {
    let team = team.unwrap_or(false);
    let path = bw::find_bw(&cli).ok_or_else(|| E::msg("No encuentro la CLI de Bitwarden (bw)"))?;
    bw::forget_session(team);
    if !team {
        *lock(&PENDING) = None;
    }
    match bw::run_bw(team, &path, &["logout"]).await {
        Ok(_) => Ok(()),
        Err(e) if e.message.to_lowercase().contains("not logged in") => Ok(()),
        Err(e) => Err(e),
    }
}

#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BwSaved {
    /// `saved` o `queued` (sin red: se guardará al volver, si Drakode sigue abierto).
    pub state: String,
    /// La entrada (nueva o la que ya había).
    pub item_id: String,
}

/// El fallo es de red (y no de lo que se quiere guardar).
fn offline(msg: &str) -> bool {
    let m = msg.to_lowercase();
    [
        "enotfound",
        "etimedout",
        "econnrefused",
        "econnreset",
        "ehostunreach",
        "enetunreach",
        "eai_again",
        "getaddrinfo",
        "fetch failed",
        "failed to fetch",
        "socket hang up",
        "network",
    ]
    .iter()
    .any(|x| m.contains(x))
}

/// Nombre con el formato de siempre: `CLIENTE\SEDE > EQUIPO - USUARIO - PROTOCOLO`.
fn entry_name(c: &Conn) -> String {
    let client = c.group.split('/').map(str::trim).filter(|x| !x.is_empty()).collect::<Vec<_>>().join("\\");
    // «MX-ONE - Cliente» → «MX-ONE»: los guiones separan las partes.
    let first = c.group.split('/').next().unwrap_or("").trim().to_lowercase();
    let mut dev = c.name.trim().to_string();
    if let Some((a, b)) = c.name.rsplit_once(" - ") {
        if b.trim().to_lowercase() == first {
            dev = a.trim().to_string();
        }
    }
    let proto = if c.protocol.is_empty() { "ssh" } else { &c.protocol }.to_uppercase();
    let rest = [dev.as_str(), c.user.trim(), &proto].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" - ");
    if client.is_empty() {
        rest
    } else {
        format!("{client} > {rest}")
    }
}

fn uri_of(c: &Conn) -> String {
    match c.protocol.as_str() {
        "web" if !c.url.is_empty() => c.url.clone(),
        "web" => format!("https://{}", c.host),
        p => {
            let (scheme, usual) = if p == "rdp" { ("rdp", 3389) } else { ("ssh", 22) };
            let port = if c.port == 0 || c.port == usual { String::new() } else { format!(":{}", c.port) };
            format!("{scheme}://{}{port}", c.host)
        }
    }
}

/// Pone en la entrada el usuario, la contraseña y la dirección de la conexión.
/// Lo demás (notas, campos, carpeta, códigos de dos pasos) se queda como está.
fn apply(item: &mut Value, ch: &Change) -> CmdResult<()> {
    if item.get("organizationId").is_some_and(|o| !o.is_null()) {
        return Err(E::code("read_only", "La entrada es de una organización: Drakode no la cambia"));
    }
    let name = item.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
    let c = &ch.conn;
    let login = item.get_mut("login").and_then(Value::as_object_mut).ok_or_else(|| E::msg("La entrada de Bitwarden no es de tipo «Inicio de sesión»"))?;
    let old_user = login.get("username").and_then(Value::as_str).unwrap_or_default().to_string();
    if !c.user.trim().is_empty() {
        login.insert("username".into(), json!(c.user.trim()));
    }
    if let Some(p) = &ch.password {
        login.insert("password".into(), json!(p.as_str()));
    }
    let uri = uri_of(c);
    let uris = login.entry("uris").or_insert(Value::Null);
    match uris.as_array_mut() {
        Some(l) if !l.is_empty() => {
            // Con varias direcciones no se sabe cuál es la de esta conexión: no se tocan.
            if l.len() == 1 && !l[0].get("uri").and_then(Value::as_str).unwrap_or_default().contains(&c.host) {
                l[0]["uri"] = json!(uri);
            }
        }
        _ => *uris = json!([{ "match": null, "uri": uri }]),
    }
    // El usuario también va en el nombre («… - admin - SSH»).
    if !old_user.is_empty() && !c.user.trim().is_empty() && old_user != c.user.trim() {
        let new = name.replacen(&format!(" - {old_user} - "), &format!(" - {} - ", c.user.trim()), 1);
        item["name"] = json!(new);
    }
    Ok(())
}

fn new_item(ch: &Change) -> Value {
    json!({
        "organizationId": null, "collectionIds": null, "folderId": null, "type": 1,
        "name": entry_name(&ch.conn), "notes": null, "favorite": false, "reprompt": 0, "fields": [],
        "login": { "uris": [{ "match": null, "uri": uri_of(&ch.conn) }], "username": ch.conn.user.trim(),
                   "password": ch.password.as_ref().map(|p| p.as_str()), "totp": null },
    })
}

/// Una orden de `bw`: su salida, o el motivo. Lo que se guarda va por la
/// entrada estándar: en la línea de órdenes lo vería cualquier programa.
trait Cli {
    fn run(&self, args: &[&str], input: Option<&[u8]>) -> CmdResult<Secret>;
}

struct RealBw {
    key: Secret,
    path: std::path::PathBuf,
}

impl Cli for RealBw {
    fn run(&self, args: &[&str], input: Option<&[u8]>) -> CmdResult<Secret> {
        let out = bw::bw_input(false, &self.key, &self.path, args, input, WAIT).map_err(|m| E::code(&m.code, m.message))?;
        let text = Secret::new(String::from_utf8_lossy(&zeroize::Zeroizing::new(out.stdout.clone())).into_owned());
        if out.status.success() {
            return Ok(text);
        }
        let why = bw::error_text(&out);
        let low = why.to_lowercase();
        Err(if low.contains("not found") {
            E::code("not_found", "La entrada enlazada no está en la cuenta de Bitwarden que tienes abierta")
        } else if low.contains("locked") {
            E::code("locked", "Bitwarden está bloqueado")
        } else {
            E::code(
                if offline(&why) { "offline" } else { "bw_error" },
                format!("Bitwarden: {}", if why.is_empty() { "no ha guardado el cambio" } else { &why }),
            )
        })
    }
}

fn parse(raw: &Secret, open: char) -> CmdResult<Value> {
    let at = raw.find(open).ok_or_else(|| E::msg("Bitwarden no ha devuelto la entrada"))?;
    serde_json::from_str(raw[at..].trim()).map_err(|_| E::msg("Bitwarden ha devuelto algo que no se entiende"))
}

fn encoded(item: &Value) -> Secret {
    let text = Secret::new(item.to_string());
    Secret::new(base64::engine::general_purpose::STANDARD.encode(text.as_bytes()))
}

/// Guarda el cambio. Devuelve el id de la entrada.
fn write(cli: &dyn Cli, ch: &Change) -> CmdResult<String> {
    let st = cli.run(&["status"], None)?;
    let acc = account_of(&parse(&st, '{')?);
    if !acc.writable {
        return Err(E::code("read_only", "Drakode solo guarda en tu cuenta personal de Bitwarden: la de la empresa es de solo lectura"));
    }
    let linked = if ch.conn.secret_source == "bitwarden" { ch.conn.secret_ref.trim().to_string() } else { String::new() };
    let mut id = linked;
    if id.is_empty() {
        // ¿Ya hay una con ese mismo nombre? Se corrige esa en vez de duplicarla.
        let name = entry_name(&ch.conn);
        let found = parse(&cli.run(&["list", "items", "--search", &ch.conn.host], None)?, '[')?;
        let same = |i: &&Value| {
            i.get("name").and_then(Value::as_str).is_some_and(|n| n.eq_ignore_ascii_case(&name)) && i.get("organizationId").is_none_or(Value::is_null)
        };
        id = found.as_array().into_iter().flatten().find(same).and_then(|i| i.get("id")).and_then(Value::as_str).unwrap_or_default().to_string();
        bw::wipe(found);
    }
    if id.is_empty() {
        if ch.password.is_none() {
            return Err(E::code("need_secret", "No hay contraseña que guardar"));
        }
        let item = new_item(ch);
        let body = encoded(&item);
        bw::wipe(item);
        let made = parse(&cli.run(&["create", "item"], Some(body.as_bytes()))?, '{')?;
        let id = made.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        bw::wipe(made);
        return if bw::valid_item_id(&id) { Ok(id) } else { Err(E::msg("Bitwarden no ha dicho qué entrada ha creado")) };
    }
    if !bw::valid_item_id(&id) {
        return Err(E::code("not_linked", "La conexión no tiene bien guardada su entrada de Bitwarden: vuelve a enlazarla"));
    }
    for again in [true, false] {
        let mut item = parse(&cli.run(&["get", "item", &id], None)?, '{')?;
        let done = apply(&mut item, ch).map(|_| encoded(&item));
        bw::wipe(item);
        match cli.run(&["edit", "item", &id], Some(done?.as_bytes())) {
            Ok(_) => break,
            // La copia local era vieja: se sincroniza y se repite sobre la buena.
            Err(e) if again && e.message.to_lowercase().contains("out of date") => {
                cli.run(&["sync"], None)?;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(id)
}

fn save_now(ch: &Change) -> CmdResult<BwSaved> {
    let Some((key, path)) = bw::session(false) else {
        return Err(E::code("locked", "Bitwarden está bloqueado"));
    };
    match write(&RealBw { key, path }, ch) {
        Ok(item_id) => {
            if let Some(m) = lock(&PENDING).as_mut() {
                m.remove(&ch.conn.id);
            }
            link(&ch.conn.id, &item_id)?;
            Ok(BwSaved { state: "saved".into(), item_id })
        }
        Err(e) if e.code == "offline" || e.code == "timeout" => {
            queue(ch.clone());
            Ok(BwSaved { state: "queued".into(), item_id: String::new() })
        }
        Err(e) => Err(e),
    }
}

/// Enlaza la conexión con su entrada (si no lo estaba ya).
fn link(conn_id: &str, item_id: &str) -> CmdResult<()> {
    let (_files, mut all) = crate::sftp::conns_for_write()?;
    let Some(c) = all.iter_mut().find(|c| c.id == conn_id) else { return Ok(()) };
    if c.secret_source == "bitwarden" && c.secret_ref == item_id {
        return Ok(());
    }
    c.secret_source = "bitwarden".into();
    c.secret_ref = item_id.into();
    crate::sftp::save_conns(&all)
}

/// Lo que esperaba a que volviera la red. Se llama tras una sincronización buena.
pub fn flush() {
    let waiting: Vec<Change> = lock(&PENDING).as_ref().map(|m| m.values().cloned().collect()).unwrap_or_default();
    for ch in waiting {
        // Si falla por otra cosa (la entrada ya no está…) no se queda para siempre.
        if save_now(&ch).is_err_and(|e| e.code != "locked") {
            if let Some(m) = lock(&PENDING).as_mut() {
                m.remove(&ch.conn.id);
            }
        }
    }
}

/// Guarda en Bitwarden el usuario y la dirección de una conexión y, con
/// `with_password`, la contraseña escrita (`password`) o la que ha funcionado al
/// conectar, que está en memoria: así no pasa otra vez por la interfaz.
#[tauri::command]
pub async fn bw_save(app: tauri::AppHandle, conn_id: String, with_password: bool, password: Option<Secret>) -> CmdResult<BwSaved> {
    let conn = crate::sftp::conn_by_id(&app, &conn_id).ok_or_else(|| E::msg("La conexión ya no existe"))?;
    // La bóveda de la empresa no se toca, tampoco desde una copia en tu árbol.
    if conn.vault == bw::TEAM_VAULT {
        return Err(E::code("read_only", "La contraseña de esta conexión es de la bóveda de la empresa, que Drakode solo lee"));
    }
    if conn.shared || conn.temporary {
        return Err(E::code("read_only", "Esta conexión no es tuya: no se guarda en Bitwarden"));
    }
    let password = match password.filter(|p| !p.is_empty()) {
        Some(p) => Some(p),
        None if with_password => Some(typed_secret(&app, &conn_id).ok_or_else(|| E::code("need_secret", "No hay ninguna contraseña escrita para guardar"))?),
        None => None,
    };
    tokio::task::spawn_blocking(move || save_now(&Change { conn, password })).await.map_err(|e| E::msg(e.to_string()))?
}

/// La contraseña escrita al conectar por SSH, escritorio remoto o web.
fn typed_secret(app: &tauri::AppHandle, id: &str) -> Option<Secret> {
    use tauri::Manager;
    let ssh = lock(&app.state::<crate::sftp::Sftp>().secrets).get(id).cloned();
    ssh.or_else(|| crate::rdp::remembered(app, id)).or_else(|| crate::web::remembered(app, id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

    /// Una bóveda de mentira que se comporta como la `bw` de verdad.
    struct Fake {
        server: &'static str,
        items: RefCell<Vec<Value>>,
        fail: RefCell<Vec<E>>,
        calls: RefCell<Vec<String>>,
    }

    impl Fake {
        fn new(server: &'static str, items: Vec<Value>) -> Self {
            Fake { server, items: RefCell::new(items), fail: Default::default(), calls: Default::default() }
        }
    }

    impl Cli for Fake {
        fn run(&self, args: &[&str], input: Option<&[u8]>) -> CmdResult<Secret> {
            self.calls.borrow_mut().push(args.join(" "));
            if matches!(args[0], "edit" | "create") {
                if let Some(e) = self.fail.borrow_mut().pop() {
                    return Err(e);
                }
            }
            let body = || -> Value {
                let raw = base64::engine::general_purpose::STANDARD.decode(input.unwrap()).unwrap();
                serde_json::from_slice(&raw).unwrap()
            };
            let mut items = self.items.borrow_mut();
            let out = match args {
                ["status"] => json!({ "status": "unlocked", "serverUrl": self.server, "userEmail": "ana@example.com" }).to_string(),
                ["list", ..] => format!("aviso\n{}", json!(*items)),
                ["get", "item", id] => items.iter().find(|i| i["id"] == *id).map(|i| i.to_string()).ok_or_else(|| E::code("not_found", "no está"))?,
                ["edit", "item", id] => {
                    let i = items.iter_mut().find(|i| i["id"] == *id).unwrap();
                    *i = body();
                    i.to_string()
                }
                ["create", "item"] => {
                    let mut i = body();
                    i["id"] = json!(ID);
                    items.push(i.clone());
                    i.to_string()
                }
                _ => String::new(),
            };
            Ok(Secret::new(out))
        }
    }

    fn change(linked: bool) -> Change {
        let conn = Conn {
            id: "c1".into(),
            name: "MX-ONE - Cliente Ejemplo".into(),
            host: "10.1.1.5".into(),
            port: 22,
            user: "nuevo".into(),
            protocol: "ssh".into(),
            group: "Cliente Ejemplo/Torre".into(),
            secret_source: if linked { "bitwarden".into() } else { String::new() },
            secret_ref: if linked { ID.into() } else { String::new() },
            ..Default::default()
        };
        Change { conn, password: Some(Secret::new("clave-ñ".into())) }
    }

    fn item() -> Value {
        json!({ "id": ID, "organizationId": null, "name": "Cliente Ejemplo\\Torre > MX-ONE - admin - SSH", "notes": "no tocar",
                "login": { "username": "admin", "password": "vieja", "totp": "x", "uris": [{ "match": null, "uri": "10.1.1.4" }] } })
    }

    #[test]
    fn edits_only_what_changed() {
        let f = Fake::new("https://vault.bitwarden.com", vec![item()]);
        assert_eq!(write(&f, &change(true)).unwrap(), ID);
        let i = f.items.borrow()[0].clone();
        assert_eq!((i["login"]["username"].as_str(), i["login"]["password"].as_str()), (Some("nuevo"), Some("clave-ñ")));
        assert_eq!(i["login"]["uris"][0]["uri"], "ssh://10.1.1.5");
        assert_eq!(i["name"], "Cliente Ejemplo\\Torre > MX-ONE - nuevo - SSH");
        assert_eq!((i["notes"].as_str(), i["login"]["totp"].as_str()), (Some("no tocar"), Some("x")));
        // La contraseña no va nunca en la línea de órdenes.
        assert!(!f.calls.borrow().iter().any(|c| c.contains("clave")));
    }

    #[test]
    fn never_writes_to_the_company() {
        for server in ["https://vw.example.com", "https://bitwarden.com.example.com", "http://vault.bitwarden.com"] {
            let f = Fake::new(server, vec![item()]);
            assert_eq!(write(&f, &change(true)).unwrap_err().code, "read_only", "{server}");
            assert_eq!(*f.calls.borrow(), ["status"]);
        }
        // Ni en una entrada de una organización, aunque la cuenta sea la personal.
        let mut org = item();
        org["organizationId"] = json!("lanmedia");
        let f = Fake::new("", vec![org]);
        assert_eq!(write(&f, &change(true)).unwrap_err().code, "read_only");
        assert!(!f.calls.borrow().iter().any(|c| c.starts_with("edit")));
    }

    #[test]
    fn creates_once() {
        let f = Fake::new("", vec![]);
        assert_eq!(write(&f, &change(false)).unwrap(), ID);
        assert_eq!(f.items.borrow()[0]["name"], "Cliente Ejemplo\\Torre > MX-ONE - nuevo - SSH");
        // Otra vez (p. ej. tras un corte a medias): corrige la misma.
        write(&f, &change(false)).unwrap();
        assert_eq!(f.items.borrow().len(), 1);
        // Sin contraseña no se crea una entrada vacía.
        let g = Fake::new("", vec![]);
        assert_eq!(write(&g, &Change { password: None, ..change(false) }).unwrap_err().code, "need_secret");
    }

    #[test]
    fn old_copy_is_synced_first() {
        let f = Fake::new("", vec![item()]);
        f.fail.borrow_mut().push(E::msg("The cipher you are updating is out of date."));
        write(&f, &change(true)).unwrap();
        assert!(f.calls.borrow().contains(&"sync".to_string()));
        assert_eq!(f.items.borrow()[0]["login"]["username"], "nuevo");
    }

    #[test]
    fn network_failures() {
        assert!(offline("FetchError: request to https://x failed, reason: getaddrinfo ENOTFOUND x"));
        assert!(!offline("Not found."));
    }
}
