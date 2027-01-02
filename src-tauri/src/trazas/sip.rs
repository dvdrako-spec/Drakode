//! Lector de SIP y SDP tolerante: se queda con lo que entiende y no exige nada más.

use std::net::IpAddr;

const METHODS: [&str; 14] =
    ["INVITE", "ACK", "BYE", "CANCEL", "OPTIONS", "REGISTER", "PRACK", "SUBSCRIBE", "NOTIFY", "PUBLISH", "INFO", "REFER", "MESSAGE", "UPDATE"];
/// Un mensaje SIP más largo que esto no es normal.
pub const MAX_MESSAGE: usize = 64 << 10;
const MAX_HEADERS: usize = 512;

/// ¿Empieza aquí un mensaje SIP? Se mira el contenido, no el puerto.
pub fn starts(b: &[u8]) -> bool {
    if b.starts_with(b"SIP/2.0 ") {
        return true;
    }
    let Some(sp) = b.iter().take(12).position(|c| *c == b' ') else { return false };
    let Some(m) = b.get(..sp) else { return false };
    let uri = b.get(sp + 1..sp + 5).unwrap_or_default().to_ascii_lowercase();
    METHODS.iter().any(|x| x.as_bytes() == m) && (uri.starts_with(b"sip") || uri == b"tel:" || uri.starts_with(b"urn"))
}

/// Fin de las cabeceras: (dónde acaban, dónde empieza el cuerpo).
fn split(b: &[u8]) -> Option<(usize, usize)> {
    let crlf = b.windows(4).position(|w| w == b"\r\n\r\n").map(|i| (i, i + 4));
    crlf.or_else(|| b.windows(2).position(|w| w == b"\n\n").map(|i| (i, i + 2)))
}

/// Largo del primer mensaje completo (TCP); `None` si aún falta.
pub fn length(b: &[u8]) -> Option<usize> {
    let (end, body) = split(b)?;
    let head = String::from_utf8_lossy(b.get(..end)?);
    let len = head
        .lines()
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| matches!(k.trim().to_ascii_lowercase().as_str(), "content-length" | "l"))
        .and_then(|(_, v)| v.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let total = body.checked_add(len)?;
    (total <= b.len()).then_some(total)
}

#[derive(Debug, Clone, PartialEq)]
pub enum Start {
    Request { method: String, uri: String },
    Response { code: u16, reason: String },
}

#[derive(Debug, Clone, Default)]
pub struct Addr {
    pub user: String,
    pub host: String,
    pub tag: String,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Dir {
    pub send: bool,
    pub recv: bool,
}

impl Dir {
    const BOTH: Dir = Dir { send: true, recv: true };
}

#[derive(Debug, Clone)]
pub struct Audio {
    pub ip: Option<IpAddr>,
    pub port: u16,
    pub dir: Dir,
    pub srtp: bool,
    /// Tipo de carga, nombre y reloj.
    pub codecs: Vec<(u8, String, u32)>,
}

#[derive(Debug, Clone, Default)]
pub struct Sdp {
    pub audio: Vec<Audio>,
    /// Fax T.38: no habrá RTP de audio.
    pub fax: bool,
}

impl Sdp {
    /// El audio que se usa: el primero sin puerto a cero.
    pub fn main(&self) -> Option<&Audio> {
        self.audio.iter().find(|a| a.port != 0).or(self.audio.first())
    }
}

#[derive(Debug, Clone)]
pub struct Sip {
    pub start: Start,
    pub call_id: String,
    pub cseq: u32,
    pub method: String,
    pub branch: String,
    pub from: Addr,
    pub to: Addr,
    pub agent: String,
    /// Cabeceras Reason y Warning: lo que dice el equipo del motivo.
    pub reason: String,
    pub realm: String,
    pub stale: bool,
    pub credentials: bool,
    pub sdp: Option<Sdp>,
}

impl Sip {
    pub fn code(&self) -> Option<u16> {
        match self.start {
            Start::Response { code, .. } => Some(code),
            Start::Request { .. } => None,
        }
    }
    pub fn is_request(&self) -> bool {
        self.code().is_none()
    }
    /// La primera línea, sin la versión.
    pub fn line(&self) -> String {
        match &self.start {
            Start::Request { method, uri } => format!("{method} {}", clean(uri, 160)),
            Start::Response { .. } => self.label(),
        }
    }
    /// Causa Q.850 de la cabecera Reason.
    pub fn cause(&self) -> Option<u16> {
        self.named_cause("q.850")
    }
    /// Código SIP de la cabecera Reason.
    pub fn sip_cause(&self) -> Option<u16> {
        self.named_cause("sip;")
    }
    fn named_cause(&self, kind: &str) -> Option<u16> {
        let low = self.reason.to_ascii_lowercase();
        let (_, rest) = low.split_once(kind)?;
        let digits: String = rest.split_once("cause=")?.1.chars().take_while(|c| c.is_ascii_digit()).collect();
        digits.parse().ok()
    }
    pub fn label(&self) -> String {
        match &self.start {
            Start::Request { method, .. } => method.clone(),
            Start::Response { code, reason } => format!("{code} {reason}").trim_end().to_string(),
        }
    }
}

/// Texto de fuera para enseñarlo en una línea: sin controles y sin pasarse.
pub fn clean(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect()
}

fn param<'a>(s: &'a str, name: &str) -> Option<&'a str> {
    s.split([';', ',', ' ']).filter_map(|p| p.split_once('=')).find(|(k, _)| k.trim().eq_ignore_ascii_case(name)).map(|(_, v)| v.trim().trim_matches('"'))
}

fn addr(v: &str) -> Addr {
    // Con <…>, los parámetros de después son de la cabecera; dentro, de la dirección.
    let (uri, rest) = match v.split_once('<') {
        Some((_, r)) => r.split_once('>').unwrap_or((r, "")),
        None => v.split_once(';').unwrap_or((v, "")),
    };
    let uri = uri.trim();
    let (scheme, body) = uri.split_once(':').unwrap_or(("", uri));
    let body = body.split([';', '?']).next().unwrap_or_default();
    let (user, host) = match body.rsplit_once('@') {
        Some((u, h)) => (u.split(':').next().unwrap_or(u), h),
        None if scheme.eq_ignore_ascii_case("tel") => (body, ""),
        None => ("", body),
    };
    Addr { user: clean(user, 80), host: clean(host, 120), tag: clean(param(rest, "tag").unwrap_or_default(), 200) }
}

pub fn parse(b: &[u8]) -> Option<Sip> {
    let b = b.get(..b.len().min(MAX_MESSAGE))?;
    let (head, body) = match split(b) {
        Some((end, body)) => (b.get(..end)?, b.get(body..)?),
        None => (b, &[][..]),
    };
    let head = String::from_utf8_lossy(head);
    let mut lines = head.lines();
    let first = lines.next()?.trim_end();
    let start = match first.strip_prefix("SIP/2.0 ") {
        Some(r) => {
            let (code, reason) = r.trim_start().split_once(' ').unwrap_or((r.trim(), ""));
            let code = code.parse().ok().filter(|c| (100..700).contains(c))?;
            Start::Response { code, reason: clean(reason, 120) }
        }
        None => {
            let mut w = first.split(' ');
            let (method, uri) = (w.next()?, w.next()?);
            // Si falta la versión, solo vale cuando la captura cortó la línea.
            if !first.ends_with("SIP/2.0") && !(b.len() < 300 && split(b).is_none()) {
                return None;
            }
            Start::Request { method: method.into(), uri: clean(uri, 300) }
        }
    };
    let mut headers: Vec<(String, String)> = Vec::new();
    for l in lines.take(MAX_HEADERS) {
        if l.starts_with([' ', '\t']) {
            if let Some((_, v)) = headers.last_mut() {
                v.push(' ');
                v.push_str(l.trim());
            }
        } else if let Some((k, v)) = l.split_once(':') {
            let k = k.trim().to_ascii_lowercase();
            let k = match k.as_str() {
                "i" => "call-id",
                "f" => "from",
                "t" => "to",
                "v" => "via",
                "c" => "content-type",
                k => k,
            };
            headers.push((k.into(), v.trim().into()));
        }
    }
    let get = |n: &str| headers.iter().find(|(k, _)| k == n).map(|(_, v)| v.as_str()).unwrap_or_default();
    let call_id = clean(get("call-id"), 300);
    if call_id.is_empty() {
        return None;
    }
    let mut cseq = get("cseq").split_whitespace();
    let num = cseq.next().and_then(|n| n.parse().ok()).unwrap_or(0);
    let method = match (&start, cseq.next()) {
        (Start::Request { method, .. }, _) => method.clone(),
        (_, Some(m)) => clean(&m.to_ascii_uppercase(), 20),
        _ => String::new(),
    };
    // Un equipo puede mandar dos motivos: el de SIP y el de telefonía.
    let reasons: Vec<&str> = headers.iter().filter(|(k, _)| k == "reason").map(|(_, v)| v.as_str()).chain([get("warning")]).collect();
    let challenge = [get("www-authenticate"), get("proxy-authenticate")].join(" ");
    let agent = if get("user-agent").is_empty() { get("server") } else { get("user-agent") };
    let sdp = (get("content-type").to_ascii_lowercase().contains("sdp") || body.starts_with(b"v=0")).then(|| sdp(&String::from_utf8_lossy(body)));
    Some(Sip {
        call_id,
        cseq: num,
        method,
        branch: clean(param(get("via").split(',').next().unwrap_or_default(), "branch").unwrap_or_default(), 200),
        from: addr(get("from")),
        to: addr(get("to")),
        agent: clean(agent, 120),
        reason: clean(reasons.join(" ").trim(), 200),
        realm: clean(param(&challenge.replace("Digest", ""), "realm").unwrap_or_default(), 200),
        stale: param(&challenge, "stale").is_some_and(|s| s.eq_ignore_ascii_case("true")),
        credentials: !get("authorization").is_empty() || !get("proxy-authorization").is_empty(),
        sdp: sdp.filter(|s| !s.audio.is_empty() || s.fax),
        start,
    })
}

/// Códecs con número fijo: no hace falta que el SDP los explique.
pub fn fixed_codec(pt: u8) -> Option<(&'static str, u32)> {
    Some(match pt {
        0 => ("PCMU", 8000),
        3 => ("GSM", 8000),
        4 => ("G723", 8000),
        8 => ("PCMA", 8000),
        9 => ("G722", 8000),
        13 => ("CN", 8000),
        18 => ("G729", 8000),
        _ => return None,
    })
}

fn sdp(text: &str) -> Sdp {
    let mut out = Sdp::default();
    let (mut ip, mut dir) = (None, Dir::BOTH);
    // `None`: aún en lo común; `Some(false)`: en un medio que no es de audio.
    let mut inside: Option<bool> = None;
    let mut explicit: Vec<bool> = Vec::new();
    for l in text.lines().take(1000) {
        let Some((k, v)) = l.trim().split_once('=') else { continue };
        let cur = if inside == Some(true) { out.audio.last_mut() } else { None };
        match k {
            "c" => {
                let a = v.split_whitespace().nth(2).and_then(|a| a.split('/').next()).and_then(|a| a.parse().ok());
                match (cur, inside) {
                    (Some(m), _) => m.ip = a,
                    (None, None) => ip = a,
                    _ => {}
                }
            }
            "m" => {
                let mut w = v.split_whitespace();
                let kind = w.next().unwrap_or_default();
                let port = w.next().and_then(|p| p.split('/').next()).and_then(|p| p.parse().ok()).unwrap_or(0);
                let proto = w.next().unwrap_or_default().to_ascii_uppercase();
                out.fax |= kind == "image" && port != 0;
                inside = Some(kind == "audio" && out.audio.len() < 8);
                if inside == Some(true) {
                    let codecs = w.filter_map(|f| f.parse().ok()).take(64).map(|pt| fixed_codec(pt).map_or((pt, String::new(), 0), |(n, c)| (pt, n.into(), c)));
                    out.audio.push(Audio { ip: None, port, dir: Dir::BOTH, srtp: proto.contains("SAVP"), codecs: codecs.collect() });
                    explicit.push(false);
                }
            }
            "a" => {
                let (name, val) = v.split_once(':').unwrap_or((v, ""));
                let d = match name.trim() {
                    "sendrecv" => Some(Dir::BOTH),
                    "sendonly" => Some(Dir { send: true, recv: false }),
                    "recvonly" => Some(Dir { send: false, recv: true }),
                    "inactive" => Some(Dir { send: false, recv: false }),
                    _ => None,
                };
                match (cur, d) {
                    (Some(m), Some(d)) => {
                        m.dir = d;
                        if let Some(e) = explicit.last_mut() {
                            *e = true;
                        }
                    }
                    (None, Some(d)) if inside.is_none() => dir = d,
                    (Some(m), None) if name == "crypto" => m.srtp = true,
                    (Some(m), None) if name == "rtpmap" => {
                        let mut w = val.split_whitespace();
                        let (pt, enc) = (w.next().and_then(|p| p.parse::<u8>().ok()), w.next().unwrap_or_default());
                        let mut e = enc.split('/');
                        if let Some(c) = m.codecs.iter_mut().find(|c| Some(c.0) == pt) {
                            c.1 = clean(e.next().unwrap_or_default(), 40);
                            c.2 = e.next().and_then(|r| r.parse().ok()).unwrap_or(8000);
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    for (m, e) in out.audio.iter_mut().zip(explicit) {
        m.ip = m.ip.or(ip);
        if !e {
            m.dir = dir;
        }
        // La forma antigua de retener: «mándame el audio a 0.0.0.0».
        if m.ip.is_some_and(|i| i.is_unspecified()) {
            m.dir.recv = false;
        }
    }
    out
}
