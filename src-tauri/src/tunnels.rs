//! Túneles SSH por conexión: se abren al conectar y se cierran al desconectar.
//!
//! - Local (-L): escucha en 127.0.0.1:puerto de este equipo y lo lleva a
//!   destino:puerto visto desde el servidor.
//! - Remoto (-R): escucha en el servidor y lo trae a destino:puerto de este equipo.
//! - SOCKS (-D): proxy SOCKS5/SOCKS4a en 127.0.0.1:puerto; cada conexión sale
//!   por el servidor.
//!
//! Los túneles locales buscan la sesión SSH viva en cada conexión entrante, así
//! que siguen funcionando si la sesión se reconecta. 2.4: si la sesión se cae,
//! la reabren ellos (`keep_alive`), y el estado dice si el destino contesta, no
//! solo si el puerto de aquí está abierto.

use crate::error::{lock, CmdResult, E};
use crate::sftp::{Live, Sftp};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Tunnel {
    /// "local" | "remote" | "socks"
    #[ts(type = "\"local\" | \"remote\" | \"socks\"")]
    pub kind: String,
    /// Puerto que se abre (en este equipo, o en el servidor si es remoto).
    pub bind_port: u16,
    /// Destino (no se usa en SOCKS).
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    /// Nombre opcional («Web de la centralita»).
    #[serde(default)]
    pub label: String,
}

impl Tunnel {
    pub fn describe(&self) -> String {
        let name = if self.label.trim().is_empty() { String::new() } else { format!("{} · ", self.label.trim()) };
        match self.kind.as_str() {
            "remote" => format!("{name}Remoto: servidor:{} → {}:{}", self.bind_port, self.host, self.port),
            "socks" => format!("{name}SOCKS en 127.0.0.1:{}", self.bind_port),
            _ => format!("{name}Local: 127.0.0.1:{} → {}:{}", self.bind_port, self.host, self.port),
        }
    }
}

#[derive(Serialize, Clone, ts_rs::TS)]
#[ts(export)]
pub struct TunnelState {
    /// 2.1: identifica el túnel para encenderlo o apagarlo desde el panel.
    #[serde(default)]
    pub key: String,
    pub label: String,
    pub ok: bool,
    pub error: String,
    pub port: u16,
    /// 2.4: "wait" (aún sin comprobar) | "ok" (el destino contesta) | "dest" (no se
    /// llega al destino) | "route" (el equipo por el que pasa no está) | "port" (no se
    /// pudo abrir el puerto).
    #[ts(type = "\"wait\" | \"ok\" | \"dest\" | \"route\" | \"port\"")]
    pub health: String,
    /// Conexiones que lo están usando ahora.
    pub active: u32,
    /// Segundos que lleva abierto.
    pub secs: u32,
    /// Lo que tardó el destino en contestar la última vez (ms).
    pub ms: u32,
    /// Su puerto estaba ocupado y se ha abierto en otro.
    pub moved: bool,
    /// Lo último que ha pasado, de más antiguo a más nuevo.
    pub log: Vec<TunnelLog>,
}

#[derive(Serialize, Clone, ts_rs::TS)]
#[ts(export)]
pub struct TunnelLog {
    /// «hh:mm:ss»
    pub at: String,
    pub text: String,
    pub bad: bool,
}

/// Lo que se sabe de un túnel abierto; lo comparten el que escucha y el panel.
struct Stats {
    since: Instant,
    active: AtomicUsize,
    /// Cuándo se usó por última vez (segundos desde `since`).
    used: AtomicU64,
    seen: Mutex<Seen>,
}

#[derive(Default)]
struct Seen {
    health: String,
    error: String,
    ms: u32,
    log: Vec<TunnelLog>,
}

impl Stats {
    fn new() -> Arc<Self> {
        Arc::new(Stats {
            since: Instant::now(),
            active: AtomicUsize::new(0),
            used: AtomicU64::new(0),
            seen: Mutex::new(Seen { health: "wait".into(), ..Default::default() }),
        })
    }
    fn note(&self, text: impl Into<String>, bad: bool) {
        let mut s = lock(&self.seen);
        let text = text.into();
        // Un navegador abre muchas conexiones a la vez: la misma línea no se repite.
        if s.log.last().is_some_and(|l| l.text == text) {
            return;
        }
        s.log.push(TunnelLog { at: chrono::Local::now().format("%H:%M:%S").to_string(), text, bad });
        let n = s.log.len();
        if n > 60 {
            s.log.drain(..n - 60);
        }
    }
    /// Apunta cómo está el destino. Devuelve si ha cambiado.
    fn health(&self, health: &str, error: &str, ms: u32) -> bool {
        let mut s = lock(&self.seen);
        let changed = s.health != health || s.error != error;
        s.health = health.into();
        s.error = error.into();
        s.ms = ms;
        changed
    }
    fn touch(&self) {
        self.used.store(self.since.elapsed().as_secs(), Ordering::Relaxed);
    }
}

/// Cuenta una conexión mientras dura, aunque la tarea se corte a medias.
struct InUse(Arc<Stats>);
impl InUse {
    fn new(s: &Arc<Stats>) -> Self {
        s.active.fetch_add(1, Ordering::Relaxed);
        s.touch();
        InUse(s.clone())
    }
}
impl Drop for InUse {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::Relaxed);
        self.0.touch();
    }
}

struct Running {
    stats: Arc<Stats>,
    key: String,
    /// El túnel, para volver a pedirlo al reconectar (None: los que se abren solos).
    tunnel: Option<Tunnel>,
    task: Option<tokio::task::JoinHandle<()>>,
    state: TunnelState,
}

impl Running {
    fn view(&self) -> TunnelState {
        let mut st = self.state.clone();
        let s = lock(&self.stats.seen);
        if st.ok {
            st.health = s.health.clone();
            st.error = s.error.clone();
        }
        st.ms = s.ms;
        st.log = s.log.clone();
        st.active = self.stats.active.load(Ordering::Relaxed) as u32;
        st.secs = self.stats.since.elapsed().as_secs() as u32;
        st
    }
}

#[derive(Default)]
pub struct Tunnels {
    map: Mutex<HashMap<String, Vec<Running>>>,
    /// Los apagados a mano: al reconectar solo no se vuelven a encender.
    off: Mutex<HashSet<(String, String)>>,
    /// Vigilantes en marcha, uno por conexión con túneles.
    watched: Mutex<HashSet<String>>,
}

fn key_of(t: &Tunnel) -> String {
    format!("{}|{}|{}|{}", t.kind, t.bind_port, t.host, t.port)
}

pub fn states(app: &AppHandle, conn_id: &str) -> Vec<TunnelState> {
    let t = app.state::<Tunnels>();
    let map = lock(&t.map);
    map.get(conn_id).map(|v| v.iter().map(Running::view).collect()).unwrap_or_default()
}

/// Avisa a la interfaz de que algo ha cambiado en los túneles de una conexión.
fn changed(app: &AppHandle, conn_id: &str) {
    let _ = app.emit("tunnel", conn_id.to_string());
}

/// Abre los túneles de la conexión (los locales que ya estaban abiertos se reutilizan).
pub async fn start_for(app: &AppHandle, live: &Arc<Live>) -> Vec<TunnelState> {
    let conn_id = live.conn.id.clone();
    let mut wanted = live.conn.tunnels.clone();
    {
        // Los remotos encendidos a mano se perdían con la sesión: se piden otra vez.
        let tun = app.state::<Tunnels>();
        let map = lock(&tun.map);
        for t in map.get(&conn_id).into_iter().flatten().filter_map(|r| r.tunnel.as_ref()) {
            if t.kind == "remote" && !wanted.iter().any(|w| key_of(w) == key_of(t)) {
                wanted.push(t.clone());
            }
        }
    }
    for t in wanted {
        let key = key_of(&t);
        let tun = app.state::<Tunnels>();
        if lock(&tun.off).contains(&(conn_id.clone(), key.clone())) {
            continue;
        }
        let already = lock(&tun.map).get(&conn_id).is_some_and(|v| v.iter().any(|r| r.key == key && r.state.ok));
        if already && t.kind != "remote" {
            continue;
        }
        let r = open_one(app, live, &t).await;
        put(app, &conn_id, r);
    }
    check_all(app, &conn_id);
    watch(app, &conn_id);
    states(app, &conn_id)
}

/// Guarda el túnel abierto; si ya había uno igual, el nuevo ocupa su sitio.
fn put(app: &AppHandle, conn_id: &str, r: Running) {
    let tun = app.state::<Tunnels>();
    let mut map = lock(&tun.map);
    let v = map.entry(conn_id.to_string()).or_default();
    match v.iter_mut().find(|x| x.key == r.key) {
        Some(old) => {
            if let Some(h) = old.task.take() {
                h.abort();
            }
            *old = r;
        }
        None => v.push(r),
    }
}

async fn open_one(app: &AppHandle, live: &Arc<Live>, t: &Tunnel) -> Running {
    let stats = Stats::new();
    let r = match t.kind.as_str() {
        "remote" => start_remote(live, t, &stats).await.map(|p| (None, p)),
        k => start_listener(app, &live.conn.id, t, k == "socks", &stats).await.map(|(h, p)| (Some(h), p)),
    };
    let base = TunnelState {
        key: key_of(t),
        label: t.describe(),
        ok: false,
        error: String::new(),
        port: t.bind_port,
        health: "port".into(),
        active: 0,
        secs: 0,
        ms: 0,
        moved: false,
        log: Vec::new(),
    };
    let (task, state) = match r {
        Ok((task, port)) => {
            let moved = t.bind_port != 0 && port != t.bind_port;
            if t.kind == "remote" {
                stats.note(format!("Puerto {port} abierto en el servidor"), false);
            } else if moved {
                stats.note(format!("El puerto {} está ocupado: se usa el {port}", t.bind_port), true);
            } else {
                stats.note(format!("Puerto {port} abierto en este equipo"), false);
            }
            stats.note(format!("Pasa por {} como {}", live.conn.name, live.conn.user), false);
            (task, TunnelState { ok: true, port, moved, health: "wait".into(), ..base })
        }
        Err(e) => {
            stats.note(e.clone(), true);
            (None, TunnelState { error: e, ..base })
        }
    };
    Running { stats, key: key_of(t), tunnel: Some(t.clone()), task, state }
}

pub async fn stop_for(app: &AppHandle, conn_id: &str) {
    let tun = app.state::<Tunnels>();
    let list = lock(&tun.map).remove(conn_id);
    lock(&tun.off).retain(|(c, _)| c != conn_id);
    for r in list.unwrap_or_default() {
        if let Some(h) = r.task {
            h.abort();
        }
    }
    changed(app, conn_id);
    // Los remotos se cancelan solos al cerrar la sesión SSH.
}

const OPEN_WAIT: Duration = Duration::from_secs(20);
/// Lo que se espera a que el servidor SSH de Windows cierre un canal sin destino.
const WINDOWS_WAIT: Duration = Duration::from_millis(400);

/// Destino de un túnel remoto (-R): equipo de aquí y dónde apuntar cómo va.
#[derive(Clone)]
pub struct Target {
    host: String,
    port: u16,
    stats: Arc<Stats>,
}

/// Une una conexión que llega por un túnel remoto con el equipo de aquí.
pub async fn serve_remote(t: Target, channel: russh::Channel<russh::client::Msg>) {
    let _use = InUse::new(&t.stats);
    match tokio::time::timeout(OPEN_WAIT, TcpStream::connect((t.host.as_str(), t.port))).await {
        Ok(Ok(mut sock)) => {
            t.stats.health("ok", "", 0);
            let mut st = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut sock, &mut st).await;
        }
        r => {
            let why = format!(
                "Este equipo no llega a {}:{}: {}",
                t.host,
                t.port,
                match r {
                    Ok(Err(e)) => io_why(&e),
                    _ => "no contesta".into(),
                }
            );
            t.stats.health("dest", &why, 0);
            t.stats.note(why, true);
        }
    }
}

fn io_why(e: &std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::ConnectionRefused => "conexión rechazada".into(),
        std::io::ErrorKind::TimedOut => "no contesta".into(),
        _ => e.to_string(),
    }
}

async fn start_remote(live: &Arc<Live>, t: &Tunnel, stats: &Arc<Stats>) -> Result<u16, String> {
    let asked = t.bind_port as u32;
    let target = Target { host: t.host.clone(), port: t.port, stats: stats.clone() };
    lock(&live.forwards).insert(asked, target.clone());
    let why = match tokio::time::timeout(OPEN_WAIT, live.handle.tcpip_forward("localhost", asked)).await {
        Ok(Ok(p)) => {
            // Con puerto 0 lo elige el servidor: las conexiones llegan con ese número.
            let port = if p == 0 { asked } else { p };
            if port != asked {
                let mut f = lock(&live.forwards);
                f.remove(&asked);
                f.insert(port, target);
            }
            return Ok(port as u16);
        }
        Ok(Err(e)) => e.to_string(),
        Err(_) => "no contesta".into(),
    };
    lock(&live.forwards).remove(&asked);
    Err(format!("El servidor no aceptó el túnel remoto: {why}"))
}

/// Escucha en 127.0.0.1 y, si se puede, también en ::1 («localhost» en Windows
/// prueba antes por IPv6). Si el puerto está ocupado, coge otro libre.
async fn listen(app: &AppHandle, want: u16) -> Result<(TcpListener, Option<TcpListener>, u16), String> {
    let l = match TcpListener::bind(("127.0.0.1", want)).await {
        Ok(l) => l,
        Err(e) => {
            let other = free_port(app).ok_or_else(|| format!("No se pudo abrir el puerto {want} en este equipo: {e}"))?;
            TcpListener::bind(("127.0.0.1", other)).await.map_err(|e| format!("No se pudo abrir el puerto {other} en este equipo: {e}"))?
        }
    };
    let port = l.local_addr().map(|a| a.port()).unwrap_or(want);
    let six = TcpListener::bind(("::1", port)).await.ok();
    Ok((l, six, port))
}

/// Un puerto que no usa nadie: ni otro programa ni otro túnel guardado.
/// Entre 20000 y 29999, lejos de los conocidos y de los que Windows reparte solo.
fn free_port(app: &AppHandle) -> Option<u16> {
    let mut taken: HashSet<u16> = crate::sftp::load_conns().iter().flat_map(|c| c.tunnels.iter().map(|t| t.bind_port)).collect();
    taken.extend(lock(&app.state::<Tunnels>().map).values().flatten().map(|r| r.state.port));
    pick_port(&taken)
}

fn pick_port(taken: &HashSet<u16>) -> Option<u16> {
    let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    // 7919 no tiene divisores comunes con 10000: recorre todos sin repetir.
    (0..10_000u64).map(|i| 20_000 + ((seed as u64 + i * 7919) % 10_000) as u16).filter(|p| !taken.contains(p)).find(|p| {
        // En todas las direcciones: así se ve también lo que otro programa abre hacia fuera.
        std::net::TcpListener::bind(("0.0.0.0", *p)).is_ok() && std::net::TcpListener::bind(("127.0.0.1", *p)).is_ok()
    })
}

async fn start_listener(app: &AppHandle, conn_id: &str, t: &Tunnel, socks: bool, stats: &Arc<Stats>) -> Result<(tokio::task::JoinHandle<()>, u16), String> {
    let (four, six, port) = listen(app, t.bind_port).await?;
    let path = Path { app: app.clone(), conn_id: conn_id.to_string(), socks, host: t.host.clone(), port: t.port, stats: stats.clone() };
    let task = tokio::spawn(async move {
        loop {
            let got = match &six {
                Some(s) => tokio::select! { r = four.accept() => r, r = s.accept() => r },
                None => four.accept().await,
            };
            let Ok((sock, peer)) = got else {
                // Un fallo suelto (el cliente se fue antes de tiempo) no cierra el túnel.
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            };
            let path = path.clone();
            tokio::spawn(async move { path.serve(sock, peer.port()).await });
        }
    });
    Ok((task, port))
}

/// Por qué no se ha podido llegar al destino, en una frase.
pub fn dest_why(via: &str, host: &str, port: u16, e: Option<&russh::Error>) -> String {
    use russh::ChannelOpenFailure as F;
    match e {
        None => format!("{via} no llega a {host}:{port}: no contesta en {} s", OPEN_WAIT.as_secs()),
        Some(russh::Error::ChannelOpenFailure(F::AdministrativelyProhibited)) => {
            format!("{via} no deja pasar túneles a {host}:{port} (en su servidor SSH, AllowTcpForwarding)")
        }
        Some(russh::Error::ChannelOpenFailure(F::ConnectFailed)) => format!("{via} no llega a {host}:{port}: conexión rechazada o sin ruta"),
        Some(e) => format!("{via} no llega a {host}:{port}: {e}"),
    }
}

/// Canal por la sesión SSH hasta el destino. El error ya viene en una frase.
pub async fn open_direct(live: &Live, host: &str, port: u16, from: u16) -> Result<russh::Channel<russh::client::Msg>, String> {
    let open = live.handle.channel_open_direct_tcpip(host.to_string(), port as u32, "127.0.0.1", from as u32);
    match tokio::time::timeout(OPEN_WAIT, open).await {
        Ok(Ok(c)) => Ok(c),
        Ok(Err(e)) => Err(dest_why(&live.conn.name, host, port, Some(&e))),
        Err(_) => Err(dest_why(&live.conn.name, host, port, None)),
    }
}

fn refused(live: &Live, host: &str, port: u16) -> String {
    dest_why(&live.conn.name, host, port, Some(&russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::ConnectFailed)))
}

/// ¿Se llega de verdad? El servidor SSH de Windows acepta el canal y, si el
/// destino no está, lo cierra después: se mira un momento si lo cierra.
pub async fn reaches(live: &Live, host: &str, port: u16) -> Result<(), String> {
    let mut ch = open_direct(live, host, port, 0).await?;
    if live.windows {
        let quick = tokio::time::timeout(WINDOWS_WAIT, ch.wait()).await;
        if let Ok(None | Some(russh::ChannelMsg::Eof | russh::ChannelMsg::Close)) = quick {
            return Err(refused(live, host, port));
        }
    }
    let _ = ch.close().await;
    Ok(())
}

/// Canal para otra sesión SSH que pasa por esta.
pub async fn open_jump(live: &Live, host: &str, port: u16) -> Result<russh::Channel<russh::client::Msg>, String> {
    if live.windows {
        reaches(live, host, port).await?;
    }
    open_direct(live, host, port, 0).await
}

/// Lo que hace falta para llevar una conexión de aquí al destino.
#[derive(Clone)]
struct Path {
    app: AppHandle,
    conn_id: String,
    socks: bool,
    host: String,
    port: u16,
    stats: Arc<Stats>,
}

impl Path {
    async fn serve(&self, mut sock: TcpStream, from: u16) {
        let _use = InUse::new(&self.stats);
        let _ = sock.set_nodelay(true);
        let (host, port, ver) = if self.socks {
            match tokio::time::timeout(OPEN_WAIT, socks_handshake(&mut sock)).await {
                Ok(Ok(x)) => x,
                _ => return,
            }
        } else {
            (self.host.clone(), self.port, 0)
        };
        let live = match reopen(self.app.clone(), self.conn_id.clone(), 0).await {
            Ok(l) => l,
            Err(e) => {
                socks_reply(&mut sock, ver, false).await;
                self.tell("route", &e.message, 0);
                return;
            }
        };
        let t0 = Instant::now();
        let ch = match open_direct(&live, &host, port, from).await {
            Ok(c) => c,
            Err(why) => {
                socks_reply(&mut sock, ver, false).await;
                // Con SOCKS cada página va a un sitio: que uno falle no es que falle el túnel.
                if self.socks {
                    self.stats.note(why, true);
                    changed(&self.app, &self.conn_id);
                } else {
                    self.tell("dest", &why, 0);
                }
                return;
            }
        };
        let ms = t0.elapsed().as_millis() as u32;
        if !live.windows {
            self.tell("ok", "", ms);
        }
        socks_reply(&mut sock, ver, true).await;
        let mut st = ch.into_stream();
        let mut copy = std::pin::pin!(tokio::io::copy_bidirectional(&mut sock, &mut st));
        if live.windows {
            // Cerrado enseguida y sin haber recibido nada: el destino no estaba (ver `reaches`).
            let quick = tokio::time::timeout(WINDOWS_WAIT, &mut copy).await;
            let lost = matches!(quick, Ok(Ok((_, 0)) | Err(_)));
            match (lost, self.socks) {
                (true, true) => self.stats.note(refused(&live, &host, port), true),
                (true, false) => self.tell("dest", &refused(&live, &host, port), 0),
                _ => self.tell("ok", "", ms),
            }
            if quick.is_ok() {
                return;
            }
        }
        let _ = copy.await;
    }

    fn tell(&self, health: &str, why: &str, ms: u32) {
        tell(&self.app, &self.conn_id, &self.stats, health, why, ms);
    }
}

fn tell(app: &AppHandle, conn_id: &str, stats: &Stats, health: &str, why: &str, ms: u32) {
    if !why.is_empty() {
        stats.note(why, true);
    }
    if stats.health(health, why, ms) {
        if health == "ok" {
            stats.note("El destino contesta", false);
        }
        changed(app, conn_id);
    }
}

/// Comprueba si el destino contesta (abre una conexión y la cierra).
async fn check(app: AppHandle, conn_id: String, t: Tunnel, stats: Arc<Stats>) {
    let live = match app.state::<Sftp>().get(&conn_id).await {
        Ok(l) => l,
        Err(e) => return tell(&app, &conn_id, &stats, "route", &e.message, 0),
    };
    let t0 = Instant::now();
    let r = match t.kind.as_str() {
        // SOCKS no tiene un destino fijo: con la sesión abierta, vale.
        "socks" => Ok(()),
        "remote" => match tokio::time::timeout(OPEN_WAIT, TcpStream::connect((t.host.as_str(), t.port))).await {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(e)) => Err(format!("Este equipo no llega a {}:{}: {}", t.host, t.port, io_why(&e))),
            Err(_) => Err(format!("Este equipo no llega a {}:{}: no contesta", t.host, t.port)),
        },
        _ => reaches(&live, &t.host, t.port).await,
    };
    let ms = t0.elapsed().as_millis() as u32;
    match r {
        Ok(()) => tell(&app, &conn_id, &stats, "ok", "", ms),
        Err(why) => tell(&app, &conn_id, &stats, "dest", &why, ms),
    }
}

fn check_all(app: &AppHandle, conn_id: &str) {
    let list: Vec<(Tunnel, Arc<Stats>)> = lock(&app.state::<Tunnels>().map)
        .get(conn_id)
        .into_iter()
        .flatten()
        .filter(|r| r.state.ok)
        .filter_map(|r| r.tunnel.clone().map(|t| (t, r.stats.clone())))
        .collect();
    for (t, s) in list {
        tokio::spawn(check(app.clone(), conn_id.to_string(), t, s));
    }
}

/// La sesión de una conexión; si se había caído, la vuelve a abrir (y antes, el
/// equipo por el que pasa). Sin preguntar nada: usa la contraseña recordada o la
/// de Bitwarden. En una caja porque abrir una sesión abre también sus túneles.
fn reopen(app: AppHandle, id: String, depth: u8) -> std::pin::Pin<Box<dyn std::future::Future<Output = CmdResult<Arc<Live>>> + Send>> {
    Box::pin(async move {
        let sftp = app.state::<Sftp>();
        if let Ok(l) = sftp.get(&id).await {
            return Ok(l);
        }
        let conn = crate::sftp::find_conn_pub(&sftp, &id).ok_or_else(|| E::msg("La conexión ya no existe"))?;
        if !conn.jump.trim().is_empty() && depth < 8 {
            reopen(app.clone(), conn.jump.trim().to_string(), depth + 1).await?;
        }
        crate::sftp::connect_id(&app, &id, None, None, None).await?;
        let _ = app.emit("conn-live", id.clone());
        sftp.get(&id).await
    })
}

/// Errores que no se arreglan reintentando (y una contraseña mala repetida bloquea la cuenta).
fn needs_person(code: &str) -> bool {
    matches!(code, "auth_failed" | "need_secret" | "hostkey_unknown" | "hostkey_changed" | "legacy_needed" | "no_agent")
}

/// Vigila la sesión mientras haya túneles abiertos por ella y la reabre si se cae.
fn watch(app: &AppHandle, conn_id: &str) {
    let tun = app.state::<Tunnels>();
    let any = |app: &AppHandle, id: &str| lock(&app.state::<Tunnels>().map).get(id).is_some_and(|v| v.iter().any(|r| r.state.ok && r.tunnel.is_some()));
    if !any(app, conn_id) || !lock(&tun.watched).insert(conn_id.to_string()) {
        return;
    }
    let (app, id) = (app.clone(), conn_id.to_string());
    tokio::spawn(async move {
        const WAITS: [u64; 6] = [2, 5, 10, 20, 30, 60];
        let mut fails = 0usize;
        let mut stuck = false;
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if !any(&app, &id) {
                break;
            }
            if app.state::<Sftp>().get(&id).await.is_ok() {
                fails = 0;
                stuck = false;
                continue;
            }
            let all: Vec<Arc<Stats>> = lock(&app.state::<Tunnels>().map).get(&id).into_iter().flatten().map(|r| r.stats.clone()).collect();
            let say = |why: &str| all.iter().for_each(|s| tell(&app, &id, s, "route", why, 0));
            if stuck {
                continue;
            }
            if fails == 0 {
                say("Se cortó la sesión SSH. Reconectando…");
            }
            tokio::time::sleep(Duration::from_secs(WAITS[fails.min(WAITS.len() - 1)])).await;
            if !any(&app, &id) {
                break;
            }
            match reopen(app.clone(), id.clone(), 0).await {
                Ok(_) => {
                    all.iter().for_each(|s| s.note("Sesión SSH recuperada", false));
                    check_all(&app, &id);
                }
                Err(e) => {
                    fails += 1;
                    stuck = needs_person(&e.code);
                    say(&e.message);
                }
            }
        }
        lock(&app.state::<Tunnels>().watched).remove(&id);
    });
}

/// Saludo SOCKS: devuelve (destino, puerto, versión 4 o 5).
async fn socks_handshake(sock: &mut TcpStream) -> anyhow::Result<(String, u16, u8)> {
    let ver = sock.read_u8().await?;
    if ver == 4 {
        // SOCKS4 / 4a: CMD, PORT, IP, USERID\0 [, HOST\0]
        let cmd = sock.read_u8().await?;
        let port = sock.read_u16().await?;
        let mut ip = [0u8; 4];
        sock.read_exact(&mut ip).await?;
        read_cstr(sock).await?;
        let host =
            if ip[0] == 0 && ip[1] == 0 && ip[2] == 0 && ip[3] != 0 { read_cstr(sock).await? } else { format!("{}.{}.{}.{}", ip[0], ip[1], ip[2], ip[3]) };
        if cmd != 1 {
            sock.write_all(&[0, 0x5b, 0, 0, 0, 0, 0, 0]).await?;
            anyhow::bail!("SOCKS4: solo CONNECT");
        }
        return Ok((host, port, 4));
    }
    if ver != 5 {
        anyhow::bail!("No es SOCKS");
    }
    let n = sock.read_u8().await? as usize;
    let mut methods = vec![0u8; n];
    sock.read_exact(&mut methods).await?;
    sock.write_all(&[5, 0]).await?; // sin autenticación (solo escucha en 127.0.0.1)
    let mut head = [0u8; 4];
    sock.read_exact(&mut head).await?;
    if head[1] != 1 {
        sock.write_all(&[5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
        anyhow::bail!("SOCKS5: solo CONNECT");
    }
    let host = match head[3] {
        1 => {
            let mut ip = [0u8; 4];
            sock.read_exact(&mut ip).await?;
            format!("{}.{}.{}.{}", ip[0], ip[1], ip[2], ip[3])
        }
        3 => {
            let len = sock.read_u8().await? as usize;
            let mut b = vec![0u8; len];
            sock.read_exact(&mut b).await?;
            String::from_utf8_lossy(&b).into_owned()
        }
        4 => {
            let mut ip = [0u8; 16];
            sock.read_exact(&mut ip).await?;
            std::net::Ipv6Addr::from(ip).to_string()
        }
        _ => anyhow::bail!("SOCKS5: dirección no válida"),
    };
    let port = sock.read_u16().await?;
    Ok((host, port, 5))
}

/// Respuesta al cliente SOCKS cuando ya se sabe si el canal se abrió.
async fn socks_reply(sock: &mut TcpStream, ver: u8, ok: bool) {
    let msg: &[u8] = match (ver, ok) {
        (5, true) => &[5, 0, 0, 1, 0, 0, 0, 0, 0, 0],
        (5, false) => &[5, 5, 0, 1, 0, 0, 0, 0, 0, 0],
        (4, true) => &[0, 0x5a, 0, 0, 0, 0, 0, 0],
        (4, false) => &[0, 0x5b, 0, 0, 0, 0, 0, 0],
        _ => return,
    };
    let _ = sock.write_all(msg).await;
}

async fn read_cstr(sock: &mut TcpStream) -> anyhow::Result<String> {
    let mut out = Vec::new();
    loop {
        let b = sock.read_u8().await?;
        if b == 0 || out.len() > 255 {
            break;
        }
        out.push(b);
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// Abre un túnel que pide Drakode (RDP, web) o devuelve el que ya había.
async fn adhoc(app: &AppHandle, conn_id: &str, key: String, t: Tunnel) -> CmdResult<u16> {
    {
        let tun = app.state::<Tunnels>();
        let map = lock(&tun.map);
        if let Some(r) = map.get(conn_id).and_then(|v| v.iter().find(|r| r.key == key && r.state.ok)) {
            return Ok(r.state.port);
        }
    }
    let live = app.state::<Sftp>().get(conn_id).await?;
    let mut r = open_one(app, &live, &t).await;
    if !r.state.ok {
        return Err(E::msg(r.state.error));
    }
    let port = r.state.port;
    r.key = key.clone();
    r.state.key = key;
    r.tunnel = None;
    put(app, conn_id, r);
    Ok(port)
}

/// Túnel local a demanda (p. ej. RDP por el SSH del cliente). Devuelve el
/// puerto local; si ya existe uno hacia el mismo destino, se reutiliza. Antes
/// comprueba que se llega: el fallo se dice aquí y no como un RDP que no va.
#[tauri::command]
pub async fn tunnel_local(app: AppHandle, conn_id: String, host: String, port: u16) -> CmdResult<u16> {
    let live = app.state::<Sftp>().get(&conn_id).await?;
    reaches(&live, &host, port).await.map_err(|m| E::code("via_dest", m))?;
    let t = Tunnel { kind: "local".into(), bind_port: 0, host: host.clone(), port, label: String::new() };
    adhoc(&app, &conn_id, format!("adhoc|{host}|{port}"), t).await
}

/// Proxy SOCKS local a demanda por la conexión SSH del cliente (para la web
/// en pestaña: todo lo que abra esa pestaña sale por la red del cliente).
pub async fn socks_local(app: &AppHandle, conn_id: &str) -> CmdResult<u16> {
    let t = Tunnel { kind: "socks".into(), bind_port: 0, host: String::new(), port: 0, label: String::new() };
    adhoc(app, conn_id, "adhoc-socks".into(), t).await
}

/// 2.1: enciende un túnel (guardado o a mano) en una conexión abierta.
#[tauri::command]
pub async fn tunnel_start(app: AppHandle, conn_id: String, tunnel: Tunnel) -> CmdResult<TunnelState> {
    if tunnel.kind != "socks" && (tunnel.host.trim().is_empty() || tunnel.port == 0) {
        return Err(E::msg("Falta el destino del túnel y su puerto"));
    }
    let live = app.state::<Sftp>().get(&conn_id).await?;
    let key = key_of(&tunnel);
    tunnel_stop(app.clone(), conn_id.clone(), key.clone()).await?;
    lock(&app.state::<Tunnels>().off).remove(&(conn_id.clone(), key));
    let r = open_one(&app, &live, &tunnel).await;
    let stats = r.stats.clone();
    let ok = r.state.ok;
    let mut state = r.view();
    put(&app, &conn_id, r);
    if ok {
        check(app.clone(), conn_id.clone(), tunnel, stats).await;
        if let Some(s) = states(&app, &conn_id).into_iter().find(|s| s.key == state.key) {
            state = s;
        }
        watch(&app, &conn_id);
    }
    changed(&app, &conn_id);
    Ok(state)
}

/// 2.4: vuelve a comprobar si el destino contesta.
#[tauri::command]
pub async fn tunnel_check(app: AppHandle, conn_id: String, key: String) -> CmdResult<()> {
    let found = lock(&app.state::<Tunnels>().map)
        .get(&conn_id)
        .and_then(|v| v.iter().find(|r| r.key == key).and_then(|r| r.tunnel.clone().map(|t| (t, r.stats.clone()))));
    if let Some((t, s)) = found {
        if let Err(e) = reopen(app.clone(), conn_id.clone(), 0).await {
            tell(&app, &conn_id, &s, "route", &e.message, 0);
            return Err(e);
        }
        check(app, conn_id, t, s).await;
    }
    Ok(())
}

/// 2.4: un puerto libre para un túnel nuevo (se guarda con él y ya no cambia).
#[tauri::command]
pub async fn tunnel_free_port(app: AppHandle) -> CmdResult<u16> {
    free_port(&app).ok_or_else(|| E::msg("No hay ningún puerto libre entre el 20000 y el 29999"))
}

/// 2.1: apaga un túnel (por su `key`). Los remotos se cancelan en el servidor.
#[tauri::command]
pub async fn tunnel_stop(app: AppHandle, conn_id: String, key: String) -> CmdResult<()> {
    let old = {
        let tun = app.state::<Tunnels>();
        lock(&tun.off).insert((conn_id.clone(), key.clone()));
        let mut map = lock(&tun.map);
        let Some(v) = map.get_mut(&conn_id) else { return Ok(()) };
        let i = v.iter().position(|r| r.key == key);
        i.map(|i| v.remove(i))
    };
    if let Some(r) = old {
        if let Some(h) = r.task {
            h.abort();
        }
        if key.starts_with("remote|") {
            if let Ok(live) = app.state::<Sftp>().get(&conn_id).await {
                lock(&live.forwards).remove(&(r.state.port as u32));
                let _ = live.handle.cancel_tcpip_forward("localhost", r.state.port as u32).await;
            }
        }
        changed(&app, &conn_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn tunnel_states(app: AppHandle, conn_id: String) -> CmdResult<Vec<TunnelState>> {
    Ok(states(&app, &conn_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_ports_skip_the_taken_ones() {
        let first = pick_port(&HashSet::new()).unwrap();
        assert!((20_000..30_000).contains(&first));
        // Ocupado por otro programa: no se ofrece.
        let busy = std::net::TcpListener::bind(("127.0.0.1", first)).unwrap();
        let all_but: HashSet<u16> = (20_000..30_000).filter(|p| *p != first).collect();
        assert_eq!(pick_port(&all_but), None);
        drop(busy);
        assert_eq!(pick_port(&all_but), Some(first));
    }

    #[test]
    fn the_same_line_is_not_repeated() {
        let s = Stats::new();
        s.note("a", true);
        s.note("a", true);
        s.note("b", false);
        assert_eq!(lock(&s.seen).log.len(), 2);
        assert!(s.health("dest", "x", 0) && !s.health("dest", "x", 5) && s.health("ok", "", 5));
        let u = InUse::new(&s);
        assert_eq!(s.active.load(Ordering::Relaxed), 1);
        drop(u);
        assert_eq!(s.active.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn describe() {
        let t = Tunnel { kind: "local".into(), bind_port: 8443, host: "10.1.1.5".into(), port: 443, label: "Web".into() };
        assert_eq!(t.describe(), "Web · Local: 127.0.0.1:8443 → 10.1.1.5:443");
        let s = Tunnel { kind: "socks".into(), bind_port: 1080, ..Default::default() };
        assert_eq!(s.describe(), "SOCKS en 127.0.0.1:1080");
    }
}
