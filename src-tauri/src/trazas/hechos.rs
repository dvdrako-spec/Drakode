//! Qué pasó en cada llamada y qué pudo ver la captura. Aquí no se juzga nada:
//! eso lo hacen las reglas, que solo miran lo que se reconstruye aquí.

use super::captura::Reader;
use super::red::{Orphan, Packet, Stats, L4};
use super::rtp::{self, Load, Stream};
use super::sip::{self, Audio, Sip};
use super::tcp::Tcp;
use super::tipos::*;
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::net::{IpAddr, SocketAddr};

/// Topes de memoria: lo que pase de aquí se cuenta y se avisa.
const MAX_MSGS: usize = 400_000;
const MAX_RAW: usize = 256 << 20;
const MAX_STREAMS: usize = 100_000;
const MAX_PAIRS: usize = 200_000;
/// Mensajes de una llamada que se mandan a la interfaz.
const MAX_SENT: usize = 2000;
/// Puertos con otros protocolos que podrían parecer RTP.
const NOT_RTP: [u16; 13] = [53, 67, 68, 123, 137, 138, 161, 162, 389, 443, 514, 1900, 5353];
const TLS_PORTS: [u16; 4] = [5061, 5062, 5081, 5091];

pub struct Msg {
    pub ts: f64,
    pub frames: Vec<u32>,
    pub src: SocketAddr,
    pub dst: SocketAddr,
    pub tcp: bool,
    /// Bytes del paquete IP si va por UDP y marcado para que nadie lo parta.
    pub whole: Option<u16>,
    /// La captura no lo guardó entero: puede faltar parte del SDP.
    pub cut: bool,
    pub sip: Sip,
    pub raw: Box<[u8]>,
}

/// Todo lo que interesa de la captura, ya sin paquetes.
#[derive(Default)]
pub struct Capture {
    pub msgs: Vec<Msg>,
    pub streams: Vec<Stream>,
    pub stats: Stats,
    /// Quién ha mandado algo a quién: dice qué caminos ve la captura.
    pub pairs: HashSet<(IpAddr, IpAddr)>,
    pub srcs: HashSet<IpAddr>,
    pub dsts: HashSet<IpAddr>,
    /// Puertos donde un equipo ha dicho que no escucha nadie, y en qué paquete.
    pub refused: HashMap<SocketAddr, u32>,
    pub tls: HashSet<(IpAddr, IpAddr)>,
    /// Lo más que admite cada equipo por segmento TCP, y en qué paquete lo dice.
    pub mss: HashMap<IpAddr, (u16, u32)>,
    /// Lo último que mandó cada equipo: hora, paquete y puerto de origen.
    pub heard: HashMap<IpAddr, (f64, u32, u16)>,
    pub first: f64,
    pub last: f64,
    pub cut: bool,
    pub corrupt: u64,
    /// INVITE que no se han podido leer, y en qué paquete va cada uno.
    pub unreadable: HashMap<u64, u32>,
    pub dropped: u64,
    /// Se llegó a un tope y hay algo sin analizar.
    pub limited: bool,
}

type Key = (SocketAddr, SocketAddr, u32);

#[derive(Default)]
pub struct Builder {
    cap: Capture,
    tcp: Tcp,
    raw: usize,
    any: bool,
    streams: HashMap<Key, Stream>,
    /// Códecs anunciados en cada dirección y puerto.
    clocks: HashMap<SocketAddr, Vec<(u8, String, u32)>>,
}

/// Cómo llegó un mensaje.
struct Came {
    ts: f64,
    frames: Vec<u32>,
    src: SocketAddr,
    dst: SocketAddr,
    tcp: bool,
    whole: Option<u16>,
    cut: bool,
}

/// Qué lleva el audio, según su tipo de carga.
#[derive(Clone, Copy, PartialEq)]
enum Law {
    Mu,
    A,
    Noise,
    Tone,
    Other,
}

impl Builder {
    pub fn time(&mut self, ts: f64) {
        if !self.any {
            self.cap.first = ts;
            self.cap.last = ts;
            self.any = true;
        }
        self.cap.first = self.cap.first.min(ts);
        self.cap.last = self.cap.last.max(ts);
    }

    pub fn packet(&mut self, p: Packet) {
        let (a, b) = (p.src.ip(), p.dst.ip());
        match p.l4 {
            L4::Unreachable(who) => {
                if self.cap.refused.len() < MAX_PAIRS {
                    self.cap.refused.entry(who).or_insert(p.frame);
                }
                return;
            }
            L4::Tcp { seq, syn, mss } => {
                self.saw(a, b);
                self.heard(&p);
                if let Some(v) = mss.filter(|_| self.cap.mss.len() < MAX_PAIRS) {
                    let e = self.cap.mss.entry(a).or_insert((v, p.frame));
                    if v < e.0 {
                        *e = (v, p.frame);
                    }
                }
                if !self.tcp.knows(p.src, p.dst) && matches!(p.data.get(..2), Some([0x16 | 0x17, 3])) {
                    if TLS_PORTS.contains(&p.dst.port()) || TLS_PORTS.contains(&p.src.port()) {
                        self.cap.tls.insert((a.min(b), a.max(b)));
                    }
                    return;
                }
                for m in self.tcp.push(p.src, p.dst, seq, syn, &p.data, p.frame, p.ts) {
                    self.sip(Came { ts: m.ts, frames: m.frames, src: p.src, dst: p.dst, tcp: true, whole: None, cut: m.cut }, &m.data);
                }
                return;
            }
            L4::Udp => {
                self.saw(a, b);
                self.heard(&p);
            }
        }
        if sip::starts(&p.data) {
            let mut frames = p.others;
            frames.push(p.frame);
            frames.sort_unstable();
            self.sip(Came { ts: p.ts, frames, src: p.src, dst: p.dst, tcp: false, whole: p.whole, cut: p.cut }, &p.data);
            return;
        }
        if NOT_RTP.contains(&p.src.port()) || NOT_RTP.contains(&p.dst.port()) || rtp::is_rtcp(&p.data) {
            return;
        }
        // STUN lleva su número mágico donde el RTP llevaría la hora.
        if p.data.get(4..8) == Some(&[0x21, 0x12, 0xa4, 0x42]) {
            return;
        }
        let Some(h) = rtp::header(&p.data) else { return };
        let (clock, law) = self.carries(&p, h.pt);
        let load = match (law, super::audio::payload(&p.data)) {
            (Law::Mu | Law::A, Some(d)) if !p.cut && !d.is_empty() => Load::Voice { peak: super::audio::peak(d, law == Law::Mu), samples: d.len() as u32 },
            (Law::Noise, _) => Load::Noise,
            (Law::Tone, _) => Load::Tone,
            _ => Load::Other,
        };
        let key = (p.src, p.dst, h.ssrc);
        if !self.streams.contains_key(&key) && self.streams.len() >= MAX_STREAMS {
            // Lo más probable: algo que no era RTP. Se sueltan los que no han seguido.
            self.streams.retain(|_, s| s.plausible() || p.ts - s.last < 5.0);
            if self.streams.len() >= MAX_STREAMS {
                self.cap.limited = true;
                return;
            }
        }
        self.streams.entry(key).or_insert_with(|| Stream::new(p.src, p.dst, &h, p.ts, p.frame)).add(&h, p.ts, p.frame, clock, load);
    }

    /// Reloj del códec y qué lleva: lo fijo, o lo que anuncian los SDP de cualquiera
    /// de los dos lados.
    fn carries(&self, p: &Packet, pt: u8) -> (Option<u32>, Law) {
        match pt {
            0 => return (Some(8000), Law::Mu),
            8 => return (Some(8000), Law::A),
            13 => return (None, Law::Noise),
            _ if pt < 96 => return (sip::fixed_codec(pt).map(|c| c.1), Law::Other),
            _ => {}
        }
        let known = [p.dst, p.src].iter().filter_map(|a| self.clocks.get(a)).flatten().find(|c| c.0 == pt);
        let Some((_, name, clock)) = known else { return (None, Law::Other) };
        let law = match name.to_ascii_lowercase().as_str() {
            // Los tonos repiten la misma hora en varios paquetes: no miden la red.
            "telephone-event" => return (None, Law::Tone),
            "pcmu" => Law::Mu,
            "pcma" => Law::A,
            "cn" => return (None, Law::Noise),
            _ => Law::Other,
        };
        (Some(*clock).filter(|c| *c > 0), law)
    }

    fn heard(&mut self, p: &Packet) {
        let (ip, now) = (p.src.ip(), (p.ts, p.frame, p.src.port()));
        if let Some(old) = self.cap.heard.get_mut(&ip) {
            *old = now;
        } else if self.cap.heard.len() < MAX_PAIRS {
            self.cap.heard.insert(ip, now);
        }
    }

    fn saw(&mut self, a: IpAddr, b: IpAddr) {
        if self.cap.pairs.len() < MAX_PAIRS && self.cap.pairs.insert((a, b)) {
            self.cap.srcs.insert(a);
            self.cap.dsts.insert(b);
        }
    }

    fn sip(&mut self, came: Came, data: &[u8]) {
        let Some(sip) = sip::parse(data) else {
            self.cap.corrupt += 1;
            if data.starts_with(b"INVITE ") {
                self.unreadable(&(came.src, came.dst, data), &came);
            }
            return;
        };
        if self.cap.msgs.len() >= MAX_MSGS || self.raw >= MAX_RAW {
            self.cap.limited = true;
            if sip.is_request() && sip.method == "INVITE" && sip.to.tag.is_empty() {
                self.unreadable(&(&sip.call_id, &sip.from.tag, sip.cseq), &came);
            }
            return;
        }
        for a in sip.sdp.iter().flat_map(|s| &s.audio) {
            if let Some(ip) = a.ip.filter(|_| a.port != 0 && self.clocks.len() < MAX_PAIRS) {
                self.clocks.insert(SocketAddr::new(ip, a.port), a.codecs.clone());
            }
        }
        let raw: Box<[u8]> = data.get(..data.len().min(sip::MAX_MESSAGE)).unwrap_or_default().into();
        self.raw += raw.len();
        let Came { ts, frames, src, dst, tcp, whole, cut } = came;
        self.cap.msgs.push(Msg { ts, frames, src, dst, tcp, whole, cut, sip, raw });
    }

    /// El mismo INVITE repetido cuenta una vez.
    fn unreadable(&mut self, what: &impl Hash, came: &Came) {
        let mut h = DefaultHasher::new();
        what.hash(&mut h);
        if self.cap.unreadable.len() < MAX_PAIRS {
            self.cap.unreadable.entry(h.finish()).or_insert(came.frames.last().copied().unwrap_or(0));
        }
    }

    /// Mensajes de los que solo llegó el principio. Sirven si no está el entero.
    fn halves(&mut self, orphans: Vec<Orphan>) {
        let mut all: Vec<(Came, Vec<u8>)> = Vec::new();
        for o in orphans {
            all.push((Came { ts: o.ts, frames: vec![o.frame], src: o.src, dst: o.dst, tcp: false, whole: None, cut: true }, o.data));
        }
        for (src, dst, m) in self.tcp.rest() {
            all.push((Came { ts: m.ts, frames: m.frames, src, dst, tcp: true, whole: None, cut: true }, m.data));
        }
        if all.is_empty() {
            return;
        }
        let key = |src: SocketAddr, dst: SocketAddr, s: &Sip| (src, dst, s.call_id.clone(), s.cseq, s.method.clone(), s.code());
        let whole: HashSet<_> = self.cap.msgs.iter().map(|m| key(m.src, m.dst, &m.sip)).collect();
        for (came, data) in all {
            if !sip::parse(&data).is_some_and(|s| whole.contains(&key(came.src, came.dst, &s))) {
                self.sip(came, &data);
            }
        }
    }

    pub fn finish(mut self, rd: &Reader, stats: Stats, orphans: Vec<Orphan>) -> Capture {
        self.halves(orphans);
        self.cap.cut = rd.cut;
        self.cap.corrupt += rd.corrupt + stats.bad;
        self.cap.dropped = rd.dropped;
        self.cap.stats = stats;
        self.cap.streams = self.streams.into_values().filter(|s| s.plausible()).collect();
        self.cap.streams.iter_mut().for_each(Stream::close);
        self.cap.streams.sort_by(|a, b| a.first.total_cmp(&b.first).then(a.first_frame.cmp(&b.first_frame)));
        self.cap.msgs.sort_by(|a, b| a.ts.total_cmp(&b.ts).then_with(|| a.frames.first().cmp(&b.frames.first())));
        self.cap
    }
}

// ---------- la llamada ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Caller,
    Callee,
}

impl Side {
    pub fn other(self) -> Side {
        match self {
            Side::Caller => Side::Callee,
            Side::Callee => Side::Caller,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Side::Caller => "llamante",
            Side::Callee => "llamado",
        }
    }
}

/// Una petición con sus repeticiones y sus respuestas. Los números son
/// posiciones dentro de los mensajes de la llamada.
#[derive(Debug)]
pub struct Tx {
    pub method: String,
    pub cseq: u32,
    pub reqs: Vec<usize>,
    pub resps: Vec<usize>,
    /// Dentro de una llamada ya establecida (el To lleva tag).
    pub inside: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct End {
    pub addr: SocketAddr,
    pub srtp: bool,
}

/// Desde `from`, qué sentidos de audio permite lo negociado.
#[derive(Debug, Clone, Copy)]
pub struct Phase {
    pub from: f64,
    pub caller_sends: bool,
    pub callee_sends: bool,
}

pub struct Call {
    pub msgs: Vec<usize>,
    /// Copias de un mensaje que la captura vio dos veces (puerto espejo, «any»).
    pub copies: HashSet<usize>,
    /// Mensajes repetidos de verdad por quien los manda.
    pub again: HashSet<usize>,
    pub txs: Vec<Tx>,
    pub is_call: bool,
    /// La petición que abre: el primer INVITE o, si no hay, la primera petición.
    pub first: Option<usize>,
    /// La captura empezó con la llamada ya en marcha.
    pub late: bool,
    pub caller: Option<IpAddr>,
    pub callee: Option<IpAddr>,
    /// Hora y mensaje del 200 OK al primer INVITE.
    pub answer: Option<(f64, usize)>,
    pub bye: Option<(f64, usize, Side)>,
    pub cancel: Option<usize>,
    pub ends: [Vec<End>; 2],
    pub phases: Vec<Phase>,
    pub sdp_seen: bool,
    pub fax: bool,
    /// Flujos de la llamada y quién los manda.
    pub streams: Vec<(usize, Option<Side>)>,
    /// Solo se ven los mensajes de un lado, aunque la llamada siguió adelante.
    pub one_sided: bool,
    /// Tramos en los que parece seguir la llamada, por orden, y el anterior.
    pub next: Vec<Link>,
    pub prev: Option<Link>,
}

/// Dos tramos que parecen la misma llamada.
#[derive(Debug, Clone, Copy)]
pub struct Link {
    pub call: usize,
    /// El número marcado es idéntico; si no, uno acaba en el otro.
    pub exact: bool,
    /// Segundos entre un INVITE y el otro.
    pub after: f64,
}

fn at(side: Side) -> usize {
    side as usize
}

impl Call {
    pub fn msg<'a>(&self, cap: &'a Capture, i: usize) -> Option<&'a Msg> {
        cap.msgs.get(*self.msgs.get(i)?)
    }
    pub fn tx(&self) -> Option<&Tx> {
        self.txs.get(self.first?)
    }
    pub fn side(&self, cap: &Capture, i: usize) -> Side {
        let (Some(m), Some(open)) = (self.msg(cap, i), self.msg(cap, 0)) else { return Side::Caller };
        let opener = self.tx().and_then(|t| t.reqs.first()).and_then(|r| self.msg(cap, *r)).unwrap_or(open);
        // El From lleva siempre el tag de quien hizo la petición.
        let same = if !opener.sip.from.tag.is_empty() && !m.sip.from.tag.is_empty() {
            m.sip.from.tag == opener.sip.from.tag
        } else {
            (if m.sip.is_request() { m.src.ip() } else { m.dst.ip() }) == opener.src.ip()
        };
        if same == m.sip.is_request() {
            Side::Caller
        } else {
            Side::Callee
        }
    }
    pub fn start(&self, cap: &Capture) -> f64 {
        self.msg(cap, 0).map_or(cap.first, |m| m.ts)
    }
    pub fn last(&self, cap: &Capture) -> f64 {
        self.msgs.last().and_then(|i| cap.msgs.get(*i)).map_or(cap.last, |m| m.ts)
    }
    pub fn ends_of(&self, side: Side) -> &[End] {
        self.ends.get(at(side)).map_or(&[], |v| v.as_slice())
    }
    pub fn flows<'a>(&'a self, cap: &'a Capture, side: Side) -> impl Iterator<Item = &'a Stream> + 'a {
        self.streams.iter().filter(move |s| s.1 == Some(side)).filter_map(|s| cap.streams.get(s.0))
    }
    /// Lo que se oye de ese lado una vez contestada la llamada.
    pub fn hears(&self, cap: &Capture, side: Side) -> Heard {
        let Some((from, _)) = self.answer else { return Heard::Nothing };
        let to = self.end(cap);
        let mut sum = [0.0f64; 5];
        let mut any = false;
        for r in self.flows(cap, side).flat_map(|s| &s.runs).filter(|r| r.to >= from && r.from <= to) {
            any = true;
            if let Some(s) = sum.get_mut(r.kind as usize) {
                *s += r.to.min(to) - r.from.max(from);
            }
        }
        let [loud, faint, mute, noise, unknown] = sum;
        // Cifrado, lo que se lee como voz son bytes al azar.
        if any && self.ends.iter().flatten().any(|e| e.srtp) {
            return Heard::Unknown("va cifrado (SRTP)".into());
        }
        match () {
            _ if !any => Heard::Nothing,
            _ if loud >= 0.3 => Heard::Sound,
            _ if unknown > 0.0 => Heard::Unknown(format!("va en {}", self.codecs(cap, side))),
            _ if faint > 0.0 => Heard::Faint,
            _ if noise > 0.0 || self.flows(cap, side).any(|s| s.types.iter().any(|t| t.0 == 13)) => Heard::Noise,
            _ => Heard::Mute(mute),
        }
    }
    /// Nombres de los códecs que manda ese lado, sin tonos ni ruido de confort.
    fn codecs(&self, cap: &Capture, side: Side) -> String {
        let mut names: Vec<String> = Vec::new();
        for t in self.flows(cap, side).flat_map(|s| &s.types) {
            let name = codec(cap, self, t.0);
            if !names.contains(&name) && !aside(&name) && names.len() < 4 {
                names.push(name);
            }
        }
        names.join(", ")
    }
    /// Cuándo empezó a sonar. Un 183 también vale: el tono llega como audio.
    pub fn rang(&self, cap: &Capture) -> Option<f64> {
        let first = self.txs.iter().filter(|t| t.method == "INVITE" && !t.inside).flat_map(|t| &t.resps);
        first.filter_map(|r| self.msg(cap, *r)).filter(|m| m.sip.code().is_some_and(|x| (101..200).contains(&x))).map(|m| m.ts).reduce(f64::min)
    }
    /// Se ve el ACK al 200 OK que contestó la llamada.
    pub fn acked(&self, cap: &Capture) -> bool {
        let Some(cseq) = self.answer.and_then(|a| self.msg(cap, a.1)).map(|m| m.sip.cseq) else { return false };
        self.txs.iter().any(|t| t.method == "ACK" && t.cseq == cseq && !t.reqs.is_empty())
    }
    pub fn packets(&self, cap: &Capture, side: Side) -> u64 {
        self.flows(cap, side).map(|s| s.packets).sum()
    }
    /// Hasta cuándo hubo conversación: el BYE o lo último que se vio.
    pub fn end(&self, cap: &Capture) -> f64 {
        match self.bye {
            Some((t, ..)) => t,
            None => self.streams.iter().filter_map(|s| cap.streams.get(s.0)).map(|s| s.last).fold(self.last(cap), f64::max),
        }
    }
    /// Segundos entre `from` y `to` en los que `side` podía mandar audio.
    pub fn allowed(&self, side: Side, from: f64, to: f64) -> f64 {
        let mut sum = 0.0;
        for (i, p) in self.phases.iter().enumerate() {
            let until = self.phases.get(i + 1).map_or(f64::INFINITY, |n| n.from);
            let can = if side == Side::Caller { p.caller_sends } else { p.callee_sends };
            // Antes de la primera negociación se supone que sí.
            let begin = if i == 0 { f64::NEG_INFINITY } else { p.from };
            if can {
                sum += (until.min(to) - begin.max(from)).max(0.0);
            }
        }
        if self.phases.is_empty() {
            (to - from).max(0.0)
        } else {
            sum
        }
    }
    /// Tramos en los que alguno de los dos no podía mandar audio.
    pub fn holds(&self, cap: &Capture) -> Vec<(f64, f64)> {
        let end = self.end(cap);
        let mut out: Vec<(f64, f64)> = Vec::new();
        for (i, p) in self.phases.iter().enumerate() {
            let until = self.phases.get(i + 1).map_or(end, |n| n.from).min(end);
            if (p.caller_sends && p.callee_sends) || until <= p.from {
                continue;
            }
            match out.last_mut() {
                Some(l) if l.1 >= p.from => l.1 = until,
                _ => out.push((p.from, until)),
            }
        }
        out
    }
    /// Número (desde 1) y paquetes de un mensaje, para las pruebas de un hallazgo.
    pub fn proof(&self, cap: &Capture, at: &[usize]) -> (Vec<u32>, Vec<u32>) {
        let msgs = at.iter().map(|i| *i as u32 + 1).collect();
        let frames = at.iter().filter_map(|i| self.msg(cap, *i)).flat_map(|m| m.frames.iter().copied()).collect();
        (msgs, frames)
    }
}

/// Qué se oye de un lado.
#[derive(Debug, Clone, PartialEq)]
pub enum Heard {
    /// No se ve ningún paquete suyo.
    Nothing,
    Sound,
    /// Hay algo, pero no llega a ser voz.
    Faint,
    /// Solo ruido de confort.
    Noise,
    /// Silencio de principio a fin, y cuántos segundos.
    Mute(f64),
    /// No se puede saber, y por qué.
    Unknown(String),
}

/// Lo que acompaña a la voz sin serlo.
pub fn aside(codec: &str) -> bool {
    codec.eq_ignore_ascii_case("telephone-event") || codec.eq_ignore_ascii_case("CN")
}

pub fn calls(cap: &Capture) -> Vec<Call> {
    let mut out: Vec<Call> = super::reparto::split(cap).into_iter().map(|m| build(cap, m)).collect();
    link(cap, &mut out);
    legs(cap, &mut out);
    out
}

/// Un equipo que repite algo que ya se le contestó: no le llega la respuesta.
pub struct Deaf {
    pub call: usize,
    pub tx: usize,
    pub times: usize,
}

/// Por quién repite y a quién. La repetición que se cruza con la respuesta no
/// cuenta, y una suelta tampoco: puede ser un paquete perdido.
pub type DeafMap = HashMap<(IpAddr, IpAddr), Vec<Deaf>>;

pub fn deaf(cap: &Capture, calls: &[Call]) -> DeafMap {
    let mut out = DeafMap::new();
    for (call, c) in calls.iter().enumerate() {
        for (tx, t) in c.txs.iter().enumerate().filter(|(_, t)| t.method != "ACK") {
            let Some(m) = t.reqs.first().and_then(|r| c.msg(cap, *r)).filter(|m| !m.tcp) else { continue };
            let Some(done) = t.resps.iter().filter_map(|r| c.msg(cap, *r)).find(|x| x.sip.code().is_some_and(|x| x >= 200)) else { continue };
            let late = |r: &&usize| c.again.contains(r) && c.msg(cap, **r).is_some_and(|x| x.src == m.src && x.dst == m.dst && x.ts > done.ts + 0.3);
            let times = t.reqs.iter().filter(late).count();
            // Tiene que ser la respuesta a este equipo, no la de otro tramo.
            if times >= 2 && done.dst.ip() == m.src.ip() && done.src.ip() == m.dst.ip() {
                out.entry((m.src.ip(), m.dst.ip())).or_default().push(Deaf { call, tx, times });
            }
        }
    }
    out
}

fn build(cap: &Capture, msgs: Vec<usize>) -> Call {
    let mut c = Call {
        msgs,
        copies: HashSet::new(),
        again: HashSet::new(),
        txs: Vec::new(),
        is_call: false,
        first: None,
        late: false,
        caller: None,
        callee: None,
        answer: None,
        bye: None,
        cancel: None,
        ends: [Vec::new(), Vec::new()],
        phases: Vec::new(),
        sdp_seen: false,
        fax: false,
        streams: Vec::new(),
        one_sided: false,
        next: Vec::new(),
        prev: None,
    };
    transactions(cap, &mut c);
    c.is_call = c.txs.iter().any(|t| t.method == "INVITE");
    let open = |t: &Tx| t.method == "INVITE" && !t.inside && !t.reqs.is_empty();
    c.first = c.txs.iter().position(open);
    // Sin INVITE a la vista pero con un BYE o un ACK, también es una llamada.
    if c.first.is_none() {
        let mid = c.is_call || c.txs.iter().any(|t| matches!(t.method.as_str(), "BYE" | "ACK" | "PRACK" | "CANCEL"));
        c.late = mid;
        c.is_call |= mid;
        c.first = c.txs.iter().position(|t| !t.reqs.is_empty() && t.method != "ACK").or(if c.txs.is_empty() { None } else { Some(0) });
    }
    if let Some(m) = c.tx().and_then(|t| t.reqs.first()).and_then(|i| c.msg(cap, *i)) {
        c.caller = Some(m.src.ip());
        c.callee = Some(m.dst.ip());
    }
    if c.is_call {
        ending(cap, &mut c);
        negotiate(cap, &mut c);
    }
    c
}

fn transactions(cap: &Capture, c: &mut Call) {
    let mut by: HashMap<(&str, u32, &str), usize> = HashMap::new();
    let mut last_same: HashMap<(SocketAddr, SocketAddr, &[u8]), f64> = HashMap::new();
    let mut known = HashSet::new();
    let mut requests = HashSet::new();
    let mut answers = HashSet::new();
    for (i, g) in c.msgs.iter().enumerate() {
        let Some(m) = cap.msgs.get(*g) else { continue };
        // El mismo mensaje otra vez en menos de 100 ms: una repetición de verdad
        // tarda 500 ms o más, así que es la captura, que lo vio dos veces.
        let old = last_same.insert((m.src, m.dst, &m.raw), m.ts);
        if !m.tcp && old.is_some_and(|t| m.ts - t < 0.1) {
            c.copies.insert(i);
            continue;
        }
        let s = &m.sip;
        if !known.insert((m.src, m.dst, &s.branch, s.cseq, &s.method, s.code(), &s.to.tag)) {
            c.again.insert(i);
        }
        let at = *by.entry((&s.branch, s.cseq, &s.method)).or_insert_with(|| {
            c.txs.push(Tx { method: s.method.clone(), cseq: s.cseq, reqs: Vec::new(), resps: Vec::new(), inside: false });
            c.txs.len() - 1
        });
        let Some(t) = c.txs.get_mut(at) else { continue };
        if s.is_request() {
            t.inside |= !s.to.tag.is_empty();
            t.reqs.push(i);
            requests.insert(s.method.as_str());
        } else {
            t.resps.push(i);
            answers.insert(s.method.as_str());
        }
    }
    // Un ACK a algo contestado sin ver ninguna respuesta (o al revés): se ve un lado.
    let acked = c.txs.iter().any(|t| matches!(t.method.as_str(), "ACK" | "BYE") && t.inside);
    let mute = answers.is_empty() && requests.contains("INVITE") && acked;
    let deaf = requests.is_empty() && !answers.is_empty();
    c.one_sided = mute || deaf;
}

fn ending(cap: &Capture, c: &mut Call) {
    let mut answer: Option<(f64, usize)> = None;
    let (mut bye, mut cancel) = (None, None);
    for t in &c.txs {
        match t.method.as_str() {
            "INVITE" if !t.inside => {
                for r in &t.resps {
                    let Some(m) = c.msg(cap, *r) else { continue };
                    if m.sip.code().is_some_and(|x| x / 100 == 2) && answer.is_none_or(|a| m.ts < a.0) {
                        answer = Some((m.ts, *r));
                    }
                }
            }
            "BYE" => {
                if let Some((i, m)) = t.reqs.first().and_then(|i| Some((*i, c.msg(cap, *i)?))) {
                    if bye.is_none_or(|b: (f64, usize)| m.ts < b.0) {
                        bye = Some((m.ts, i));
                    }
                }
            }
            "CANCEL" => cancel = cancel.or(t.reqs.first().copied()),
            _ => {}
        }
    }
    c.answer = answer;
    c.cancel = cancel;
    c.bye = bye.map(|(t, i)| (t, i, c.side(cap, i)));
}

/// Sigue la oferta y la respuesta de cada SDP para saber, en cada momento,
/// a dónde va el audio y en qué sentidos.
fn negotiate(cap: &Capture, c: &mut Call) {
    let mut offer: Option<(Side, u32, Audio)> = None;
    let mut phases = Vec::new();
    let mut ends = [Vec::new(), Vec::new()];
    for i in 0..c.msgs.len() {
        if c.copies.contains(&i) {
            continue;
        }
        let Some(m) = c.msg(cap, i) else { continue };
        let refused = m.sip.code().is_some_and(|x| x >= 300);
        if refused && offer.as_ref().is_some_and(|o| o.1 == m.sip.cseq) {
            offer = None;
        }
        let Some(sdp) = &m.sip.sdp else { continue };
        c.sdp_seen = true;
        c.fax |= sdp.fax;
        let Some(a) = sdp.main() else { continue };
        let side = c.side(cap, i);
        if let Some(ip) = a.ip.filter(|ip| a.port != 0 && !ip.is_unspecified()) {
            let e = End { addr: SocketAddr::new(ip, a.port), srtp: a.srtp };
            if let Some(v) = ends.get_mut(at(side)).filter(|v: &&mut Vec<End>| !v.contains(&e) && v.len() < 64) {
                v.push(e);
            }
        }
        let answers = !m.sip.is_request() || m.sip.method == "ACK" || m.sip.method == "PRACK";
        match offer.take() {
            Some((from, _, o)) if from != side && answers => {
                // Cada sentido necesita que uno pueda mandar y el otro, recibir.
                let by_offerer = o.dir.send && a.dir.recv && a.port != 0 && o.port != 0;
                let by_answerer = a.dir.send && o.dir.recv && a.port != 0 && o.port != 0;
                let (caller_sends, callee_sends) = if from == Side::Caller { (by_offerer, by_answerer) } else { (by_answerer, by_offerer) };
                phases.push(Phase { from: m.ts, caller_sends, callee_sends });
                // Un 180 con SDP no cierra la oferta: el 200 la puede repetir.
                if m.sip.code().is_some_and(|x| x < 200) {
                    offer = Some((from, m.sip.cseq, o));
                }
            }
            // El 200 OK repetido no abre otra oferta.
            _ if !m.sip.is_request() && !phases.is_empty() && c.again.contains(&i) => {}
            _ => offer = Some((side, m.sip.cseq, a.clone())),
        }
    }
    c.phases = phases;
    c.ends = ends;
}

/// Reparte el RTP por llamadas según lo que anuncia cada SDP. Con audio
/// directo, el mismo flujo es de las dos llamadas a ambos lados de la central.
fn link(cap: &Capture, calls: &mut [Call]) {
    let mut by_addr: HashMap<SocketAddr, Vec<(usize, Side)>> = HashMap::new();
    let mut by_port: HashMap<u16, Vec<(usize, Side)>> = HashMap::new();
    for (i, c) in calls.iter().enumerate() {
        for side in [Side::Caller, Side::Callee] {
            for e in c.ends_of(side) {
                by_addr.entry(e.addr).or_default().push((i, side));
                let v = by_port.entry(e.addr.port()).or_default();
                if v.len() < 2048 {
                    v.push((i, side));
                }
            }
        }
    }
    let starts: Vec<f64> = calls.iter().map(|c| c.start(cap)).collect();
    // Sin BYE a la vista, la llamada dura hasta que otra usa el mismo puerto.
    let until = |c: &Call| match c.answer {
        Some((t, _)) if c.bye.is_none() => {
            let users = c.ends.iter().flatten().filter_map(|e| by_addr.get(&e.addr)).flatten();
            users.filter_map(|u| starts.get(u.0)).filter(|s| **s > t + 1.0).fold(f64::INFINITY, |a, b| a.min(*b))
        }
        _ => c.last(cap) + 5.0,
    };
    let window: Vec<(f64, f64)> = calls.iter().map(|c| (c.start(cap) - 1.0, until(c))).collect();
    for (n, s) in cap.streams.iter().enumerate() {
        let during = |i: usize| window.get(i).is_some_and(|w| s.first < w.1 && s.last > w.0);
        let mut found: Vec<(usize, Side)> = Vec::new();
        // Quien recibe en lo que anunció manda más que quien envía desde ahí.
        for (addr, flip) in [(s.dst, true), (s.src, false)] {
            for (i, side) in by_addr.get(&addr).into_iter().flatten() {
                if during(*i) && !found.iter().any(|f| f.0 == *i) {
                    found.push((*i, if flip { side.other() } else { *side }));
                }
            }
        }
        if found.is_empty() {
            // Con NAT la IP cambia: vale el puerto si la otra punta es de la llamada.
            for (addr, peer, flip) in [(s.dst, s.src, true), (s.src, s.dst, false)] {
                for (i, side) in by_port.get(&addr.port()).into_iter().flatten() {
                    let Some(c) = calls.get(*i) else { continue };
                    let ours = |ip: IpAddr| c.caller == Some(ip) || c.callee == Some(ip) || c.ends.iter().flatten().any(|e| e.addr.ip() == ip);
                    if during(*i) && (ours(addr.ip()) || ours(peer.ip())) && !found.iter().any(|f| f.0 == *i) {
                        found.push((*i, if flip { side.other() } else { *side }));
                    }
                }
            }
        }
        for (i, side) in found {
            if let Some(c) = calls.get_mut(i) {
                c.streams.push((n, Some(side)));
            }
        }
    }
}

/// Segundos que tarda, como mucho, un equipo en sacar la llamada que le entra.
const FORWARD: f64 = 4.0;
/// Llamadas recientes al mismo equipo que se miran; con más, no se relaciona.
const MAX_RECENT: usize = 200;

/// Número marcado, tal como sale en la petición.
fn dialed(m: &Msg) -> &str {
    let sip::Start::Request { uri, .. } = &m.sip.start else { return "" };
    let user = uri.split_once(':').map_or("", |x| x.1);
    let user = user.split_once('@').map_or("", |x| x.0);
    user.split(';').next().unwrap_or_default().trim_start_matches('+')
}

/// `Some(true)` si es el mismo número; `Some(false)` si solo cambia un prefijo.
fn same_number(a: &str, b: &str) -> Option<bool> {
    let digits = |s: &str| s.len() >= 4 && s.bytes().all(|c| c.is_ascii_digit());
    if a.len() >= 3 && a == b {
        return Some(true);
    }
    (digits(a) && digits(b) && (a.ends_with(b) || b.ends_with(a))).then_some(false)
}

/// Relaciona la llamada que entra en un equipo con la que ese equipo saca con
/// otro Call-ID. Solo si no hay duda: mismo número, justo después y sin otra
/// llamada con la que se pueda confundir.
fn legs(cap: &Capture, calls: &mut [Call]) {
    let mut into: HashMap<IpAddr, Vec<usize>> = HashMap::new();
    let mut found: Vec<(usize, Link)> = Vec::new();
    let mut routed: HashSet<usize> = HashSet::new();
    for (i, c) in calls.iter().enumerate() {
        let open = c.tx().filter(|t| t.method == "INVITE" && !t.inside).and_then(|t| t.reqs.first()).and_then(|r| c.msg(cap, *r));
        let Some(m) = open.filter(|_| !c.late) else { continue };
        let mut options: Vec<(Link, bool)> = Vec::new();
        for (n, k) in into.get(&m.src.ip()).into_iter().flatten().rev().enumerate() {
            let Some(a) = calls.get(*k) else { continue };
            let Some(x) = a.tx().and_then(|t| t.reqs.first()).and_then(|r| a.msg(cap, *r)) else { continue };
            let after = m.ts - x.ts;
            if after > 32.0 {
                break;
            }
            if n >= MAX_RECENT {
                options.clear();
                break;
            }
            // Si ya sacó otro tramo, este puede ser una segunda ruta.
            let soon = after <= FORWARD || routed.contains(k);
            if !soon || closed(cap, a).is_some_and(|t| t < m.ts) {
                continue;
            }
            if let Some(exact) = same_number(dialed(x), dialed(m)) {
                let who = !m.sip.from.user.is_empty() && x.sip.from.user == m.sip.from.user;
                options.push((Link { call: *k, exact, after }, who));
            }
        }
        // Con varias candidatas, solo vale la única que tiene el mismo origen.
        if options.len() > 1 {
            options.retain(|o| o.1);
        }
        if let [(l, _)] = options.as_slice() {
            routed.insert(l.call);
            found.push((i, *l));
        }
        into.entry(m.dst.ip()).or_default().push(i);
    }
    for (i, l) in found {
        if let Some(c) = calls.get_mut(i) {
            c.prev = Some(l);
        }
        if let Some(a) = calls.get_mut(l.call) {
            a.next.push(Link { call: i, ..l });
        }
    }
}

/// Cuándo se contestó, se rechazó o se canceló la llamada.
fn closed(cap: &Capture, c: &Call) -> Option<f64> {
    let t = c.tx()?;
    let done = t.resps.iter().chain(&c.cancel).filter_map(|r| c.msg(cap, *r)).filter(|m| m.sip.is_request() || m.sip.code().is_some_and(|x| x >= 200));
    // El 401 no cierra nada: detrás va el mismo INVITE con contraseña.
    done.filter(|m| !matches!(m.sip.code(), Some(401 | 407))).map(|m| m.ts).reduce(f64::min)
}

// ---------- lo que se enseña ----------

fn leg(cap: &Capture, calls: &[Call], l: &Link, next: bool) -> Option<Leg> {
    let c = calls.get(l.call)?;
    let m = c.tx().and_then(|t| t.reqs.first()).and_then(|r| c.msg(cap, *r))?;
    let number = if l.exact { format!("mismo número marcado ({})", dialed(m)) } else { "número marcado igual salvo el prefijo".into() };
    let ms = (l.after * 1000.0).round();
    Some(Leg {
        index: l.call as u32,
        next,
        title: format!("{} → {}", m.src.ip(), m.dst.ip()),
        why: format!("Parece la misma llamada: {number}, el equipo que la recibe es el que la vuelve a sacar y pasan {ms} ms entre los dos INVITE."),
    })
}

fn party_name(a: &sip::Addr) -> String {
    match (a.user.is_empty(), a.host.is_empty()) {
        (false, _) => a.user.clone(),
        (_, false) => a.host.clone(),
        _ => "desconocido".into(),
    }
}

/// Causas Q.850 con las que se cuelga porque algo falla, y no porque alguien cuelgue.
pub const BAD_CAUSES: [u16; 6] = [38, 41, 42, 47, 102, 127];

/// Segundos sonando a partir de los que ya tendría que haber acabado de algún modo.
pub const RING_MAX: f64 = 180.0;

/// El BYE dice que se cuelga por un fallo.
pub fn bad_bye(cap: &Capture, c: &Call) -> bool {
    let m = c.bye.and_then(|b| c.msg(cap, b.1));
    m.is_some_and(|m| m.sip.cause().is_some_and(|x| BAD_CAUSES.contains(&x)) || m.sip.sip_cause().is_some_and(|x| x >= 400))
}

/// El llamado cuelga a los 32 s porque nunca le llegó el ACK.
fn gave_up(cap: &Capture, c: &Call) -> bool {
    let (Some((t, ok)), Some((end, _, Side::Callee))) = (c.answer, c.bye) else { return false };
    let again = c.tx().is_some_and(|t| t.resps.iter().filter(|r| **r > ok && c.again.contains(r)).count() >= 3);
    again && !c.acked(cap) && (28.0..=40.0).contains(&(end - t))
}

/// La llamada cancelada la cogió otro teléfono del grupo.
pub fn elsewhere(cap: &Capture, c: &Call) -> bool {
    let m = c.cancel.and_then(|i| c.msg(cap, i));
    m.is_some_and(|m| m.sip.sip_cause() == Some(200) || m.sip.cause() == Some(26) || m.sip.reason.to_ascii_lowercase().contains("elsewhere"))
}

/// Lo que pasó según los mensajes, sin opinar, y el código que lo dice.
pub fn outcome(cap: &Capture, c: &Call) -> (CallOutcome, Option<u16>) {
    let finals = |t: &Tx| t.resps.iter().filter_map(|r| c.msg(cap, *r)?.sip.code()).rfind(|x| *x >= 200);
    if !c.is_call {
        return match c.txs.iter().rev().find_map(finals) {
            Some(200..=299) => (CallOutcome::Correcta, None),
            Some(x @ (401 | 407)) => (CallOutcome::PideClave, Some(x)),
            Some(x @ 500..=599) => (CallOutcome::Error, Some(x)),
            Some(x) => (CallOutcome::Rechazada, Some(x)),
            None if c.one_sided => (CallOutcome::AMedias, None),
            None => (CallOutcome::SinRespuesta, None),
        };
    }
    if c.answer.is_some() {
        return (if bad_bye(cap, c) || gave_up(cap, c) { CallOutcome::Cortada } else { CallOutcome::Contestada }, None);
    }
    if c.late {
        return (CallOutcome::AMedias, None);
    }
    if c.cancel.is_some() {
        return (CallOutcome::Cancelada, None);
    }
    let rang = c.rang(cap);
    let open = || c.txs.iter().filter(|t| t.method == "INVITE" && !t.inside);
    match open().filter_map(finals).next_back() {
        Some(x @ 300..=399) => (CallOutcome::Redirigida, Some(x)),
        Some(487) => (CallOutcome::Cancelada, None),
        Some(x @ (486 | 600)) => (CallOutcome::Ocupada, Some(x)),
        Some(x @ (408 | 480)) if rang.is_some() => (CallOutcome::NoContestada, Some(x)),
        Some(x @ (401 | 403 | 407 | 603)) => (CallOutcome::Rechazada, Some(x)),
        Some(x) => (CallOutcome::Error, Some(x)),
        None if c.one_sided => (CallOutcome::AMedias, None),
        None => match rang {
            Some(t) if cap.last - t >= RING_MAX => (CallOutcome::NoContestada, None),
            Some(_) => (CallOutcome::AMedias, None),
            // Solo un 100 Trying: pasados 32 s ya no va a contestar nadie.
            None if open().any(|t| !t.resps.is_empty()) && cap.last - c.start(cap) < 32.0 => (CallOutcome::AMedias, None),
            None => (CallOutcome::SinRespuesta, None),
        },
    }
}

/// «Contestada», «Error 503»…
pub fn state(o: CallOutcome, code: Option<u16>) -> String {
    let text = match o {
        CallOutcome::Contestada => "Contestada",
        CallOutcome::NoContestada => "No contestada",
        CallOutcome::Cancelada => "Cancelada",
        CallOutcome::Ocupada => "Ocupada",
        CallOutcome::Rechazada => "Rechazada",
        CallOutcome::Redirigida => "Redirigida",
        CallOutcome::SinRespuesta => "Sin respuesta",
        CallOutcome::Cortada => "Cortada",
        CallOutcome::AMedias => "A medias",
        CallOutcome::Correcta => "Correcta",
        CallOutcome::PideClave => "Pide contraseña",
        CallOutcome::Error => return code.map_or("Error".into(), |c| format!("Error {c}")),
    };
    text.into()
}

/// Lo que se cuenta de una llamada que no tiene ningún fallo.
fn story(cap: &Capture, c: &Call, o: CallOutcome, code: Option<u16>) -> String {
    let rang = c.rang(cap);
    let end = c
        .cancel
        .and_then(|i| c.msg(cap, i))
        .or_else(|| last_final(cap, c, c.txs.iter().rfind(|t| t.method == "INVITE" && !t.inside)?).and_then(|x| c.msg(cap, x.1)))
        .map(|m| m.ts);
    match (o, rang, end) {
        (CallOutcome::Cancelada, ..) if elsewhere(cap, c) => "La cogió otro teléfono".into(),
        (CallOutcome::Cancelada, Some(r), Some(e)) => format!("Sonó {} y se colgó antes de contestar", secs(e - r)),
        (CallOutcome::Cancelada, None, Some(e)) => format!("Se colgó a los {}, antes de que sonara", secs(e - c.start(cap))),
        (CallOutcome::NoContestada, Some(r), Some(e)) => format!("Sonó {} y nadie contestó", secs(e - r)),
        (CallOutcome::Contestada, ..) => "Sin fallos: sonido en los dos sentidos y fin normal".into(),
        _ => state(o, code),
    }
}

pub fn secs(s: f64) -> String {
    if s < 9.95 {
        format!("{s:.1} s").replace('.', ",")
    } else {
        format!("{s:.0} s")
    }
}

/// Última respuesta definitiva de una petición: código y mensaje.
pub fn last_final(cap: &Capture, c: &Call, t: &Tx) -> Option<(u16, usize)> {
    t.resps.iter().filter_map(|r| Some((c.msg(cap, *r)?.sip.code()?, *r))).rfind(|x| x.0 >= 200)
}

/// El verde solo sale si no falta nada por ver: lo que falta llega como hallazgo.
fn verdict(c: &Call, o: CallOutcome, f: &[Finding]) -> Verdict {
    match f.iter().filter(|x| x.conclusive).map(|x| x.level).max() {
        Some(Level::Problema) => Verdict::Problema,
        Some(Level::Aviso) => Verdict::Aviso,
        _ if f.iter().any(|x| !x.conclusive) => Verdict::NoConcluyente,
        _ if o == CallOutcome::Correcta || (c.is_call && o == CallOutcome::Contestada) => Verdict::Ok,
        _ => Verdict::Neutro,
    }
}

fn kind(c: &Call) -> Kind {
    match c.tx().map(|t| t.method.as_str()) {
        _ if c.is_call => Kind::Llamada,
        Some("REGISTER") => Kind::Register,
        Some("OPTIONS") => Kind::Options,
        Some("SUBSCRIBE" | "NOTIFY") => Kind::Suscripcion,
        _ => Kind::Otros,
    }
}

/// Cuántas peticiones lleva lo que no es una llamada, y cuántas fallaron. Pedir
/// la contraseña es un paso de la misma petición.
fn rounds(cap: &Capture, c: &Call) -> (u32, u32) {
    let (mut all, mut bad) = (0, 0);
    let mut seen: HashSet<(&str, u32)> = HashSet::new();
    let last_cseq = c.txs.iter().map(|t| t.cseq).max().unwrap_or(0);
    for t in &c.txs {
        let end = last_final(cap, c, t).map(|x| x.0);
        if (matches!(end, Some(401 | 407)) && t.cseq < last_cseq) || !seen.insert((&t.method, t.cseq)) {
            continue;
        }
        all += 1;
        let fresh = t.reqs.last().and_then(|r| c.msg(cap, *r)).is_some_and(|m| cap.last - m.ts < 1.0);
        bad += u32::from(match end {
            Some(408 | 500..=599) => true,
            // Un sondeo contestado, aunque sea con un error, demuestra que hay alguien.
            Some(x) => x >= 400 && t.method != "OPTIONS",
            None => !fresh && !c.one_sided,
        });
    }
    (all, bad)
}

pub fn row(cap: &Capture, c: &Call, f: &[Finding], index: u32) -> CallRow {
    let first = c.tx().and_then(|t| t.reqs.first().or(t.resps.first())).and_then(|i| c.msg(cap, *i));
    let (outcome, code) = outcome(cap, c);
    let verdict = verdict(c, outcome, f);
    let mut ips: Vec<String> = Vec::new();
    for ip in [c.caller, c.callee].into_iter().flatten().chain(c.ends.iter().flatten().map(|e| e.addr.ip())) {
        let ip = ip.to_string();
        if !ips.contains(&ip) && ips.len() < 16 {
            ips.push(ip);
        }
    }
    let (times, failed) = if c.is_call { (1, 0) } else { rounds(cap, c) };
    CallRow {
        index,
        call: c.is_call,
        kind: kind(c),
        times,
        failed,
        method: c.tx().map(|t| t.method.clone()).unwrap_or_default(),
        call_id: first.map(|m| m.sip.call_id.clone()).unwrap_or_default(),
        from: first.map(|m| party_name(&m.sip.from)).unwrap_or_default(),
        to: first.map(|m| party_name(&m.sip.to)).unwrap_or_default(),
        ips,
        start: c.start(cap),
        talk: c.answer.filter(|_| c.bye.is_some()).map(|a| (c.end(cap) - a.0).max(0.0)),
        outcome,
        code,
        state: state(outcome, code),
        verdict,
        headline: match f.first() {
            Some(x) if !matches!(verdict, Verdict::Ok | Verdict::Neutro) => x.title.clone(),
            _ => story(cap, c, outcome, code),
        },
    }
}

fn sdp_line(m: &Msg) -> String {
    let Some(a) = m.sip.sdp.as_ref().and_then(|s| s.main()) else { return String::new() };
    let names: Vec<&str> = a.codecs.iter().map(|c| c.1.as_str()).filter(|n| !n.is_empty() && !n.eq_ignore_ascii_case("telephone-event")).take(4).collect();
    let dir = match (a.dir.send, a.dir.recv) {
        (true, true) => "",
        (true, false) => " · solo envía",
        (false, true) => " · solo recibe",
        _ => " · parado",
    };
    let ip = a.ip.map(|i| i.to_string()).unwrap_or_default();
    format!("{ip}:{} {}{}{dir}", a.port, names.join(", "), if a.srtp { " (cifrado)" } else { "" })
}

/// Nombre del códec de un tipo de carga, según los SDP de la llamada.
pub fn codec(cap: &Capture, c: &Call, pt: u8) -> String {
    let mut named = c.msgs.iter().filter_map(|i| cap.msgs.get(*i)?.sip.sdp.as_ref()).flat_map(|x| &x.audio).flat_map(|a| &a.codecs);
    let found = named.find(|x| x.0 == pt && !x.1.is_empty()).map(|x| x.1.clone());
    found.or(sip::fixed_codec(pt).map(|x| x.0.into())).unwrap_or_else(|| format!("tipo {pt}"))
}

pub fn stream_row(cap: &Capture, c: &Call, s: &Stream, side: Option<Side>) -> StreamRow {
    let t0 = c.start(cap);
    let codec = codec(cap, c, s.main_type());
    StreamRow {
        src: s.src.to_string(),
        dst: s.dst.to_string(),
        sender: side.map(|x| x.name()).unwrap_or_default().into(),
        playable: super::audio::playable(&codec) && !c.ends.iter().flatten().any(|e| e.srtp),
        codec,
        packets: u32::try_from(s.packets).unwrap_or(u32::MAX),
        first: s.first - t0,
        last: s.last - t0,
        loss: s.loss(),
        jitter_mean: s.jitter_mean(),
        jitter_max: s.jitter_mean().map(|_| s.jitter_max),
    }
}

pub fn detail(cap: &Capture, calls: &[Call], c: &Call, f: &[Finding], index: u32) -> CallDetail {
    let t0 = c.start(cap);
    let mut parties: Vec<Party> = Vec::new();
    let mut messages = Vec::new();
    for i in 0..c.msgs.len().min(MAX_SENT) {
        let Some(m) = c.msg(cap, i) else { continue };
        for (ip, sent) in [(m.src.ip(), true), (m.dst.ip(), false)] {
            let text = ip.to_string();
            let agent = if sent { m.sip.agent.as_str() } else { "" };
            match parties.iter_mut().find(|p| p.ip == text) {
                Some(p) if p.agent.is_empty() => p.agent = agent.into(),
                Some(_) => {}
                None => {
                    let role = if c.late {
                        ""
                    } else if Some(ip) == c.caller {
                        "Origen"
                    } else if Some(ip) == c.callee {
                        "Destino"
                    } else {
                        "Intermedio"
                    };
                    parties.push(Party { ip: text, role: role.into(), agent: agent.into() });
                }
            }
        }
        let kind = match m.sip.code() {
            None => "request",
            Some(100..=199) => "progress",
            Some(200..=299) => "ok",
            Some(401 | 407) => "challenge",
            Some(_) => "error",
        };
        messages.push(FlowMessage {
            n: i as u32 + 1,
            frame: m.frames.last().copied().unwrap_or(0),
            at: m.ts - t0,
            src: m.src.ip().to_string(),
            src_port: m.src.port(),
            dst: m.dst.ip().to_string(),
            dst_port: m.dst.port(),
            label: m.sip.label(),
            sdp: sdp_line(m),
            kind: kind.into(),
            repeated: c.again.contains(&i),
            copy: c.copies.contains(&i),
        });
    }
    let streams = c.streams.iter().filter_map(|(n, side)| Some((cap.streams.get(*n)?, side))).take(200).map(|(s, side)| stream_row(cap, c, s, *side)).collect();
    CallDetail {
        index,
        parties,
        messages,
        more: c.msgs.len().saturating_sub(MAX_SENT) as u32,
        streams,
        bands: super::bandas::bands(cap, c),
        holds: c.holds(cap).into_iter().take(500).map(|(a, b)| (a - t0, b - t0)).collect(),
        findings: f.to_vec(),
        checks: super::reglas::checks(cap, c, f),
        legs: c.prev.iter().filter_map(|l| leg(cap, calls, l, false)).chain(c.next.iter().take(20).filter_map(|l| leg(cap, calls, l, true))).collect(),
    }
}
