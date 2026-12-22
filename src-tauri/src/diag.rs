//! 2.0: diagnóstico de una conexión paso a paso («¿por qué no conecta?»).
//! Solo comprueba la red y el servicio: nunca envía contraseñas.

use crate::error::{CmdResult, E};
use crate::sftp::Sftp;
use serde::Serialize;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;

#[derive(Serialize, Clone)]
pub struct DiagStep {
    pub name: String,
    pub ok: bool,
    /// Paso que no se ha podido comprobar (p. ej. va por un bastión).
    pub skipped: bool,
    pub ms: u64,
    pub detail: String,
    /// Qué hacer si falla.
    pub hint: String,
}

fn step(name: &str, ok: bool, ms: u64, detail: impl Into<String>, hint: &str) -> DiagStep {
    DiagStep { name: name.into(), ok, skipped: false, ms, detail: detail.into(), hint: if ok { String::new() } else { hint.into() } }
}

/// Host y puerto que hay que comprobar según el tipo de conexión.
fn target(c: &crate::sftp::Conn) -> (String, u16) {
    if c.protocol == "web" && !c.url.trim().is_empty() {
        let u = c.url.trim();
        let (scheme, rest) = u.split_once("://").unwrap_or(("https", u));
        let hostport = rest.split(['/', '?', '#']).next().unwrap_or("");
        let def = if scheme.eq_ignore_ascii_case("http") { 80 } else { 443 };
        return match hostport.rsplit_once(':') {
            Some((h, p)) if !h.ends_with(']') || h.contains('[') => (h.trim_matches(['[', ']']).to_string(), p.parse().unwrap_or(def)),
            _ => (hostport.trim_matches(['[', ']']).to_string(), def),
        };
    }
    (c.host.trim().to_string(), if c.protocol == "rdp" { crate::rdp::rdp_port(c) } else { c.port })
}

#[tauri::command]
pub async fn conn_diagnose(state: tauri::State<'_, Sftp>, id: String) -> CmdResult<Vec<DiagStep>> {
    let conn = crate::sftp::find_conn_pub(&state, &id).ok_or_else(|| E::msg("Conexión no encontrada"))?;
    let mut out = Vec::new();
    let (host, port) = target(&conn);
    if host.is_empty() {
        return Err(E::msg("La conexión no tiene IP o nombre"));
    }
    // Por bastión o por el SSH del cliente: desde este equipo no se ve el destino.
    let via = if !conn.jump.trim().is_empty() { conn.jump.trim() } else { conn.via.trim() };
    if !via.is_empty() {
        let name = crate::sftp::find_conn_pub(&state, via).map(|c| c.name).unwrap_or_else(|| via.to_string());
        let open = state.live.lock().await.contains_key(via);
        out.push(DiagStep {
            name: format!("Paso por {name}"),
            ok: open,
            skipped: !open,
            ms: 0,
            detail: if open { "Sesión abierta".into() } else { "Aún no está abierta: se abre al conectar".into() },
            hint: String::new(),
        });
        if let Some(j) = crate::sftp::find_conn_pub(&state, via) {
            out.extend(check_host("Llegar al equipo intermedio", &j.host, j.port, true).await);
        }
        out.push(DiagStep {
            name: format!("Llegar a {host}:{port}"),
            ok: true,
            skipped: true,
            ms: 0,
            detail: "Se comprueba desde el equipo intermedio al conectar".into(),
            hint: String::new(),
        });
        return Ok(out);
    }
    let ssh = conn.protocol == "ssh" || conn.protocol.is_empty();
    out.extend(check_host("Llegar al equipo", &host, port, ssh).await);
    Ok(out)
}

/// Nombre → IP, conexión TCP y (en SSH) la presentación del servidor.
async fn check_host(label: &str, host: &str, port: u16, ssh: bool) -> Vec<DiagStep> {
    let mut out = Vec::new();
    let t0 = Instant::now();
    let is_ip = host.parse::<std::net::IpAddr>().is_ok();
    let addrs = tokio::time::timeout(Duration::from_secs(5), tokio::net::lookup_host((host, port))).await;
    let ms = t0.elapsed().as_millis() as u64;
    let addr = match addrs {
        Ok(Ok(mut a)) => a.next(),
        _ => None,
    };
    if !is_ip {
        match addr {
            Some(a) => out.push(step("Resolver el nombre", true, ms, format!("{host} → {}", a.ip()), "")),
            None => {
                out.push(step(
                    "Resolver el nombre",
                    false,
                    ms,
                    format!("No se encuentra «{host}»"),
                    "Revisa el nombre o usa la IP; si es de la red del cliente, conecta antes su VPN.",
                ));
                return out;
            }
        }
    }
    let Some(addr) = addr else {
        out.push(step(label, false, ms, format!("Dirección no válida: {host}"), "Revisa la IP de la conexión."));
        return out;
    };
    let t0 = Instant::now();
    let tcp = tokio::time::timeout(Duration::from_secs(8), tokio::net::TcpStream::connect(addr)).await;
    let ms = t0.elapsed().as_millis() as u64;
    let mut sock = match tcp {
        Ok(Ok(s)) => {
            out.push(step(&format!("{label} ({host}:{port})"), true, ms, format!("Responde en {ms} ms"), ""));
            s
        }
        Ok(Err(e)) => {
            let refused = e.kind() == std::io::ErrorKind::ConnectionRefused;
            out.push(step(
                &format!("{label} ({host}:{port})"),
                false,
                ms,
                if refused { "El equipo responde pero rechaza ese puerto".to_string() } else { e.to_string() },
                if refused {
                    "El servicio no está escuchando en ese puerto: revisa el puerto de la conexión."
                } else {
                    "¿VPN del cliente conectada? ¿IP correcta?"
                },
            ));
            return out;
        }
        Err(_) => {
            out.push(step(
                &format!("{label} ({host}:{port})"),
                false,
                ms,
                "No responde en 8 s",
                "No llega al equipo: ¿VPN del cliente conectada? ¿IP o cortafuegos?",
            ));
            return out;
        }
    };
    if ssh {
        let t0 = Instant::now();
        let mut buf = [0u8; 256];
        let n = tokio::time::timeout(Duration::from_secs(6), sock.read(&mut buf)).await;
        let ms = t0.elapsed().as_millis() as u64;
        match n {
            Ok(Ok(n)) if n > 0 && buf.starts_with(b"SSH-") => {
                let banner = String::from_utf8_lossy(&buf[..n]).lines().next().unwrap_or("").trim().to_string();
                out.push(step("Servicio SSH", true, ms, banner, ""));
            }
            Ok(Ok(n)) if n > 0 => out.push(step(
                "Servicio SSH",
                false,
                ms,
                "Responde, pero no es un servidor SSH",
                "Ese puerto es de otro servicio: revisa el puerto (SSH suele ser el 22).",
            )),
            _ => out.push(step(
                "Servicio SSH",
                false,
                ms,
                "No se presenta como SSH",
                "El equipo acepta la conexión pero no contesta: puede estar saturado o filtrado.",
            )),
        }
    }
    out
}
