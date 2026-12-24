//! Bitwarden (1.5.4, preparación): encontrar la CLI `bw`, ver su estado y
//! apuntarla al servidor elegido (bitwarden.com, .eu o uno propio como
//! Vaultwarden). Drakode usa su propia carpeta de datos de `bw`, separada de
//! la que uses tú en la consola, y aquí solo se lee. Lo único que escribe en
//! la bóveda (y solo en la cuenta personal) está en bwwrite.rs.

use crate::bwparse::{self, ImportPlan, NameInfo, NoteSection, PlannedConn, VaultItem};
use crate::error::{lock, CmdResult, E};
use crate::secrets::Secret;
use crate::sftp::Conn;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 2.5: Drakode puede tener dos bóvedas abiertas a la vez, cada una con su
/// sesión de `bw`: la tuya y la de la empresa, que llena el árbol «Equipo» y es
/// siempre de solo lectura. Las conexiones de la segunda llevan `vault: "team"`.
pub const TEAM_VAULT: &str = "team";

struct Slot {
    dir: &'static str,
    session: Mutex<Option<Session>>,
    sync: Mutex<Option<SyncState>>,
    pending: tokio::sync::Mutex<Option<Pending>>,
}

impl Slot {
    const fn new(dir: &'static str) -> Self {
        Slot { dir, session: Mutex::new(None), sync: Mutex::new(None), pending: tokio::sync::Mutex::const_new(None) }
    }
}

static MINE: Slot = Slot::new("bitwarden-cli");
static TEAM: Slot = Slot::new("bitwarden-equipo");

fn slot(team: bool) -> &'static Slot {
    if team {
        &TEAM
    } else {
        &MINE
    }
}

/// Carpeta de datos de `bw` propia de Drakode (BITWARDENCLI_APPDATA_DIR).
fn data_dir(team: bool) -> PathBuf {
    crate::store::app_dir().join(slot(team).dir)
}

/// Carpeta de recursos de la instalación (ahí va la `bw` incluida, 1.8).
static RESOURCES: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub fn set_resource_dir(dir: PathBuf) {
    let _ = RESOURCES.set(dir);
}

/// Busca la CLI (1.8, sin pasos para el usuario): la ruta de Ajustes si
/// existe; si no, el PATH (también el guardado en el registro, por si se
/// instaló con Drakode abierto), npm, winget, scoop, Chocolatey y Program
/// Files; y al final la `bw` que trae el instalador de Drakode.
pub(crate) fn find_bw(custom: &str) -> Option<PathBuf> {
    let custom = custom.trim().trim_matches('"');
    if !custom.is_empty() {
        let p = PathBuf::from(custom);
        if p.is_file() {
            return Some(p);
        }
        // Una ruta vieja en Ajustes (otro PC, CLI movida) ya no deja sin Bitwarden.
    }
    let names: &[&str] = if cfg!(windows) { &["bw.exe", "bw.cmd"] } else { &["bw"] };
    let found = candidate_dirs().into_iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file());
    found.or_else(bundled_bw)
}

/// La `bw` incluida en el instalador (o junto al .exe, en la portable).
fn bundled_bw() -> Option<PathBuf> {
    let name = if cfg!(windows) { "bw.exe" } else { "bw" };
    let mut dirs: Vec<PathBuf> = RESOURCES.get().map(|r| vec![r.join("bw"), r.join("resources").join("bw")]).unwrap_or_default();
    if let Some(exe) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        dirs.push(exe.join("bw"));
        dirs.push(exe);
    }
    dirs.into_iter().map(|d| d.join(name)).find(|p| p.is_file())
}

fn candidate_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    #[cfg(windows)]
    dirs.extend(registry_path());
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    if let Some(a) = env("APPDATA") {
        dirs.push(a.join("npm"));
    }
    if let Some(l) = env("LOCALAPPDATA") {
        dirs.push(l.join(r"Microsoft\WinGet\Links"));
        // winget sin enlace: …\WinGet\Packages\Bitwarden.CLI_xxx\bw.exe
        if let Ok(rd) = std::fs::read_dir(l.join(r"Microsoft\WinGet\Packages")) {
            dirs.extend(rd.flatten().filter(|e| e.file_name().to_string_lossy().to_lowercase().starts_with("bitwarden.cli")).map(|e| e.path()));
        }
        dirs.push(l.join(r"Programs\Bitwarden CLI"));
    }
    if let Some(h) = dirs::home_dir() {
        dirs.push(h.join(r"scoop\shims"));
        dirs.push(h.join(r"scoop\apps\bitwarden-cli\current"));
    }
    if let Some(p) = env("ProgramData") {
        dirs.push(p.join(r"chocolatey\bin"));
    }
    for k in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(p) = env(k) {
            dirs.push(p.join("Bitwarden CLI"));
            dirs.push(p.join("nodejs"));
        }
    }
    dirs
}

/// El PATH guardado en el registro (usuario y equipo), con %VARIABLES% resueltas:
/// el del proceso no cambia si la CLI se instaló después de abrir Drakode.
#[cfg(windows)]
fn registry_path() -> Vec<PathBuf> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;
    let keys = [(HKEY_CURRENT_USER, "Environment"), (HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")];
    let mut out = Vec::new();
    for (root, sub) in keys {
        let Ok(k) = RegKey::predef(root).open_subkey(sub) else { continue };
        let Ok(v) = k.get_value::<String, _>("Path") else { continue };
        out.extend(v.split(';').filter(|s| !s.trim().is_empty()).map(|s| PathBuf::from(expand_env(s.trim()))));
    }
    out
}

/// Resuelve %VARIABLE% (sin llamar a la API de Windows).
#[cfg_attr(not(windows), allow(dead_code))]
fn expand_env(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('%') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        match after.find('%') {
            Some(j) => {
                let name = &after[..j];
                match std::env::var(name) {
                    Ok(v) if !name.is_empty() => out.push_str(&v),
                    _ => {
                        out.push('%');
                        out.push_str(name);
                        out.push('%');
                    }
                }
                rest = &after[j + 1..];
            }
            None => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Ejecuta `bw` con su carpeta propia y sin preguntar nada por consola.
pub(crate) async fn run_bw(team: bool, bw: &Path, args: &[&str]) -> CmdResult<String> {
    run_bw_env(team, bw, args, &[]).await.map(|s| s.to_string())
}

/// Igual, con variables de entorno extra (contraseña maestra o sesión: así no
/// aparecen en la línea de comandos). La salida se borra de la memoria al
/// soltarla, porque `bw list items` trae las contraseñas.
async fn run_bw_env(team: bool, bw: &Path, args: &[&str], envs: &[(&str, &str)]) -> CmdResult<Secret> {
    let dir = data_dir(team);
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

/// La sesión si sigue viva (si caducó, se olvida).
pub(crate) fn session(team: bool) -> Option<(Secret, PathBuf)> {
    let mut g = lock(&slot(team).session);
    if g.as_ref().is_some_and(|s| Instant::now() >= s.until) {
        *g = None;
    }
    g.as_ref().map(|s| (s.key.clone(), s.bw.clone()))
}

fn minutes_left(team: bool) -> u64 {
    lock(&slot(team).session).as_ref().map(|s| s.until.saturating_duration_since(Instant::now()).as_secs().div_ceil(60)).unwrap_or(0)
}

/// La última línea con JSON de la salida (la CLI a veces escribe avisos antes,
/// como «KeyIdBackfillError 404» contra Vaultwarden, que no impide nada).
pub(crate) fn last_json(s: &str) -> Option<serde_json::Value> {
    s.lines().rev().map(str::trim).filter(|l| l.starts_with('{')).find_map(|l| serde_json::from_str(l).ok())
}

/// Quita la barra final y pasa a minúsculas para comparar servidores.
pub(crate) fn norm_url(u: &str) -> String {
    let u = u.trim().trim_end_matches('/').to_lowercase();
    // La CLI deja la dirección vacía cuando es la de bitwarden.com.
    if matches!(u.as_str(), "" | "bitwarden.com" | "https://bitwarden.com" | "vault.bitwarden.com") {
        return "https://vault.bitwarden.com".into();
    }
    u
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
pub async fn bw_status(server: String, cli: String, team: Option<bool>) -> CmdResult<BwStatus> {
    status_inner(team.unwrap_or(false), server, cli, true).await
}

/// Versión de cada `bw` (se pregunta una vez: cada llamada a bw tarda segundos).
static VERSIONS: Mutex<Vec<(PathBuf, String)>> = Mutex::new(Vec::new());

async fn status_inner(team: bool, server: String, cli: String, with_version: bool) -> CmdResult<BwStatus> {
    let mut st = BwStatus::default();
    let Some(bw) = find_bw(&cli) else {
        return Ok(st);
    };
    st.installed = true;
    st.path = bw.to_string_lossy().to_string();
    let known = lock(&VERSIONS).iter().find(|(p, _)| *p == bw).map(|(_, v)| v.clone());
    st.version = match known {
        Some(v) => v,
        None if with_version => {
            let v = run_bw(team, &bw, &["--version"]).await.map(|v| v.trim().to_string()).unwrap_or_default();
            lock(&VERSIONS).push((bw.clone(), v.clone()));
            v
        }
        None => String::new(),
    };
    let read = |s: &str| -> (String, String, String) {
        let j = last_json(s).unwrap_or_default();
        let g = |k: &str| j.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string();
        (g("status"), g("serverUrl"), g("userEmail"))
    };
    let out = run_bw(team, &bw, &["status"]).await?;
    (st.status, st.server_url, st.user_email) = read(&out);
    let want = server.trim();
    if !want.is_empty() && norm_url(want) != norm_url(&st.server_url) {
        if st.status == "unauthenticated" || st.status.is_empty() {
            run_bw(team, &bw, &["config", "server", want]).await?;
            st.server_changed = true;
            let out = run_bw(team, &bw, &["status"]).await?;
            (st.status, st.server_url, st.user_email) = read(&out);
        } else {
            st.warning = format!("La sesión abierta es de {}; para cambiar de servidor hay que cerrarla antes.", norm_url(&st.server_url));
        }
    }
    if st.server_url.is_empty() && !want.is_empty() && st.status == "unauthenticated" {
        // La CLI deja serverUrl vacío cuando es el de bitwarden.com.
        st.server_url = want.to_string();
    }
    st.unlocked = session(team).is_some();
    st.minutes_left = minutes_left(team);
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

// ---------- Inicio de sesión con código (1.5.6) ----------
//
// La primera vez que Drakode inicia sesión, Bitwarden lo ve como un
// dispositivo nuevo y manda un código al correo (o pide el de la
// verificación en dos pasos). La CLI solo acepta ese código preguntándolo
// por consola, en el mismo `bw login`: cada `bw login` nuevo manda otro
// código y anula el anterior, que era el bucle de la 1.5.5. Ahora el
// `bw login` se queda abierto esperando, Drakode pide el código y se lo
// escribe por su entrada estándar.

/// Lo que pregunta la CLI por consola durante el login.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Ask {
    /// Código de dispositivo nuevo (llega al correo).
    NewDevice,
    /// Código de la verificación en dos pasos.
    TwoFactor,
    /// Elegir método de verificación en dos pasos (varios configurados).
    Method,
}

fn ask_in(text: &str) -> Option<Ask> {
    if text.contains("New device verification") {
        Some(Ask::NewDevice)
    } else if text.contains("Two-step login code") {
        Some(Ask::TwoFactor)
    } else if text.contains("Two-step login method") {
        Some(Ask::Method)
    } else {
        None
    }
}

/// Quita los códigos de color/cursor de la salida de la consola.
fn strip_ansi(s: &str) -> String {
    let re = regex::Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").expect("regex");
    re.replace_all(s, "").to_string()
}

/// La última línea con texto del error de `bw`, sin las preguntas.
fn bw_error(stderr: &str, stdout: &str) -> String {
    let all = strip_ansi(&format!("{stderr}\n{stdout}"));
    all.lines().map(str::trim).rfind(|l| !l.is_empty() && !l.starts_with('?')).unwrap_or("bw terminó con error").to_string()
}

struct Pending {
    team: bool,
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    out: std::sync::Arc<Mutex<Vec<u8>>>,
    err: std::sync::Arc<Mutex<String>>,
    readers: Vec<tokio::task::JoinHandle<()>>,
    /// Hasta dónde se ha mirado ya la salida de errores.
    seen: usize,
    last: Option<Ask>,
    bw: PathBuf,
    password: Secret,
    server: String,
    cli: String,
    started: Instant,
}

impl Drop for Pending {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
        let mut o = lock(&self.out);
        zeroize::Zeroize::zeroize(&mut *o);
    }
}

/// Cuánto espera un `bw login` abierto a que se escriba el código.
const CODE_WAIT: Duration = Duration::from_secs(10 * 60);

enum Step {
    /// La CLI terminó: sesión o error.
    Done(Result<Secret, E>),
    /// La CLI pregunta algo.
    Asks(Ask),
}

/// Espera a que la CLI termine o pregunte algo nuevo.
async fn drive(p: &mut Pending) -> Step {
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        if let Ok(Some(status)) = p.child.try_wait() {
            for r in p.readers.drain(..) {
                let _ = r.await;
            }
            let raw = zeroize::Zeroizing::new(std::mem::take(&mut *lock(&p.out)));
            let text = String::from_utf8_lossy(&raw).into_owned();
            let err = lock(&p.err).clone();
            let key = text.lines().map(str::trim).rfind(|l| !l.is_empty() && !l.contains(' ') && !l.starts_with('?')).map(str::to_string);
            return Step::Done(match key {
                Some(k) if status.success() => Ok(Secret::new(k)),
                _ => Err(E::msg(bw_error(&err, &text))),
            });
        }
        {
            let err = lock(&p.err);
            if err.len() > p.seen {
                let new = &err[p.seen..];
                if let Some(a) = ask_in(new).filter(|a| Some(*a) != p.last) {
                    p.seen = err.len();
                    return Step::Asks(a);
                }
            }
        }
        if Instant::now() > deadline {
            return Step::Done(Err(E::msg("La CLI de Bitwarden no responde (90 s)")));
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// Arranca `bw login` dejando que pregunte (sin --nointeraction).
fn spawn_login(team: bool, bw: &Path, email: &str, method: Option<&str>, password: &Secret) -> CmdResult<Pending> {
    use tokio::io::AsyncReadExt;
    // Puede ser otra cuenta: el permiso de la anterior no vale.
    if !team {
        WHOLE_VAULT.store(false, Ordering::Relaxed);
    }
    let dir = data_dir(team);
    let _ = std::fs::create_dir_all(&dir);
    let mut cmd = tokio::process::Command::new(bw);
    cmd.args(["login", email, "--passwordenv", "DRAKODE_BW_PASSWORD", "--raw"]);
    if let Some(m) = method {
        cmd.args(["--method", m]);
    }
    cmd.env("BITWARDENCLI_APPDATA_DIR", &dir)
        .env("DRAKODE_BW_PASSWORD", password.as_str())
        .env_remove("BW_NOINTERACTION")
        .env_remove("BW_SESSION")
        .env("NO_COLOR", "1")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| E::msg(format!("No se pudo ejecutar «{}»: {e}", bw.display())))?;
    let stdin = child.stdin.take().ok_or_else(|| E::msg("bw sin entrada estándar"))?;
    let out = std::sync::Arc::new(Mutex::new(Vec::new()));
    let err = std::sync::Arc::new(Mutex::new(String::new()));
    let mut readers = Vec::new();
    if let Some(mut so) = child.stdout.take() {
        let out = out.clone();
        readers.push(tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = so.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                lock(&out).extend_from_slice(&buf[..n]);
            }
            zeroize::Zeroize::zeroize(&mut buf);
        }));
    }
    if let Some(mut se) = child.stderr.take() {
        let err = err.clone();
        readers.push(tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = se.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                lock(&err).push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        }));
    }
    Ok(Pending {
        team,
        child,
        stdin,
        out,
        err,
        readers,
        seen: 0,
        last: None,
        bw: bw.to_path_buf(),
        password: password.clone(),
        server: String::new(),
        cli: String::new(),
        started: Instant::now(),
    })
}

fn ask_error(a: Ask) -> E {
    match a {
        Ask::NewDevice => E::code(
            "need_code",
            "Bitwarden te ha mandado un código al correo para dar de alta Drakode como dispositivo nuevo. Escríbelo aquí (solo se pide la primera vez).",
        ),
        _ => E::code("need_code", "Escribe el código de la verificación en dos pasos."),
    }
}

/// Mira el resultado de un paso del login: o pide código (y deja el login
/// abierto), o termina y desbloquea.
async fn after_step(mut p: Pending, step: Step) -> CmdResult<BwStatus> {
    let team = p.team;
    match step {
        Step::Asks(Ask::Method) => {
            // Varios métodos: se usa el correo (Bitwarden lo manda solo).
            drop(p);
            Err(E::msg("Tu cuenta tiene varios métodos de verificación en dos pasos; inténtalo de nuevo (se usará el código por correo)."))
        }
        Step::Asks(a) => {
            p.last = Some(a);
            *slot(team).pending.lock().await = Some(p);
            Err(ask_error(a))
        }
        Step::Done(Ok(key)) => {
            *lock(&slot(team).session) = Some(Session { key, until: Instant::now() + UNLOCK_FOR, bw: p.bw.clone() });
            let (server, cli) = (p.server.clone(), p.cli.clone());
            drop(p);
            status_inner(team, server, cli, true).await
        }
        Step::Done(Err(e)) => {
            let (server, cli, bw, password, last) = (p.server.clone(), p.cli.clone(), p.bw.clone(), p.password.clone(), p.last);
            drop(p);
            let m = e.message.to_lowercase();
            if last.is_some() && (m.contains("code") || m.contains("token") || m.contains("invalid") || m.contains("expired")) {
                return Err(E::code("bad_code", "El código no es correcto o ha caducado. Vuelve a pulsar «Desbloquear…» y usa el código del correo nuevo."));
            }
            // Vaultwarden y la CLI nueva: «KeyIdBackfillError 404» aunque el
            // login haya ido bien. Se mira el estado antes de dar error.
            let after = status_inner(team, server.clone(), cli.clone(), true).await?;
            if after.status == "locked" {
                return unlock_with(team, &bw, &password, server, cli).await;
            }
            if m.contains("password") || m.contains("credentials") || m.contains("incorrect") {
                return Err(E::code("auth_failed", "Correo o contraseña maestra incorrectos"));
            }
            Err(e)
        }
    }
}

/// `bw unlock` con la sesión ya iniciada.
async fn unlock_with(team: bool, bw: &Path, password: &Secret, server: String, cli: String) -> CmdResult<BwStatus> {
    let env = [("DRAKODE_BW_PASSWORD", password.as_str())];
    let out = run_bw_env(team, bw, &["unlock", "--passwordenv", "DRAKODE_BW_PASSWORD", "--raw"], &env).await.map_err(|e| {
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
    *lock(&slot(team).session) = Some(Session { key: Secret::new(k.to_string()), until: Instant::now() + UNLOCK_FOR, bw: bw.to_path_buf() });
    // 1.8: sin volver a preguntar a bw (cada llamada son segundos): ya se sabe.
    let _ = cli;
    Ok(BwStatus {
        installed: true,
        path: bw.to_string_lossy().to_string(),
        version: lock(&VERSIONS).iter().find(|(p, _)| p == bw).map(|(_, v)| v.clone()).unwrap_or_default(),
        status: "unlocked".into(),
        server_url: server,
        unlocked: true,
        minutes_left: minutes_left(team),
        ..Default::default()
    })
}

/// Inicia sesión (si hace falta) y desbloquea la bóveda durante 30 minutos.
/// La contraseña maestra va a `bw` por una variable de entorno y no se guarda.
/// Si Bitwarden pide un código, devuelve `need_code` y el login se queda
/// esperando a `bw_login_code`.
#[tauri::command]
pub async fn bw_unlock(server: String, cli: String, email: String, password: Secret, team: Option<bool>) -> CmdResult<BwStatus> {
    let team = team.unwrap_or(false);
    // 2.4: si la cuenta abierta es otra, no se desbloquea esa sin decirlo.
    *slot(team).pending.lock().await = None;
    // Sin `bw --version`: desbloquear es lo que más se espera (1.8).
    let st = status_inner(team, server.clone(), cli.clone(), false).await?;
    if !st.installed {
        return Err(E::msg("No encuentro la CLI de Bitwarden (bw). Instálala con «winget install Bitwarden.CLI»."));
    }
    let bw = PathBuf::from(&st.path);
    if st.status != "unauthenticated" && !st.status.is_empty() {
        // Ya hay sesión iniciada en este equipo: solo desbloquear, sin código.
        let other = |want: &str, have: &str| !want.trim().is_empty() && !have.is_empty() && !want.trim().eq_ignore_ascii_case(have);
        if other(&email, &st.user_email) || (!server.trim().is_empty() && norm_url(&server) != norm_url(&st.server_url)) {
            return Err(E::code("other_account", format!("{}|{}", st.user_email, norm_url(&st.server_url))));
        }
        return unlock_with(team, &bw, &password, server, cli).await;
    }
    if email.trim().is_empty() {
        return Err(E::msg("Escribe el correo de la cuenta de Bitwarden"));
    }
    let mut method = None;
    loop {
        let mut p = spawn_login(team, &bw, email.trim(), method, &password)?;
        p.server = server.clone();
        p.cli = cli.clone();
        let step = drive(&mut p).await;
        if matches!(step, Step::Asks(Ask::Method)) && method.is_none() {
            // Varios métodos de dos pasos configurados: el del correo.
            drop(p);
            method = Some("1");
            continue;
        }
        return after_step(p, step).await;
    }
}

/// El código del correo (o de dos pasos) para el login que está esperando.
#[tauri::command]
pub async fn bw_login_code(code: String, team: Option<bool>) -> CmdResult<BwStatus> {
    use tokio::io::AsyncWriteExt;
    let team = team.unwrap_or(false);
    let mut p = slot(team)
        .pending
        .lock()
        .await
        .take()
        .ok_or_else(|| E::code("bad_code", "El inicio de sesión ya no está esperando el código. Vuelve a pulsar «Desbloquear…»."))?;
    if p.started.elapsed() > CODE_WAIT {
        return Err(E::code("bad_code", "Ha pasado demasiado tiempo. Vuelve a pulsar «Desbloquear…» y usa el código del correo nuevo."));
    }
    let code: String = code.chars().filter(|c| !c.is_whitespace()).collect();
    if code.is_empty() {
        let a = p.last.unwrap_or(Ask::NewDevice);
        *slot(team).pending.lock().await = Some(p);
        return Err(ask_error(a));
    }
    p.stdin.write_all(format!("{code}\n").as_bytes()).await.map_err(|e| E::msg(format!("No se pudo pasar el código a bw: {e}")))?;
    let _ = p.stdin.flush().await;
    p.seen = lock(&p.err).len();
    let step = drive(&mut p).await;
    after_step(p, step).await
}

/// Cancela un login que esperaba código.
#[tauri::command]
pub async fn bw_login_cancel(team: Option<bool>) -> CmdResult<()> {
    let team = team.unwrap_or(false);
    *slot(team).pending.lock().await = None;
    Ok(())
}

/// Olvida la sesión, los permisos y el estado de la cuenta que se cierra.
pub(crate) fn forget_session(team: bool) {
    *lock(&slot(team).session) = None;
    *lock(&slot(team).sync) = None;
    *lock(&MISSES) = None;
    if !team {
        WHOLE_VAULT.store(false, Ordering::Relaxed);
    }
}

/// Bloquea ya (y olvida la sesión). Sin decir cuál, las dos bóvedas.
#[tauri::command]
pub async fn bw_lock(team: Option<bool>) -> CmdResult<()> {
    let which: Vec<bool> = team.map_or_else(|| vec![false, true], |t| vec![t]);
    // Primero se olvidan las dos: `bw lock` tarda.
    let open: Vec<(bool, Session)> = which.into_iter().filter_map(|t| lock(&slot(t).session).take().map(|s| (t, s))).collect();
    for (t, s) in open {
        let _ = run_bw(t, &s.bw, &["lock"]).await;
    }
    Ok(())
}

/// 2.3: colección de Bitwarden con las conexiones de los clientes.
const COLLECTION: &str = "CLIENTES";

/// Las colecciones de clientes (id y nombre) de `bw list collections`:
/// «CLIENTES» y las que cuelgan de ella («CLIENTES/NORTE»), sin mirar mayúsculas.
fn client_collections(all: &serde_json::Value) -> Vec<(String, String)> {
    let want = bwparse::folder_key(COLLECTION);
    let s = |v: &serde_json::Value, k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or_default().to_string();
    all.as_array()
        .map(|a| {
            a.iter()
                .map(|v| (s(v, "id"), s(v, "name")))
                .filter(|(id, name)| valid_item_id(id) && name.split('/').any(|p| bwparse::folder_key(p) == want))
                .collect()
        })
        .unwrap_or_default()
}

/// Lo que Drakode usa de las entradas de `bw list items`, sin contraseñas. Con
/// `cols`, solo las que están en alguna de esas colecciones.
fn items_from(all: &serde_json::Value, cols: &[(String, String)]) -> Vec<VaultItem> {
    let s = |x: Option<&serde_json::Value>| x.and_then(|x| x.as_str()).unwrap_or_default().to_string();
    let inside = |v: &&serde_json::Value| {
        cols.is_empty()
            || v.get("collectionIds")
                .and_then(|c| c.as_array())
                .is_some_and(|c| c.iter().filter_map(|x| x.as_str()).any(|id| cols.iter().any(|(want, _)| want == id)))
    };
    let Some(all) = all.as_array() else { return Vec::new() };
    all.iter()
        .filter(inside)
        .map(|v| {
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
                // La nota entera solo de la guía; de las demás, solo sus direcciones.
                notes: if is_guide { s(v.get("notes")) } else { String::new() },
                note_hosts: match v.get("notes").and_then(|n| n.as_str()) {
                    Some(n) if !is_guide => {
                        let kind = bwparse::parse_item_name(&bwparse::fix_mojibake(&name)).map(|i| i.kind).unwrap_or_default();
                        bwparse::note_address(n, &kind)
                    }
                    _ => Vec::new(),
                },
                has_note: v.get("notes").and_then(|n| n.as_str()).is_some_and(|n| !n.trim().is_empty()),
                name,
            }
        })
        .collect()
}

/// La lista JSON que devuelve `bw list …` (puede llevar avisos delante).
fn json_list(out: &str) -> CmdResult<serde_json::Value> {
    let start = out.find('[').ok_or_else(|| E::msg("Bitwarden no devolvió la lista"))?;
    Ok(serde_json::from_str(&out[start..])?)
}

/// Entradas leídas de la bóveda y de dónde salen.
#[derive(Debug)]
struct VaultRead {
    items: Vec<VaultItem>,
    /// Colección (o colecciones) de clientes; vacío: la bóveda entera.
    collection: String,
}

/// 2.3.1: la persona ha dado permiso para leer la bóveda entera porque su
/// cuenta no tiene la colección CLIENTES. Vale hasta cerrar Drakode o iniciar
/// sesión con otra cuenta; no se guarda.
static WHOLE_VAULT: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub async fn bw_allow_whole_vault() -> CmdResult<()> {
    if session(false).is_none() {
        return Err(E::code("bw_locked", "Desbloquea Bitwarden primero"));
    }
    WHOLE_VAULT.store(true, Ordering::Relaxed);
    Ok(())
}

/// Lee las entradas, sin contraseñas: solo las colecciones de clientes, y a
/// `bw` se le piden una a una para que no saque nada más. Si no hay ninguna
/// hace falta permiso (`whole`) para leer la bóveda entera, y si no se sabe
/// cuáles hay no se lee nada. `run` ejecuta `bw` con esos argumentos.
async fn read_items<F: std::future::Future<Output = CmdResult<Secret>>>(run: impl Fn(Vec<String>) -> F, whole: bool) -> CmdResult<VaultRead> {
    let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let cols = run(args(&["list", "collections"])).await.and_then(|o| json_list(&o)).map_err(|e| {
        E::code("bw_collections", format!("No se han podido ver las colecciones de Bitwarden ({}). No se ha leído ninguna entrada.", e.message))
    })?;
    let cols = client_collections(&cols);
    let mut queries: Vec<Vec<String>> = cols.iter().map(|(id, _)| args(&["list", "items", "--collectionid", id])).collect();
    if cols.is_empty() {
        if !whole {
            return Err(E::code("bw_no_collection", "Tu cuenta de Bitwarden no tiene la colección CLIENTES. No se ha leído ninguna entrada."));
        }
        queries.push(args(&["list", "items"]));
    }
    let mut items: Vec<VaultItem> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for q in queries {
        let all = json_list(&run(q).await?)?;
        // Una entrada puede estar en varias colecciones.
        items.extend(items_from(&all, &cols).into_iter().filter(|i| seen.insert(i.id.clone())));
        if let serde_json::Value::Array(a) = all {
            a.into_iter().for_each(wipe);
        }
    }
    let collection = cols.iter().map(|(_, n)| n.as_str()).collect::<Vec<_>>().join(", ");
    Ok(VaultRead { items, collection })
}

/// `read_items` con la sesión abierta. No sincroniza.
async fn read_vault(team: bool) -> CmdResult<VaultRead> {
    let (key, bw) = session(team).ok_or_else(|| E::code("bw_locked", "Desbloquea Bitwarden primero"))?;
    let (key, bw) = (&key, &bw);
    let run = |args: Vec<String>| async move {
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        run_bw_env(team, bw, &args, &[("BW_SESSION", key.as_str())]).await
    };
    read_items(run, !team && WHOLE_VAULT.load(Ordering::Relaxed)).await
}

async fn plan_from(team: bool) -> CmdResult<ImportPlan> {
    let (key, bw) = session(team).ok_or_else(|| E::code("bw_locked", "Desbloquea Bitwarden primero"))?;
    // La de la empresa la acaba de sincronizar la interfaz (`bw_sync`).
    if !team {
        let _ = run_bw_env(team, &bw, &["sync"], &[("BW_SESSION", key.as_str())]).await;
    }
    let v = read_vault(team).await?;
    Ok(bwparse::plan_import(&v.items, &v.collection))
}

/// Lee las entradas de la bóveda (sin contraseñas) y prepara el árbol.
#[tauri::command]
pub async fn bw_import_plan() -> CmdResult<ImportPlan> {
    plan_from(false).await
}

/// 2.5: las conexiones de la bóveda de la empresa para el árbol «Equipo».
/// El id sale de la entrada: es el mismo en el PC y en la máquina virtual.
fn team_conns(plan: &ImportPlan) -> Vec<Conn> {
    let mut seen: std::collections::HashMap<&str, usize> = Default::default();
    plan.conns
        .iter()
        .map(|p| {
            let n = seen.entry(&p.item_id).and_modify(|n| *n += 1).or_insert(1);
            let again = if *n > 1 { format!("-{n}") } else { String::new() };
            let mut c = to_conn(p, None);
            c.id = format!("{}bw-{}{again}", crate::sftp::TEAM_PREFIX, p.item_id);
            c.vault = TEAM_VAULT.into();
            c.shared = true;
            c
        })
        .collect()
}

/// 2.5: carga la bóveda de la empresa en «Equipo». Solo lee. Devuelve lo mismo
/// que `bw_import_plan`, para decir qué ha entrado y qué no.
#[tauri::command]
pub async fn bw_team_load(state: tauri::State<'_, crate::sftp::Sftp>) -> CmdResult<ImportPlan> {
    let mut plan = plan_from(true).await?;
    let mark = |l: &mut Vec<bwparse::AccessEntry>| l.iter_mut().for_each(|e| e.vault = TEAM_VAULT.into());
    plan.conns.iter_mut().for_each(|c| mark(&mut c.inner));
    for a in &mut plan.access {
        mark(&mut a.entries);
        mark(&mut a.creds);
    }
    if plan.conns.is_empty() {
        return Err(E::code("bw_empty", "La colección CLIENTES no tiene ninguna conexión que Drakode entienda. El árbol «Equipo» sigue como estaba."));
    }
    crate::sftp::set_vault_tree(&state, team_conns(&plan))?;
    Ok(plan)
}

/// 2.5: quita de «Equipo» las conexiones de la bóveda de la empresa.
#[tauri::command]
pub async fn bw_team_clear(state: tauri::State<'_, crate::sftp::Sftp>) -> CmdResult<()> {
    crate::sftp::set_vault_tree(&state, Vec::new())
}

/// 2.3: las entradas de la bóveda para enlazar una conexión a mano o rellenarla
/// al pegar el nombre de una entrada. Sin contraseñas.
#[tauri::command]
pub async fn bw_entries(team: Option<bool>) -> CmdResult<Vec<bwparse::VaultEntry>> {
    Ok(bwparse::entries(&read_vault(team.unwrap_or(false)).await?.items))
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
    c.protocol = p.protocol.clone();
    // 2.3: una IP o un usuario corregidos a mano se respetan mientras la bóveda
    // siga diciendo lo mismo que entonces; si la entrada cambia, manda la bóveda.
    let now = [("host", p.host.clone()), ("port", p.port.to_string()), ("user", p.user.clone()), ("url", p.url.clone())];
    c.edited.retain(|f, vault| now.iter().any(|(k, v)| k == f && v == vault));
    if !c.edited.contains_key("host") {
        c.host = p.host.clone();
    }
    if !c.edited.contains_key("port") {
        c.port = p.port;
    }
    if !c.edited.contains_key("user") {
        c.user = p.user.clone();
    }
    if !c.edited.contains_key("url") {
        c.url = p.url.clone();
    }
    // 2.3: la guía se actualiza al volver a cargar, salvo que el técnico haya
    // cambiado la nota a mano.
    if c.notes.is_empty() || c.notes == c.guide_notes {
        c.notes = p.notes.clone();
        c.guide_notes = p.notes.clone();
    }
    c.secret_source = "bitwarden".into();
    c.secret_ref = p.item_id.clone();
    c.inner = p.inner.clone();
    c
}

/// Guarda el árbol importado. `replace`: borra las conexiones que había salvo
/// las personales (creadas a mano en Drakode, 2.0) y deja las de Bitwarden; si no, añade las nuevas
/// y actualiza las que ya se importaron antes (por la entrada de la bóveda).
#[tauri::command]
pub async fn bw_import_apply(conns: Vec<PlannedConn>, replace: bool) -> CmdResult<usize> {
    let (_files, old) = crate::sftp::conns_for_write()?;
    let find = |id: &str| old.iter().find(|c| c.secret_source == "bitwarden" && !c.personal && c.secret_ref == id);
    let mut out: Vec<Conn> = if replace {
        // 2.0: las creadas a mano (personales) se conservan siempre.
        old.iter().filter(|c| c.personal).cloned().collect()
    } else {
        old.iter().filter(|c| c.personal || !(c.secret_source == "bitwarden" && conns.iter().any(|p| p.item_id == c.secret_ref))).cloned().collect()
    };
    // 2.3: las que se quedan van a la misma carpeta de cliente que las cargadas.
    let groups: Vec<String> = conns.iter().map(|p| p.group.clone()).collect();
    for c in &mut out {
        c.group = bwparse::adopt_folders(&c.group, &groups);
    }
    // 2.3: si una conexión creada a mano ya usa esa entrada, no se duplica.
    let mine = |p: &PlannedConn| old.iter().any(|c| c.personal && c.secret_source == "bitwarden" && c.secret_ref == p.item_id && c.protocol == p.protocol);
    let mut n = 0;
    for p in conns.iter().filter(|p| !mine(p)) {
        out.push(to_conn(p, find(&p.item_id)));
        n += 1;
    }
    crate::sftp::save_conns(&out)?;
    Ok(n)
}

/// 1.6 (revisión de seguridad): los ids de Bitwarden son UUID. Cualquier otra
/// cosa (p. ej. «--algo» en un archivo de conexiones manipulado) no se pasa a `bw`.
pub fn valid_item_id(id: &str) -> bool {
    id.len() == 36 && id.chars().enumerate().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_hexdigit() })
}

/// ¿La entrada de la bóveda es de este equipo? Para conexiones del árbol común
/// (archivo compartido): su IP o nombre de equipo tiene que salir en el nombre o
/// en las direcciones de la entrada; si no, no se da la contraseña (se pide a mano).
/// Así un archivo común manipulado no puede mandar tu contraseña a otro equipo.
pub fn item_matches(item: &serde_json::Value, host: &str) -> bool {
    let host = host.trim().to_lowercase();
    if host.is_empty() {
        return false;
    }
    let s = |x: Option<&serde_json::Value>| x.and_then(|x| x.as_str()).unwrap_or_default().to_lowercase();
    let mut hay = vec![s(item.get("name"))];
    if let Some(u) = item.get("login").and_then(|l| l.get("uris")).and_then(|u| u.as_array()) {
        hay.extend(u.iter().map(|x| s(x.get("uri"))));
    }
    hay.iter().any(|h| {
        // Coincidencia de la IP o nombre completo, no de un trozo (10.1.1.1 ≠ 10.1.1.10).
        h.match_indices(&host).any(|(i, _)| {
            let before = h[..i].chars().next_back();
            let after = h[i + host.len()..].chars().next();
            let edge = |c: Option<char>| c.is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '.' || c == '-'));
            edge(before) && edge(after)
        })
    })
}

/// Ejecuta `bw` (bloqueante) con un límite de tiempo, para que una CLI colgada
/// no deje la conexión esperando para siempre.
fn output_with_timeout(mut cmd: std::process::Command, input: Option<&[u8]>, limit: Duration) -> Option<std::process::Output> {
    use std::io::{Read, Write};
    let stdin = if input.is_some() { std::process::Stdio::piped() } else { std::process::Stdio::null() };
    let mut child = cmd.stdin(stdin).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().ok()?;
    if let (Some(data), Some(mut to)) = (input, child.stdin.take()) {
        // Aparte: si `bw` se cuelga sin leer, no se queda esto esperando.
        let data = zeroize::Zeroizing::new(data.to_vec());
        std::thread::spawn(move || {
            let _ = to.write_all(&data);
        });
    }
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        buf
    });
    // `bw` explica por aquí por qué falla (bloqueado, no encontrado, sin red).
    let mut stderr = child.stderr.take()?;
    let errors = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf);
        buf
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) if start.elapsed() < limit => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join().map(|mut b| zeroize::Zeroize::zeroize(&mut b));
                return None;
            }
        }
    };
    let stdout = reader.join().ok()?;
    Some(std::process::Output { status, stdout, stderr: errors.join().unwrap_or_default() })
}

/// 1.7: por qué no se ha podido dar la contraseña de una conexión (para
/// decírselo al técnico en vez de pedirla a mano sin explicación).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Miss {
    /// `not_linked`, `locked`, `not_found`, `mismatch`, `bw_error`, `timeout`, `no_cli`.
    pub code: String,
    pub message: String,
}

impl Miss {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Miss { code: code.into(), message: message.into() }
    }
}

/// Último motivo por conexión (id → motivo). Solo en memoria.
static MISSES: Mutex<Option<std::collections::HashMap<String, Miss>>> = Mutex::new(None);

fn note_miss(conn_id: &str, m: Option<Miss>) {
    let mut g = lock(&MISSES);
    let map = g.get_or_insert_with(Default::default);
    match m {
        Some(m) => {
            map.insert(conn_id.to_string(), m);
        }
        None => {
            map.remove(conn_id);
        }
    }
}

/// Ejecuta `bw <args> --nointeraction` (bloqueante) con la sesión de Drakode.
fn bw_blocking(team: bool, key: &Secret, bw: &Path, args: &[&str], limit: Duration) -> Result<std::process::Output, Miss> {
    bw_input(team, key, bw, args, None, limit)
}

/// Igual, pasándole `input` por la entrada estándar.
pub(crate) fn bw_input(team: bool, key: &Secret, bw: &Path, args: &[&str], input: Option<&[u8]>, limit: Duration) -> Result<std::process::Output, Miss> {
    let mut cmd = std::process::Command::new(bw);
    cmd.args(args).arg("--nointeraction").env("BITWARDENCLI_APPDATA_DIR", data_dir(team)).env("BW_NOINTERACTION", "true").env("BW_SESSION", key.as_str());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    output_with_timeout(cmd, input, limit).ok_or_else(|| Miss::new("timeout", "Bitwarden no ha respondido a tiempo"))
}

/// Lo último que dijo `bw` al fallar (por la salida de errores o la normal).
pub(crate) fn error_text(out: &std::process::Output) -> String {
    [&out.stderr, &out.stdout]
        .iter()
        .find_map(|b| String::from_utf8_lossy(b).lines().rev().map(|l| strip_ansi(l).trim().to_string()).find(|l| !l.is_empty()))
        .unwrap_or_default()
}

/// La entrada entera de la bóveda enlazada a la conexión (con la contraseña:
/// quien la use debe borrarla). Comprueba el enlace y, en el árbol común, que
/// la entrada sea de ese equipo (por IP o por nombre).
fn fetch_item(conn: &Conn) -> Result<zeroize::Zeroizing<String>, Miss> {
    if conn.secret_source != "bitwarden" {
        return Err(Miss::new("not_linked", "Esta conexión no está enlazada a ninguna entrada de Bitwarden"));
    }
    let item_id = conn.secret_ref.trim();
    if !valid_item_id(item_id) {
        return Err(Miss::new("not_linked", "La conexión no tiene bien guardada su entrada de Bitwarden: vuelve a enlazarla"));
    }
    let team = conn.vault == TEAM_VAULT;
    let Some((key, bw)) = session(team) else {
        return Err(Miss::new(
            "locked",
            if team {
                "La bóveda de la empresa está bloqueada (o caducó el desbloqueo de 30 min)"
            } else {
                "Bitwarden está bloqueado (o caducó el desbloqueo de 30 min)"
            },
        ));
    };
    let out = bw_blocking(team, &key, &bw, &["get", "item", item_id], Duration::from_secs(30))?;
    let raw = zeroize::Zeroizing::new(String::from_utf8_lossy(&out.stdout).into_owned());
    if !out.status.success() {
        let why = error_text(&out);
        let low = why.to_lowercase();
        if low.contains("not found") {
            return Err(Miss::new("not_found", "La entrada enlazada ya no está en la bóveda (¿borrada o movida?). Sincroniza o vuelve a enlazarla"));
        }
        if low.contains("session") || low.contains("locked") {
            *lock(&slot(team).session) = None;
            return Err(Miss::new("locked", "La sesión de Bitwarden ha caducado: desbloquea otra vez"));
        }
        return Err(Miss::new("bw_error", format!("Error de bw: {}", if why.is_empty() { "terminó sin decir por qué" } else { &why })));
    }
    let start = raw.find('{').ok_or_else(|| Miss::new("bw_error", "bw no devolvió la entrada"))?;
    let json = zeroize::Zeroizing::new(raw[start..].to_string());
    // Las de la bóveda de la empresa las ha puesto Drakode desde esa misma
    // entrada: solo hay que comprobar las del archivo compartido.
    if conn.shared && !team {
        let item: serde_json::Value = serde_json::from_str(&json).map_err(|_| Miss::new("bw_error", "bw devolvió algo que no se entiende"))?;
        let ok = item_matches(&item, &conn.host)
            || (!conn.url.is_empty() && url_host(&conn.url).is_some_and(|h| item_matches(&item, &h)))
            || name_matches(&item, &conn.name);
        wipe(item);
        if !ok {
            return Err(Miss::new("mismatch", "La entrada enlazada no es de este equipo (ni la IP ni el nombre salen en ella): por seguridad no se usa"));
        }
    }
    Ok(json)
}

/// Borra de memoria la contraseña de una entrada ya leída.
pub(crate) fn wipe(mut item: serde_json::Value) {
    if let Some(l) = item.get_mut("login").and_then(|l| l.as_object_mut()) {
        if let Some(serde_json::Value::String(p)) = l.get_mut("password") {
            zeroize::Zeroize::zeroize(p);
        }
    }
}

/// Un campo del login de la entrada (`password` o `username`).
fn item_field(json: &str, field: &str) -> Option<Secret> {
    let item: serde_json::Value = serde_json::from_str(json).ok()?;
    let v = item.get("login").and_then(|l| l.get(field)).and_then(|p| p.as_str()).map(|p| Secret::new(p.to_string()));
    wipe(item);
    v.filter(|p| !p.is_empty())
}

/// 1.7: ¿el nombre de la entrada («CLIENTE\SEDE > EQUIPO - USUARIO - PROTOCOLO»)
/// es de este equipo? Se compara el EQUIPO con el nombre de la conexión, para
/// las conexiones del árbol común que no llevan la IP en la entrada.
pub fn name_matches(item: &serde_json::Value, conn_name: &str) -> bool {
    let norm = |s: &str| s.trim().to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ");
    let want = norm(conn_name);
    if want.len() < 3 {
        return false;
    }
    let name = bwparse::fix_mojibake(item.get("name").and_then(|n| n.as_str()).unwrap_or_default());
    let Some(info) = bwparse::parse_item_name(&name) else { return false };
    let dev = norm(&info.device);
    !dev.is_empty() && (dev == want || want.ends_with(&format!(" {dev}")) || want.starts_with(&format!("{dev} ")) || want.contains(&format!(" {dev} ")))
}

/// La contraseña de la entrada enlazada a la conexión, si la bóveda está
/// desbloqueada (al conectar). Bloqueante: se llama desde el proveedor de
/// contraseñas. Si no se puede, se apunta el motivo (ver `bw_why`).
pub fn password_for(conn: &Conn) -> Option<Secret> {
    let r = fetch_item(conn).and_then(|j| item_field(&j, "password").ok_or_else(|| Miss::new("not_found", "La entrada de Bitwarden no tiene contraseña")));
    match r {
        Ok(p) => {
            note_miss(&conn.id, None);
            Some(p)
        }
        Err(m) => {
            note_miss(&conn.id, Some(m));
            None
        }
    }
}

/// 1.7: por qué la última vez no se pudo sacar la contraseña de esta conexión.
#[tauri::command]
pub async fn bw_why(conn_id: String) -> CmdResult<Option<Miss>> {
    Ok(lock(&MISSES).as_ref().and_then(|m| m.get(&conn_id).cloned()))
}

// ---------- Sincronizar (1.7) ----------

#[derive(Clone, Default)]
struct SyncState {
    /// Hora local de la última sincronización buena («hh:mm»).
    last_ok: String,
    /// Falló la última (sin internet, VPN que lo corta…): se usa la copia local.
    failed: bool,
    error: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BwSync {
    pub unlocked: bool,
    pub minutes_left: u64,
    pub last_ok: String,
    /// true: la última sincronización falló y se trabaja con la copia local.
    pub offline: bool,
    pub error: String,
    /// 2.4: cambios que esperan a tener red para guardarse en la bóveda.
    pub pending: usize,
}

fn sync_view(team: bool) -> BwSync {
    let s = lock(&slot(team).sync).clone().unwrap_or_default();
    BwSync {
        unlocked: session(team).is_some(),
        minutes_left: minutes_left(team),
        last_ok: s.last_ok,
        offline: s.failed,
        error: s.error,
        pending: if team { 0 } else { crate::bwwrite::pending() },
    }
}

/// `bw sync`: trae los cambios de la bóveda. Sin internet no es un error: se
/// sigue con la copia local cifrada de bw (unlock y get funcionan sin red).
#[tauri::command]
pub async fn bw_sync(team: Option<bool>) -> CmdResult<BwSync> {
    let team = team.unwrap_or(false);
    let Some((key, bw)) = session(team) else {
        return Ok(sync_view(team));
    };
    let r = tokio::task::spawn_blocking(move || bw_blocking(team, &key, &bw, &["sync"], Duration::from_secs(25))).await;
    let (ok, err) = match r {
        Ok(Ok(out)) if out.status.success() => (true, String::new()),
        Ok(Ok(out)) => (false, Some(error_text(&out)).filter(|t| !t.is_empty()).unwrap_or_else(|| "sin respuesta del servidor".into())),
        Ok(Err(m)) => (false, m.message),
        Err(e) => (false, e.to_string()),
    };
    {
        let mut g = lock(&slot(team).sync);
        let s = g.get_or_insert_with(Default::default);
        s.failed = !ok;
        s.error = err;
        if ok {
            s.last_ok = chrono::Local::now().format("%H:%M").to_string();
        }
    }
    // 2.4: con red otra vez, se guarda lo que esperaba.
    if ok && !team && crate::bwwrite::pending() > 0 {
        let _ = tokio::task::spawn_blocking(crate::bwwrite::flush).await;
    }
    Ok(sync_view(team))
}

/// Estado rápido para la llave de la barra de título (sin llamar a bw).
#[tauri::command]
pub async fn bw_state(team: Option<bool>) -> CmdResult<BwSync> {
    let team = team.unwrap_or(false);
    Ok(sync_view(team))
}

// ---------- Copiar al portapapeles (1.7) ----------

/// Copia el usuario o la contraseña de la entrada de la conexión al
/// portapapeles. La contraseña nunca pasa por la interfaz y se borra del
/// portapapeles a los 30 s (si sigue siendo la misma).
#[tauri::command]
pub async fn bw_copy(state: tauri::State<'_, crate::sftp::Sftp>, conn_id: String, field: String, reveal: Option<bool>) -> CmdResult<String> {
    let conn = crate::sftp::find_conn_pub(&state, &conn_id).ok_or_else(|| E::msg("Conexión no encontrada"))?;
    copy_or_reveal(conn, field, reveal.unwrap_or(false)).await
}

/// 2.0: copiar (o ver) el usuario o la contraseña de una entrada que no es una
/// conexión, p. ej. la VPN de 【ACCESO】 de un cliente.
#[tauri::command]
pub async fn bw_copy_item(item_id: String, field: String, reveal: Option<bool>, vault: Option<String>) -> CmdResult<String> {
    let conn =
        Conn { id: format!("item:{item_id}"), secret_source: "bitwarden".into(), secret_ref: item_id, vault: vault.unwrap_or_default(), ..Default::default() };
    copy_or_reveal(conn, field, reveal.unwrap_or(false)).await
}

/// 2.3: la nota de una entrada, en texto normal. Se lee de la bóveda al pedirla
/// con un clic y no se guarda (puede llevar datos delicados).
#[tauri::command]
pub async fn bw_note(item_id: String, vault: Option<String>) -> CmdResult<String> {
    let conn =
        Conn { id: format!("item:{item_id}"), secret_source: "bitwarden".into(), secret_ref: item_id, vault: vault.unwrap_or_default(), ..Default::default() };
    let json = tokio::task::spawn_blocking(move || fetch_item(&conn)).await.map_err(|e| E::msg(e.to_string()))?.map_err(|m| E::code(&m.code, m.message))?;
    let item: serde_json::Value = serde_json::from_str(&json)?;
    let note = bwparse::plain_note(item.get("notes").and_then(|n| n.as_str()).unwrap_or_default());
    wipe(item);
    Ok(note)
}

/// Copia el campo al portapapeles (la contraseña se borra a los 30 s) o, con
/// `reveal`, lo devuelve para enseñarlo un momento (lo pide el técnico con un clic).
async fn copy_or_reveal(conn: Conn, field: String, reveal: bool) -> CmdResult<String> {
    let field = if field == "username" { "username" } else { "password" };
    let value = tokio::task::spawn_blocking(move || {
        let r = fetch_item(&conn).and_then(|j| {
            item_field(&j, field)
                .ok_or_else(|| Miss::new("not_found", format!("La entrada no tiene {}", if field == "password" { "contraseña" } else { "usuario" })))
        });
        if let Err(m) = &r {
            note_miss(&conn.id, Some(m.clone()));
        }
        r
    })
    .await
    .map_err(|e| E::msg(e.to_string()))?
    .map_err(|m| E::code(&m.code, m.message))?;
    if reveal {
        return Ok(value.as_str().to_string());
    }
    if field == "password" {
        crate::clip::write_secret(value.as_str())?;
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(30));
            crate::clip::clear_if(value.as_str());
        });
    } else {
        crate::clip::write_text(value.as_str())?;
    }
    Ok(String::new())
}

/// La contraseña de una conexión para escribirla en su terminal (1.7):
/// la de Bitwarden o la escrita a mano en esta sesión. Nunca va a la interfaz.
pub fn secret_for_typing(conn: &Conn) -> Result<Secret, Miss> {
    fetch_item(conn).and_then(|j| item_field(&j, "password").ok_or_else(|| Miss::new("not_found", "La entrada de Bitwarden no tiene contraseña")))
}

// ---------- Prueba de Bitwarden (Ajustes › Pruebas, 1.7) ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BwCheck {
    pub id: String,
    pub name: String,
    pub ok: bool,
    pub code: String,
    pub message: String,
}

/// Comprueba, para cada conexión enlazada a Bitwarden, que su entrada existe,
/// es de ese equipo y tiene contraseña. No devuelve ninguna contraseña.
#[tauri::command]
pub async fn bw_check(state: tauri::State<'_, crate::sftp::Sftp>, ids: Vec<String>) -> CmdResult<Vec<BwCheck>> {
    if session(false).is_none() && session(true).is_none() {
        return Err(E::code("bw_locked", "Desbloquea Bitwarden primero"));
    }
    let conns: Vec<Conn> = ids.iter().filter_map(|id| crate::sftp::find_conn_pub(&state, id)).collect();
    tokio::task::spawn_blocking(move || {
        conns
            .iter()
            .map(|c| {
                let r =
                    fetch_item(c).and_then(|j| item_field(&j, "password").map(|_| ()).ok_or_else(|| Miss::new("not_found", "La entrada no tiene contraseña")));
                let (ok, code, message) = match r {
                    Ok(()) => (true, String::new(), "Entrada encontrada y con contraseña".to_string()),
                    Err(m) => (false, m.code, m.message),
                };
                BwCheck { id: c.id.clone(), name: c.name.clone(), ok, code, message }
            })
            .collect()
    })
    .await
    .map_err(|e| E::msg(e.to_string()))
}

fn url_host(u: &str) -> Option<String> {
    let rest = u.split("://").nth(1).unwrap_or(u);
    let h = rest.split(['/', '?', '#']).next()?.rsplit('@').next()?;
    let h = if let Some(x) = h.strip_prefix('[') { x.split(']').next()? } else { h.split(':').next()? };
    (!h.is_empty()).then(|| h.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_de_bitwarden() {
        assert!(valid_item_id("0f8fad5b-d9cb-469f-a165-70867728950e"));
        assert!(!valid_item_id("--session"));
        assert!(!valid_item_id("0f8fad5b-d9cb-469f-a165-70867728950"));
        assert!(!valid_item_id("0f8fad5b d9cb-469f-a165-70867728950e"));
        assert!(!valid_item_id(""));
    }

    #[test]
    fn notas_al_volver_a_cargar() {
        let plan = |notes: &str| -> PlannedConn {
            serde_json::from_value(serde_json::json!({"itemId": "x", "itemName": "", "name": "", "group": "", "host": "", "port": 22, "user": "",
                "protocol": "ssh", "kind": "generic", "url": "", "notes": notes}))
            .unwrap()
        };
        let first = to_conn(&plan("IP vieja"), None);
        assert_eq!(to_conn(&plan("IP nueva"), Some(&first)).notes, "IP nueva");
        let mine = Conn { notes: "Mi nota".into(), ..first };
        assert_eq!(to_conn(&plan("IP nueva"), Some(&mine)).notes, "Mi nota");
    }

    #[test]
    fn solo_la_coleccion_de_clientes() {
        const A: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
        const B: &str = "1f8fad5b-d9cb-469f-a165-70867728950e";
        const C: &str = "2f8fad5b-d9cb-469f-a165-70867728950e";
        let cols = client_collections(&serde_json::json!([
            {"id": A, "name": "Clientes"}, {"id": B, "name": "CLIENTES/NORTE"}, {"id": C, "name": "EX CLIENTES"}
        ]));
        assert_eq!(cols.iter().map(|c| c.0.as_str()).collect::<Vec<_>>(), [A, B]);
        let all = serde_json::json!([
            {"id": "1", "name": "uno", "collectionIds": [A], "login": {"username": "u", "password": "x", "uris": [{"uri": "10.0.0.1"}]}},
            {"id": "2", "name": "dos", "collectionIds": [C, B], "login": null},
            {"id": "3", "name": "tres", "collectionIds": [C]},
            {"id": "4", "name": "personal"}
        ]);
        let ids = |c: &[(String, String)]| items_from(&all, c).into_iter().map(|i| i.id).collect::<Vec<_>>();
        assert_eq!(ids(&cols), ["1", "2"]);
        // Sin esa colección (cuenta personal) y con permiso: toda la bóveda.
        assert!(client_collections(&serde_json::json!([])).is_empty());
        assert_eq!(ids(&[]), ["1", "2", "3", "4"]);
        assert_eq!(json_list("aviso\n[]").unwrap(), serde_json::json!([]));
    }

    /// Qué se le pide a `bw` en cada caso: nunca la bóveda entera sin permiso.
    #[tokio::test]
    async fn sin_permiso_no_se_lee_la_boveda_entera() {
        const A: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
        const B: &str = "1f8fad5b-d9cb-469f-a165-70867728950e";
        async fn read(cols: &str, whole: bool) -> (CmdResult<VaultRead>, Vec<String>) {
            let calls = Mutex::new(Vec::new());
            let r = read_items(
                |args| {
                    lock(&calls).push(args.join(" "));
                    let out = match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
                        ["list", "collections"] if cols.is_empty() => Err(E::msg("sin red")),
                        ["list", "collections"] => Ok(cols.to_string()),
                        ["list", "items", "--collectionid", A] => {
                            Ok(format!(r#"[{{"id":"1","name":"uno","collectionIds":["{A}"]}},{{"id":"2","name":"dos","collectionIds":["{A}","{B}"]}}]"#))
                        }
                        ["list", "items", "--collectionid", B] => {
                            Ok(format!(r#"[{{"id":"2","name":"dos","collectionIds":["{A}","{B}"]}},{{"id":"3","name":"tres","collectionIds":["{B}"]}}]"#))
                        }
                        ["list", "items"] => Ok(r#"[{"id":"9","name":"banco"}]"#.to_string()),
                        _ => panic!("no se esperaba: {args:?}"),
                    };
                    async move { out.map(Secret::new) }
                },
                whole,
            )
            .await;
            (r, calls.into_inner().unwrap())
        }
        let ids = |r: CmdResult<VaultRead>| r.unwrap().items.into_iter().map(|i| i.id).collect::<Vec<_>>();
        let one = format!(r#"[{{"id":"{A}","name":"CLIENTES"}},{{"id":"2f8fad5b-d9cb-469f-a165-70867728950e","name":"RRHH"}}]"#);
        let two = format!(r#"[{{"id":"{A}","name":"CLIENTES"}},{{"id":"{B}","name":"CLIENTES/NORTE"}}]"#);
        let (only_a, only_b) = (format!("list items --collectionid {A}"), format!("list items --collectionid {B}"));
        // El permiso no amplía nada si la colección existe, ni si no se sabe.
        for whole in [false, true] {
            let (r, calls) = read(&one, whole).await;
            assert_eq!(ids(r), ["1", "2"]);
            assert_eq!(calls, ["list collections", &only_a]);
            let (r, calls) = read(&two, whole).await;
            assert_eq!(ids(r), ["1", "2", "3"]);
            assert_eq!(calls, ["list collections", &only_a, &only_b]);
            let (r, calls) = read("", whole).await;
            assert_eq!(r.unwrap_err().code, "bw_collections");
            assert_eq!(calls, ["list collections"]);
        }
        let (r, calls) = read("[]", false).await;
        assert_eq!(r.unwrap_err().code, "bw_no_collection");
        assert_eq!(calls, ["list collections"]);
        let (r, calls) = read("[]", true).await;
        assert_eq!(ids(r), ["9"]);
        assert_eq!(calls, ["list collections", "list items"]);
    }

    #[test]
    fn encaja_por_nombre_de_equipo() {
        let item = serde_json::json!({"name": "DEMO LANMEDIA\\TORRE > MX-ONE - MXONE_ADMIN - SSH"});
        assert!(name_matches(&item, "MX-ONE"));
        assert!(name_matches(&item, "mx-one"));
        assert!(name_matches(&item, "TORRE MX-ONE"));
        assert!(!name_matches(&item, "MX-ONE2"));
        assert!(!name_matches(&item, "MiCC"));
        assert!(!name_matches(&serde_json::json!({"name": "sin formato"}), "MX-ONE"));
    }

    #[test]
    fn entrada_del_mismo_equipo() {
        let item = serde_json::json!({"name": "NORTE\\TORRE > MX-ONE - admin - SSH", "login": {"uris": [{"uri": "ssh://10.1.1.10:22"}]}});
        assert!(item_matches(&item, "10.1.1.10"));
        assert!(item_matches(&item, "mx-one"));
        assert!(!item_matches(&item, "10.1.1.1"));
        assert!(!item_matches(&item, "1.1.10"));
        assert!(!item_matches(&item, "malo.com"));
        assert!(!item_matches(&item, ""));
        assert_eq!(url_host("https://user@10.129.0.50:8443/x").as_deref(), Some("10.129.0.50"));
        assert_eq!(url_host("portal.lan").as_deref(), Some("portal.lan"));
    }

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
    fn preguntas_de_bw() {
        let raw = "\x1b[2K\x1b[G? New device verification required. Enter OTP sent to login email: \x1b[67D";
        assert_eq!(ask_in(raw), Some(Ask::NewDevice));
        assert_eq!(ask_in("? Two-step login code: "), Some(Ask::TwoFactor));
        assert_eq!(ask_in("? Two-step login method: (Use arrow keys)"), Some(Ask::Method));
        assert_eq!(ask_in("KeyIdBackfillError: 404"), None);
        assert_eq!(bw_error("? New device verification required. Enter OTP: 123\nInvalid code.\n", ""), "Invalid code.");
    }

    #[test]
    fn ruta_propia_que_no_existe() {
        // Ya no deja sin CLI: busca en los sitios de siempre (aquí no hay ninguna).
        let _ = find_bw(r"C:\no\existe\bw.exe");
        std::env::set_var("DRAKODE_PRUEBA_X", "C:\\X");
        assert_eq!(expand_env(r"%DRAKODE_PRUEBA_X%\npm;%NO_EXISTE_Y%"), r"C:\X\npm;%NO_EXISTE_Y%");
    }

    /// 2.5: ids fijos (iguales en el PC y en la máquina) y siempre de solo lectura.
    #[test]
    fn arbol_de_la_empresa() {
        let p = |id: &str| -> PlannedConn {
            serde_json::from_value(
                serde_json::json!({"itemId": id, "itemName": "", "name": "MX-ONE", "group": "HOSPITAL NORTE", "host": "10.0.0.1", "port": 22,
                "user": "admin", "protocol": "ssh", "kind": "mxone", "url": "", "notes": ""}),
            )
            .unwrap()
        };
        let plan = ImportPlan { conns: vec![p("a"), p("b"), p("a")], ..Default::default() };
        let l = team_conns(&plan);
        assert_eq!(l.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["equipo-bw-a", "equipo-bw-b", "equipo-bw-a-2"]);
        assert_eq!(serde_json::to_value(&l).unwrap(), serde_json::to_value(team_conns(&plan)).unwrap());
        assert!(l.iter().all(|c| c.shared && c.vault == TEAM_VAULT && c.secret_source == "bitwarden"));
        // Un archivo común no puede hacerse pasar por la bóveda.
        let doc = serde_json::to_string(&l).unwrap();
        assert!(crate::sftp::parse_team(&doc).unwrap().iter().all(|c| c.vault.is_empty()));
    }

    /// Cada bóveda pide la suya: con las dos cerradas, el motivo dice cuál.
    #[test]
    fn motivo_de_cada_boveda() {
        let id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let c = |vault: &str| Conn { secret_source: "bitwarden".into(), secret_ref: id.into(), vault: vault.into(), ..Default::default() };
        assert!(fetch_item(&c(TEAM_VAULT)).unwrap_err().message.contains("empresa"));
        assert!(!fetch_item(&c("")).unwrap_err().message.contains("empresa"));
        assert_ne!(data_dir(true), data_dir(false));
    }

    /// 2.3: lo corregido a mano se respeta al volver a cargar el árbol, hasta
    /// que la bóveda cambie ese dato.
    #[test]
    fn respeta_lo_corregido_a_mano() {
        let plan = |host: &str| PlannedConn {
            item_id: "e1".into(),
            item_name: "x".into(),
            name: "MX-ONE".into(),
            group: "CLI".into(),
            host: host.into(),
            port: 22,
            user: "admin".into(),
            protocol: "ssh".into(),
            kind: "mxone".into(),
            url: String::new(),
            notes: String::new(),
            inner: vec![],
        };
        let first = to_conn(&plan("10.0.0.1"), None);
        let mut fixed = first.clone();
        fixed.host = "10.0.0.9".into();
        fixed.track_edits(&first);
        assert_eq!(fixed.edited.get("host").map(String::as_str), Some("10.0.0.1"));
        // La bóveda sigue igual: manda lo corregido, y lo demás se actualiza.
        let again = to_conn(&plan("10.0.0.1"), Some(&fixed));
        assert_eq!((again.host.as_str(), again.user.as_str()), ("10.0.0.9", "admin"));
        // La bóveda cambia: manda la bóveda y se olvida la corrección.
        let newer = to_conn(&plan("10.0.0.50"), Some(&again));
        assert_eq!(newer.host, "10.0.0.50");
        assert!(newer.edited.is_empty());
        // Volver al valor de la bóveda también la olvida.
        let mut back = fixed.clone();
        back.host = "10.0.0.1".into();
        back.track_edits(&fixed);
        assert!(back.edited.is_empty());
    }
}
