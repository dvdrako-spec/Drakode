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

/// Deja un solo espacio entre palabras y ninguno en los extremos.
fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn dash_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\s+-\s*|\s*-\s+").unwrap())
}

/// 2.3: nombre sin «>» que se entiende igual: `CLIENTE\SEDE - EQUIPO - USUARIO - SSH`.
/// Solo con las cuatro partes justas y un protocolo al final; si no, hay duda.
fn without_arrow(name: &str) -> Option<(String, String)> {
    let name = dash_re().replace_all(&name.replace(['–', '—'], "-"), " - ").into_owned();
    let parts: Vec<&str> = name.split(" - ").map(str::trim).collect();
    match parts.as_slice() {
        [client, rest @ ..] if rest.len() == 3 && is_protocol(rest[2]) && parts.iter().all(|p| !p.is_empty()) => Some((client.to_string(), rest.join(" - "))),
        _ => None,
    }
}

/// Entiende el nombre de una entrada. `None` si no sigue el formato
/// (no lleva `>` o falta el equipo).
pub fn parse_item_name(name: &str) -> Option<ItemName> {
    let name = name.trim();
    let missing;
    let (left, right) = match name.split_once('>') {
        Some(x) => x,
        None => {
            missing = without_arrow(name)?;
            (missing.0.as_str(), missing.1.as_str())
        }
    };
    let left = left.trim();
    let right = right.trim();
    if left.is_empty() || right.is_empty() {
        return None;
    }
    // 2.0: espacios repetidos no crean otro cliente («CLIENTE  EJEMPLO» = «CLIENTE EJEMPLO»).
    let (client, site) = match left.split_once('\\') {
        Some((c, s)) => (squash(c), squash(s.trim_matches('\\'))),
        None => (squash(left), String::new()),
    };
    if client.is_empty() {
        return None;
    }
    // Se parte por « - » (con espacio a algún lado; también «–» y «—»): «MX-ONE» no se rompe.
    // 2.3: también los que ponen «>» en vez de guiones («CLI > PC > ANA > RDP»).
    let right = dash_re().replace_all(&right.replace(['–', '—'], "-").replace('>', " - "), " - ").into_owned();
    let mut parts: Vec<&str> = right.split(" - ").map(str::trim).filter(|p| !p.is_empty()).collect();
    // 2.3: protocolo y usuario al revés («PC - RDP - ANA»).
    if let [_, .., proto, last] = parts.as_mut_slice() {
        if is_protocol(proto) && !is_protocol(last) {
            std::mem::swap(proto, last);
        }
    }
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
    let client = squash(client);
    (last.trim().eq_ignore_ascii_case("CONEXIONES") && !client.is_empty()).then_some(client)
}

/// Una dirección sacada de un texto o de la URI de una entrada.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRef {
    /// `ssh`, `https`… si venía como URL; vacío si era una IP suelta.
    pub scheme: String,
    pub host: String,
    pub port: Option<u16>,
    /// 2.3: lo que va detrás en una URL (`/login?x=1`); vacío si no lleva nada.
    pub path: String,
}

fn url_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)\b([a-z][a-z0-9+.-]*)://(?:[^\s/@]*@)?([^\s/:?#]+)(?::(\d{1,5}))?([^\s]*)").unwrap())
}

/// La dirección de una URL encontrada con `url_re` (sin usuario ni contraseña si los llevaba).
fn url_host(c: &regex::Captures) -> HostRef {
    // En un texto, la URL puede ir seguida de un punto, una coma o un paréntesis.
    let path = c.get(4).map(|m| m.as_str().trim_end_matches(['.', ',', ';', ')', '»', '"'])).unwrap_or_default();
    HostRef {
        scheme: c[1].to_lowercase(),
        host: c[2].trim_end_matches(['.', ',', ';', ')', '»', '"']).to_string(),
        port: c.get(3).and_then(|p| p.as_str().parse().ok()),
        path: if path.starts_with(['/', '?']) && path != "/" { path.to_string() } else { String::new() },
    }
}

/// 2.3: de varias direcciones, la que va con el tipo de conexión: mejor con su
/// esquema, luego una sin esquema. Si solo hay de otro tipo (una entrada SSH
/// con `https://equipo:8443`) sirve el equipo, pero no su puerto.
fn pick_host(hosts: &[HostRef], kind: &str) -> Option<HostRef> {
    let fits = |h: &&HostRef| match kind {
        "web" => matches!(h.scheme.as_str(), "http" | "https"),
        "ssh" => matches!(h.scheme.as_str(), "ssh" | "sftp"),
        _ => h.scheme == kind,
    };
    hosts.iter().find(fits).or_else(|| hosts.iter().find(|h| h.scheme.is_empty())).cloned().or_else(|| {
        let h = hosts.first()?;
        Some(HostRef { host: h.host.clone(), ..Default::default() })
    })
}

fn ip_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?::(\d{1,5}))?\b").unwrap())
}

fn valid_ip(s: &str) -> bool {
    s.parse::<std::net::Ipv4Addr>().is_ok()
}

fn bad_scheme_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)^(ssh|sftp|rdp|https?)\s*:\s*/?\s*([^/\s].*)$").unwrap())
}

/// Lee la URI de una entrada: `SSH://10.1.1.1:1009`, `https://portal`, `10.1.1.1:22`…
pub fn parse_uri(uri: &str) -> Option<HostRef> {
    let uri = uri.trim();
    // «SSH:10.1.1.1» y «https:/portal»: sin las dos barras, pero se entiende.
    let fixed = bad_scheme_re().captures(uri).filter(|c| !c[2].chars().all(|x| x.is_ascii_digit())).map(|c| format!("{}://{}", &c[1], &c[2]));
    let uri = fixed.as_deref().unwrap_or(uri);
    if let Some(c) = url_re().captures(uri) {
        if c.get(0)?.start() == 0 {
            return Some(url_host(&c));
        }
    }
    let (host, port) = match uri.rsplit_once(':') {
        Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() => (h, p.parse().ok()),
        _ => (uri, None),
    };
    (!host.is_empty() && !host.contains(char::is_whitespace)).then(|| HostRef { scheme: String::new(), host: host.to_string(), port, path: String::new() })
}

/// Todas las direcciones (URL e IPv4) de una línea, sin repetir.
pub fn hosts_in(line: &str) -> Vec<HostRef> {
    let mut out: Vec<HostRef> = Vec::new();
    let mut taken: Vec<(usize, usize)> = Vec::new();
    for c in url_re().captures_iter(line) {
        let m = c.get(0).unwrap();
        taken.push((m.start(), m.end()));
        out.push(url_host(&c));
    }
    for c in ip_re().captures_iter(line) {
        let m = c.get(0).unwrap();
        if taken.iter().any(|(s, e)| m.start() >= *s && m.start() < *e) || !valid_ip(&c[1]) {
            continue;
        }
        out.push(HostRef { scheme: String::new(), host: c[1].to_string(), port: c.get(2).and_then(|p| p.as_str().parse().ok()), path: String::new() });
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

fn html_break_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)<\s*(?:br|/p|/div|/li|/tr|/h[1-6])\b[^>]*>").unwrap())
}

fn html_tag_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)</?(?:p|span|br|div|li|ul|ol|b|i|u|a|em|strong|font|table|tbody|tr|td|th|h[1-6]|pre|code|hr|img)\b[^>]*>").unwrap())
}

/// 2.3: la nota en texto normal. Las que vienen de Remote Desktop Manager
/// traen HTML (`<p>Conexión por SSH a la IP <span>…`).
pub fn plain_note(note: &str) -> String {
    let note = fix_mojibake(note);
    if !html_tag_re().is_match(&note) {
        return note.trim().to_string();
    }
    let t = html_break_re().replace_all(&note, "\n");
    let t = html_tag_re().replace_all(&t, "");
    let t = t.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&amp;", "&");
    t.lines().map(squash).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n")
}

fn word_re(kind: &str) -> &'static Regex {
    static R: OnceLock<[Regex; 4]> = OnceLock::new();
    let all = R.get_or_init(|| {
        [
            r"(?i)\b(?:ssh|sftp|putty)\b",
            r"(?i)\b(?:rdp|escritorio remoto|mstsc)\b",
            r"(?i)\b(?:web|https?|url|navegador|portal)\b",
            r"(?i)\b(?:ntp|dns|gateway|gw|puerta de enlace|m[aá]scara|proxy|syslog|snmp|sip|backup|vpn|forticlient)\b",
        ]
        .map(|p| Regex::new(p).unwrap())
    });
    match kind {
        "ssh" => &all[0],
        "rdp" => &all[1],
        "web" => &all[2],
        _ => &all[3],
    }
}

/// 2.3: la dirección de conexión que da la nota de una entrada. Con varias,
/// gana la que va tras «Conexión por SSH a la IP…» y pierden las de NTP, DNS…
/// Devuelve una, ninguna, o varias si no se sabe cuál es.
pub fn note_address(note: &str, kind: &str) -> Vec<HostRef> {
    let text = plain_note(note);
    let mut found: Vec<(i32, HostRef)> = Vec::new();
    for part in text.lines().flat_map(|l| l.split("///")) {
        let mut from = 0;
        let mut hosts: Vec<(usize, HostRef)> = hosts_in(part).into_iter().map(|h| (part.find(&h.host).unwrap_or(0), h)).collect();
        hosts.sort_by_key(|x| x.0);
        for (at, h) in hosts {
            let before = part.get(from..at).unwrap_or_default();
            from = at + h.host.len();
            let mut score = 0;
            if word_re(kind).is_match(before) {
                score += 4;
            }
            if ["ssh", "rdp", "web"].iter().any(|k| *k != kind && word_re(k).is_match(before)) {
                score -= 3;
            }
            if word_re("").is_match(before) {
                score -= 4;
            }
            if before.to_lowercase().trim_end_matches([' ', ':']).ends_with("ip") {
                score += 2;
            }
            match found.iter_mut().find(|(_, x)| x.host == h.host) {
                Some(x) if x.0 >= score => {}
                Some(x) => *x = (score, h),
                None => found.push((score, h)),
            }
        }
    }
    if found.len() > 1 {
        let top = found.iter().map(|x| x.0).max().unwrap_or(0);
        found.retain(|x| x.0 == top);
    }
    found.into_iter().map(|x| x.1).collect()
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
    let text = plain_note(text);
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
    /// 2.3: dirección que da la nota propia de las demás entradas, o varias si
    /// hay duda. Del resto de esa nota no se guarda nada.
    pub note_hosts: Vec<HostRef>,
    /// 2.3: si la entrada tiene nota (se lee de la bóveda al pedirla).
    pub has_note: bool,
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
    /// Id de la entrada en la bóveda, para abrirla y corregirla.
    pub id: String,
    pub name: String,
    pub reason: String,
    /// 2.3: true si hay algo que corregir en la bóveda; false si es normal que
    /// no se cargue (VPN, SQL, programas, credenciales de dentro del RDP).
    pub fix: bool,
}

/// 2.3: carpeta que en la bóveda aparece escrita de varias formas.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Merged {
    /// Ruta con la que queda (`CLIENTE` o `CLIENTE/SEDE`).
    pub folder: String,
    /// Las otras formas de escribir la última carpeta.
    pub variants: Vec<String>,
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
    /// 2.3: carpetas unidas (solo cambiaban mayúsculas o espacios).
    pub merged: Vec<Merged>,
    /// 2.3: colección leída; vacío si se leyó toda la bóveda.
    pub collection: String,
    /// 2.3: entradas de la bóveda que no tienen pinta de ser conexiones
    /// (solo al leerla entera): se cuentan, pero no se nombran.
    pub ignored: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientAccess {
    pub client: String,
    pub text: String,
    /// Las de 【ACCESO】 y, desde la 2.3, todas las VPN del cliente.
    pub entries: Vec<AccessEntry>,
    /// 2.3: el resto de usuarios y contraseñas que no son una conexión:
    /// programas, SQL y webs de dentro de un servidor, o sin dirección.
    pub creds: Vec<AccessEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AccessEntry {
    pub name: String,
    /// Id de la entrada en la bóveda (vacío si no se encontró).
    pub id: String,
    /// 2.3: el protocolo del nombre (`VPN`, `.EXE`, `SQL`…); vacío si no lo lleva.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    #[ts(optional, as = "Option<String>")]
    pub kind: String,
    /// 2.3: la entrada tiene una nota que leer.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub note: bool,
    /// 2.5: `team`: está en la bóveda de la empresa, no en la tuya.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    #[ts(optional, as = "Option<String>")]
    pub vault: String,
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
    let plan = plan_import(items, "");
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
            let uri = i.uris.iter().find_map(|u| parse_uri(u));
            // Se rehace sin el usuario ni la contraseña que pudiera llevar la dirección.
            let web = uri
                .as_ref()
                .filter(|h| h.scheme.starts_with("http"))
                .map(|h| format!("{}://{}{}{}", h.scheme, h.host, h.port.map(|p| format!(":{p}")).unwrap_or_default(), h.path))
                .unwrap_or_default();
            VaultEntry {
                id: i.id.clone(),
                name: fix_mojibake(&i.name),
                user: i.username.clone(),
                host: uri.as_ref().map(|h| h.host.clone()).unwrap_or_default(),
                port: uri.as_ref().and_then(|h| h.port).unwrap_or(0),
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

/// Compara textos sin contar mayúsculas (también Ñ y tildes) ni espacios repetidos.
fn same(a: &str, b: &str) -> bool {
    squash(a).to_lowercase() == squash(b).to_lowercase()
}

/// Lo mismo para nombres de entrada, sin contar tampoco el tipo de guion ni
/// los espacios alrededor de `\`, `>` y ` - `.
fn entry_key(name: &str) -> String {
    let n = dash_re().replace_all(&name.replace(['–', '—'], "-"), " - ").into_owned();
    let tight = |s: &str, sep: char| s.split(sep).map(str::trim).collect::<Vec<_>>().join(&sep.to_string());
    squash(&tight(&tight(&n, '\\'), '>')).to_lowercase()
}

/// 2.3: clave de una carpeta: sin mayúsculas ni espacios. «Nortebank » y
/// «NORTE BANK» son la misma.
pub fn folder_key(name: &str) -> String {
    name.chars().filter(|c| !c.is_whitespace()).flat_map(char::to_lowercase).collect()
}

fn folder_parts(group: &str) -> Vec<String> {
    group.split('/').map(squash).filter(|p| !p.is_empty()).collect()
}

/// 2.3: junta las carpetas que solo cambian en mayúsculas o espacios. En cada
/// nivel gana la forma más usada (a igualdad, la que va en mayúsculas).
/// Devuelve las rutas ya unificadas, en el mismo orden, y lo que se ha unido.
fn unify_groups(groups: &[String]) -> (Vec<String>, Vec<Merged>) {
    use std::collections::BTreeMap;
    // Clave de la ruta hasta ese nivel → formas de escribir su última carpeta.
    let mut seen: BTreeMap<Vec<String>, BTreeMap<String, usize>> = BTreeMap::new();
    let split: Vec<Vec<String>> = groups.iter().map(|g| folder_parts(g)).collect();
    let keys = |parts: &[String]| parts.iter().map(|p| folder_key(p)).collect::<Vec<_>>();
    for parts in &split {
        for n in 1..=parts.len() {
            *seen.entry(keys(&parts[..n])).or_default().entry(parts[n - 1].clone()).or_default() += 1;
        }
    }
    // BTreeMap va en orden y las mayúsculas van antes: en un empate se queda la primera.
    let best = |k: &[String]| -> String {
        let forms = &seen[k];
        let top = forms.values().max().copied().unwrap_or(0);
        forms.iter().find(|(_, n)| **n == top).map(|(f, _)| f.clone()).unwrap_or_default()
    };
    let path = |k: &[String]| (1..=k.len()).map(|n| best(&k[..n])).collect::<Vec<_>>().join("/");
    let merged = seen
        .iter()
        .filter(|(_, forms)| forms.len() > 1)
        .map(|(k, forms)| {
            let kept = best(k);
            Merged { folder: path(k), variants: forms.keys().filter(|f| **f != kept).cloned().collect() }
        })
        .collect();
    (split.iter().map(|p| path(&keys(p))).collect(), merged)
}

/// 2.3: la ruta `group` escrita como en `like` (las carpetas que se acaban de
/// cargar), nivel a nivel. Lo que no está allí se deja como está.
pub fn adopt_folders(group: &str, like: &[String]) -> String {
    let mine = folder_parts(group);
    let mut best: Vec<String> = Vec::new();
    for l in like {
        let theirs = folder_parts(l);
        let n = mine.iter().zip(&theirs).take_while(|(a, b)| folder_key(a) == folder_key(b)).count();
        if n > best.len() {
            best = theirs[..n].to_vec();
        }
    }
    if best.is_empty() {
        return group.to_string();
    }
    best.extend(mine[best.len()..].iter().cloned());
    best.join("/")
}

/// 2.3: ¿parece que quisieron escribir una conexión y no siguieron el formato?
/// Al leer toda la bóveda, evita sacar en la lista las entradas personales.
fn looks_like_conn(it: &VaultItem, name: &str) -> bool {
    let last = dash_re().split(name).last().unwrap_or_default();
    name.contains('>')
        || name.contains('\\')
        || (last != name && is_protocol(last))
        || it.uris.iter().filter_map(|u| parse_uri(u)).any(|h| matches!(h.scheme.as_str(), "ssh" | "rdp" | "sftp"))
}

/// 2.3: qué le falta a un nombre que `parse_item_name` no entiende.
fn format_problem(name: &str) -> String {
    match name.split_once('>') {
        Some((l, _)) if l.trim().trim_matches('\\').trim().is_empty() => "falta el cliente antes de «>»".into(),
        Some(_) => "falta el equipo después de «>»".into(),
        None => "falta «>» entre el cliente y el equipo: CLIENTE\\SEDE > EQUIPO - USUARIO - PROTOCOLO".into(),
    }
}

/// 2.3: por qué no se sabe el tipo de conexión de una entrada.
fn protocol_problem(n: &ItemName) -> String {
    if n.site.is_empty() && n.user.is_empty() && same(&n.device, "CONEXIONES") {
        return format!("la guía del cliente se escribe «{}\\CONEXIONES», con «\\» en vez de «>»", n.client);
    }
    if n.user.is_empty() {
        return "faltan el usuario y el protocolo al final ( - USUARIO - SSH, RDP o WEB)".into();
    }
    format!("acaba en «{}» y tiene que acabar en el protocolo: SSH, RDP o WEB", n.user)
}

/// Dirección de un equipo de la guía. 2.3: si el bloque trae varias («… 10.0.0.8
/// (HYPER-V)», «… 10.0.0.6 (GRABADOR)»), la de la línea que nombra a este equipo.
fn guide_host(d: &NoteDevice, n: &ItemName) -> Option<HostRef> {
    if d.hosts.len() > 1 {
        let words = |s: &str| format!(" {} ", s.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" "));
        let device = words(&n.device);
        let named: Vec<HostRef> = d.notes.iter().filter(|l| words(l).contains(&device)).flat_map(|l| hosts_in(l)).collect();
        if let Some(h) = pick_host(&named, &n.kind) {
            return Some(h);
        }
    }
    pick_host(&d.hosts, &n.kind)
}

/// 2.3: ¿es un protocolo mal tecleado («SHS», «RPD», «WEBS»)?
fn protocol_typo(word: &str) -> bool {
    let w = word.to_uppercase();
    let sorted = |s: &str| {
        let mut v: Vec<char> = s.chars().collect();
        v.sort_unstable();
        v
    };
    // Una letra de más: al quitarla queda el protocolo.
    let drops = |long: &str, short: &str| long.char_indices().any(|(i, c)| format!("{}{}", &long[..i], &long[i + c.len_utf8()..]) == short);
    ["SSH", "RDP", "WEB", "HTTP", "HTTPS"].iter().any(|p| {
        let swapped = w.chars().zip(p.chars()).filter(|(a, b)| a != b).count();
        sorted(&w) == sorted(p) || (w.chars().count() == p.len() && swapped == 1) || drops(&w, p) || drops(p, &w)
    })
}

/// 2.3: «EQUIPO - USUARIO - LO QUE SEA», sin dirección: no es una conexión, es un
/// usuario y contraseña de otra cosa. Se apunta ese final como tipo.
fn other_kind(n: &mut ItemName, it: &VaultItem) -> bool {
    let Some((device, user)) = n.device.rsplit_once(" - ").map(|(d, u)| (d.to_string(), u.to_string())) else { return false };
    // Si el final es el usuario de la entrada, lo que falta es el protocolo.
    let ends_in_user = !it.username.trim().is_empty() && same(&n.user, it.username.trim());
    if !n.protocol.is_empty() || !it.uris.is_empty() || ends_in_user || protocol_typo(&n.user) {
        return false;
    }
    n.protocol = std::mem::replace(&mut n.user, user);
    n.device = device;
    true
}

/// Monta las conexiones a partir de las entradas: carpetas cliente › sede,
/// equipo, usuario y protocolo del nombre; IP y puerto de la URI de la
/// entrada o, si no la tiene, de la guía «CLIENTE\CONEXIONES».
///
/// `collection`: la colección de la que salen (vacío: la bóveda entera).
pub fn plan_import(items: &[VaultItem], collection: &str) -> ImportPlan {
    let mut plan = ImportPlan { collection: collection.to_string(), ..Default::default() };
    let skip = |it: &VaultItem, name: &str, reason: String, fix: bool| Skipped { id: it.id.clone(), name: name.to_string(), reason, fix };
    let by_name: std::collections::HashMap<String, &VaultItem> = items.iter().rev().map(|it| (entry_key(&fix_mojibake(&it.name)), it)).collect();
    // Referencia a una entrada: nombre, id y si tiene nota (nunca la contraseña).
    let entry = |name: &str| {
        let it = by_name.get(&entry_key(name));
        AccessEntry {
            name: name.to_string(),
            id: it.map(|i| i.id.clone()).unwrap_or_default(),
            kind: parse_item_name(name).map(|n| n.protocol).unwrap_or_default(),
            note: it.is_some_and(|i| i.has_note),
            ..Default::default()
        }
    };
    // 2.3: lo que no es una conexión, para no perderlo: (cliente, sede, equipo, entrada).
    let mut creds: Vec<(ItemName, AccessEntry)> = Vec::new();
    // Equipo y bloque de la guía de cada conexión, en el orden de `plan.conns`.
    let mut origin: Vec<(ItemName, Option<&NoteDevice>)> = Vec::new();
    // Guías por cliente.
    let mut guides: Vec<(String, Vec<NoteSection>)> = Vec::new();
    for it in items {
        if let Some(c) = connections_client(&fix_mojibake(&it.name)) {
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
                    text.push(format!("  {scheme}{}{port}{}", hst.host, hst.path));
                }
                text.extend(d.notes.iter().map(|n| format!("  {n}")));
                for e in &d.entries {
                    entries.push(entry(e));
                }
                text.push(String::new());
            }
        }
        while text.last().is_some_and(|l| l.is_empty()) {
            text.pop();
        }
        if !text.is_empty() || !entries.is_empty() {
            plan.access.push(ClientAccess { client: client.clone(), text: text.join("\n"), entries, creds: Vec::new() });
        }
    }
    // 2.1: entradas de «DENTRO DEL RDP:» (por cliente): no crean conexión.
    let inner_of = |client: &str, name: &str| -> Option<String> {
        guides
            .iter()
            .filter(|(c, _)| folder_key(c) == folder_key(client))
            .flat_map(|(_, s)| s.iter().flat_map(|x| x.devices.iter()))
            .find(|d| d.inner.iter().any(|e| entry_key(e) == entry_key(name)))
            .map(|d| d.title.clone())
    };
    for it in items {
        let name = fix_mojibake(it.name.trim());
        if connections_client(&name).is_some() {
            continue;
        }
        let Some(mut n) = parse_item_name(&name) else {
            // En la colección de clientes todo debería ser una conexión; en la
            // bóveda entera solo se nombra lo que lo parece.
            if !collection.is_empty() || looks_like_conn(it, &name) {
                plan.skipped.push(skip(it, &name, format_problem(&name), true));
            } else {
                plan.ignored += 1;
            }
            continue;
        };
        if let Some(title) = inner_of(&n.client, &name) {
            creds.push((n, AccessEntry { id: it.id.clone(), ..entry(&name) }));
            plan.skipped.push(skip(it, &name, format!("dentro del escritorio remoto de «{title}» (se copia desde esa conexión)"), false));
            continue;
        }
        if n.kind.is_empty() {
            let other = other_kind(&mut n, it);
            let (why, fix) = if n.protocol.is_empty() {
                (protocol_problem(&n), true)
            } else if other {
                (format!("«{}» no es SSH, RDP ni WEB: su usuario y contraseña salen en la página del cliente", n.protocol), false)
            } else {
                (format!("{} no es una conexión de Drakode", n.protocol), false)
            };
            let kind = n.protocol.clone();
            creds.push((n, AccessEntry { id: it.id.clone(), kind, ..entry(&name) }));
            plan.skipped.push(skip(it, &name, why, fix));
            continue;
        }
        // Dirección: primero la URI de la entrada.
        let uris: Vec<HostRef> = it.uris.iter().filter_map(|u| parse_uri(u)).collect();
        let mut found = pick_host(&uris, &n.kind);
        // 2.3: «… - RDP» con solo la página de un portal (https://portal/RDWeb): se abre como web.
        let portal = n.kind == "rdp" && uris.iter().all(|h| h.scheme.starts_with("http")) && uris.iter().any(|h| !h.path.is_empty());
        if portal {
            n.kind = "web".into();
            found = uris.iter().find(|h| !h.path.is_empty()).cloned();
        }
        let mut notes: Vec<String> = Vec::new();
        // Si no, la guía del cliente: el equipo que nombra esta entrada, o el del mismo título.
        // El nombre exacto de la entrada vale en la guía de cualquier cliente (a
        // veces la guía escribe el cliente de otra forma); el título, solo en la suya.
        let mut all = guides.iter().flat_map(|(c, s)| s.iter().flat_map(move |x| x.devices.iter().map(move |d| (c, d))));
        let mut own = guides.iter().filter(|(c, _)| folder_key(c) == folder_key(&n.client)).flat_map(|(_, s)| s.iter().flat_map(|x| x.devices.iter()));
        let key = entry_key(&name);
        let dev = all.find(|(_, d)| d.entries.iter().any(|e| entry_key(e) == key)).map(|(_, d)| d).or_else(|| own.find(|d| same(&d.title, &n.device)));
        if let Some(d) = dev {
            if found.is_none() {
                found = guide_host(d, &n);
            }
            if d.vpn {
                notes.push("Necesita VPN.".into());
            }
            notes.extend(d.notes.iter().cloned());
        }
        // 2.3: por último, la nota de la propia entrada, si no deja dudas.
        let mut several = false;
        if found.is_none() {
            let mut hosts: Vec<&str> = it.note_hosts.iter().map(|h| h.host.as_str()).collect();
            hosts.sort_unstable();
            hosts.dedup();
            several = hosts.len() > 1;
            if !several {
                found = pick_host(&it.note_hosts, &n.kind);
            }
        }
        let Some(h) = found else {
            let (why, fix) = if several {
                ("su nota tiene varias direcciones: pon la buena en la URI de la entrada", true)
            } else if n.kind == "web" {
                ("web sin dirección: se entra desde dentro de un servidor", false)
            } else {
                ("sin IP: ponla en la URI de la entrada, en su nota o en la nota CONEXIONES del cliente", true)
            };
            creds.push((n, AccessEntry { id: it.id.clone(), ..entry(&name) }));
            plan.skipped.push(skip(it, &name, why.into(), fix));
            continue;
        };
        // «… - HTTP» sin esquema en la URI es http, no https.
        let scheme = if h.scheme == "http" || (h.scheme.is_empty() && n.protocol == "HTTP") { "http" } else { "https" };
        let port = h.port.unwrap_or_else(|| default_port(&n.kind, scheme));
        let url = if n.kind == "web" {
            let shown_port = h.port.map(|p| format!(":{p}")).unwrap_or_default();
            format!("{scheme}://{}{shown_port}{}", h.host, h.path)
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
            inner: if n.kind == "rdp" { dev.map(|d| d.inner.iter().map(|e| entry(e)).collect()).unwrap_or_default() } else { Vec::new() },
        });
        origin.push((n, dev));
    }
    // 2.3: programas, SQL y webs de dentro de un servidor, con el escritorio
    // remoto de ese servidor: el del mismo bloque de la guía o el del mismo
    // equipo («MICC-01 CONSOLA - … - .EXE» va con «MICC-01 - … - RDP»).
    for (c, (n, dev)) in plan.conns.iter_mut().zip(&origin).filter(|(c, _)| c.protocol == "rdp") {
        for (cred, e) in creds.iter().filter(|(k, _)| k.kind == "web" || (k.kind.is_empty() && !matches!(k.protocol.as_str(), "" | "VPN" | "TELNET"))) {
            let block = dev.is_some_and(|d| d.entries.iter().any(|x| entry_key(x) == entry_key(&e.name)));
            let place = folder_key(&cred.client) == folder_key(&n.client)
                && (cred.site.is_empty() || n.site.is_empty() || folder_key(&cred.site) == folder_key(&n.site));
            let (server, inside) = (squash(&n.device).to_lowercase(), squash(&cred.device).to_lowercase());
            let device = inside == server || inside.starts_with(&format!("{server} "));
            if (block || (place && device)) && !c.inner.iter().any(|x| x.id == e.id) {
                c.inner.push(e.clone());
            }
        }
    }
    // Las VPN, con el acceso del cliente; lo demás, en su propia lista.
    for (n, e) in creds {
        let i = plan.access.iter().position(|a| folder_key(&a.client) == folder_key(&n.client)).unwrap_or_else(|| {
            plan.access.push(ClientAccess { client: n.client.clone(), ..Default::default() });
            plan.access.len() - 1
        });
        let a = &mut plan.access[i];
        if a.entries.iter().any(|x| x.id == e.id) {
            continue;
        }
        if n.protocol == "VPN" { &mut a.entries } else { &mut a.creds }.push(e);
    }
    // 2.3: una sola carpeta por cliente y por sede aunque cambien mayúsculas o espacios.
    let (groups, merged) = unify_groups(&plan.conns.iter().map(|c| c.group.clone()).collect::<Vec<_>>());
    for (c, g) in plan.conns.iter_mut().zip(&groups) {
        c.group = g.clone();
    }
    plan.merged = merged;
    // La guía y el acceso, con el mismo nombre de cliente que su carpeta.
    for (client, _) in &guides {
        let name = adopt_folders(client, &groups);
        if !plan.guides.contains(&name) {
            plan.guides.push(name);
        }
    }
    for a in std::mem::take(&mut plan.access) {
        let client = adopt_folders(&a.client, &groups);
        match plan.access.iter_mut().find(|x| folder_key(&x.client) == folder_key(&client)) {
            // Dos guías del mismo cliente: se juntan.
            Some(x) => {
                x.text = [x.text.as_str(), a.text.as_str()].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>().join("\n\n");
                x.entries.extend(a.entries);
                x.creds.extend(a.creds);
            }
            None => plan.access.push(ClientAccess { client, ..a }),
        }
    }
    // Mismo equipo con varias entradas (usuarios o protocolos): se distinguen en el nombre.
    let dup: Vec<bool> = plan.conns.iter().map(|c| plan.conns.iter().filter(|o| o.group == c.group && same(&o.name, &c.name)).count() > 1).collect();
    for (c, d) in plan.conns.iter_mut().zip(dup) {
        if d {
            c.name = format!("{} · {} {}", c.name, c.user, c.protocol.to_uppercase());
        }
    }
    plan.conns.sort_by_key(|c| (c.group.to_lowercase(), c.name.to_lowercase()));
    plan.skipped.sort_by_key(|s| (!s.fix, s.name.to_lowercase()));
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
        let plan = plan_import(&items, "");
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
        assert_eq!(parse_uri("SSH://10.1.2.3:1009"), Some(HostRef { scheme: "ssh".into(), host: "10.1.2.3".into(), port: Some(1009), path: String::new() }));
        assert_eq!(
            parse_uri("https://10.129.0.50/login"),
            Some(HostRef { scheme: "https".into(), host: "10.129.0.50".into(), port: None, path: "/login".into() })
        );
        assert_eq!(parse_uri("10.129.10.10:22"), Some(HostRef { scheme: String::new(), host: "10.129.10.10".into(), port: Some(22), path: String::new() }));
        assert_eq!(parse_uri("10.129.10.10"), Some(HostRef { scheme: String::new(), host: "10.129.10.10".into(), port: None, path: String::new() }));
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
        assert_eq!(mx.hosts, vec![HostRef { scheme: String::new(), host: "10.129.10.10".into(), port: None, path: String::new() }]);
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
            ..Default::default()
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
        let p = plan_import(&items, "");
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
        assert!(p.skipped.iter().any(|s| s.reason.starts_with("sin IP:")));
    }

    #[test]
    fn plan_mismo_equipo_dos_usuarios() {
        let items = vec![item("1", r"C\S > MX-ONE - MXONE_ADMIN - SSH", "a", "10.0.0.1"), item("2", r"C\S > MX-ONE - ROOT - SSH", "root", "10.0.0.1")];
        let p = plan_import(&items, "");
        assert_eq!(p.conns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["MX-ONE · a SSH", "MX-ONE · root SSH"]);
    }

    /// 2.3: lista para enlazar a mano: con IP de la entrada o de la guía, sin la guía misma.
    #[test]
    fn lista_de_entradas() {
        let v = entries(&[
            item("1", r"CLI\TORRE > MX-ONE - admin - SSH", "admin", "ssh://10.1.1.1"),
            item("2", "Router viejo", "root", "https://ana:clave@10.1.1.2:8443/login"),
            VaultItem { notes: "x".into(), ..item("3", r"CLI\CONEXIONES", "", "") },
        ]);
        assert_eq!(v.len(), 2);
        assert_eq!((v[0].host.as_str(), v[0].port), ("10.1.1.1", 22));
        assert_eq!((v[1].host.as_str(), v[1].port, v[1].url.as_str()), ("10.1.1.2", 8443, "https://10.1.1.2:8443/login"));
    }

    #[test]
    fn plan_junta_carpetas() {
        let mut guide = item("g", r"cliente  ñ\CONEXIONES", "", "");
        guide.notes = "【ACCESO】\nVPN FortiClient\n-----\n【VOZ】\nMX-ONE\n10.0.0.9\nCLIENTE Ñ\\TORRE>MX-ONE – ADMIN – SSH".into();
        let items = vec![
            guide,
            item("1", r"CLIENTE Ñ\TORRE > MX-ONE - ADMIN - SSH", "a", ""),
            item("2", r"Cliente Ñ\Torre > MICC - ADMIN - RDP", "a", "10.0.0.2"),
            item("3", r"CLIENTEÑ \ TORRE > OAS - ADMIN - SSH", "a", "10.0.0.3"),
            item("4", r"CLIENTE Ñ\CPD > OAS - ADMIN - SSH", "a", "10.0.0.4"),
            item("5", r"OTRO\TORRE > OAS - ADMIN - SSH", "a", "10.0.0.5"),
        ];
        let p = plan_import(&items, "CLIENTES");
        let g = |id: &str| p.conns.iter().find(|c| c.item_id == id).unwrap().group.clone();
        assert_eq!([g("1"), g("2"), g("3")], ["CLIENTE Ñ/TORRE", "CLIENTE Ñ/TORRE", "CLIENTE Ñ/TORRE"]);
        assert_eq!([g("4"), g("5")], ["CLIENTE Ñ/CPD", "OTRO/TORRE"]);
        // La guía se aplica aunque el cliente y la entrada estén escritos de otra forma.
        assert_eq!(p.conns.iter().find(|c| c.item_id == "1").unwrap().host, "10.0.0.9");
        assert_eq!(p.guides, ["CLIENTE Ñ"]);
        assert_eq!(p.access[0].client, "CLIENTE Ñ");
        let m: Vec<_> = p.merged.iter().map(|m| (m.folder.as_str(), m.variants.len())).collect();
        assert_eq!(m, [("CLIENTE Ñ", 2), ("CLIENTE Ñ/TORRE", 1)]);
    }

    #[test]
    fn guia_con_varias_ip_en_un_equipo() {
        let e = |id: &str, name: &str, notes: &str| VaultItem { id: id.into(), name: name.into(), notes: notes.into(), ..Default::default() };
        let guide = "【VOZ】\nGRABADOR\nConexion por RDP a la IP 10.0.0.8 (SERVER HYPER-V)\nConexion por RDP a la IP 10.0.0.6 (SERVER GRABADOR)\n\nCLI > GRABADOR - ADMIN - RDP\nCLI > GRABADOR PROGRAMA - ADMIN - .EXE\n";
        let items = [e("g", "CLI\\CONEXIONES", guide), e("1", "CLI > GRABADOR - ADMIN - RDP", ""), e("2", "CLI > GRABADOR PROGRAMA - ADMIN - .EXE", "")];
        let plan = plan_import(&items, "CLIENTES");
        assert_eq!(plan.conns[0].host, "10.0.0.6");
        assert_eq!(plan.conns[0].inner.len(), 1);
    }

    #[test]
    fn finales_que_no_son_protocolo() {
        let it = |id: &str, name: &str, user: &str, uris: &[&str]| VaultItem {
            id: id.into(),
            name: name.into(),
            username: user.into(),
            uris: uris.iter().map(|u| u.to_string()).collect(),
            ..Default::default()
        };
        let items = [
            it("1", "CLI > BUZON - SOPORTE - LICENCIAS WEB2", "soporte", &[]),
            it("2", "CLI > PC - ANA - RPD", "ana", &[]),
            it("3", "CLI > PC - PLANTA 2 - ANA", "ana", &[]),
            it("4", "CLI > PC - ANA - ESCRITORIO", "ana", &["10.0.0.5"]),
        ];
        let plan = plan_import(&items, "CLIENTES");
        assert!(plan.conns.is_empty());
        let mut fix: Vec<(&str, bool)> = plan.skipped.iter().map(|s| (s.id.as_str(), s.fix)).collect();
        fix.sort_unstable();
        assert_eq!(fix, [("1", false), ("2", true), ("3", true), ("4", true)]);
        let c = &plan.access[0].creds;
        assert_eq!(c.len(), 4);
        assert!(c.iter().any(|e| e.id == "1" && e.kind == "LICENCIAS WEB2"));
    }

    #[test]
    fn carpetas_que_ya_estaban() {
        let like = ["NORTEBANK/TORRE".to_string(), "OTRO".to_string()];
        assert_eq!(adopt_folders("Nortebank/torre/Mis cosas", &like), "NORTEBANK/TORRE/Mis cosas");
        assert_eq!(adopt_folders("norte bank", &like), "NORTEBANK");
        assert_eq!(adopt_folders("Casa / Lab", &like), "Casa / Lab");
        assert_eq!(adopt_folders("", &like), "");
    }

    #[test]
    fn no_se_cargan() {
        let items = vec![
            item("1", r"CLI\TORRE MX-ONE - ADMIN - SSH", "a", "10.0.0.1"),
            item("2", r"CLI\TORRE > MX-ONE - ADMIN - SHH", "a", "10.0.0.1"),
            item("3", r"CLI\TORRE > MX-ONE", "a", "10.0.0.1"),
            item("4", r"CLI\TORRE >", "a", "10.0.0.1"),
            item("5", r"CLI > CONEXIONES", "", ""),
            item("6", r"CLI > FORTIGATE - ADMIN - VPN", "a", ""),
            item("7", r"CLI > SERVIDOR - ADMIN - RDP", "a", ""),
            item("8", "Gmail personal", "yo", "https://mail.google.com"),
            item("9", "Servidor viejo", "root", "ssh://10.0.0.8"),
        ];
        let whole = plan_import(&items, "");
        let why = |id: &str| whole.skipped.iter().find(|s| s.id == id).map(|s| (s.reason.clone(), s.fix));
        assert!(whole.conns.is_empty());
        assert!(why("1").unwrap().0.starts_with("falta «>»"));
        assert!(why("2").unwrap().0.contains("«SHH»"));
        assert!(why("3").unwrap().0.starts_with("faltan el usuario y el protocolo"));
        assert!(why("4").unwrap().0.starts_with("falta el equipo"));
        assert!(why("5").unwrap().0.contains(r"«CLI\CONEXIONES»"));
        assert!(!why("6").unwrap().1, "una VPN no hay que corregirla");
        assert!(why("7").unwrap().1);
        assert!(why("9").is_some());
        // Lo personal no se nombra al leer la bóveda entera…
        assert_eq!((why("8"), whole.ignored), (None, 1));
        // …pero en la colección de clientes sobra y se avisa.
        let col = plan_import(&items, "CLIENTES");
        assert_eq!((col.skipped.len(), col.ignored), (9, 0));
        // Primero lo que hay que corregir.
        assert!(!col.skipped.last().unwrap().fix);
    }

    #[test]
    fn direcciones_segun_el_tipo() {
        let two = |id: &str, name: &str, uris: &[&str]| VaultItem { uris: uris.iter().map(|u| u.to_string()).collect(), ..item(id, name, "a", "") };
        let items = vec![
            two("1", "C > A - ADMIN - HTTP", &["10.0.0.1"]),
            two("2", "C > B - ADMIN - WEB", &["https://10.0.0.2/login?x=1"]),
            two("3", "C > D - ADMIN - SSH", &["https://10.0.0.3:8443", "ssh://10.0.0.4:1009"]),
            two("4", "C > E - ADMIN - SSH", &["https://10.0.0.5:8443"]),
            two("5", "C > F - ADMIN - WEB", &["10.0.0.6:8443"]),
            two("6", "C > G - ADMIN - WEB", &["https://ana:clave@10.0.0.7/"]),
        ];
        let p = plan_import(&items, "");
        let by = |id: &str| {
            let c = p.conns.iter().find(|c| c.item_id == id).unwrap();
            (c.host.as_str(), c.port, c.url.as_str())
        };
        assert_eq!(by("1"), ("10.0.0.1", 80, "http://10.0.0.1"));
        assert_eq!(by("2"), ("10.0.0.2", 443, "https://10.0.0.2/login?x=1"));
        assert_eq!(by("3"), ("10.0.0.4", 1009, ""));
        assert_eq!(by("4"), ("10.0.0.5", 22, ""));
        assert_eq!(by("5"), ("10.0.0.6", 8443, "https://10.0.0.6:8443"));
        assert_eq!(by("6"), ("10.0.0.7", 443, "https://10.0.0.7"));
        let h = hosts_in("Entrar en https://10.0.0.8/admin). Luego https://10.0.0.9.");
        assert_eq!((h[0].path.as_str(), h[1].host.as_str()), ("/admin", "10.0.0.9"));
    }

    #[test]
    fn direccion_en_la_nota_de_la_entrada() {
        let noted = |id: &str, name: &str, note: &str| VaultItem { note_hosts: hosts_in(note), ..item(id, name, "a", "") };
        let items = vec![
            noted("1", "C > A - ADMIN - SSH", "Entrar a 10.0.0.1:1009 desde la VPN"),
            noted("2", "C > B - ADMIN - RDP", "10.0.0.2 o por 10.0.0.3"),
            noted("3", "C > D - ADMIN - WEB", "sin nada"),
            item("4", "C > E - ADMIN - SSH", "a", "SSH:192.168.1.4"),
            item("5", "C > PORTAL - ANA - RDP", "a", "https://portal.ejemplo.com/RDWeb"),
            item("6", "C DE X > F - ADMIN - SSH", "a", ""),
            VaultItem { notes: "【VOZ】\nF\n10.0.0.6\nC DE X > F - ADMIN - SSH".into(), ..item("g", r"C X\CONEXIONES", "", "") },
        ];
        let p = plan_import(&items, "CLIENTES");
        let by = |id: &str| p.conns.iter().find(|c| c.item_id == id).map(|c| (c.host.as_str(), c.port, c.protocol.as_str()));
        assert_eq!(by("1"), Some(("10.0.0.1", 1009, "ssh")));
        assert_eq!((by("2"), by("3")), (None, None));
        assert!(p.skipped.iter().any(|s| s.id == "2" && s.reason.contains("varias direcciones")));
        assert_eq!(by("4"), Some(("192.168.1.4", 22, "ssh")));
        assert_eq!(by("5"), Some(("portal.ejemplo.com", 443, "web")));
        assert_eq!(by("6"), Some(("10.0.0.6", 22, "ssh")));
        // Un equipo con puerto no es un esquema mal escrito.
        assert_eq!(parse_uri("ssh:22").map(|h| (h.host, h.port)), Some(("ssh".into(), Some(22))));
    }

    #[test]
    fn nota_con_varias_direcciones() {
        let html =
            "<p>Conexión por SSH a la IP <span >10.0.0.1</span><span > /// Detalles: </span><span >NTP: hora.ejemplo.es </span><span >10.0.0.2</span></p>";
        assert_eq!(plain_note(html), "Conexión por SSH a la IP 10.0.0.1 /// Detalles: NTP: hora.ejemplo.es 10.0.0.2");
        let one = |note: &str, kind: &str| note_address(note, kind).iter().map(|h| format!("{}:{}", h.host, h.port.unwrap_or(0))).collect::<Vec<_>>();
        assert_eq!(one(html, "ssh"), ["10.0.0.1:0"]);
        assert_eq!(one("RDP a 10.0.0.3:3390 y SSH a 10.0.0.4", "rdp"), ["10.0.0.3:3390"]);
        assert_eq!(one("RDP a 10.0.0.3 y SSH a 10.0.0.4", "ssh"), ["10.0.0.4:0"]);
        assert_eq!(one("IP: 10.0.0.5<br>DNS 10.0.0.6<br>Gateway 10.0.0.7", "rdp"), ["10.0.0.5:0"]);
        assert_eq!(one("10.0.0.8 o 10.0.0.9", "ssh").len(), 2);
        assert_eq!(one("solo texto", "ssh").len(), 0);
        // Un «<» suelto no es HTML.
        assert_eq!(plain_note("si tarda < 5 s\nok"), "si tarda < 5 s\nok");
    }

    #[test]
    fn nombres_que_se_entienden_igual() {
        assert_eq!(parse_item_name("CLI > PC > ANA > RDP"), Some(n("CLI", "", "PC", "ANA", "RDP", "rdp")));
        assert_eq!(parse_item_name(r"CLI\TORRE - PC - ANA - WEB"), Some(n("CLI", "TORRE", "PC", "ANA", "WEB", "web")));
        assert_eq!(parse_item_name("CLI > PC - RDP - ana"), Some(n("CLI", "", "PC", "ana", "RDP", "rdp")));
        assert_eq!(parse_item_name("Banco - tarjeta - pin"), None);
    }

    #[test]
    fn credenciales_que_no_son_conexion() {
        let noted = |id: &str, name: &str| VaultItem { has_note: true, ..item(id, name, "a", "") };
        let items = vec![
            item("1", r"CLI\TORRE > MICC-01 - ADMIN - RDP", "a", "10.0.0.1"),
            item("2", r"CLI\TORRE > MICC-01 CONSOLA - SA - .EXE", "a", ""),
            item("3", r"CLI\TORRE > MICC-010 CONSOLA - SA - .EXE", "a", ""),
            item("4", r"CLI > CENTRALITA - ADMIN - WEB", "a", ""),
            noted("5", r"cli\ACCESO > FORTICLIENT - ANA - VPN"),
            item("6", r"CLI > BASE - SA - SQL", "a", ""),
            VaultItem { notes: "【DATOS】\nMICC\nCLI\\TORRE > MICC-01 - ADMIN - RDP\nCLI > BASE - SA - SQL".into(), ..item("g", r"CLI\CONEXIONES", "", "") },
        ];
        let p = plan_import(&items, "CLIENTES");
        assert_eq!(p.conns.len(), 1);
        // La consola del mismo equipo y el SQL de su bloque de la guía.
        assert_eq!(p.conns[0].inner.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["2", "6"]);
        assert_eq!(p.access.len(), 1);
        let a = &p.access[0];
        assert_eq!((a.client.as_str(), a.entries.len(), a.creds.len()), ("CLI", 1, 4));
        assert_eq!((a.entries[0].id.as_str(), a.entries[0].kind.as_str(), a.entries[0].note), ("5", "VPN", true));
        assert!(p.skipped.iter().all(|s| !s.fix), "nada de esto hay que corregirlo");
    }
}
