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
use serde::{Deserialize, Serialize};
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

fn dash_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\s+-\s*|\s*-\s+").unwrap())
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
    // 2.0: espacios repetidos no crean otro cliente («CLIENTE  EJEMPLO» = «CLIENTE EJEMPLO»).
    let squash = |x: &str| x.split_whitespace().collect::<Vec<_>>().join(" ");
    let (client, site) = match left.split_once('\\') {
        Some((c, s)) => (squash(c), squash(s.trim_matches('\\'))),
        None => (squash(left), String::new()),
    };
    if client.is_empty() {
        return None;
    }
    // Se parte por « - » (con espacio a algún lado; también «–» y «—»): «MX-ONE» no se rompe.
    let right = dash_re().replace_all(&right.replace(['–', '—'], "-"), " - ").into_owned();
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
    /// 2.1: entradas que van tras «DENTRO DEL RDP:» (programas, SQL, SSH que
    /// solo se alcanzan desde el escritorio remoto): no crean conexión y
    /// quedan colgadas de la conexión RDP del bloque.
    pub inner: Vec<String>,
    #[serde(skip)]
    in_inner: bool,
}

/// Una sección de la guía (`【VOZ】`, `【ACCESO】`…).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSection {
    /// Vacío para lo que va antes de la primera cabecera.
    pub title: String,
    pub devices: Vec<NoteDevice>,
}

/// Caracteres de adorno alrededor de una cabecera (`━━━ 【VOZ】 ━━━`).
const DECO: &str = r"[\s━─═\-=_*#·•~]*";

fn header_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    // 【VOZ】 y también [VOZ], con o sin líneas de adorno a los lados.
    R.get_or_init(|| Regex::new(&format!(r"^{DECO}(?:【\s*([^】]+?)\s*】|\[\s*([^\]]+?)\s*\]){DECO}(.*?){DECO}$")).unwrap())
}

/// `━━━━ VOZ ━━━━` (título entre líneas, sin corchetes).
fn ruled_header_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^\s*[━─═=]{3,}\s*([^━─═=\s][^━─═=]*?)\s*[━─═=]{3,}\s*$").unwrap())
}

fn sep_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^\s*[-–—─━═_=]{3,}\s*$").unwrap())
}

/// Código de página 850 (consola de Windows en España), bytes 0x80 a 0xFF.
const CP850: &str =
    "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u{ad}±‗¾¶§÷¸°¨·¹³²■\u{a0}";

/// Vuelve a los bytes que la consola de Windows (CP850) enseñó como caracteres.
fn cp850_bytes(line: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(line.len());
    for c in line.chars() {
        if c.is_ascii() {
            out.push(c as u8);
        } else {
            out.push(0x80 + CP850.chars().position(|x| x == c)? as u8);
        }
    }
    Some(out)
}

/// Lo mismo con Windows-1252 («Ã³» en vez de «ó»).
fn cp1252_bytes(line: &str) -> Option<Vec<u8>> {
    let (b, _, bad) = encoding_rs::WINDOWS_1252.encode(line);
    (!bad).then(|| b.into_owned())
}

/// Repara el texto UTF-8 que llega leído como CP850 o Windows-1252
/// (pasa al copiar la nota desde PowerShell: «━» sale «Ôöü», «ó» sale «├│»).
/// Línea a línea: solo cambia una línea si al deshacerlo queda UTF-8 válido
/// con algún carácter no ASCII; el texto correcto no se toca.
pub fn fix_mojibake(text: &str) -> String {
    if text.is_ascii() {
        return text.to_string();
    }
    let fix = |line: &str| -> String {
        if line.is_ascii() {
            return line.to_string();
        }
        for bytes in [cp850_bytes(line), cp1252_bytes(line)].into_iter().flatten() {
            if let Ok(s) = String::from_utf8(bytes) {
                if !s.is_ascii() && s != line {
                    return s;
                }
            }
        }
        line.to_string()
    };
    text.split('\n').map(fix).collect::<Vec<_>>().join("\n")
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
    // 2.1: también sin sede («CLIENTE > EQUIPO - USUARIO - SSH»).
    s.contains('>') && parse_item_name(s).is_some_and(|n| !n.protocol.is_empty())
}

fn inner_marker(s: &str) -> bool {
    let l = s.trim().trim_end_matches(':').trim().to_lowercase();
    l == "dentro del rdp" || l == "desde el rdp" || l == "dentro del escritorio remoto"
}

fn push_line(dev: &mut NoteDevice, raw: &str) {
    let line = strip_bullet(raw);
    if line.is_empty() {
        return;
    }
    if inner_marker(line) {
        dev.in_inner = true;
        return;
    }
    if entry_line(line) {
        let list = if dev.in_inner { &mut dev.inner } else { &mut dev.entries };
        if !list.iter().any(|e| e == line) {
            list.push(line.to_string());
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
    if !d.title.is_empty() || !d.entries.is_empty() || !d.inner.is_empty() {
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
    let text = fix_mojibake(text);
    let mut out = Vec::new();
    let mut sec = NoteSection::default();
    let mut dev = NoteDevice::default();
    for raw in text.lines() {
        let head = header_re()
            .captures(raw)
            .map(|c| {
                let t = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
                (t, c.get(3).map(|m| m.as_str().to_string()).unwrap_or_default())
            })
            .or_else(|| ruled_header_re().captures(raw).map(|c| (c[1].trim().to_string(), String::new())));
        if let Some((title, rest)) = head {
            // Una sección nueva cierra el equipo anterior aunque no haya «-----».
            close_device(&mut sec, &mut dev);
            close_section(&mut out, &mut sec);
            sec.title = title;
            push_line(&mut dev, &rest);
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

/// Lo que es un nombre pegado en la prueba de Ajustes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NameInfo {
    pub item: Option<ItemName>,
    /// Cliente, si es la entrada especial `CLIENTE\CONEXIONES`.
    pub connections: Option<String>,
}

pub fn name_info(name: &str) -> NameInfo {
    let name = fix_mojibake(name.trim());
    NameInfo { item: parse_item_name(&name), connections: connections_client(&name) }
}

// ---------- Cargar el árbol de Conexiones desde la bóveda (1.5.5) ----------

/// Lo que Drakode toma de cada entrada de la bóveda. La contraseña nunca
/// pasa por aquí: se lee aparte, al conectar.
#[derive(Debug, Clone, Default)]
pub struct VaultItem {
    pub id: String,
    pub name: String,
    pub username: String,
    pub uris: Vec<String>,
    /// Solo se usa en las entradas «CLIENTE\CONEXIONES».
    pub notes: String,
}

/// Una conexión que se creará en el árbol.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedConn {
    pub item_id: String,
    pub item_name: String,
    pub name: String,
    /// `CLIENTE/SEDE` (las carpetas del árbol).
    pub group: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    /// `ssh`, `rdp` o `web`.
    pub protocol: String,
    /// `generic`, `mxone`, `micollab` o `micc`.
    pub kind: String,
    pub url: String,
    pub notes: String,
    /// 2.1: credenciales de dentro del escritorio remoto (solo en RDP).
    #[serde(default)]
    pub inner: Vec<AccessEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPlan {
    pub conns: Vec<PlannedConn>,
    pub skipped: Vec<Skipped>,
    /// Clientes con guía «CONEXIONES».
    pub guides: Vec<String>,
    /// 2.0: lo de 【ACCESO】 de cada cliente (cómo entrar: VPN, token…) para la
    /// ficha y el menú del cliente. Sin contraseñas: solo texto y qué entradas usar.
    pub access: Vec<ClientAccess>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientAccess {
    pub client: String,
    pub text: String,
    pub entries: Vec<AccessEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AccessEntry {
    pub name: String,
    /// Id de la entrada en la bóveda (vacío si no se encontró).
    pub id: String,
}

/// 2.3: una entrada de la bóveda para elegirla de una lista. Nunca la contraseña.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntry {
    pub id: String,
    pub name: String,
    pub user: String,
    /// IP o nombre del equipo: de la entrada o de la guía del cliente; vacío si no consta.
    pub host: String,
    /// 0 si no consta.
    pub port: u16,
    pub url: String,
}

/// Las entradas con nombre, completadas con la IP que da la guía «CONEXIONES».
pub fn entries(items: &[VaultItem]) -> Vec<VaultEntry> {
    let plan = plan_import(items);
    let mut out: Vec<VaultEntry> = items
        .iter()
        .filter(|i| !i.name.trim().is_empty() && connections_client(&fix_mojibake(&i.name)).is_none())
        .map(|i| {
            if let Some(p) = plan.conns.iter().find(|p| p.item_id == i.id) {
                return VaultEntry {
                    id: i.id.clone(),
                    name: fix_mojibake(&i.name),
                    user: p.user.clone(),
                    host: p.host.clone(),
                    port: p.port,
                    url: p.url.clone(),
                };
            }
            let uri = i.uris.iter().find_map(|u| parse_uri(u).map(|h| (u, h)));
            let web = uri.as_ref().filter(|(_, h)| h.scheme.starts_with("http")).map(|(u, _)| (*u).clone()).unwrap_or_default();
            VaultEntry {
                id: i.id.clone(),
                name: fix_mojibake(&i.name),
                user: i.username.clone(),
                host: uri.as_ref().map(|(_, h)| h.host.clone()).unwrap_or_default(),
                port: uri.as_ref().and_then(|(_, h)| h.port).unwrap_or(0),
                url: web,
            }
        })
        .collect();
    out.sort_by_key(|e| e.name.to_lowercase());
    out
}

fn default_port(protocol: &str, scheme: &str) -> u16 {
    match (protocol, scheme) {
        ("web", "http") => 80,
        ("web", _) => 443,
        ("rdp", _) => 3389,
        _ => 22,
    }
}

fn kind_for(device: &str) -> &'static str {
    let d = device.to_uppercase().replace([' ', '_'], "-");
    if d.contains("MX-ONE") || d.contains("MXONE") {
        "mxone"
    } else if d.contains("MICOLLAB") {
        "micollab"
    } else if d.contains("MICC") {
        "micc"
    } else {
        "generic"
    }
}

fn same(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}

/// Monta las conexiones a partir de las entradas: carpetas cliente › sede,
/// equipo, usuario y protocolo del nombre; IP y puerto de la URI de la
/// entrada o, si no la tiene, de la guía «CLIENTE\CONEXIONES».
pub fn plan_import(items: &[VaultItem]) -> ImportPlan {
    let mut plan = ImportPlan::default();
    // Guías por cliente.
    let mut guides: Vec<(String, Vec<NoteSection>)> = Vec::new();
    for it in items {
        if let Some(c) = connections_client(&fix_mojibake(&it.name)) {
            plan.guides.push(c.clone());
            guides.push((c, parse_connections_note(&it.notes)));
        }
    }
    // 2.0: 【ACCESO】 de cada cliente.
    for (client, secs) in &guides {
        let mut text: Vec<String> = Vec::new();
        let mut entries: Vec<AccessEntry> = Vec::new();
        for sec in secs.iter().filter(|s| s.title.to_uppercase().contains("ACCESO")) {
            for d in &sec.devices {
                if !d.title.is_empty() {
                    text.push(d.title.clone());
                }
                for hst in &d.hosts {
                    let port = hst.port.map(|p| format!(":{p}")).unwrap_or_default();
                    let scheme = if hst.scheme.is_empty() { String::new() } else { format!("{}://", hst.scheme) };
                    text.push(format!("  {scheme}{}{port}", hst.host));
                }
                text.extend(d.notes.iter().map(|n| format!("  {n}")));
                for e in &d.entries {
                    let id = items.iter().find(|it| same(&fix_mojibake(&it.name), e)).map(|it| it.id.clone()).unwrap_or_default();
                    entries.push(AccessEntry { name: e.clone(), id });
                }
                text.push(String::new());
            }
        }
        while text.last().is_some_and(|l| l.is_empty()) {
            text.pop();
        }
        if !text.is_empty() || !entries.is_empty() {
            plan.access.push(ClientAccess { client: client.clone(), text: text.join("\n"), entries });
        }
    }
    // 2.1: entradas de «DENTRO DEL RDP:» (por cliente): no crean conexión.
    let inner_of = |client: &str, name: &str| -> Option<String> {
        guides
            .iter()
            .filter(|(c, _)| same(c, client))
            .flat_map(|(_, s)| s.iter().flat_map(|x| x.devices.iter()))
            .find(|d| d.inner.iter().any(|e| same(e, name)))
            .map(|d| d.title.clone())
    };
    for it in items {
        let name = fix_mojibake(it.name.trim());
        if connections_client(&name).is_some() {
            continue;
        }
        if let Some(n) = parse_item_name(&name) {
            if let Some(title) = inner_of(&n.client, &name) {
                plan.skipped
                    .push(Skipped { name: name.clone(), reason: format!("dentro del escritorio remoto de «{title}» (se copia desde esa conexión)") });
                continue;
            }
        }
        let Some(n) = parse_item_name(&name) else {
            continue; // Otras entradas de la bóveda (no siguen el formato): ni se mencionan.
        };
        if n.kind.is_empty() {
            let why = if n.protocol.is_empty() { "sin protocolo en el nombre".to_string() } else { format!("{} no es una conexión de Drakode", n.protocol) };
            plan.skipped.push(Skipped { name: name.clone(), reason: why });
            continue;
        }
        // Dirección: primero la URI de la entrada.
        let mut found: Option<HostRef> = it.uris.iter().filter_map(|u| parse_uri(u)).next();
        let mut notes: Vec<String> = Vec::new();
        // Si no, la guía del cliente: el equipo que nombra esta entrada, o el del mismo título.
        let guide = guides.iter().filter(|(c, _)| same(c, &n.client)).flat_map(|(_, s)| s.iter().flat_map(|x| x.devices.iter()));
        let dev = guide.clone().find(|d| d.entries.iter().any(|e| same(e, &name))).or_else(|| guide.clone().find(|d| same(&d.title, &n.device)));
        if let Some(d) = dev {
            if found.is_none() {
                // Con varias, la que encaje con el protocolo (https para web).
                found = d.hosts.iter().find(|h| (n.kind == "web") == h.scheme.starts_with("http")).or(d.hosts.first()).cloned();
            }
            if d.vpn {
                notes.push("Necesita VPN.".into());
            }
            notes.extend(d.notes.iter().cloned());
        }
        let Some(h) = found else {
            plan.skipped.push(Skipped { name: name.clone(), reason: "sin IP (ni en la entrada ni en CONEXIONES)".into() });
            continue;
        };
        let port = h.port.unwrap_or_else(|| default_port(&n.kind, &h.scheme));
        let url = if n.kind == "web" {
            let scheme = if h.scheme == "http" { "http" } else { "https" };
            let shown_port = h.port.map(|p| format!(":{p}")).unwrap_or_default();
            format!("{scheme}://{}{shown_port}", h.host)
        } else {
            String::new()
        };
        let mut group = n.client.clone();
        if !n.site.is_empty() {
            group = format!("{group}/{}", n.site.replace('\\', "/"));
        }
        let user = if it.username.trim().is_empty() { n.user.clone() } else { it.username.trim().to_string() };
        plan.conns.push(PlannedConn {
            item_id: it.id.clone(),
            item_name: name.clone(),
            name: n.device.clone(),
            group,
            host: h.host,
            port,
            user,
            protocol: n.kind.clone(),
            kind: kind_for(&n.device).into(),
            url,
            notes: notes.join("\n"),
            inner: if n.kind == "rdp" {
                dev.map(|d| {
                    d.inner
                        .iter()
                        .map(|e| AccessEntry {
                            name: e.clone(),
                            id: items.iter().find(|x| same(&fix_mojibake(&x.name), e)).map(|x| x.id.clone()).unwrap_or_default(),
                        })
                        .collect()
                })
                .unwrap_or_default()
            } else {
                Vec::new()
            },
        });
    }
    // Mismo equipo con varias entradas (usuarios o protocolos): se distinguen en el nombre.
    let dup: Vec<bool> = plan.conns.iter().map(|c| plan.conns.iter().filter(|o| o.group == c.group && same(&o.name, &c.name)).count() > 1).collect();
    for (c, d) in plan.conns.iter_mut().zip(dup) {
        if d {
            c.name = format!("{} · {} {}", c.name, c.user, c.protocol.to_uppercase());
        }
    }
    plan.conns.sort_by_key(|c| (c.group.to_lowercase(), c.name.to_lowercase()));
    plan
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dentro_del_rdp() {
        let note = "【SISTEMAS】\nWINDOWS GRABACIÓN 10.1.1.5\nCLI\\TORRE > GRABADOR - ADMIN - RDP\nDENTRO DEL RDP:\nCLI\\TORRE > CONSOLA - SA - SQL\nCLI > LINUX INTERNO - ROOT - SSH\n-----";
        let secs = parse_connections_note(note);
        let d = &secs[0].devices[0];
        assert_eq!(d.entries, vec![r"CLI\TORRE > GRABADOR - ADMIN - RDP".to_string()]);
        assert_eq!(d.inner.len(), 2);
        let it = |id: &str, name: &str| VaultItem { id: id.into(), name: name.into(), ..Default::default() };
        let items = vec![
            VaultItem { notes: note.into(), ..it("g", r"CLI\CONEXIONES") },
            it("1", r"CLI\TORRE > GRABADOR - ADMIN - RDP"),
            it("2", r"CLI\TORRE > CONSOLA - SA - SQL"),
            it("3", "CLI > LINUX INTERNO - ROOT - SSH"),
        ];
        let plan = plan_import(&items);
        assert_eq!(plan.conns.len(), 1, "la SSH de dentro no crea conexión");
        assert_eq!(plan.conns[0].inner.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["2", "3"]);
    }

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
        // 2.0: guiones largos, guion pegado a un lado y espacios dobles en el cliente.
        assert_eq!(parse_item_name(r"CLI  EJEMPLO\TORRE > MX-ONE – MXONE_ADMIN – SSH"), Some(n("CLI EJEMPLO", "TORRE", "MX-ONE", "MXONE_ADMIN", "SSH", "ssh")));
        assert_eq!(parse_item_name(r"CLI\TORRE > MX-ONE -MXONE_ADMIN- SSH"), Some(n("CLI", "TORRE", "MX-ONE", "MXONE_ADMIN", "SSH", "ssh")));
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

    /// La nota DEMO tal como la tiene Dany en Bitwarden.
    const DEMO_REAL: &str = "━━━━━━━━━━ 【VOZ】 ━━━━━━━━━━

MX-ONE

Conexión por SSH a la IP 10.129.10.10

DEMO LANMEDIA\\TORRE > MX-ONE - MXONE_ADMIN - SSH

----------------------------------------------------

MICC

Conexión por RDP a la IP 10.129.10.20

DEMO LANMEDIA\\TORRE > MICC - LANMEDIA - RDP

━━━━━━━━━━ 【SISTEMAS】 ━━━━━━━━━━

MAQUINA VIRTUAL LINUX

Conexión por SSH a la IP 192.168.40.133

DEMO LANMEDIA\\TORRE > LINUX - ROOT - SSH

----------------------------------------------------

WINDOWS

Conexión por RDP a la IP 10.129.10.20

DEMO LANMEDIA\\TORRE > WINDOWS - ADMINISTRADOR - RDP

----------------------------------------------------

PORTAL WEB

Conexión web a https://10.129.0.50

DEMO LANMEDIA\\TORRE > PORTAL WEB - ADMIN - WEB
";

    /// Texto UTF-8 visto en una consola CP850 (lo que pega PowerShell).
    fn as_cp850(s: &str) -> String {
        s.bytes().map(|b| if b < 0x80 { b as char } else { CP850.chars().nth((b - 0x80) as usize).unwrap() }).collect()
    }

    fn check_demo(s: &[NoteSection]) {
        assert_eq!(s.len(), 2, "{s:#?}");
        assert_eq!(s[0].title, "VOZ");
        assert_eq!(s[0].devices.iter().map(|d| d.title.as_str()).collect::<Vec<_>>(), ["MX-ONE", "MICC"]);
        assert_eq!(s[0].devices[1].hosts.len(), 1);
        assert_eq!(s[0].devices[1].entries, vec![r"DEMO LANMEDIA\TORRE > MICC - LANMEDIA - RDP".to_string()]);
        assert_eq!(s[1].title, "SISTEMAS");
        assert_eq!(s[1].devices.iter().map(|d| d.title.as_str()).collect::<Vec<_>>(), ["MAQUINA VIRTUAL LINUX", "WINDOWS", "PORTAL WEB"]);
        assert_eq!(s[1].devices[0].hosts[0].host, "192.168.40.133");
        assert_eq!(s[1].devices[0].notes, vec!["Conexión por SSH a la IP 192.168.40.133".to_string()]);
        assert_eq!(s[1].devices[2].hosts[0].scheme, "https");
    }

    #[test]
    fn nota_demo_real() {
        check_demo(&parse_connections_note(DEMO_REAL));
        // Con saltos de Windows.
        check_demo(&parse_connections_note(&DEMO_REAL.replace('\n', "\r\n")));
    }

    #[test]
    fn nota_demo_con_caracteres_raros() {
        let bad = as_cp850(DEMO_REAL);
        assert!(bad.contains("Ôöü") && bad.contains("├│"), "{bad}");
        check_demo(&parse_connections_note(&bad));
        // Windows-1252: «Ã³».
        let (b1252, _, _) = encoding_rs::WINDOWS_1252.decode(DEMO_REAL.as_bytes());
        check_demo(&parse_connections_note(&b1252));
    }

    #[test]
    fn reparar_no_toca_lo_correcto() {
        for ok in ["Conexión ñandú → ✓", "plain ascii", "【VOZ】", "Ç y ü sueltas"] {
            assert_eq!(fix_mojibake(ok), ok);
        }
        assert_eq!(fix_mojibake("Conexi├│n"), "Conexión");
        assert_eq!(fix_mojibake("ÒÇÉVOZÒÇæ"), "【VOZ】");
    }

    #[test]
    fn nombre_de_conexiones() {
        let i = name_info(r"DEMO LANMEDIA\CONEXIONES");
        assert_eq!(i.item, None);
        assert_eq!(i.connections.as_deref(), Some("DEMO LANMEDIA"));
        let i = name_info(r"DEMO LANMEDIA\TORRE > MX-ONE - MXONE_ADMIN - SSH");
        assert!(i.item.is_some() && i.connections.is_none());
    }

    #[test]
    fn cabecera_sin_corchetes() {
        let s = parse_connections_note("━━━ VOZ ━━━\nMX-ONE\n10.1.1.1\n═══ DATOS ═══\nSQL\n10.1.1.2");
        assert_eq!(s.iter().map(|x| x.title.as_str()).collect::<Vec<_>>(), ["VOZ", "DATOS"]);
    }

    fn item(id: &str, name: &str, user: &str, uri: &str) -> VaultItem {
        VaultItem {
            id: id.into(),
            name: name.into(),
            username: user.into(),
            uris: if uri.is_empty() { vec![] } else { vec![uri.into()] },
            notes: String::new(),
        }
    }

    #[test]
    fn plan_demo() {
        let mut guide = item("g", r"DEMO LANMEDIA\CONEXIONES", "", "");
        guide.notes = as_cp850(DEMO_REAL);
        let items = vec![
            guide,
            item("1", r"DEMO LANMEDIA\TORRE > MX-ONE - MXONE_ADMIN - SSH", "mxone_admin", ""),
            item("2", r"DEMO LANMEDIA\TORRE > MICC - LANMEDIA - RDP", "lanmedia", ""),
            item("3", r"DEMO LANMEDIA\TORRE > LINUX - ROOT - SSH", "dany", ""),
            item("4", r"DEMO LANMEDIA\TORRE > WINDOWS - ADMINISTRADOR - RDP", "", ""),
            item("5", r"DEMO LANMEDIA\TORRE > PORTAL WEB - ADMIN - WEB", "admin", ""),
            item("6", r"CLIENTE EJEMPLO\CPD > GRABADOR - SA - SQL", "sa", ""),
            item("7", r"CLIENTE EJEMPLO > FIREWALL - ADMIN - SSH", "admin", "SSH://10.9.9.9:1009"),
            item("8", r"CLIENTE EJEMPLO > SIN IP - ADMIN - RDP", "admin", ""),
            item("9", "Gmail personal", "yo", "https://mail.google.com"),
        ];
        let p = plan_import(&items);
        assert_eq!(p.guides, vec!["DEMO LANMEDIA".to_string()]);
        let by = |id: &str| p.conns.iter().find(|c| c.item_id == id).unwrap();
        assert_eq!(p.conns.len(), 6, "{p:#?}");
        let mx = by("1");
        assert_eq!(
            (mx.group.as_str(), mx.name.as_str(), mx.host.as_str(), mx.port, mx.kind.as_str()),
            ("DEMO LANMEDIA/TORRE", "MX-ONE", "10.129.10.10", 22, "mxone")
        );
        assert_eq!(by("2").kind, "micc");
        // LINUX se llama «MAQUINA VIRTUAL LINUX» en la guía: se encuentra por el nombre de la entrada.
        assert_eq!(by("3").host, "192.168.40.133");
        assert_eq!(by("3").user, "dany");
        // Sin usuario en la entrada: el del nombre.
        assert_eq!(by("4").user, "ADMINISTRADOR");
        assert_eq!((by("4").protocol.as_str(), by("4").port), ("rdp", 3389));
        assert_eq!(by("5").url, "https://10.129.0.50");
        assert_eq!(by("7").group, "CLIENTE EJEMPLO");
        assert_eq!((by("7").host.as_str(), by("7").port), ("10.9.9.9", 1009));
        assert_eq!(p.skipped.len(), 2);
        assert!(p.skipped.iter().any(|s| s.name.contains("SQL")));
        assert!(p.skipped.iter().any(|s| s.reason.starts_with("sin IP")));
    }

    #[test]
    fn plan_mismo_equipo_dos_usuarios() {
        let items = vec![item("1", r"C\S > MX-ONE - MXONE_ADMIN - SSH", "a", "10.0.0.1"), item("2", r"C\S > MX-ONE - ROOT - SSH", "root", "10.0.0.1")];
        let p = plan_import(&items);
        assert_eq!(p.conns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["MX-ONE · a SSH", "MX-ONE · root SSH"]);
    }

    /// 2.3: lista para enlazar a mano: con IP de la entrada o de la guía, sin la guía misma.
    #[test]
    fn lista_de_entradas() {
        let v = entries(&[
            item("1", r"CLI\TORRE > MX-ONE - admin - SSH", "admin", "ssh://10.1.1.1"),
            item("2", "Router viejo", "root", "https://10.1.1.2:8443/login"),
            VaultItem { notes: "x".into(), ..item("3", r"CLI\CONEXIONES", "", "") },
        ]);
        assert_eq!(v.len(), 2);
        assert_eq!((v[0].host.as_str(), v[0].port), ("10.1.1.1", 22));
        assert_eq!((v[1].host.as_str(), v[1].port, v[1].url.as_str()), ("10.1.1.2", 8443, "https://10.1.1.2:8443/login"));
    }
}
