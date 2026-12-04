//! Bitwarden (1.5.4, preparación): encontrar la CLI `bw`, ver su estado y
//! apuntarla al servidor elegido (bitwarden.com, .eu o uno propio como
//! Vaultwarden). Drakode usa su propia carpeta de datos de `bw`, separada de
//! la que uses tú en la consola, y solo lee: nunca escribe en la bóveda ni
//! guarda contraseñas.

use crate::bwparse::{self, ImportPlan, NameInfo, NoteSection, PlannedConn, VaultItem};
use crate::error::{lock, CmdResult, E};
use crate::secrets::Secret;
use crate::sftp::Conn;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Carpeta de datos de `bw` propia de Drakode (BITWARDENCLI_APPDATA_DIR).
fn data_dir() -> PathBuf {
    crate::store::app_dir().join("bitwarden-cli")
}

/// Busca la CLI: la ruta de Ajustes, el PATH y los sitios donde la dejan npm, winget y scoop.
fn find_bw(custom: &str) -> Option<PathBuf> {
    let custom = custom.trim().trim_matches('"');
    if !custom.is_empty() {
        let p = PathBuf::from(custom);
        return p.is_file().then_some(p);
    }
    let names: &[&str] = if cfg!(windows) { &["bw.exe", "bw.cmd"] } else { &["bw"] };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(a) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(a).join("npm"));
    }
    if let Some(l) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(l).join(r"Microsoft\WinGet\Links"));
    }
    if let Some(h) = dirs::home_dir() {
        dirs.push(h.join(r"scoop\shims"));
    }
    dirs.iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file())
}

/// Ejecuta `bw` con su carpeta propia y sin preguntar nada por consola.
async fn run_bw(bw: &Path, args: &[&str]) -> CmdResult<String> {
    run_bw_env(bw, args, &[]).await.map(|s| s.to_string())
}

/// Igual, con variables de entorno extra (contraseña maestra o sesión: así no
/// aparecen en la línea de comandos). La salida se borra de la memoria al
/// soltarla, porque `bw list items` trae las contraseñas.
async fn run_bw_env(bw: &Path, args: &[&str], envs: &[(&str, &str)]) -> CmdResult<Secret> {
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let mut cmd = tokio::process::Command::new(bw);
    cmd.args(args)
        .arg("--nointeraction")
        .env("BITWARDENCLI_APPDATA_DIR", &dir)
        .env("BW_NOINTERACTION", "true")
        .env_remove("BW_SESSION")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = tokio::time::timeout(Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| E::msg("La CLI de Bitwarden no responde (60 s)"))?
        .map_err(|e| E::msg(format!("No se pudo ejecutar «{}»: {e}", bw.display())))?;
    let stdout = zeroize::Zeroizing::new(out.stdout);
    // `bw` (Node) escribe siempre UTF-8, sea cual sea la página de códigos de
    // la consola: se lee como UTF-8 (no con la de Windows), así no salen «├│».
    let text = Secret::new(String::from_utf8_lossy(&stdout).into_owned());
    if !out.status.success() && text.trim().is_empty() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(E::msg(if err.is_empty() { format!("bw terminó con error ({})", out.status) } else { err }));
    }
    Ok(text)
}

// ---------- Sesión (desbloqueo) ----------

/// Cuánto dura el desbloqueo.
const UNLOCK_FOR: Duration = Duration::from_secs(30 * 60);

struct Session {
    key: Secret,
    until: Instant,
    bw: PathBuf,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

/// La sesión si sigue viva (si caducó, se olvida).
fn session() -> Option<(Secret, PathBuf)> {
    let mut g = lock(&SESSION);
    if g.as_ref().is_some_and(|s| Instant::now() >= s.until) {
        *g = None;
    }
    g.as_ref().map(|s| (s.key.clone(), s.bw.clone()))
}

fn minutes_left() -> u64 {
    lock(&SESSION).as_ref().map(|s| s.until.saturating_duration_since(Instant::now()).as_secs().div_ceil(60)).unwrap_or(0)
}

/// La última línea con JSON de la salida (la CLI a veces escribe avisos antes,
/// como «KeyIdBackfillError 404» contra Vaultwarden, que no impide nada).
fn last_json(s: &str) -> Option<serde_json::Value> {
    s.lines().rev().map(str::trim).filter(|l| l.starts_with('{')).find_map(|l| serde_json::from_str(l).ok())
}

/// Quita la barra final y pasa a minúsculas para comparar servidores.
fn norm_url(u: &str) -> String {
    u.trim().trim_end_matches('/').to_lowercase()
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BwStatus {
    pub installed: bool,
    pub path: String,
    pub version: String,
    /// `unauthenticated` (sin iniciar sesión), `locked`, `unlocked` o vacío si no se sabe.
    pub status: String,
    pub server_url: String,
    pub user_email: String,
    /// Si se ha cambiado el servidor de la CLI de Drakode en esta llamada.
    pub server_changed: bool,
    /// Aviso para enseñar (no impide seguir).
    pub warning: String,
    /// Si Drakode tiene la bóveda desbloqueada ahora y cuántos minutos le quedan.
    pub unlocked: bool,
    pub minutes_left: u64,
}

/// Estado de la CLI. Si no hay sesión iniciada y el servidor no es el de
/// Ajustes, lo cambia (`bw config server`), cosa que la CLI solo deja hacer
/// sin sesión. Nunca pide ni lee contraseñas.
#[tauri::command]
pub async fn bw_status(server: String, cli: String) -> CmdResult<BwStatus> {
    let mut st = BwStatus::default();
    let Some(bw) = find_bw(&cli) else {
        return Ok(st);
    };
    st.installed = true;
    st.path = bw.to_string_lossy().to_string();
    st.version = run_bw(&bw, &["--version"]).await.map(|v| v.trim().to_string()).unwrap_or_default();
    let read = |s: &str| -> (String, String, String) {
        let j = last_json(s).unwrap_or_default();
        let g = |k: &str| j.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string();
        (g("status"), g("serverUrl"), g("userEmail"))
    };
    let out = run_bw(&bw, &["status"]).await?;
    (st.status, st.server_url, st.user_email) = read(&out);
    let want = server.trim();
    if !want.is_empty() && norm_url(want) != norm_url(&st.server_url) {
        if st.status == "unauthenticated" || st.status.is_empty() {
            run_bw(&bw, &["config", "server", want]).await?;
            st.server_changed = true;
            let out = run_bw(&bw, &["status"]).await?;
            (st.status, st.server_url, st.user_email) = read(&out);
        } else {
            st.warning = format!("La sesión abierta es de {}; para cambiar de servidor hay que cerrarla antes.", st.server_url);
        }
    }
    if st.server_url.is_empty() && !want.is_empty() && st.status == "unauthenticated" {
        // La CLI deja serverUrl vacío cuando es el de bitwarden.com.
        st.server_url = want.to_string();
    }
    st.unlocked = session().is_some();
    st.minutes_left = minutes_left();
    Ok(st)
}

/// Prueba del lector de la guía de conexiones (Ajustes › Bitwarden): se pega
/// el texto de la nota y se ve qué entiende Drakode.
#[tauri::command]
pub async fn bw_parse_note(text: String) -> CmdResult<Vec<NoteSection>> {
    Ok(bwparse::parse_connections_note(&text))
}

#[tauri::command]
pub async fn bw_parse_name(name: String) -> CmdResult<NameInfo> {
    Ok(bwparse::name_info(&name))
}

/// Inicia sesión (si hace falta) y desbloquea la bóveda durante 30 minutos.
/// La contraseña maestra va a `bw` por una variable de entorno y no se guarda.
/// `code`: el código de verificación en dos pasos, si la cuenta lo pide.
#[tauri::command]
pub async fn bw_unlock(server: String, cli: String, email: String, password: Secret, code: Option<String>) -> CmdResult<BwStatus> {
    let st = bw_status(server.clone(), cli.clone()).await?;
    if !st.installed {
        return Err(E::msg("No encuentro la CLI de Bitwarden (bw). Instálala con «winget install Bitwarden.CLI»."));
    }
    let bw = PathBuf::from(&st.path);
    let env = [("DRAKODE_BW_PASSWORD", password.as_str())];
    let mut key: Option<Secret> = None;
    if st.status == "unauthenticated" || st.status.is_empty() {
        if email.trim().is_empty() {
            return Err(E::msg("Escribe el correo de la cuenta de Bitwarden"));
        }
        let code = code.unwrap_or_default();
        let mut args = vec!["login", email.trim(), "--passwordenv", "DRAKODE_BW_PASSWORD", "--raw"];
        if !code.trim().is_empty() {
            args.extend(["--method", "0", "--code", code.trim()]);
        }
        match run_bw_env(&bw, &args, &env).await {
            Ok(k) if !k.trim().is_empty() && !k.contains(' ') => key = Some(Secret::new(k.trim().to_string())),
            Ok(_) => {}
            Err(e) => {
                let m = e.message.to_lowercase();
                if m.contains("two-step") || m.contains("code") || m.contains("2fa") {
                    return Err(E::code("need_2fa", "Escribe el código de verificación en dos pasos (la app de autenticación)"));
                }
                if m.contains("password") || m.contains("credentials") || m.contains("invalid") {
                    return Err(E::code("auth_failed", "Correo o contraseña maestra incorrectos"));
                }
                // Vaultwarden y la CLI nueva: «KeyIdBackfillError 404» aunque el
                // login haya ido bien. Se mira el estado antes de dar error.
                let after = bw_status(server.clone(), cli.clone()).await?;
                if after.status != "locked" {
                    return Err(e);
                }
            }
        }
    }
    if key.is_none() {
        let out = run_bw_env(&bw, &["unlock", "--passwordenv", "DRAKODE_BW_PASSWORD", "--raw"], &env).await.map_err(|e| {
            if e.message.to_lowercase().contains("invalid") {
                E::code("auth_failed", "Contraseña maestra incorrecta")
            } else {
                e
            }
        })?;
        let k = out.trim();
        if k.is_empty() || k.contains(' ') {
            return Err(E::code("auth_failed", "Bitwarden no se ha desbloqueado (¿contraseña maestra incorrecta?)"));
        }
        key = Some(Secret::new(k.to_string()));
    }
    *lock(&SESSION) = key.map(|key| Session { key, until: Instant::now() + UNLOCK_FOR, bw: bw.clone() });
    bw_status(server, cli).await
}

/// Bloquea ya (y olvida la sesión).
#[tauri::command]
pub async fn bw_lock() -> CmdResult<()> {
    let s = lock(&SESSION).take();
    if let Some(s) = s {
        let _ = run_bw(&s.bw, &["lock"]).await;
    }
    Ok(())
}

/// Lee las entradas de la bóveda (sin contraseñas) y prepara el árbol.
#[tauri::command]
pub async fn bw_import_plan() -> CmdResult<ImportPlan> {
    let (key, bw) = session().ok_or_else(|| E::code("bw_locked", "Desbloquea Bitwarden primero"))?;
    let env = [("BW_SESSION", key.as_str())];
    let _ = run_bw_env(&bw, &["sync"], &env).await;
    let out = run_bw_env(&bw, &["list", "items"], &env).await?;
    let start = out.find('[').ok_or_else(|| E::msg("Bitwarden no devolvió la lista de entradas"))?;
    let all: serde_json::Value = serde_json::from_str(&out[start..])?;
    let items: Vec<VaultItem> = all
        .as_array()
        .map(|a| {
            a.iter()
                .map(|v| {
                    let s = |x: Option<&serde_json::Value>| x.and_then(|x| x.as_str()).unwrap_or_default().to_string();
                    let name = s(v.get("name"));
                    let login = v.get("login");
                    let is_guide = bwparse::connections_client(&bwparse::fix_mojibake(&name)).is_some();
                    VaultItem {
                        id: s(v.get("id")),
                        username: s(login.and_then(|l| l.get("username"))),
                        uris: login
                            .and_then(|l| l.get("uris"))
                            .and_then(|u| u.as_array())
                            .map(|u| u.iter().map(|x| s(x.get("uri"))).filter(|x| !x.is_empty()).collect())
                            .unwrap_or_default(),
                        // Solo la nota de la guía; las demás no se leen.
                        notes: if is_guide { s(v.get("notes")) } else { String::new() },
                        name,
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    drop(all);
    Ok(bwparse::plan_import(&items))
}

fn to_conn(p: &PlannedConn, keep: Option<&Conn>) -> Conn {
    // Lo que el técnico haya puesto a mano en una conexión ya importada se conserva.
    let mut c = keep.cloned().unwrap_or_default();
    if c.id.is_empty() {
        c.id = crate::sftp::new_id();
        c.auth = "password".into();
        c.kind = p.kind.clone();
    }
    c.name = p.name.clone();
    c.group = p.group.clone();
    c.host = p.host.clone();
    c.port = p.port;
    c.user = p.user.clone();
    c.protocol = p.protocol.clone();
    c.url = p.url.clone();
    if c.notes.is_empty() || keep.is_none() {
        c.notes = p.notes.clone();
    }
    c.secret_source = "bitwarden".into();
    c.secret_ref = p.item_id.clone();
    c
}

/// Guarda el árbol importado. `replace`: borra todas las conexiones que había
/// (Dany ya tiene copia) y deja solo las de Bitwarden; si no, añade las nuevas
/// y actualiza las que ya se importaron antes (por la entrada de la bóveda).
#[tauri::command]
pub async fn bw_import_apply(conns: Vec<PlannedConn>, replace: bool) -> CmdResult<usize> {
    let old = crate::sftp::load_conns();
    let find = |id: &str| old.iter().find(|c| c.secret_source == "bitwarden" && c.secret_ref == id);
    let mut out: Vec<Conn> = if replace {
        Vec::new()
    } else {
        old.iter().filter(|c| !(c.secret_source == "bitwarden" && conns.iter().any(|p| p.item_id == c.secret_ref))).cloned().collect()
    };
    for p in &conns {
        out.push(to_conn(p, find(&p.item_id)));
    }
    crate::sftp::save_conns(&out)?;
    Ok(conns.len())
}

/// La contraseña de una entrada, si la bóveda está desbloqueada (al conectar).
/// Bloqueante: se llama desde el proveedor de contraseñas.
pub fn password_for(item_id: &str) -> Option<Secret> {
    let (key, bw) = session()?;
    if item_id.is_empty() {
        return None;
    }
    let mut cmd = std::process::Command::new(&bw);
    cmd.args(["get", "password", item_id, "--nointeraction"])
        .env("BITWARDENCLI_APPDATA_DIR", data_dir())
        .env("BW_NOINTERACTION", "true")
        .env("BW_SESSION", key.as_str())
        .stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    let raw = zeroize::Zeroizing::new(out.stdout);
    if !out.status.success() {
        return None;
    }
    let s = std::str::from_utf8(&raw).ok()?.trim_end_matches(['\r', '\n']);
    (!s.is_empty()).then(|| Secret::new(s.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_tras_avisos() {
        let out = "KeyIdBackfillError: 404\n{\"serverUrl\":\"https://vw.ejemplo.com\",\"status\":\"locked\",\"userEmail\":\"a@b.c\"}\n";
        let j = last_json(out).unwrap();
        assert_eq!(j["status"], "locked");
        assert!(last_json("nada").is_none());
    }

    #[test]
    fn compara_servidores() {
        assert_eq!(norm_url("https://VW.ejemplo.com/"), norm_url("https://vw.ejemplo.com"));
    }

    #[test]
    fn ruta_propia_que_no_existe() {
        assert!(find_bw(r"C:\no\existe\bw.exe").is_none());
    }
}
