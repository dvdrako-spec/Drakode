//! De la trama al UDP o TCP: VLAN, Linux cooked, IPv4 e IPv6 con sus fragmentos.

use super::bytes::{be16, be32};
use super::captura::Frame;
use std::borrow::Cow;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

#[derive(Default, Debug)]
pub struct Stats {
    pub packets: u64,
    pub ip: u64,
    /// Paquetes recortados por la captura.
    pub cut: u64,
    /// Cabeceras que no cuadran.
    pub bad: u64,
    pub frags: u64,
    pub frags_used: u64,
    /// Paquetes de un tipo de enlace que no se sabe leer.
    pub other_link: u64,
    pub last_link: u32,
}

pub enum L4 {
    Udp,
    Tcp {
        seq: u32,
        syn: bool,
        /// Lo más que admite por segmento, si lo dice (solo al conectar).
        mss: Option<u16>,
    },
    /// Un equipo dice que en `SocketAddr` no escucha nadie.
    Unreachable(SocketAddr),
}

pub struct Packet<'a> {
    pub ts: f64,
    pub frame: u32,
    /// Los demás fragmentos, si venía partido.
    pub others: Vec<u32>,
    pub src: SocketAddr,
    pub dst: SocketAddr,
    pub l4: L4,
    /// Bytes del paquete IP si va marcado para que nadie lo parta.
    pub whole: Option<u16>,
    /// La captura no guardó el paquete entero.
    pub cut: bool,
    pub data: Cow<'a, [u8]>,
}

#[derive(PartialEq, Eq, Hash, Clone)]
struct FragKey(IpAddr, IpAddr, u32, u8);

#[derive(Default)]
struct Pending {
    parts: Vec<(usize, Vec<u8>)>,
    frames: Vec<u32>,
    total: Option<usize>,
    size: usize,
    since: f64,
}

const MAX_PENDING: usize = 2048;
const MAX_PARTS: usize = 128;
const FRAG_SECS: f64 = 30.0;
const MAX_ORPHANS: usize = 10_000;

#[derive(Default)]
pub struct Decoder {
    pub stats: Stats,
    frags: HashMap<FragKey, Pending>,
    orphans: Vec<Orphan>,
}

/// El primer trozo de un paquete UDP al que le falta el resto. Pasa al capturar
/// solo el puerto 5060: los demás trozos no llevan puerto.
pub struct Orphan {
    pub ts: f64,
    pub frame: u32,
    pub src: SocketAddr,
    pub dst: SocketAddr,
    pub data: Vec<u8>,
}

pub struct Ip<'a> {
    pub src: IpAddr,
    pub dst: IpAddr,
    pub proto: u8,
    pub data: &'a [u8],
    pub cut: bool,
    /// Identificador, posición y si siguen más.
    pub frag: Option<(u32, usize, bool)>,
    pub whole: Option<u16>,
}

fn ipv4(b: &[u8]) -> Option<Ip<'_>> {
    let first = *b.first()?;
    let ihl = usize::from(first & 15) * 4;
    if first >> 4 != 4 || ihl < 20 {
        return None;
    }
    let total = usize::from(be16(b, 2)?);
    let fo = be16(b, 6)?;
    let addr = |at| be32(b, at).map(|v| IpAddr::V4(Ipv4Addr::from(v)));
    // Con la descarga de segmentos en la tarjeta, el largo puede venir a cero.
    let end = if total >= ihl { total } else { b.len() };
    let off = usize::from(fo & 0x1fff) * 8;
    let more = fo & 0x2000 != 0;
    Some(Ip {
        src: addr(12)?,
        dst: addr(16)?,
        proto: *b.get(9)?,
        data: b.get(ihl..end.min(b.len()))?,
        cut: end > b.len(),
        frag: (more || off > 0).then_some((u32::from(be16(b, 4)?), off, more)),
        whole: (fo & 0x4000 != 0).then_some(be16(b, 2)?),
    })
}

fn ipv6(b: &[u8]) -> Option<Ip<'_>> {
    if b.first()? >> 4 != 6 {
        return None;
    }
    let plen = usize::from(be16(b, 4)?);
    let addr = |at: usize| Some(IpAddr::V6(Ipv6Addr::from(<[u8; 16]>::try_from(b.get(at..at + 16)?).ok()?)));
    let end = if plen > 0 { 40 + plen } else { b.len() };
    let mut p = 40usize;
    let mut next = *b.get(6)?;
    let mut frag = None;
    for _ in 0..8 {
        let len = match next {
            0 | 43 | 60 => (usize::from(*b.get(p + 1)?) + 1) * 8,
            51 => (usize::from(*b.get(p + 1)?) + 2) * 4,
            44 => {
                let fo = be16(b, p + 2)?;
                let (off, more) = (usize::from(fo & 0xfff8), fo & 1 != 0);
                if more || off > 0 {
                    frag = Some((be32(b, p + 4)?, off, more));
                }
                8
            }
            _ => break,
        };
        next = *b.get(p)?;
        p += len;
        if frag.is_some() {
            break;
        }
    }
    Some(Ip { src: addr(8)?, dst: addr(24)?, proto: next, data: b.get(p..end.min(b.len()))?, cut: end > b.len(), frag, whole: None })
}

/// Qué lleva la trama (tipo Ethernet) y dónde empieza. `Err` si el enlace no se sabe leer.
pub fn link_kind(link: u32, b: &[u8]) -> Result<(Option<u16>, usize), ()> {
    // Sin tipo: lo dice la propia IP.
    let bare = |at: usize| {
        let kind = match b.get(at).map(|x| x >> 4) {
            Some(4) => Some(0x0800),
            Some(6) => Some(0x86dd),
            _ => None,
        };
        Ok((kind, at))
    };
    let (mut kind, mut at) = match link {
        1 => (be16(b, 12), 14usize),
        113 => (be16(b, 14), 16),
        276 => (be16(b, 0), 20),
        0 | 108 => return bare(4),
        12 | 14 | 101 | 228 | 229 => return bare(0),
        _ => return Err(()),
    };
    for _ in 0..4 {
        match kind {
            Some(0x8100 | 0x88a8 | 0x9100) => {
                kind = be16(b, at + 2);
                at += 4;
            }
            Some(0x8864) => {
                kind = match be16(b, at + 6) {
                    Some(0x0021) => Some(0x0800),
                    Some(0x0057) => Some(0x86dd),
                    _ => None,
                };
                at += 8;
            }
            _ => break,
        }
    }
    Ok((kind, at))
}

/// La IP que va dentro de la trama, si la hay.
pub fn network(link: u32, b: &[u8]) -> Result<Option<&[u8]>, ()> {
    let (kind, at) = link_kind(link, b)?;
    Ok(match (kind, link) {
        (Some(0x0800 | 0x86dd), _) => b.get(at..),
        // Aquí solo puede haber IP: si no lo parece, es un paquete dañado.
        (None, 0 | 12 | 14 | 101 | 108 | 228 | 229) => b.get(at..),
        _ => None,
    })
}

pub fn any_ip(b: &[u8]) -> Option<Ip<'_>> {
    match b.first()? >> 4 {
        4 => ipv4(b),
        6 => ipv6(b),
        _ => None,
    }
}

impl Decoder {
    /// Solo devuelve algo cuando hay un paquete UDP, TCP o un rechazo completo.
    pub fn decode<'a>(&mut self, f: &Frame<'a>) -> Option<Packet<'a>> {
        self.stats.packets += 1;
        let l3 = match network(f.link, f.data) {
            Ok(b) => b?,
            Err(()) => {
                self.stats.other_link += 1;
                self.stats.last_link = f.link;
                return None;
            }
        };
        let Some(mut ip) = any_ip(l3) else {
            self.stats.bad += 1;
            return None;
        };
        for _ in 0..2 {
            // IP dentro de IP.
            if !matches!(ip.proto, 4 | 41) || ip.frag.is_some() {
                break;
            }
            ip = any_ip(ip.data)?;
        }
        self.stats.ip += 1;
        let cut = f.cut || ip.cut;
        if cut {
            self.stats.cut += 1;
        }
        let (data, others) = match ip.frag {
            None => (Cow::Borrowed(ip.data), Vec::new()),
            Some(fr) => {
                self.stats.frags += 1;
                let (d, mut frames) = self.join(&ip, fr, f)?;
                self.stats.frags_used += frames.len() as u64;
                frames.retain(|n| *n != f.n);
                (Cow::Owned(d), frames)
            }
        };
        let r = transport(&data, &ip);
        if r.is_none() && matches!(ip.proto, 6 | 17) {
            self.stats.bad += 1;
        }
        let (sp, dp, l4, range) = r?;
        let data = match data {
            Cow::Borrowed(d) => Cow::Borrowed(d.get(range)?),
            Cow::Owned(d) => Cow::Owned(d.get(range)?.to_vec()),
        };
        Some(Packet { ts: f.ts, frame: f.n, others, src: SocketAddr::new(ip.src, sp), dst: SocketAddr::new(ip.dst, dp), l4, whole: ip.whole, cut, data })
    }

    /// Lo que se puede salvar de un paquete que no se va a completar.
    fn abandon(&mut self, key: &FragKey) {
        let Some(p) = self.frags.remove(key).filter(|_| key.3 == 17 && self.orphans.len() < MAX_ORPHANS) else { return };
        let Some((i, (_, b))) = p.parts.iter().enumerate().find(|(_, x)| x.0 == 0) else { return };
        let (Some(sp), Some(dp), Some(data), Some(frame)) = (be16(b, 0), be16(b, 2), b.get(8..), p.frames.get(i)) else { return };
        if super::sip::starts(data) {
            self.orphans.push(Orphan { ts: p.since, frame: *frame, src: SocketAddr::new(key.0, sp), dst: SocketAddr::new(key.1, dp), data: data.to_vec() });
        }
    }

    /// Al acabar: los mensajes SIP de los que solo llegó el principio.
    pub fn orphans(&mut self) -> Vec<Orphan> {
        let left: Vec<FragKey> = self.frags.keys().cloned().collect();
        left.iter().for_each(|k| self.abandon(k));
        std::mem::take(&mut self.orphans)
    }

    fn join(&mut self, ip: &Ip, (id, off, more): (u32, usize, bool), f: &Frame) -> Option<(Vec<u8>, Vec<u32>)> {
        if self.frags.len() >= MAX_PENDING {
            let old: Vec<FragKey> = self.frags.iter().filter(|(_, p)| (f.ts - p.since).abs() >= FRAG_SECS).map(|x| x.0.clone()).collect();
            let old = if old.is_empty() { self.frags.keys().cloned().collect() } else { old };
            old.iter().for_each(|k| self.abandon(k));
        }
        let key = FragKey(ip.src, ip.dst, id, ip.proto);
        // El identificador se repite: lo viejo no es de este paquete.
        if self.frags.get(&key).is_some_and(|p| (f.ts - p.since).abs() > FRAG_SECS) {
            self.abandon(&key);
        }
        let p = self.frags.entry(key.clone()).or_insert_with(|| Pending { since: f.ts, ..Default::default() });
        // La misma trama vista dos veces no cuenta como otro trozo.
        if !p.parts.iter().any(|(o, _)| *o == off) {
            p.size += ip.data.len();
            p.parts.push((off, ip.data.to_vec()));
            p.frames.push(f.n);
        }
        if !more {
            p.total = Some(off + ip.data.len());
        }
        if p.parts.len() > MAX_PARTS || p.size > 128 << 10 {
            self.frags.remove(&key);
            return None;
        }
        let total = p.total?;
        if p.size < total {
            return None;
        }
        p.parts.sort_by_key(|x| x.0);
        let mut out = Vec::with_capacity(total);
        for (o, d) in &p.parts {
            if *o > out.len() {
                return None;
            }
            out.extend_from_slice(d.get(out.len() - o..).unwrap_or_default());
        }
        let done = self.frags.remove(&key)?;
        (out.len() == total).then_some((out, done.frames))
    }
}

/// Opción 2 de la cabecera TCP.
pub fn mss(mut o: &[u8]) -> Option<u16> {
    loop {
        match *o.first()? {
            0 => return None,
            1 => o = o.get(1..)?,
            2 => return be16(o, 2).filter(|v| *v > 0),
            _ => o = o.get(usize::from(*o.get(1)?).max(2)..)?,
        }
    }
}

pub type Transport = (u16, u16, L4, std::ops::Range<usize>);

pub fn transport(b: &[u8], ip: &Ip) -> Option<Transport> {
    match ip.proto {
        17 => {
            let len = usize::from(be16(b, 4)?);
            let end = if (8..=b.len()).contains(&len) { len } else { b.len() };
            (b.len() >= 8).then_some((be16(b, 0)?, be16(b, 2)?, L4::Udp, 8..end))
        }
        6 => {
            let head = usize::from(b.get(12)? >> 4) * 4;
            if head < 20 || head > b.len() {
                return None;
            }
            let syn = b.get(13)? & 2 != 0;
            let mss = if syn { mss(b.get(20..head)?) } else { None };
            Some((be16(b, 0)?, be16(b, 2)?, L4::Tcp { seq: be32(b, 4)?, syn, mss }, head..b.len()))
        }
        // «Puerto inalcanzable», con el principio del paquete que lo provocó.
        1 | 58 => {
            let port = if ip.proto == 1 { b.first() == Some(&3) && b.get(1) == Some(&3) } else { b.first() == Some(&1) && b.get(1) == Some(&4) };
            let inner = any_ip(b.get(8..)?).filter(|i| port && i.proto == 17)?;
            Some((0, 0, L4::Unreachable(SocketAddr::new(inner.dst, be16(inner.data, 2)?)), b.len()..b.len()))
        }
        _ => None,
    }
}
