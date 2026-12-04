//! Lectura de la bóveda de Bitwarden (1.5.4, preparación): entiende los
//! nombres de las entradas y la nota «CLIENTE\CONEXIONES» de cada cliente.
//! No toca contraseñas: solo trabaja con nombres, direcciones y notas.
//!
//! Nombres: `CLIENTE\SEDE > EQUIPO - USUARIO - PROTOCOLO`
//! (la sede es opcional: `CLIENTE > EQUIPO - USUARIO - PROTOCOLO`).
//!
//! Nota de conexiones: secciones con cabecera `【VOZ】`; dentro, un bloque por
//! equipo separado por `-----`: título, texto con la IP y cómo conectar, y
//! debajo los nombres exactos de las entradas con las credenciales.

use regex::Regex;
use serde::Serialize;
use std::sync::OnceLock;

/// Protocolos que aparecen al final del nombre de las entradas.
const PROTOCOLS: [&str; 12] = ["SSH", "RDP", "WEB", "HTTP", "HTTPS", "VPN", "SQL", ".EXE", "EXE", "SFTP", "TELNET", "VNC"];

/// Una entrada de la bóveda, entendida a partir de su nombre.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemName {
    pub client: String,
    /// Sede o grupo (`TORRE`, `CPD_EKT`…); vacío si el nombre no lo lleva.
    pub site: String,
    pub device: String,
    pub user: String,
    /// En mayúsculas tal como viene (`SSH`, `RDP`, `WEB`, `.EXE`…); vacío si no lo lleva.
    pub protocol: String,
    /// Tipo de conexión de Drakode: `ssh`, `rdp`, `web` o vacío si no aplica (VPN, SQL…).
    pub kind: String,
}

fn is_protocol(s: &str) -> bool {
    let u = s.trim().to_uppercase();
    PROTOCOLS.contains(&u.as_str())
}

fn kind_of(protocol: &str) -> &'static str {
    match protocol {
        "SSH" | "SFTP" => "ssh",
        "RDP" => "rdp",
        "WEB" | "HTTP" | "HTTPS" => "web",
        _ => "",
    }
}

/// Entiende el nombre de una entrada. `None` si no sigue el formato
/// (no lleva `>` o falta el equipo).
pub fn parse_item_name(name: &str) -> Option<ItemName> {
    let name = name.trim();
    let (left, right) = name.split_once('>')?;
    let left = left.trim();
    let right = right.trim();
    if left.is_empty() || right.is_empty() {
        return None;
    }
    let (client, site) = match left.split_once('\\') {
        Some((c, s)) => (c.trim().to_string(), s.trim().trim_matches('\\').to_string()),
        None => (left.to_string(), String::new()),
    };
    if client.is_empty() {
        return None;
    }
    // Se parte por « - » (con espacios): «MX-ONE» no se rompe.
    let parts: Vec<&str> = right.split(" - ").map(str::trim).filter(|p| !p.is_empty()).collect();
    let (device, user, protocol) = match parts.len() {
        0 => return None,
        1 => (parts[0].to_string(), String::new(), String::new()),
        2 if is_protocol(parts[1]) => (parts[0].to_string(), String::new(), parts[1].to_uppercase()),
        2 => (parts[0].to_string(), parts[1].to_string(), String::new()),
        n if is_protocol(parts[n - 1]) => (parts[..n - 2].join(" - "), parts[n - 2].to_string(), parts[n - 1].to_uppercase()),
        n => (parts[..n - 1].join(" - "), parts[n - 1].to_string(), String::new()),
    };
    let kind = kind_of(&protocol).to_string();
    Some(ItemName { client, site, device, user, protocol, kind })
}

/// ¿Es la entrada especial con la guía de conexiones del cliente (`CLIENTE\CONEXIONES`)?
/// Devuelve el nombre del cliente.
#[allow(dead_code)] // se usará al leer la bóveda (1.6)
pub fn connections_client(name: &str) -> Option<String> {
    let name = name.trim();
    if name.contains('>') {
        return None;
    }
    let (client, last) = name.rsplit_once('\\')?;
    (last.trim().eq_ignore_ascii_case("CONEXIONES") && !client.trim().is_empty()).then(|| client.trim().to_string())
}

/// Una dirección sacada de un texto o de la URI de una entrada.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRef {
    /// `ssh`, `https`… si venía como URL; vacío si era una IP suelta.
    pub scheme: String,
    pub host: String,
    pub port: Option<u16>,
}

fn url_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)\b([a-z][a-z0-9+.-]*)://([^\s/:]+)(?::(\d{1,5}))?[^\s]*").unwrap())
}

fn ip_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?::(\d{1,5}))?\b").unwrap())
}

fn valid_ip(s: &str) -> bool {
    s.parse::<std::net::Ipv4Addr>().is_ok()
}

/// Lee la URI de una entrada: `SSH://10.1.1.1:1009`, `https://portal`, `10.1.1.1:22`…
#[allow(dead_code)] // se usará al leer la bóveda (1.6)
pub fn parse_uri(uri: &str) -> Option<HostRef> {
    let uri = uri.trim();
    if let Some(c) = url_re().captures(uri) {
        if c.get(0)?.start() == 0 {
            return Some(HostRef { scheme: c[1].to_lowercase(), host: c[2].to_string(), port: c.get(3).and_then(|p| p.as_str().parse().ok()) });
        }
    }
    let (host, port) = match uri.rsplit_once(':') {
        Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() => (h, p.parse().ok()),
        _ => (uri, None),
    };
    (!host.is_empty() && !host.contains(char::is_whitespace)).then(|| HostRef { scheme: String::new(), host: host.to_string(), port })
}

/// Todas las direcciones (URL e IPv4) de una línea, sin repetir.
pub fn hosts_in(line: &str) -> Vec<HostRef> {
    let mut out: Vec<HostRef> = Vec::new();
    let mut taken: Vec<(usize, usize)> = Vec::new();
    for c in url_re().captures_iter(line) {
        let m = c.get(0).unwrap();
        taken.push((m.start(), m.end()));
        out.push(HostRef { scheme: c[1].to_lowercase(), host: c[2].to_string(), port: c.get(3).and_then(|p| p.as_str().parse().ok()) });
    }
    for c in ip_re().captures_iter(line) {
        let m = c.get(0).unwrap();
        if taken.iter().any(|(s, e)| m.start() >= *s && m.start() < *e) || !valid_ip(&c[1]) {
            continue;
        }
        out.push(HostRef { scheme: String::new(), host: c[1].to_string(), port: c.get(2).and_then(|p| p.as_str().parse().ok()) });
    }
    let mut seen = Vec::new();
    out.retain(|h| {
        let k = (h.host.clone(), h.port);
        if seen.contains(&k) {
            false
        } else {
            seen.push(k);
            true
        }
    });
    out
}

/// Un equipo de la guía de conexiones.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteDevice {
    pub title: String,
    pub hosts: Vec<HostRef>,
    /// Nombres exactos de las entradas de credenciales enlazadas.
    pub entries: Vec<String>,
    /// El resto del texto (cómo conectar, avisos…).
    pub notes: Vec<String>,
    /// Si el texto habla de VPN (FortiClient, FortiToken…).
    pub vpn: bool,
}

/// Una sección de la guía (`【VOZ】`, `【ACCESO】`…).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSection {
    /// Vacío para lo que va antes de la primera cabecera.
    pub title: String,
    pub devices: Vec<NoteDevice>,
}

fn header_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    // 【VOZ】 y también [VOZ] por si alguien no usa los corchetes chinos.
    R.get_or_init(|| Regex::new(r"^\s*(?:【\s*([^】]+?)\s*】|\[\s*([^\]]+?)\s*\])\s*(.*)$").unwrap())
}

fn sep_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^\s*[-–—─_=]{3,}\s*$").unwrap())
}

fn strip_bullet(s: &str) -> &str {
    let t = s.trim();
    for b in ["- ", "* ", "• ", "· ", "> "] {
        if let Some(r) = t.strip_prefix(b) {
            return r.trim();
        }
    }
    t
}

/// ¿Es la línea el nombre de una entrada de credenciales?
fn entry_line(s: &str) -> bool {
    s.contains('\\') && parse_item_name(s).is_some_and(|n| !n.protocol.is_empty())
}

fn push_line(dev: &mut NoteDevice, raw: &str) {
    let line = strip_bullet(raw);
    if line.is_empty() {
        return;
    }
    if entry_line(line) {
        if !dev.entries.iter().any(|e| e == line) {
            dev.entries.push(line.to_string());
        }
        return;
    }
    let low = line.to_lowercase();
    if low.contains("vpn") || low.contains("forticlient") || low.contains("fortitoken") {
        dev.vpn = true;
    }
    for hst in hosts_in(line) {
        if !dev.hosts.contains(&hst) {
            dev.hosts.push(hst);
        }
    }
    if dev.title.is_empty() {
        dev.title = line.to_string();
    } else {
        dev.notes.push(line.to_string());
    }
}

fn close_device(sec: &mut NoteSection, dev: &mut NoteDevice) {
    let d = std::mem::take(dev);
    if !d.title.is_empty() || !d.entries.is_empty() {
        sec.devices.push(d);
    }
}

fn close_section(out: &mut Vec<NoteSection>, sec: &mut NoteSection) {
    let s = std::mem::take(sec);
    if !s.devices.is_empty() || !s.title.is_empty() {
        out.push(s);
    }
}

/// Lee la nota de la entrada `CLIENTE\CONEXIONES`.
pub fn parse_connections_note(text: &str) -> Vec<NoteSection> {
    let mut out = Vec::new();
    let mut sec = NoteSection::default();
    let mut dev = NoteDevice::default();
    for raw in text.lines() {
        if let Some(c) = header_re().captures(raw) {
            close_device(&mut sec, &mut dev);
            close_section(&mut out, &mut sec);
            sec.title = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
            let rest = c.get(3).map(|m| m.as_str()).unwrap_or("");
            push_line(&mut dev, rest);
            continue;
        }
        if sep_re().is_match(raw) {
            close_device(&mut sec, &mut dev);
            continue;
        }
        push_line(&mut dev, raw);
    }
    close_device(&mut sec, &mut dev);
    close_section(&mut out, &mut sec);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn n(client: &str, site: &str, device: &str, user: &str, protocol: &str, kind: &str) -> ItemName {
        ItemName { client: client.into(), site: site.into(), device: device.into(), user: user.into(), protocol: protocol.into(), kind: kind.into() }
    }

    #[test]
    fn nombres_de_entradas() {
        assert_eq!(
            parse_item_name(r"DEMO LANMEDIA\TORRE > MX-ONE - MXONE_ADMIN - SSH"),
            Some(n("DEMO LANMEDIA", "TORRE", "MX-ONE", "MXONE_ADMIN", "SSH", "ssh"))
        );
        assert_eq!(parse_item_name(r"DEMO LANMEDIA\TORRE > PORTAL WEB - ADMIN - WEB"), Some(n("DEMO LANMEDIA", "TORRE", "PORTAL WEB", "ADMIN", "WEB", "web")));
        assert_eq!(
            parse_item_name(r"DEMO LANMEDIA\TORRE > WINDOWS - ADMINISTRADOR - RDP"),
            Some(n("DEMO LANMEDIA", "TORRE", "WINDOWS", "ADMINISTRADOR", "RDP", "rdp"))
        );
        // Sin sede.
        assert_eq!(parse_item_name("CLIENTE EJEMPLO > FORTIGATE - ADMIN - VPN"), Some(n("CLIENTE EJEMPLO", "", "FORTIGATE", "ADMIN", "VPN", "")));
        // Protocolo raro y minúsculas.
        assert_eq!(parse_item_name(r"CLI\CPD_EKT > GRABADOR - sa - sql"), Some(n("CLI", "CPD_EKT", "GRABADOR", "sa", "SQL", "")));
        assert_eq!(parse_item_name(r"CLI\ACCESO > CONSOLA - ADMIN - .EXE"), Some(n("CLI", "ACCESO", "CONSOLA", "ADMIN", ".EXE", "")));
        // Equipo con « - » dentro.
        assert_eq!(parse_item_name(r"CLI\TORRE > ASC GRABADOR - ACTIVO - ROOT - SSH"), Some(n("CLI", "TORRE", "ASC GRABADOR - ACTIVO", "ROOT", "SSH", "ssh")));
        // Sin usuario o sin protocolo.
        assert_eq!(parse_item_name(r"CLI\TORRE > MICOLLAB - WEB"), Some(n("CLI", "TORRE", "MICOLLAB", "", "WEB", "web")));
        assert_eq!(parse_item_name(r"CLI\TORRE > MICOLLAB - ADMIN"), Some(n("CLI", "TORRE", "MICOLLAB", "ADMIN", "", "")));
        // Sedes con varios niveles y espacios de más.
        assert_eq!(
            parse_item_name(r"  CLI\NAVARRA\CPD  >  MX-ONE - MXONE_ADMIN - SSH "),
            Some(n("CLI", r"NAVARRA\CPD", "MX-ONE", "MXONE_ADMIN", "SSH", "ssh"))
        );
        // No siguen el formato.
        assert_eq!(parse_item_name(r"DEMO LANMEDIA\CONEXIONES"), None);
        assert_eq!(parse_item_name("Gmail personal"), None);
        assert_eq!(parse_item_name(" > X - Y - SSH"), None);
    }

    #[test]
    fn entrada_de_conexiones() {
        assert_eq!(connections_client(r"DEMO LANMEDIA\CONEXIONES"), Some("DEMO LANMEDIA".into()));
        assert_eq!(connections_client(r"CLIENTE EJEMPLO\conexiones"), Some("CLIENTE EJEMPLO".into()));
        assert_eq!(connections_client(r"DEMO\TORRE > CONEXIONES - X - SSH"), None);
        assert_eq!(connections_client("CONEXIONES"), None);
    }

    #[test]
    fn uris() {
        assert_eq!(parse_uri("SSH://10.1.2.3:1009"), Some(HostRef { scheme: "ssh".into(), host: "10.1.2.3".into(), port: Some(1009) }));
        assert_eq!(parse_uri("https://10.129.0.50/login"), Some(HostRef { scheme: "https".into(), host: "10.129.0.50".into(), port: None }));
        assert_eq!(parse_uri("10.129.10.10:22"), Some(HostRef { scheme: String::new(), host: "10.129.10.10".into(), port: Some(22) }));
        assert_eq!(parse_uri("10.129.10.10"), Some(HostRef { scheme: String::new(), host: "10.129.10.10".into(), port: None }));
        assert_eq!(parse_uri(""), None);
    }

    #[test]
    fn direcciones_en_texto() {
        let h = hosts_in("Conectar por RDP a 10.129.10.20 (o https://10.129.0.50:8443/admin) y no 999.1.1.1");
        assert_eq!(h.len(), 2);
        assert_eq!(h[0].host, "10.129.0.50");
        assert_eq!(h[0].port, Some(8443));
        assert_eq!(h[1].host, "10.129.10.20");
    }

    const DEMO: &str = "Guía de conexión DEMO LANMEDIA
【VOZ】
MX-ONE
IP 10.129.10.10, SSH puerto 22
DEMO LANMEDIA\\TORRE > MX-ONE - MXONE_ADMIN - SSH
-----
MICC
RDP a 10.129.10.20
DEMO LANMEDIA\\TORRE > MICC - LANMEDIA - RDP
-----

【SISTEMAS】
LINUX PRUEBAS
192.168.40.133
- DEMO LANMEDIA\\TORRE > LINUX - ROOT - SSH
-----
WINDOWS
Primero VPN con FortiClient + FortiToken, luego RDP a 10.129.10.20
DEMO LANMEDIA\\TORRE > WINDOWS - ADMINISTRADOR - RDP
-----
PORTAL WEB
https://10.129.0.50
DEMO LANMEDIA\\TORRE > PORTAL WEB - ADMIN - WEB
";

    #[test]
    fn nota_de_conexiones() {
        let s = parse_connections_note(DEMO);
        assert_eq!(s.len(), 3, "{s:#?}");
        // Lo que va antes de la primera cabecera.
        assert_eq!(s[0].title, "");
        assert_eq!(s[0].devices[0].title, "Guía de conexión DEMO LANMEDIA");
        assert_eq!(s[1].title, "VOZ");
        assert_eq!(s[1].devices.len(), 2);
        let mx = &s[1].devices[0];
        assert_eq!(mx.title, "MX-ONE");
        assert_eq!(mx.hosts, vec![HostRef { scheme: String::new(), host: "10.129.10.10".into(), port: None }]);
        assert_eq!(mx.entries, vec![r"DEMO LANMEDIA\TORRE > MX-ONE - MXONE_ADMIN - SSH".to_string()]);
        assert_eq!(mx.notes, vec!["IP 10.129.10.10, SSH puerto 22".to_string()]);
        assert!(!mx.vpn);
        assert_eq!(s[2].title, "SISTEMAS");
        assert_eq!(s[2].devices.len(), 3);
        assert_eq!(s[2].devices[0].entries, vec![r"DEMO LANMEDIA\TORRE > LINUX - ROOT - SSH".to_string()]);
        assert!(s[2].devices[1].vpn);
        assert_eq!(s[2].devices[2].hosts[0].scheme, "https");
    }

    #[test]
    fn nota_rara() {
        // Cabecera con texto en la misma línea, separadores largos y CRLF.
        let s = parse_connections_note(
            "【ACCESO】 VPN FortiClient\r\n──────────\r\nASC GRABADOR ACTIVO\r\n10.0.0.5:3389\r\nCLI\\ACCESO > GRABADOR - ADMIN - RDP\r\n\r\n",
        );
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].title, "ACCESO");
        assert_eq!(s[0].devices.len(), 2);
        assert!(s[0].devices[0].vpn);
        assert_eq!(s[0].devices[1].title, "ASC GRABADOR ACTIVO");
        assert_eq!(s[0].devices[1].hosts[0].port, Some(3389));
        assert!(parse_connections_note("").is_empty());
    }
}
