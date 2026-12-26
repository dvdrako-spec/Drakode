//! Terminales como pestañas:
//! - SSH: un canal con PTY sobre la misma sesión SSH que usa SFTP. Con
//!   `command` se ejecuta ese comando en vez de la consola (p. ej. `tail -F`
//!   para ver un log en directo sin descargarlo).
//! - Local: PowerShell de este equipo (ConPTY en Windows, vía portable-pty).
//!
//! La salida llega a la interfaz como eventos «term» (bytes en base64) y la
//! entrada se escribe con term_write. Si se pide, cada sesión se apunta en un
//! registro con la hora en cada línea (ver `SessionLog`).

use crate::error::{lock, CmdResult, E};
use crate::sftp::Sftp;
use base64::Engine;
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio::sync::watch;

#[derive(Default)]
pub struct Terms {
    next: AtomicU64,
    map: tokio::sync::Mutex<HashMap<u64, UnboundedSender<Cmd>>>,
    /// Salida en pausa mientras la terminal cambia de ventana (ver `term_hold`).
    held: std::sync::Mutex<HashMap<u64, watch::Sender<bool>>>,
}

enum Cmd {
    Data(Vec<u8>),
    Resize(u32, u32),
    /// El programa local terminó: hay que soltar la consola.
    Exited,
    Close,
}

#[derive(Serialize, Clone)]
struct TermEvent {
    id: u64,
    /// "data" | "closed"
    kind: &'static str,
    data: String,
    code: Option<u32>,
    /// Al cerrarse: true si se cortó la conexión (no fue «exit»).
    dropped: bool,
}

// ---------- salida agrupada ----------
//
// Con mucha salida (un «cat» largo, un log que corre) mandar un evento por
// cada trozo satura la interfaz. Se agrupa: el primer trozo tras un rato en
// silencio sale enseguida (el eco al escribir no se retrasa); si llegan más
// seguidos, se juntan y se mandan como mucho cada BATCH_WAIT o al llegar a
// BATCH_MAX bytes.

const BATCH_WAIT: std::time::Duration = std::time::Duration::from_millis(16);
const BATCH_MAX: usize = 16 * 1024;

/// Lo que sale de una terminal hacia la interfaz, en orden.
pub enum Out {
    Data(Vec<u8>),
    Closed { code: Option<u32>, dropped: bool },
}

/// Espera mientras la salida está en pausa. Si ya nadie puede pausarla, sigue.
async fn while_held(held: &mut watch::Receiver<bool>) {
    let _ = held.wait_for(|h| !*h).await;
}

fn spawn_batcher(id: u64, mut held: watch::Receiver<bool>, sink: impl Fn(TermEvent) + Send + Sync + 'static) -> UnboundedSender<Out> {
    let (tx, mut rx) = unbounded_channel::<Out>();
    tauri::async_runtime::spawn(async move {
        use tokio::time::{timeout_at, Instant};
        let b64 = base64::engine::general_purpose::STANDARD;
        let data = |buf: &mut Vec<u8>| {
            if !buf.is_empty() {
                sink(TermEvent { id, kind: "data", data: b64.encode(&buf[..]), code: None, dropped: false });
                buf.clear();
            }
        };
        let mut buf: Vec<u8> = Vec::with_capacity(BATCH_MAX);
        let mut last = Instant::now() - BATCH_WAIT;
        let mut closed: Option<(Option<u32>, bool)> = None;
        'outer: while let Some(first) = rx.recv().await {
            match first {
                Out::Data(d) => buf.extend_from_slice(&d),
                Out::Closed { code, dropped } => {
                    closed = Some((code, dropped));
                    break;
                }
            }
            // Se junta lo que llegue hasta que pase BATCH_WAIT desde el último envío.
            let deadline = last + BATCH_WAIT;
            while buf.len() < BATCH_MAX {
                let next = match rx.try_recv() {
                    Ok(m) => Some(m),
                    Err(_) if Instant::now() >= deadline => break,
                    Err(_) => match timeout_at(deadline, rx.recv()).await {
                        Ok(m) => m,
                        Err(_) => break,
                    },
                };
                match next {
                    Some(Out::Data(d)) => buf.extend_from_slice(&d),
                    Some(Out::Closed { code, dropped }) => {
                        closed = Some((code, dropped));
                        break 'outer;
                    }
                    None => break 'outer,
                }
            }
            while_held(&mut held).await;
            data(&mut buf);
            last = Instant::now();
        }
        while_held(&mut held).await;
        data(&mut buf);
        let (code, dropped) = closed.unwrap_or((None, false));
        sink(TermEvent { id, kind: "closed", data: String::new(), code, dropped });
    });
    tx
}

fn app_sink(app: AppHandle) -> impl Fn(TermEvent) + Send + Sync + 'static {
    move |ev| {
        let _ = app.emit("term", ev);
    }
}

/// Registro automático de la sesión: <carpeta>\<cliente>\<equipo>\<fecha>.log
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LogSpec {
    pub dir: String,
    pub client: String,
    pub host: String,
}

pub fn safe(name: &str) -> String {
    let s: String = name.chars().map(|c| if c.is_control() || "\\/:*?\"<>|".contains(c) { '_' } else { c }).collect();
    let s = s.trim().trim_matches('.').to_string();
    if s.is_empty() {
        "sin-nombre".into()
    } else {
        s
    }
}

pub fn log_path(spec: &LogSpec) -> PathBuf {
    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    let client = if spec.client.trim().is_empty() { "Sin cliente".to_string() } else { spec.client.replace('/', " - ") };
    PathBuf::from(&spec.dir).join(safe(&client)).join(safe(&spec.host)).join(format!("{date}.log"))
}

/// Quita los códigos de color/cursor y escribe línea a línea con la hora.
///
/// Lo que llega detrás de una petición de contraseña («Password:»,
/// «[sudo] password for…:», «Enter passphrase…:», «Contraseña:») no se
/// guarda: si el equipo hace eco de lo tecleado, en el registro queda
/// «Password: [oculto]».
pub struct SessionLog {
    out: std::io::BufWriter<std::fs::File>,
    line: Vec<u8>,
    state: u8, // 0 normal, 1 ESC, 2 CSI, 3 OSC, 4 OSC+ESC, 5 ESC con intermedio
    /// Desde qué posición de la línea se oculta (tras una petición de contraseña).
    mask_from: Option<usize>,
    pub path: PathBuf,
}

/// ¿Termina la línea en una petición de contraseña? Se mira solo el final.
pub fn asks_for_secret(line: &[u8]) -> bool {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\b(password|passwd|contraseña|passphrase|frase de paso|clave|secret|pin)\b[^:]{0,50}:\s*$").expect("regex")
    });
    let tail = &line[line.len().saturating_sub(120)..];
    RE.is_match(&String::from_utf8_lossy(tail))
}

const MAX_LOG_LINE: usize = 64 * 1024;

impl SessionLog {
    pub fn open(spec: &LogSpec, title: &str) -> std::io::Result<Self> {
        let path = log_path(spec);
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p)?;
        }
        let f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
        let mut me = SessionLog { out: std::io::BufWriter::new(f), line: Vec::new(), state: 0, mask_from: None, path };
        let now = chrono::Local::now().format("%H:%M:%S");
        writeln!(me.out, "[{now}] ===== Sesión abierta: {title} =====")?;
        me.out.flush()?;
        Ok(me)
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            // Un título de ventana (OSC) sin cerrar se tragaba el resto de la sesión.
            if b == b'\n' && self.state != 0 {
                self.state = 0;
            }
            // Una línea sin fin (un binario por pantalla) no crece sin límite.
            if self.line.len() >= MAX_LOG_LINE {
                self.flush_line();
            }
            match self.state {
                1 => {
                    self.state = match b {
                        b'[' => 2,
                        b']' => 3,
                        0x20..=0x2f => 5,
                        _ => 0,
                    };
                }
                2 => {
                    if (0x40..=0x7e).contains(&b) {
                        self.state = 0;
                    }
                }
                3 => {
                    if b == 0x07 {
                        self.state = 0;
                    } else if b == 0x1b {
                        self.state = 4;
                    }
                }
                4 => self.state = if b == b'\\' { 0 } else { 3 },
                5 => {
                    if !(0x20..=0x2f).contains(&b) {
                        self.state = 0;
                    }
                }
                _ => match b {
                    0x1b => self.state = 1,
                    b'\n' => self.flush_line(),
                    b'\r' | 0x07 => {}
                    0x08 => {
                        // Retroceso: quita el último carácter (UTF-8 completo).
                        while let Some(c) = self.line.pop() {
                            if c & 0xC0 != 0x80 {
                                break;
                            }
                        }
                        if self.mask_from.is_some_and(|m| self.line.len() < m) {
                            self.mask_from = Some(self.line.len());
                        }
                    }
                    b'\t' => self.line.push(b),
                    0..=0x1f => {}
                    _ => self.line.push(b),
                },
            }
        }
        // Una petición de contraseña de verdad deja el trozo recibido justo ahí,
        // esperando a que se teclee (así «passwd: password updated» no cuenta).
        if self.mask_from.is_none() && self.state == 0 && !self.line.is_empty() && asks_for_secret(&self.line) {
            self.mask_from = Some(self.line.len());
        }
    }

    fn flush_line(&mut self) {
        let now = chrono::Local::now().format("%H:%M:%S");
        if let Some(m) = self.mask_from.take() {
            let m = m.min(self.line.len());
            if self.line[m..].iter().any(|c| !c.is_ascii_whitespace()) {
                self.line.truncate(m);
                if !self.line.ends_with(b" ") {
                    self.line.push(b' ');
                }
                self.line.extend_from_slice(b"[oculto]");
            }
        }
        let text = String::from_utf8_lossy(&self.line).into_owned();
        let _ = writeln!(self.out, "[{now}] {}", text.trim_end());
        let _ = self.out.flush();
        self.line.clear();
    }

    pub fn close(&mut self) {
        if !self.line.is_empty() {
            self.flush_line();
        }
        let now = chrono::Local::now().format("%H:%M:%S");
        let _ = writeln!(self.out, "[{now}] ===== Sesión cerrada =====");
        let _ = self.out.flush();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub id: u64,
    /// Ruta del registro de la sesión (vacía si no se registra).
    pub log: String,
}

fn open_log(log: &Option<LogSpec>, title: &str) -> Option<SessionLog> {
    log.as_ref().and_then(|l| SessionLog::open(l, title).ok())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn term_open(
    app: AppHandle,
    sftp: State<'_, Sftp>,
    terms: State<'_, Terms>,
    conn_id: String,
    cols: u32,
    rows: u32,
    command: Option<String>,
    log: Option<LogSpec>,
) -> CmdResult<Opened> {
    let live = sftp.get(&conn_id).await?;
    let ch = live.handle.channel_open_session().await.map_err(|e| E::msg(format!("No se pudo abrir la terminal: {e}")))?;
    if live.conn.agent_forward {
        // Si el servidor no lo admite, la terminal sigue sin agente.
        let _ = ch.agent_forward(false).await;
    }
    ch.request_pty(true, "xterm-256color", cols.max(20), rows.max(5), 0, 0, &[])
        .await
        .map_err(|e| E::msg(format!("El servidor no aceptó la terminal: {e}")))?;
    match &command {
        Some(c) if !c.trim().is_empty() => ch.exec(true, c.as_bytes()).await.map_err(|e| E::msg(format!("El servidor no aceptó el comando: {e}")))?,
        _ => ch.request_shell(true).await.map_err(|e| E::msg(format!("El servidor no abrió la consola: {e}")))?,
    }
    let id = terms.next.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, mut rx) = unbounded_channel::<Cmd>();
    terms.map.lock().await.insert(id, tx);
    let title = format!("{} ({}@{}:{})", live.conn.name, live.conn.user, live.conn.host, live.conn.port);
    let mut slog = if command.is_some() { None } else { open_log(&log, &title) };
    let log_file = slog.as_ref().map(|l| l.path.to_string_lossy().to_string()).unwrap_or_default();
    let (hold, held) = watch::channel(false);
    lock(&terms.held).insert(id, hold);
    let out = spawn_batcher(id, held, app_sink(app));
    let mut ch = ch;
    let handle_closed = live.clone();
    tokio::spawn(async move {
        let mut code = None;
        let mut by_user = false;
        loop {
            tokio::select! {
                msg = ch.wait() => match msg {
                    Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                        if let Some(l) = slog.as_mut() {
                            l.feed(&data);
                        }
                        let _ = out.send(Out::Data(data.to_vec()));
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
                    Some(ChannelMsg::Close) | None => break,
                    Some(_) => {}
                },
                cmd = rx.recv() => match cmd {
                    Some(Cmd::Data(d)) => {
                        if ch.data(&d[..]).await.is_err() {
                            break;
                        }
                    }
                    Some(Cmd::Resize(c, r)) => {
                        let _ = ch.window_change(c, r, 0, 0).await;
                    }
                    Some(Cmd::Exited) => {}
                    Some(Cmd::Close) | None => {
                        by_user = true;
                        let _ = ch.eof().await;
                        let _ = ch.close().await;
                        break;
                    }
                },
            }
        }
        if let Some(l) = slog.as_mut() {
            l.close();
        }
        // Se cortó si no hubo código de salida y la sesión SSH ya no está viva.
        // El canal puede cerrarse un instante antes que la sesión: se espera un poco.
        if !by_user && code.is_none() {
            for _ in 0..20 {
                if handle_closed.handle.is_closed() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
        let dropped = !by_user && code.is_none() && handle_closed.handle.is_closed();
        let _ = out.send(Out::Closed { code, dropped });
    });
    Ok(Opened { id, log: log_file })
}

/// Terminal local (PowerShell en Windows; la consola del sistema en otros).
#[tauri::command]
pub async fn term_open_local(
    app: AppHandle,
    terms: State<'_, Terms>,
    cols: u32,
    rows: u32,
    cwd: Option<String>,
    log: Option<LogSpec>,
    admin: Option<bool>,
) -> CmdResult<Opened> {
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    let pty = native_pty_system();
    let size = PtySize { rows: rows.max(5) as u16, cols: cols.max(20) as u16, pixel_width: 0, pixel_height: 0 };
    let pair = pty.openpty(size).map_err(|e| E::msg(format!("No se pudo crear la consola: {e}")))?;
    let mut cmd = if cfg!(windows) {
        // 2.5: como administrador, con el sudo de Windows 11 (él pide la confirmación).
        let mut c = if admin == Some(true) {
            let mut c = CommandBuilder::new("sudo.exe");
            c.arg("powershell.exe");
            c
        } else {
            CommandBuilder::new("powershell.exe")
        };
        c.arg("-NoLogo");
        c
    } else {
        CommandBuilder::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()))
    };
    let dir = cwd.filter(|d| std::path::Path::new(d).is_dir()).or_else(|| dirs::home_dir().map(|h| h.to_string_lossy().to_string()));
    if let Some(d) = dir {
        cmd.cwd(d);
    }
    cmd.env("TERM", "xterm-256color");
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| E::msg(format!("No se pudo abrir PowerShell: {e}")))?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| E::msg(e.to_string()))?;
    let mut writer = pair.master.take_writer().map_err(|e| E::msg(e.to_string()))?;
    let master = pair.master;
    let id = terms.next.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, mut rx) = unbounded_channel::<Cmd>();
    let gone = tx.clone();
    terms.map.lock().await.insert(id, tx);
    let slog = std::sync::Arc::new(std::sync::Mutex::new(open_log(
        &log,
        if admin == Some(true) { "PowerShell como administrador (este equipo)" } else { "PowerShell (este equipo)" },
    )));
    let log_file = lock(&slog).as_ref().map(|l| l.path.to_string_lossy().to_string()).unwrap_or_default();
    let mut killer = child.clone_killer();
    // Espera al programa aparte: en Windows la consola no avisa de que acabó
    // hasta que se suelta, y al escribir «exit» la pestaña se quedaba colgada.
    let (code_tx, code_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = code_tx.send(child.wait().ok().map(|s| s.exit_code()));
        let _ = gone.send(Cmd::Exited);
    });

    // Lectura (hilo propio: la API es bloqueante).
    let (hold, held) = watch::channel(false);
    lock(&terms.held).insert(id, hold);
    let out = spawn_batcher(id, held, app_sink(app));
    let slog2 = slog.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match std::io::Read::read(&mut reader, &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Some(l) = lock(&slog2).as_mut() {
                        l.feed(&buf[..n]);
                    }
                    let _ = out.send(Out::Data(buf[..n].to_vec()));
                }
            }
        }
        let code = code_rx.recv_timeout(std::time::Duration::from_secs(3)).ok().flatten();
        if let Some(l) = lock(&slog2).as_mut() {
            l.close();
        }
        let _ = out.send(Out::Closed { code, dropped: false });
    });
    // Escritura y tamaño.
    std::thread::spawn(move || {
        while let Some(cmd) = rx.blocking_recv() {
            match cmd {
                Cmd::Data(d) => {
                    if writer.write_all(&d).is_err() {
                        break;
                    }
                    let _ = writer.flush();
                }
                Cmd::Resize(c, r) => {
                    let _ = master.resize(PtySize { rows: r as u16, cols: c as u16, pixel_width: 0, pixel_height: 0 });
                }
                Cmd::Exited => break,
                Cmd::Close => {
                    let _ = killer.kill();
                    break;
                }
            }
        }
    });
    Ok(Opened { id, log: log_file })
}

async fn send(terms: &Terms, id: u64, cmd: Cmd) -> CmdResult<()> {
    let map = terms.map.lock().await;
    let tx = map.get(&id).ok_or_else(|| E::code("not_connected", "La terminal está cerrada"))?;
    tx.send(cmd).map_err(|_| E::code("not_connected", "La terminal está cerrada"))
}

#[tauri::command]
pub async fn term_write(terms: State<'_, Terms>, id: u64, data: String) -> CmdResult<()> {
    send(&terms, id, Cmd::Data(data.into_bytes())).await
}

/// 1.7: escribe en la terminal la contraseña de la conexión (la de Bitwarden
/// o la que se escribió a mano al conectar), para «su», «sudo» o el login de
/// la MX-ONE, sin que pase por la interfaz ni se vea. Con `enter`, pulsa Intro.
#[tauri::command]
pub async fn term_type_secret(terms: State<'_, Terms>, sftp: State<'_, Sftp>, id: u64, conn_id: String, enter: bool) -> CmdResult<()> {
    let conn = crate::sftp::find_conn_pub(&sftp, &conn_id).ok_or_else(|| E::msg("Conexión no encontrada"))?;
    let remembered = lock(&sftp.secrets).get(&conn_id).cloned();
    let secret = match remembered {
        Some(s) => s,
        None => tokio::task::spawn_blocking(move || crate::bitwarden::secret_for_typing(&conn))
            .await
            .map_err(|e| E::msg(e.to_string()))?
            .map_err(|m| E::code(&m.code, m.message))?,
    };
    let mut bytes = zeroize::Zeroizing::new(secret.as_bytes().to_vec());
    if enter {
        bytes.push(b'\r');
    }
    send(&terms, id, Cmd::Data(bytes.to_vec())).await
}

#[tauri::command]
pub async fn term_resize(terms: State<'_, Terms>, id: u64, cols: u32, rows: u32) -> CmdResult<()> {
    send(&terms, id, Cmd::Resize(cols.max(20), rows.max(5))).await
}

/// Pausa o reanuda lo que sale de una terminal. Al pasarla a otra ventana, lo
/// que llega entre que una la suelta y la otra la recoge espera aquí, en orden.
#[tauri::command]
pub async fn term_hold(terms: State<'_, Terms>, id: u64, on: bool) -> CmdResult<()> {
    let held = lock(&terms.held);
    let tx = held.get(&id).ok_or_else(|| E::code("not_connected", "La terminal está cerrada"))?;
    tx.send_replace(on);
    Ok(())
}

#[tauri::command]
pub async fn term_close(terms: State<'_, Terms>, id: u64) -> CmdResult<()> {
    lock(&terms.held).remove(&id);
    if let Some(tx) = terms.map.lock().await.remove(&id) {
        let _ = tx.send(Cmd::Close);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn output_is_batched_in_order() {
        let got = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
        let g = got.clone();
        let (_hold, held) = watch::channel(false);
        let tx = spawn_batcher(7, held, move |ev| lock(&g).push((ev.kind.to_string(), ev.data)));
        let b64 = base64::engine::general_purpose::STANDARD;
        // Eco al escribir: sale enseguida, sin esperar.
        tx.send(Out::Data(b"a".to_vec())).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        assert_eq!(lock(&got).len(), 1);
        // Una ráfaga de 1000 trozos se junta en pocos eventos.
        for _ in 0..1000 {
            tx.send(Out::Data(b"0123456789".to_vec())).unwrap();
        }
        tx.send(Out::Closed { code: Some(0), dropped: false }).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let v = lock(&got).clone();
        assert_eq!(v.last().unwrap().0, "closed");
        let datas: Vec<&(String, String)> = v.iter().filter(|e| e.0 == "data").collect();
        assert!(datas.len() <= 5, "{} eventos", datas.len());
        let all: Vec<u8> = datas.iter().flat_map(|e| b64.decode(&e.1).unwrap()).collect();
        assert_eq!(all.len(), 1 + 10_000);
        assert_eq!(all[0], b'a');
    }

    #[tokio::test]
    async fn held_output_waits_and_keeps_its_order() {
        let got = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
        let g = got.clone();
        let (hold, held) = watch::channel(false);
        let tx = spawn_batcher(7, held, move |ev| lock(&g).push((ev.kind.to_string(), ev.data)));
        let b64 = base64::engine::general_purpose::STANDARD;
        hold.send_replace(true);
        for i in 0..50 {
            tx.send(Out::Data(format!("{i},").into_bytes())).unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
        tx.send(Out::Closed { code: Some(0), dropped: false }).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        assert!(lock(&got).is_empty(), "en pausa no sale nada");
        hold.send_replace(false);
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let v = lock(&got).clone();
        let all: Vec<u8> = v.iter().filter(|e| e.0 == "data").flat_map(|e| b64.decode(&e.1).unwrap()).collect();
        assert_eq!(String::from_utf8(all).unwrap(), (0..50).map(|i| format!("{i},")).collect::<String>());
        assert_eq!(v.last().unwrap().0, "closed");
    }

    #[test]
    fn session_log_strips_colors_and_stamps() {
        let dir = tempfile::tempdir().unwrap();
        let spec = LogSpec { dir: dir.path().to_string_lossy().to_string(), client: "CLIENTE EJEMPLO/MX-ONE".into(), host: "mx1: 10.0.0.1".into() };
        let mut l = SessionLog::open(&spec, "prueba").unwrap();
        l.feed(b"\x1b[1;32muser@mx1\x1b[0m:~$ ls\r\n");
        l.feed(b"\x1b]0;titulo\x07abc\x08d\r\n");
        l.feed("ñandú".as_bytes());
        l.close();
        let p = l.path.clone();
        assert!(p.to_string_lossy().contains("CLIENTE EJEMPLO - MX-ONE"));
        assert!(p.to_string_lossy().contains("mx1_ 10.0.0.1"));
        let text = std::fs::read_to_string(p).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert!(lines[1].ends_with("] user@mx1:~$ ls"), "{}", lines[1]);
        assert!(lines[2].ends_with("] abd"), "{}", lines[2]);
        assert!(lines[3].ends_with("] ñandú"));
        assert!(lines[1].starts_with('['));
    }

    #[test]
    fn session_log_survives_odd_output() {
        let dir = tempfile::tempdir().unwrap();
        let spec = LogSpec { dir: dir.path().to_string_lossy().to_string(), client: "c".into(), host: "h".into() };
        let mut l = SessionLog::open(&spec, "prueba").unwrap();
        l.feed(b"\x1b]0;titulo sin cerrar\nsigue aqui\n");
        l.feed(&vec![b'x'; MAX_LOG_LINE * 2]);
        assert!(l.line.len() <= MAX_LOG_LINE);
        l.close();
        assert!(std::fs::read_to_string(&l.path).unwrap().contains("] sigue aqui"));
    }

    #[test]
    fn session_log_hides_passwords() {
        let dir = tempfile::tempdir().unwrap();
        let spec = LogSpec { dir: dir.path().to_string_lossy().to_string(), client: "c".into(), host: "h".into() };
        let mut l = SessionLog::open(&spec, "prueba").unwrap();
        // Equipo que hace eco de la contraseña (algunas consolas viejas).
        l.feed(b"login: admin\r\nPassword: ");
        l.feed(b"Secreto123\r\n");
        l.feed(b"[sudo] password for dany: ");
        l.feed(b"otra\x08\x08ro\r\n");
        l.feed("Contraseña: ".as_bytes());
        l.feed(b"\r\n");
        l.feed(b"Enter passphrase for key '/home/u/.ssh/id': ");
        l.feed(b"clave\r\n");
        // Esto no es una petición: se guarda tal cual.
        l.feed(b"passwd: password updated successfully\r\n");
        l.feed(b"$ echo hola: mundo\r\n");
        l.close();
        let text = std::fs::read_to_string(&l.path).unwrap();
        assert!(!text.contains("Secreto123"), "{text}");
        assert!(!text.contains("otro") && !text.contains("otra"), "{text}");
        assert!(!text.contains(": clave"), "{text}");
        assert!(text.contains("] login: admin"), "{text}");
        assert!(text.contains("] Password: [oculto]"), "{text}");
        assert!(text.contains("] [sudo] password for dany: [oculto]"), "{text}");
        assert!(text.contains("] Contraseña:\n") || text.contains("] Contraseña:\r\n"), "{text}");
        assert!(text.contains("passwd: password updated successfully"), "{text}");
        assert!(text.contains("$ echo hola: mundo"), "{text}");
    }

    #[test]
    fn secret_prompts() {
        for p in ["Password:", "password: ", "[sudo] password for dany:", "Contraseña:", "Enter passphrase for key 'x':", "PIN:"] {
            assert!(asks_for_secret(p.as_bytes()), "{p}");
        }
        for p in ["login:", "Last login: Mon", "$ ls", "passwd: password updated successfully", "Pinging host:"] {
            assert!(!asks_for_secret(p.as_bytes()), "{p}");
        }
    }
}
