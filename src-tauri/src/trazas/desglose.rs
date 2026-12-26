//! Una trama por dentro: qué es en una línea, para la lista, y capa a capa con
//! los bytes de cada campo, para verla entera.

use super::bytes::{be16, be32, offset};
use super::red::{self, Ip};
use super::rtp;
use super::sip::clean;
use super::tipos::Node;
use std::net::{IpAddr, Ipv4Addr};

/// Lo que se ve en la lista de tramas.
#[derive(Default)]
pub struct Brief {
    pub proto: &'static str,
    /// 6 si va por TCP, 17 si va por UDP, 0 si no.
    pub l4: u8,
    pub src: Option<IpAddr>,
    pub dst: Option<IpAddr>,
    pub sp: u16,
    pub dp: u16,
    pub text: String,
    pub rtp: Option<(u32, u16, u32, u8)>,
}

/// La IP de más adentro (puede haber túneles), lo de dentro y su posición.
fn inner(link: u32, b: &[u8]) -> Vec<Ip<'_>> {
    let mut out = Vec::new();
    let mut next = red::network(link, b).ok().flatten().and_then(red::any_ip);
    while let Some(ip) = next.take() {
        if matches!(ip.proto, 4 | 41) && ip.frag.is_none() && out.len() < 2 {
            next = red::any_ip(ip.data);
        }
        out.push(ip);
    }
    out
}

fn mac(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect::<Vec<_>>().join(":")
}

fn ip4(b: &[u8], at: usize) -> String {
    be32(b, at).map(|v| Ipv4Addr::from(v).to_string()).unwrap_or_default()
}

fn arp(b: &[u8]) -> Option<(String, Option<IpAddr>, Option<IpAddr>)> {
    let ip = |at| be32(b, at).map(|v| IpAddr::V4(Ipv4Addr::from(v)));
    let (who, to) = (ip4(b, 14), ip4(b, 24));
    let text = match be16(b, 6)? {
        1 => format!("¿Quién tiene {to}? Lo pregunta {who}"),
        2 => format!("{who} está en {}", mac(b.get(8..14)?)),
        n => format!("Operación {n}"),
    };
    Some((text, ip(14), ip(24)))
}

fn ether(kind: Option<u16>) -> String {
    match kind {
        Some(0x88cc) => "LLDP (vecinos de red)".into(),
        Some(n) if n < 1536 => "Trama de control del conmutador".into(),
        Some(n) => format!("Tipo 0x{n:04x}"),
        None => "Enlace que Drakode no sabe leer".into(),
    }
}

fn icmp(v6: bool, b: &[u8]) -> String {
    let (kind, code) = (b.first().copied().unwrap_or(0), b.get(1).copied().unwrap_or(0));
    let seq = be16(b, 6).unwrap_or(0);
    match (v6, kind, code) {
        (false, 8, _) | (true, 128, _) => format!("Ping, petición {seq}"),
        (false, 0, _) | (true, 129, _) => format!("Ping, respuesta {seq}"),
        (false, 3, 0) | (true, 1, 0) => "Red inalcanzable".into(),
        (false, 3, 1) | (true, 1, 3) => "Equipo inalcanzable".into(),
        (false, 3, 3) | (true, 1, 4) => "Puerto inalcanzable: ahí no escucha nadie".into(),
        (false, 3, 4) => format!("No cabe y no se puede partir: máximo {} bytes", be16(b, 6).unwrap_or(0)),
        (true, 2, _) => format!("No cabe: máximo {} bytes", be32(b, 4).unwrap_or(0)),
        (false, 3, 9 | 10 | 13) | (true, 1, 1) => "Prohibido por un cortafuegos".into(),
        (false, 3, _) | (true, 1, _) => format!("Destino inalcanzable (código {code})"),
        (false, 5, _) | (true, 137, _) => "Redirección a otra puerta de enlace".into(),
        (false, 11, _) | (true, 3, _) => "Ha caducado por el camino (TTL)".into(),
        (true, 133..=136, _) => "Descubrimiento de vecinos".into(),
        _ => format!("Tipo {kind}, código {code}"),
    }
}

fn dns(b: &[u8]) -> Option<String> {
    let flags = be16(b, 2)?;
    let mut at = 12;
    let mut name = String::new();
    for _ in 0..20 {
        let n = usize::from(*b.get(at)?);
        if n == 0 || n > 63 {
            break;
        }
        if !name.is_empty() {
            name.push('.');
        }
        name += &String::from_utf8_lossy(b.get(at + 1..at + 1 + n)?);
        at += 1 + n;
    }
    let name = clean(&name, 120);
    Some(match (flags & 0x8000 != 0, flags & 15) {
        (false, _) => format!("Pregunta por {name}"),
        (true, 0) => format!("Respuesta de {name}, {} registros", be16(b, 6)?),
        (true, 3) => format!("{name} no existe"),
        (true, n) => format!("Error {n} al buscar {name}"),
    })
}

fn tls(b: &[u8]) -> Option<&'static str> {
    if b.get(1) != Some(&3) || b.get(2)? > &4 {
        return None;
    }
    Some(match (b.first()?, b.get(5)) {
        (22, Some(1)) => "Saludo del cliente (Client Hello)",
        (22, Some(2)) => "Saludo del servidor (Server Hello)",
        (22, _) => "Negociación",
        (20, _) => "Cambio a cifrado",
        (21, _) => "Aviso o cierre",
        (23, _) => "Datos cifrados",
        _ => return None,
    })
}

fn http(b: &[u8]) -> Option<String> {
    let first = b.get(..b.len().min(300))?.split(|c| *c == b'\r' || *c == b'\n').next()?;
    let ok = first.starts_with(b"HTTP/1.") || [&b"GET /"[..], b"POST /", b"PUT /", b"HEAD /", b"DELETE /", b"OPTIONS /"].iter().any(|m| first.starts_with(m));
    ok.then(|| clean(&String::from_utf8_lossy(first), 160))
}

const FLAGS: [(u8, &str); 6] = [(2, "SYN"), (16, "ACK"), (1, "FIN"), (4, "RST"), (8, "PSH"), (32, "URG")];

fn flags(f: u8) -> String {
    FLAGS.iter().filter(|x| f & x.0 != 0).map(|x| x.1).collect::<Vec<_>>().join(", ")
}

/// Qué va por UDP. Lo que es RTP de verdad lo dice quien llama, que sabe de flujos.
fn over_udp(sp: u16, dp: u16, b: &[u8]) -> (&'static str, String) {
    let port = |p: u16| sp == p || dp == p;
    if b.get(4..8) == Some(&[0x21, 0x12, 0xa4, 0x42]) {
        return ("STUN", "Busca su dirección pública".into());
    }
    if rtp::is_rtcp(b) {
        let kind = match b.get(1) {
            Some(200) => "Informe de quien manda",
            Some(201) => "Informe de quien recibe",
            Some(203) => "Fin del audio",
            _ => "Control del audio",
        };
        return ("RTCP", kind.into());
    }
    let known = match (sp.min(dp), sp.max(dp)) {
        (53 | 5353, _) | (_, 5353) => dns(b).map(|t| ("DNS", t)),
        (67, 68) | (67, 67) => Some(("DHCP", "Reparto de direcciones IP".into())),
        _ if port(123) => Some(("NTP", "Hora".into())),
        _ if port(161) || port(162) => Some(("SNMP", "Supervisión".into())),
        _ if port(514) => Some(("SYSLOG", clean(&String::from_utf8_lossy(b.get(..b.len().min(160)).unwrap_or_default()), 160))),
        _ if port(69) => Some(("TFTP", "Transferencia de archivos".into())),
        _ => None,
    };
    known.unwrap_or_else(|| ("UDP", format!("{sp} → {dp}  {} bytes", b.len())))
}

pub fn brief(link: u32, b: &[u8]) -> Brief {
    let Some(ip) = inner(link, b).pop() else {
        let kind = red::link_kind(link, b);
        if let Ok((Some(0x0806), at)) = kind {
            if let Some((text, src, dst)) = b.get(at..).and_then(arp) {
                return Brief { proto: "ARP", src, dst, text, ..Default::default() };
            }
        }
        return Brief { proto: "Otro", text: ether(kind.ok().and_then(|k| k.0)), ..Default::default() };
    };
    let mut o = Brief { proto: "IP", src: Some(ip.src), dst: Some(ip.dst), ..Default::default() };
    if let Some((_, off, _)) = ip.frag.filter(|f| f.1 > 0) {
        o.text = format!("Trozo de un paquete partido, desde el byte {off}");
        o.l4 = if matches!(ip.proto, 6 | 17) { ip.proto } else { 0 };
        return o;
    }
    if matches!(ip.proto, 1 | 58) {
        o.proto = "ICMP";
        o.text = icmp(ip.proto == 58, ip.data);
        return o;
    }
    let Some((sp, dp, _, range)) = red::transport(ip.data, &ip).filter(|_| matches!(ip.proto, 6 | 17)) else {
        o.text = match ip.proto {
            2 => "IGMP (multidifusión)".into(),
            47 => "GRE (túnel)".into(),
            50 => "ESP (VPN IPsec, cifrado)".into(),
            89 => "OSPF (rutas)".into(),
            112 => "VRRP (router de reserva)".into(),
            132 => "SCTP".into(),
            6 | 17 => "Cabecera que no cuadra o recortada".into(),
            n => format!("Protocolo {n}"),
        };
        return o;
    };
    (o.sp, o.dp, o.l4) = (sp, dp, ip.proto);
    let data = ip.data.get(range).unwrap_or_default();
    if ip.proto == 17 {
        (o.proto, o.text) = over_udp(sp, dp, data);
        o.rtp = rtp::header(data).map(|h| (h.ssrc, h.seq, h.ts, h.pt));
        return o;
    }
    let f = ip.data.get(13).copied().unwrap_or(0);
    if let Some(t) = http(data) {
        (o.proto, o.text) = ("HTTP", t);
    } else if let Some(t) = tls(data) {
        (o.proto, o.text) = ("TLS", t.into());
    } else {
        o.proto = "TCP";
        o.text = format!("{sp} → {dp}  [{}]", flags(f));
        if let Some(m) = ip.data.get(20..).filter(|_| f & 2 != 0).and_then(red::mss) {
            o.text += &format!("  MSS={m}");
        }
        if !data.is_empty() {
            o.text += &format!("  {} bytes", data.len());
        }
    }
    o
}

// ---------- capa a capa ----------

/// Lo que solo se sabe mirando la captura entera.
#[derive(Default)]
pub struct Context<'a> {
    pub frame: u32,
    pub when: String,
    pub cut: Option<u32>,
    /// Lo más que admite el destino por paquete, si lo ha dicho por TCP.
    pub fits: Option<u32>,
    /// Códec, si es audio de un flujo conocido.
    pub codec: Option<String>,
    /// El mensaje SIP al que pertenece, cómo se llama y sus tramas.
    pub sip: Option<(&'a [u8], String, &'a [u32])>,
}

struct Tree<'a> {
    all: &'a [u8],
    out: Vec<Node>,
}

const MAX_NODES: usize = 1500;

impl Tree<'_> {
    fn push(&mut self, depth: u8, text: String, from: usize, len: usize) -> &mut Node {
        // Si se pasa, se reescribe el último: la trama trae más de lo que cabe enseñar.
        if self.out.len() >= MAX_NODES {
            self.out.pop();
        }
        let to = from.saturating_add(len).min(self.all.len());
        self.out.push(Node { depth, text, note: String::new(), warn: false, from: from.min(to) as u32, to: to as u32 });
        let last = self.out.len().saturating_sub(1);
        // Recién añadido: siempre está.
        #[allow(clippy::indexing_slicing)]
        &mut self.out[last]
    }
}

fn dscp(v: u8) -> &'static str {
    match v {
        0 => "sin prioridad",
        46 => "EF, voz",
        34 => "AF41, vídeo",
        26 => "AF31, señalización",
        24 => "CS3, señalización",
        48 | 56 => "control de red",
        _ => "",
    }
}

fn yes(v: bool) -> &'static str {
    if v {
        "sí"
    } else {
        "no"
    }
}

fn ip_nodes(t: &mut Tree, ip: &Ip, at: usize, cx: &Context) {
    let b = t.all.get(at..).unwrap_or_default();
    let head = offset(ip.data, t.all).saturating_sub(at);
    if ip.src.is_ipv6() {
        t.push(0, format!("IP versión 6 · {} → {}", ip.src, ip.dst), at, head);
        let tos = (be16(b, 0).unwrap_or(0) >> 6 & 63) as u8;
        t.push(1, format!("Prioridad (DSCP): {tos}"), at, 2).note = dscp(tos).into();
        t.push(1, format!("Longitud de los datos: {}", be16(b, 4).unwrap_or(0)), at + 4, 2);
        t.push(1, format!("Saltos que le quedan: {}", b.get(7).unwrap_or(&0)), at + 7, 1);
        t.push(1, format!("Origen: {}", ip.src), at + 8, 16);
        t.push(1, format!("Destino: {}", ip.dst), at + 24, 16);
        return;
    }
    t.push(0, format!("IP versión 4 · {} → {}", ip.src, ip.dst), at, head);
    let tos = b.get(1).unwrap_or(&0) >> 2;
    t.push(1, format!("Prioridad (DSCP): {tos}"), at + 1, 1).note = dscp(tos).into();
    let total = be16(b, 2).unwrap_or(0);
    t.push(1, format!("Longitud total: {total}"), at + 2, 2);
    t.push(1, format!("Identificador: {}", be16(b, 4).unwrap_or(0)), at + 4, 2);
    let whole = ip.whole.is_some();
    let n = t.push(1, format!("No partir (DF): {}", yes(whole)), at + 6, 2);
    if let Some(max) = cx.fits.filter(|m| whole && u32::from(total) > *m) {
        n.note = format!("puede no caber: {} pide paquetes de {max} como mucho", ip.dst);
        n.warn = true;
    }
    if let Some((_, off, more)) = ip.frag {
        let n = t.push(1, format!("Trozo de un paquete partido: desde el byte {off}"), at + 6, 2);
        n.note = if more { "siguen más" } else { "es el último" }.into();
        n.warn = true;
    }
    t.push(1, format!("Saltos que le quedan (TTL): {}", b.get(8).unwrap_or(&0)), at + 8, 1);
    t.push(1, format!("Protocolo: {}", ip.proto), at + 9, 1);
    t.push(1, format!("Origen: {}", ip.src), at + 12, 4);
    t.push(1, format!("Destino: {}", ip.dst), at + 16, 4);
}

/// Qué quiere decir una línea del SDP.
fn sdp_note(l: &str) -> &'static str {
    match l.split_once('=').unwrap_or((l, "")) {
        ("c", _) => "dónde espera el audio",
        ("m", v) if v.split(' ').nth(1) == Some("0") => "rechazado: puerto 0",
        ("m", _) => "medio, puerto y códecs que ofrece",
        ("a", "sendonly") => "solo manda: suele ser una espera",
        ("a", "recvonly") => "solo escucha",
        ("a", "inactive") => "sin audio en ningún sentido",
        ("a", "sendrecv") => "manda y escucha",
        ("a", v) if v.starts_with("crypto") || v.starts_with("fingerprint") => "audio cifrado",
        ("a", v) if v.starts_with("ptime") => "milisegundos por trama",
        _ => "",
    }
}

/// `at`: dónde empieza en la trama; `None` si el mensaje llegó en varias.
fn sip_nodes(t: &mut Tree, raw: &[u8], at: Option<usize>, name: &str, frames: &[u32]) {
    let span = |from: usize, len: usize| at.map_or((0, 0), |a| (a + from, len));
    let (f, l) = span(0, raw.len());
    let n = t.push(0, format!("SIP · {name}"), f, l);
    if frames.len() > 1 {
        n.note = format!("unido de las tramas {}", frames.iter().take(12).map(|x| x.to_string()).collect::<Vec<_>>().join(", "));
    }
    let mut pos = 0;
    let (mut body, mut is_sdp) = (false, false);
    for line in raw.split_inclusive(|c| *c == b'\n') {
        let text = String::from_utf8_lossy(line);
        let text = clean(text.trim_end(), 2000);
        let (f, l) = span(pos, line.len());
        if text.is_empty() && !body {
            body = true;
            if pos + line.len() < raw.len() {
                let (f, l) = span(pos + line.len(), raw.len() - pos - line.len());
                t.push(1, if is_sdp { "SDP (audio que ofrece)" } else { "Contenido" }.into(), f, l);
            }
        } else if !text.is_empty() {
            let low = text.to_ascii_lowercase();
            is_sdp |= !body && (low.starts_with("content-type:") || low.starts_with("c:")) && low.contains("application/sdp");
            let note = if body && is_sdp { sdp_note(&text) } else { "" };
            t.push(if body { 2 } else { 1 }, text, f, l).note = note.into();
        }
        pos += line.len();
    }
}

fn rtp_nodes(t: &mut Tree, b: &[u8], at: usize, codec: &str) {
    let Some(h) = rtp::header(b) else { return };
    t.push(0, format!("RTP · {codec} · secuencia {}", h.seq), at, b.len());
    t.push(1, format!("Tipo de carga: {} ({codec})", h.pt), at + 1, 1);
    t.push(1, format!("Marca: {}", yes(b.get(1).is_some_and(|x| x & 0x80 != 0))), at + 1, 1).note = "suele ir al empezar a hablar".into();
    t.push(1, format!("Secuencia: {}", h.seq), at + 2, 2);
    t.push(1, format!("Hora del audio: {}", h.ts), at + 4, 4);
    t.push(1, format!("Flujo (SSRC): 0x{:08x}", h.ssrc), at + 8, 4);
    let head = 12 + usize::from(b.first().unwrap_or(&0) & 15) * 4;
    t.push(1, format!("Audio: {} bytes", b.len().saturating_sub(head)), at + head, b.len());
}

/// La trama, capa a capa.
pub fn nodes(link: u32, b: &[u8], cx: &Context) -> Vec<Node> {
    let mut t = Tree { all: b, out: Vec::new() };
    let n = t.push(0, format!("Trama {} · {} bytes", cx.frame, cx.cut.unwrap_or(b.len() as u32)), 0, b.len());
    if cx.cut.is_some() {
        n.note = format!("la captura solo guardó {}", b.len());
        n.warn = true;
    }
    t.push(1, format!("Hora: {}", cx.when), 0, 0);
    let kind = red::link_kind(link, b);
    if let Ok((k, at)) = kind {
        if link == 1 && b.len() >= 14 {
            t.push(0, format!("Ethernet · {} → {}", mac(b.get(6..12).unwrap_or_default()), mac(b.get(..6).unwrap_or_default())), 0, at);
            t.push(1, format!("Destino: {}", mac(b.get(..6).unwrap_or_default())), 0, 6);
            t.push(1, format!("Origen: {}", mac(b.get(6..12).unwrap_or_default())), 6, 6);
            if matches!(be16(b, 12), Some(0x8100 | 0x88a8 | 0x9100)) {
                let v = be16(b, 14).unwrap_or(0);
                t.push(1, format!("VLAN: {} · prioridad {}", v & 0xfff, v >> 13), 14, 2);
            }
            t.push(
                1,
                format!(
                    "Lleva: {}",
                    match k {
                        Some(0x0800) => "IPv4".into(),
                        Some(0x86dd) => "IPv6".into(),
                        Some(0x0806) => "ARP".into(),
                        k => ether(k),
                    }
                ),
                at.saturating_sub(2),
                2,
            );
        } else if at > 0 {
            t.push(0, "Cabecera de la captura".into(), 0, at);
        }
        if let Some((text, ..)) = b.get(at..).filter(|_| k == Some(0x0806)).and_then(arp) {
            t.push(0, format!("ARP · {text}"), at, b.len());
        }
    }
    let ips = inner(link, b);
    let mut at = red::network(link, b).ok().flatten().map_or(b.len(), |x| offset(x, b));
    for ip in &ips {
        ip_nodes(&mut t, ip, at, cx);
        at = offset(ip.data, b);
    }
    let joined = cx.sip.as_ref().is_some_and(|s| s.2.len() > 1);
    if let Some(ip) = ips.last().filter(|ip| ip.frag.is_none_or(|f| f.1 == 0)) {
        let d = ip.data;
        if matches!(ip.proto, 1 | 58) {
            t.push(0, format!("ICMP · {}", icmp(ip.proto == 58, d)), at, d.len());
            t.push(1, format!("Tipo: {}", d.first().unwrap_or(&0)), at, 1);
            t.push(1, format!("Código: {}", d.get(1).unwrap_or(&0)), at + 1, 1);
            if let Some(x) = d.get(8..).and_then(red::any_ip).filter(|_| !matches!(d.first(), Some(0 | 8 | 128 | 129))) {
                let ports = be16(x.data, 0).zip(be16(x.data, 2)).map_or(String::new(), |(a, z)| format!(", puertos {a} → {z}"));
                t.push(1, format!("Por este paquete: {} → {}{ports}", x.src, x.dst), at + 8, d.len());
            }
        } else if let Some((sp, dp, _, range)) = red::transport(d, ip).filter(|_| matches!(ip.proto, 6 | 17)) {
            let start = at + range.start;
            let data = d.get(range).unwrap_or_default();
            if ip.proto == 17 {
                t.push(0, format!("UDP · {sp} → {dp} · {} bytes", data.len()), at, 8);
                t.push(1, format!("Puerto de origen: {sp}"), at, 2);
                t.push(1, format!("Puerto de destino: {dp}"), at + 2, 2);
                t.push(1, format!("Longitud: {}", be16(d, 4).unwrap_or(0)), at + 4, 2);
            } else {
                let f = d.get(13).copied().unwrap_or(0);
                t.push(0, format!("TCP · {sp} → {dp} · [{}] · {} bytes", flags(f), data.len()), at, start - at);
                t.push(1, format!("Puerto de origen: {sp}"), at, 2);
                t.push(1, format!("Puerto de destino: {dp}"), at + 2, 2);
                t.push(1, format!("Secuencia: {}", be32(d, 4).unwrap_or(0)), at + 4, 4);
                t.push(1, format!("Confirma hasta: {}", be32(d, 8).unwrap_or(0)), at + 8, 4);
                let n = t.push(1, format!("Marcas: {}", flags(f)), at + 13, 1);
                if f & 4 != 0 {
                    n.note = "corta la conexión".into();
                    n.warn = true;
                }
                let win = be16(d, 14).unwrap_or(0);
                t.push(1, format!("Ventana: {win}"), at + 14, 2);
                if let Some(m) = d.get(20..).filter(|_| f & 2 != 0).and_then(red::mss) {
                    t.push(1, format!("Máximo por segmento (MSS): {m}"), at + 20, start - at - 20).note = format!("paquetes IP de hasta {}", u32::from(m) + 40);
                }
            }
            if let (Some(c), true) = (&cx.codec, ip.proto == 17) {
                rtp_nodes(&mut t, data, start, c);
            } else if cx.sip.is_none() && !data.is_empty() {
                let (name, text) = if ip.proto == 17 {
                    over_udp(sp, dp, data)
                } else if let Some(x) = http(data) {
                    ("HTTP", x)
                } else if let Some(x) = tls(data) {
                    ("TLS", x.into())
                } else {
                    ("TCP", String::new())
                };
                if matches!(name, "UDP" | "TCP") {
                    t.push(0, format!("Datos · {} bytes", data.len()), start, data.len());
                } else {
                    t.push(0, format!("{name} · {text}"), start, data.len());
                }
            }
            if let Some((raw, name, frames)) = cx.sip.as_ref().filter(|_| !joined) {
                // Dentro del mismo segmento TCP puede haber algo delante.
                let here = data.windows(raw.len().max(1)).position(|w| w == *raw).map(|p| start + p);
                sip_nodes(&mut t, raw, here, name, frames);
            }
        }
    }
    if let Some((raw, name, frames)) = cx.sip.as_ref().filter(|_| joined) {
        sip_nodes(&mut t, raw, None, name, frames);
    }
    t.out
}
