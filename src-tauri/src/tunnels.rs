//! Túneles SSH por conexión: se abren al conectar y se cierran al desconectar.
//!
//! - Local (-L): escucha en 127.0.0.1:puerto de este equipo y lo lleva a
//!   destino:puerto visto desde el servidor.
//! - Remoto (-R): escucha en el servidor y lo trae a destino:puerto de este equipo.
//! - SOCKS (-D): proxy SOCKS5/SOCKS4a en 127.0.0.1:puerto; cada conexión sale
//!   por el servidor.
//!
//! Los túneles locales buscan la sesión SSH viva en cada conexión entrante, así
//! que siguen funcionando si la sesión se reconecta.

use crate::error::{lock, CmdResult, E};
use crate::sftp::{Live, Sftp};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};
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
}

struct Running {
    key: String,
    /// El túnel, para volver a pedirlo al reconectar (None: los que se abren solos).
    tunnel: Option<Tunnel>,
    task: Option<tokio::task::JoinHandle<()>>,
    state: TunnelState,
}

#[derive(Default)]
pub struct Tunnels {
    map: Mutex<HashMap<String, Vec<Running>>>,
}

fn key_of(t: &Tunnel) -> String {
    format!("{}|{}|{}|{}", t.kind, t.bind_port, t.host, t.port)
}

pub fn states(app: &AppHandle, conn_id: &str) -> Vec<TunnelState> {
    let t = app.state::<Tunnels>();
    let map = lock(&t.map);
    map.get(conn_id).map(|v| v.iter().map(|r| r.state.clone()).collect()).unwrap_or_default()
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
        let already = {
            let tun = app.state::<Tunnels>();
            let map = lock(&tun.map);
            map.get(&conn_id).map(|v| v.iter().any(|r| r.key == key && r.state.ok)).unwrap_or(false)
        };
        if already && t.kind != "remote" {
            continue;
        }
        let state = match t.kind.as_str() {
            "remote" => start_remote(live, &t).await,
            "socks" => start_listener(app, &conn_id, &t, true).await,
            _ => start_listener(app, &conn_id, &t, false).await,
        };
        let (task, state) = match state {
            Ok((task, port)) => (task, TunnelState { key: key.clone(), label: t.describe(), ok: true, error: String::new(), port }),
            Err(e) => (None, TunnelState { key: key.clone(), label: t.describe(), ok: false, error: e, port: t.bind_port }),
        };
        let tun = app.state::<Tunnels>();
        let mut map = lock(&tun.map);
        let v = map.entry(conn_id.clone()).or_default();
        if let Some(old) = v.iter_mut().find(|r| r.key == key) {
            if let Some(h) = old.task.take() {
                h.abort();
            }
            old.task = task;
            old.state = state;
        } else {
            v.push(Running { key, tunnel: Some(t.clone()), task, state });
        }
    }
    states(app, &conn_id)
}

pub async fn stop_for(app: &AppHandle, conn_id: &str) {
    let list = lock(&app.state::<Tunnels>().map).remove(conn_id);
    for r in list.unwrap_or_default() {
        if let Some(h) = r.task {
            h.abort();
        }
    }
    // Los remotos se cancelan solos al cerrar la sesión SSH.
}

const OPEN_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

async fn start_remote(live: &Arc<Live>, t: &Tunnel) -> Result<(Option<tokio::task::JoinHandle<()>>, u16), String> {
    let asked = t.bind_port as u32;
    lock(&live.forwards).insert(asked, (t.host.clone(), t.port));
    let why = match tokio::time::timeout(OPEN_WAIT, live.handle.tcpip_forward("localhost", asked)).await {
        Ok(Ok(p)) => {
            // Con puerto 0 lo elige el servidor: las conexiones llegan con ese número.
            let port = if p == 0 { asked } else { p };
            if port != asked {
                let mut f = lock(&live.forwards);
                f.remove(&asked);
                f.insert(port, (t.host.clone(), t.port));
            }
            return Ok((None, port as u16));
        }
        Ok(Err(e)) => e.to_string(),
        Err(_) => "no contesta".into(),
    };
    lock(&live.forwards).remove(&asked);
    Err(format!("El servidor no aceptó el túnel remoto: {why}"))
}

async fn start_listener(app: &AppHandle, conn_id: &str, t: &Tunnel, socks: bool) -> Result<(Option<tokio::task::JoinHandle<()>>, u16), String> {
    let listener =
        TcpListener::bind(("127.0.0.1", t.bind_port)).await.map_err(|e| format!("No se pudo abrir el puerto {} en este equipo: {e}", t.bind_port))?;
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(t.bind_port);
    let app = app.clone();
    let id = conn_id.to_string();
    let (host, dport) = (t.host.clone(), t.port);
    let task = tokio::spawn(async move {
        loop {
            let Ok((sock, peer)) = listener.accept().await else {
                // Un fallo suelto (el cliente se fue antes de tiempo) no cierra el túnel.
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                continue;
            };
            let app = app.clone();
            let id = id.clone();
            let host = host.clone();
            tokio::spawn(async move {
                let _ = serve(app, id, sock, peer.port(), socks, host, dport).await;
            });
        }
    });
    Ok((Some(task), port))
}

async fn serve(app: AppHandle, conn_id: String, mut sock: TcpStream, peer_port: u16, socks: bool, host: String, port: u16) -> anyhow::Result<()> {
    let _ = sock.set_nodelay(true);
    let (host, port, ver) = if socks { tokio::time::timeout(OPEN_WAIT, socks_handshake(&mut sock)).await?? } else { (host, port, 0) };
    let live = match app.state::<Sftp>().get(&conn_id).await {
        Ok(l) => l,
        Err(e) => {
            socks_reply(&mut sock, ver, false).await;
            anyhow::bail!(e.message);
        }
    };
    let open = live.handle.channel_open_direct_tcpip(host.clone(), port as u32, "127.0.0.1", peer_port as u32);
    let ch = match tokio::time::timeout(OPEN_WAIT, open).await {
        Ok(Ok(c)) => c,
        r => {
            socks_reply(&mut sock, ver, false).await;
            anyhow::bail!("{host}:{port}: {}", r.map(|r| r.err().map(|e| e.to_string()).unwrap_or_default()).unwrap_or_else(|_| "sin respuesta".into()));
        }
    };
    socks_reply(&mut sock, ver, true).await;
    let mut st = ch.into_stream();
    tokio::io::copy_bidirectional(&mut sock, &mut st).await?;
    Ok(())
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

/// Túnel local a demanda (p. ej. RDP por el SSH del cliente). Devuelve el
/// puerto local; si ya existe uno hacia el mismo destino, se reutiliza.
#[tauri::command]
pub async fn tunnel_local(app: AppHandle, conn_id: String, host: String, port: u16) -> CmdResult<u16> {
    app.state::<Sftp>().get(&conn_id).await?;
    let t = Tunnel { kind: "local".into(), bind_port: 0, host: host.clone(), port, label: format!("RDP {host}") };
    let key = format!("adhoc|{host}|{port}");
    {
        let tun = app.state::<Tunnels>();
        let map = lock(&tun.map);
        if let Some(r) = map.get(&conn_id).and_then(|v| v.iter().find(|r| r.key == key && r.state.ok)) {
            return Ok(r.state.port);
        }
    }
    let (task, p) = start_listener(&app, &conn_id, &t, false).await.map_err(E::msg)?;
    let state = TunnelState { key: key.clone(), label: format!("Local: 127.0.0.1:{p} → {host}:{port}"), ok: true, error: String::new(), port: p };
    lock(&app.state::<Tunnels>().map).entry(conn_id).or_default().push(Running { key, tunnel: None, task, state });
    Ok(p)
}

/// Proxy SOCKS local a demanda por la conexión SSH del cliente (para la web
/// en pestaña: todo lo que abra esa pestaña sale por la red del cliente).
pub async fn socks_local(app: &AppHandle, conn_id: &str) -> CmdResult<u16> {
    app.state::<Sftp>().get(conn_id).await?;
    let key = "adhoc-socks".to_string();
    {
        let tun = app.state::<Tunnels>();
        let map = lock(&tun.map);
        if let Some(r) = map.get(conn_id).and_then(|v| v.iter().find(|r| r.key == key && r.state.ok)) {
            return Ok(r.state.port);
        }
    }
    let t = Tunnel { kind: "socks".into(), bind_port: 0, host: String::new(), port: 0, label: "Web".into() };
    let (task, p) = start_listener(app, conn_id, &t, true).await.map_err(E::msg)?;
    let state = TunnelState { key: key.clone(), label: format!("SOCKS 127.0.0.1:{p} (web en pestaña)"), ok: true, error: String::new(), port: p };
    lock(&app.state::<Tunnels>().map).entry(conn_id.to_string()).or_default().push(Running { key, tunnel: None, task, state });
    Ok(p)
}

/// 2.1: enciende un túnel (guardado o a mano) en una conexión abierta.
#[tauri::command]
pub async fn tunnel_start(app: AppHandle, conn_id: String, tunnel: Tunnel) -> CmdResult<TunnelState> {
    let live = app.state::<Sftp>().get(&conn_id).await?;
    let key = key_of(&tunnel);
    tunnel_stop(app.clone(), conn_id.clone(), key.clone()).await?;
    let r = match tunnel.kind.as_str() {
        "remote" => start_remote(&live, &tunnel).await,
        "socks" => start_listener(&app, &conn_id, &tunnel, true).await,
        _ => start_listener(&app, &conn_id, &tunnel, false).await,
    };
    let (task, state) = match r {
        Ok((task, port)) => (task, TunnelState { key: key.clone(), label: tunnel.describe(), ok: true, error: String::new(), port }),
        Err(e) => (None, TunnelState { key: key.clone(), label: tunnel.describe(), ok: false, error: e, port: tunnel.bind_port }),
    };
    lock(&app.state::<Tunnels>().map).entry(conn_id).or_default().push(Running { key, tunnel: Some(tunnel), task, state: state.clone() });
    Ok(state)
}

/// 2.1: apaga un túnel (por su `key`). Los remotos se cancelan en el servidor.
#[tauri::command]
pub async fn tunnel_stop(app: AppHandle, conn_id: String, key: String) -> CmdResult<()> {
    let old = {
        let tun = app.state::<Tunnels>();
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
    fn describe() {
        let t = Tunnel { kind: "local".into(), bind_port: 8443, host: "10.1.1.5".into(), port: 443, label: "Web".into() };
        assert_eq!(t.describe(), "Web · Local: 127.0.0.1:8443 → 10.1.1.5:443");
        let s = Tunnel { kind: "socks".into(), bind_port: 1080, ..Default::default() };
        assert_eq!(s.describe(), "SOCKS en 127.0.0.1:1080");
    }
}
