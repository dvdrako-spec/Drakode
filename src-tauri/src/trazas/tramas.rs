//! La captura trama a trama, para la vista avanzada. La lista se hace la primera
//! vez que se pide; los bytes de cada trama se vuelven a leer del archivo.

use super::captura::Reader;
use super::desglose::{self, Context};
use super::filtro::{self, inside, Expr, Num, Way};
use super::hechos::{codec, stream_row, Call, Capture};
use super::tipos::*;
use super::Fallo;
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};

/// Unos 150 MB de lista en el peor caso.
const MAX_ROWS: usize = 1_000_000;
const NONE: u32 = u32::MAX;
/// Bytes de una trama que se mandan a la interfaz.
const MAX_SHOWN: usize = 16 << 10;
const MAX_POINTS: usize = 200_000;

struct Row {
    ts: f64,
    n: u32,
    src: Option<IpAddr>,
    dst: Option<IpAddr>,
    sp: u16,
    dp: u16,
    len: u32,
    proto: &'static str,
    l4: u8,
    /// Posición en los mensajes, los flujos y las llamadas de la captura.
    msg: u32,
    stream: u32,
    call: u32,
    seq: u16,
    /// Tramas que faltan justo antes; `late` si llega fuera de su sitio.
    lost: u16,
    late: bool,
    pt: u8,
    rtp_ts: u32,
    text: Box<str>,
}

pub struct Index {
    rows: Vec<Row>,
    pub limited: bool,
}

/// Las tramas que se están viendo y desde cuándo se cuenta el tiempo.
#[derive(Default)]
pub struct View {
    pub id: u32,
    rows: Vec<u32>,
    base: f64,
}

/// Unas cuantas tramas seguidas con sus bytes, para no releer al pasar de una a otra.
#[derive(Default)]
pub struct Block {
    first: u32,
    frames: Vec<Raw>,
}

struct Raw {
    link: u32,
    orig: u32,
    data: Vec<u8>,
}

/// Cómo va cada flujo mientras se recorre: última secuencia.
fn step(seen: &mut HashMap<u32, u16>, stream: u32, seq: u16) -> (u16, bool) {
    let Some(top) = seen.get_mut(&stream) else {
        seen.insert(stream, seq);
        return (0, false);
    };
    let jump = seq.wrapping_sub(*top);
    match jump {
        1..3000 => {
            *top = seq;
            (jump - 1, false)
        }
        // Un poco por detrás: repetida o fuera de orden.
        0 | 0xff00..=0xffff => (0, true),
        _ => {
            *top = seq;
            (0, false)
        }
    }
}

pub fn index(cap: &Capture, calls: &[Call], mut rd: Reader, stop: &AtomicBool) -> Result<Index, Fallo> {
    // Trama → mensaje SIP, y mensaje o flujo → llamada.
    let mut msgs: HashMap<u32, u32> = HashMap::new();
    for (i, m) in cap.msgs.iter().enumerate() {
        for f in &m.frames {
            msgs.entry(*f).or_insert(i as u32);
        }
    }
    let mut of_msg = vec![(NONE, false); cap.msgs.len()];
    let mut of_stream = vec![NONE; cap.streams.len()];
    for (k, c) in calls.iter().enumerate() {
        for (i, m) in c.msgs.iter().enumerate() {
            if let Some(o) = of_msg.get_mut(*m) {
                *o = (k as u32, c.again.contains(&i) || c.copies.contains(&i));
            }
        }
        for (s, _) in &c.streams {
            if let Some(o) = of_stream.get_mut(*s) {
                *o = k as u32;
            }
        }
    }
    let streams: HashMap<_, u32> = cap.streams.iter().enumerate().map(|(i, s)| ((s.src, s.dst, s.ssrc), i as u32)).collect();
    let mut seen = HashMap::new();
    let mut out = Index { rows: Vec::new(), limited: false };
    while let Some(f) = rd.next()? {
        if f.n % 4096 == 0 && stop.load(Ordering::Relaxed) {
            return Err(Fallo::Cancelado);
        }
        if out.rows.len() >= MAX_ROWS {
            out.limited = true;
            break;
        }
        let b = desglose::brief(f.link, f.data);
        let mut r = Row {
            ts: f.ts,
            n: f.n,
            src: b.src,
            dst: b.dst,
            sp: b.sp,
            dp: b.dp,
            len: f.orig,
            proto: b.proto,
            l4: b.l4,
            msg: NONE,
            stream: NONE,
            call: NONE,
            seq: 0,
            lost: 0,
            late: false,
            pt: 0,
            rtp_ts: 0,
            text: "".into(),
        };
        let flow = b.rtp.zip(b.src).zip(b.dst).and_then(|((h, s), d)| Some((h, *streams.get(&(SocketAddr::new(s, b.sp), SocketAddr::new(d, b.dp), h.0))?)));
        if let Some((i, m)) = msgs.get(&f.n).and_then(|i| Some((*i, cap.msgs.get(*i as usize)?))) {
            let (call, again) = of_msg.get(i as usize).copied().unwrap_or((NONE, false));
            r.proto = "SIP";
            (r.msg, r.call) = (i, call);
            let last = m.frames.iter().max().copied().unwrap_or(f.n);
            r.text = if last != f.n {
                format!("Trozo de «{}», que se completa en la trama {last}", m.sip.label()).into()
            } else {
                let mut t = m.sip.line();
                if let Some(a) = m.sip.sdp.as_ref().and_then(|s| s.main()) {
                    let names: Vec<_> = a.codecs.iter().filter(|c| !c.1.is_empty()).map(|c| c.1.as_str()).take(6).collect();
                    t += &format!("  SDP: {}", names.join(", "));
                }
                if again {
                    t += "  repetido";
                }
                t.into()
            };
        } else if let Some(((_, seq, ts, pt), i)) = flow {
            r.proto = "RTP";
            (r.stream, r.seq, r.rtp_ts, r.pt) = (i, seq, ts, pt);
            r.call = of_stream.get(i as usize).copied().unwrap_or(NONE);
            (r.lost, r.late) = step(&mut seen, i, seq);
        } else {
            r.text = b.text.into();
        }
        out.rows.push(r);
    }
    out.rows.shrink_to_fit();
    Ok(out)
}

/// Lo que se quiere ver.
#[derive(Default)]
pub struct Query {
    pub call: Option<u32>,
    pub sip: bool,
    pub rtp: bool,
    pub other: bool,
    pub filter: String,
}

struct Scope {
    calls: HashSet<u32>,
    hosts: HashSet<IpAddr>,
    from: f64,
    to: f64,
}

/// La llamada, sus otros tramos y lo demás que se dicen esos equipos mientras dura.
fn scope(cap: &Capture, calls: &[Call], i: usize) -> Option<Scope> {
    let mut s = Scope { calls: HashSet::new(), hosts: HashSet::new(), from: f64::INFINITY, to: f64::NEG_INFINITY };
    let mut todo = vec![i];
    while let Some(k) = todo.pop() {
        if s.calls.len() >= 20 || !s.calls.insert(k as u32) {
            continue;
        }
        let c = calls.get(k)?;
        todo.extend(c.next.iter().chain(&c.prev).map(|l| l.call));
        s.from = s.from.min(c.start(cap));
        s.to = s.to.max(c.end(cap)).max(c.last(cap));
        let ends = c.msgs.iter().filter_map(|m| cap.msgs.get(*m)).map(|m| (m.src, m.dst));
        for (a, b) in ends.chain(c.streams.iter().filter_map(|x| cap.streams.get(x.0)).map(|x| (x.src, x.dst))) {
            s.hosts.extend([a.ip(), b.ip()]);
        }
    }
    Some(s)
}

fn matches(e: &Expr, r: &Row, cap: &Capture) -> bool {
    let msg = || cap.msgs.get(r.msg as usize);
    let sides = |way: Way| (way != Way::Dst, way != Way::Src);
    match e {
        Expr::And(a, b) => matches(a, r, cap) && matches(b, r, cap),
        Expr::Or(a, b) => matches(a, r, cap) || matches(b, r, cap),
        Expr::Not(a) => !matches(a, r, cap),
        Expr::Proto("udp") => r.l4 == 17,
        Expr::Proto("tcp") => r.l4 == 6,
        Expr::Proto("ip") => r.src.is_some_and(|x| x.is_ipv4()) && r.proto != "ARP",
        Expr::Proto("ipv6") => r.src.is_some_and(|x| x.is_ipv6()),
        Expr::Proto("sdp") => msg().is_some_and(|m| m.sip.sdp.is_some()),
        Expr::Proto(p) => r.proto.eq_ignore_ascii_case(p),
        Expr::Ip(way, net, len) => {
            let hit = |x: Option<IpAddr>| x.is_some_and(|x| inside(x, *net, *len));
            let (a, b) = sides(*way);
            (a && hit(r.src)) || (b && hit(r.dst))
        }
        Expr::Port(way, op, v) => {
            let (a, b) = sides(*way);
            r.sp | r.dp != 0 && ((a && op.test(r.sp.into(), *v)) || (b && op.test(r.dp.into(), *v)))
        }
        Expr::Num(Num::Frame, op, v) => op.test(r.n, *v),
        Expr::Num(Num::Bytes, op, v) => op.test(r.len, *v),
        Expr::Num(Num::Status, op, v) => msg().and_then(|m| m.sip.code()).is_some_and(|c| op.test(c.into(), *v)),
        Expr::CallId(v) => msg().is_some_and(|m| m.sip.call_id == *v),
        Expr::Method(v) => msg().is_some_and(|m| m.sip.is_request() && m.sip.method.eq_ignore_ascii_case(v)),
        Expr::Contains(v) => r.text.to_lowercase().contains(v) || msg().is_some_and(|m| String::from_utf8_lossy(&m.raw).to_lowercase().contains(v)),
    }
}

impl View {
    pub fn len(&self) -> u32 {
        self.rows.len() as u32
    }
}

impl Index {
    /// `Err`: el filtro no se entiende, con el motivo.
    pub fn view(&self, cap: &Capture, calls: &[Call], q: &Query, id: u32) -> Result<View, String> {
        let filter = filtro::parse(&q.filter)?;
        let only = q.call.and_then(|i| scope(cap, calls, i as usize));
        let keep = |r: &Row| {
            let kind = match r.proto {
                "SIP" => q.sip,
                "RTP" | "RTCP" => q.rtp,
                _ => q.other,
            };
            let mine = only.as_ref().is_none_or(|s| {
                if r.call != NONE {
                    return s.calls.contains(&r.call);
                }
                let near = r.ts >= s.from - 1.0 && r.ts <= s.to + 1.0;
                r.msg == NONE && near && r.src.zip(r.dst).is_some_and(|(a, b)| s.hosts.contains(&a) && s.hosts.contains(&b))
            });
            kind && mine && filter.as_ref().is_none_or(|e| matches(e, r, cap))
        };
        let rows = self.rows.iter().enumerate().filter(|(_, r)| keep(r)).map(|(i, _)| i as u32).collect();
        Ok(View { id, rows, base: only.map_or(cap.first, |s| s.from) })
    }

    pub fn total(&self) -> u32 {
        self.rows.len() as u32
    }

    fn row(&self, n: u32) -> Option<&Row> {
        self.rows.get(self.rows.binary_search_by_key(&n, |r| r.n).ok()?)
    }

    pub fn list(&self, cap: &Capture, calls: &[Call], v: &View, from: u32, count: u32) -> Vec<TraceRow> {
        let from = from as usize;
        let mut before = from.checked_sub(1).and_then(|i| self.rows.get(*v.rows.get(i)? as usize)).map(|r| r.ts);
        let some = v.rows.iter().skip(from).take(count.min(1000) as usize).filter_map(|i| self.rows.get(*i as usize));
        some.map(|r| {
            let gap = before.map_or(0.0, |b| (r.ts - b) * 1000.0);
            before = Some(r.ts);
            let ip = |x: Option<IpAddr>| x.map(|x| x.to_string()).unwrap_or_default();
            let (info, warn) = self.info(cap, calls, r);
            TraceRow {
                n: r.n,
                at: r.ts - v.base,
                gap,
                src: ip(r.src),
                dst: ip(r.dst),
                src_port: r.sp,
                dst_port: r.dp,
                proto: r.proto.into(),
                bytes: r.len,
                info,
                warn,
            }
        })
        .collect()
    }

    fn codec(&self, cap: &Capture, calls: &[Call], r: &Row) -> String {
        match calls.get(r.call as usize) {
            Some(c) => codec(cap, c, r.pt),
            None => super::sip::fixed_codec(r.pt).map_or_else(|| format!("tipo {}", r.pt), |c| c.0.into()),
        }
    }

    fn info(&self, cap: &Capture, calls: &[Call], r: &Row) -> (String, bool) {
        if r.stream == NONE {
            let bad = cap.msgs.get(r.msg as usize).and_then(|m| m.sip.code()).is_some_and(|c| c >= 400 && !matches!(c, 401 | 407));
            return (r.text.to_string(), bad);
        }
        let mut t = format!("{}  Sec={}  Hora={}", self.codec(cap, calls, r), r.seq, r.rtp_ts);
        match r.lost {
            0 if r.late => t += "  llega tarde o repetida",
            0 => {}
            1 => t += "  falta 1 trama antes de esta",
            n => t += &format!("  faltan {n} tramas antes de esta"),
        }
        (t, r.lost > 0 || r.late)
    }

    /// Por dónde va la trama `n` en la lista, o la primera de después.
    pub fn find(&self, v: &View, n: u32) -> (u32, bool) {
        match v.rows.binary_search_by_key(&n, |i| self.rows.get(*i as usize).map_or(NONE, |r| r.n)) {
            Ok(i) => (i as u32, true),
            Err(i) => (i as u32, false),
        }
    }

    /// El flujo de audio de la trama `n`, punto a punto.
    pub fn flow(&self, cap: &Capture, calls: &[Call], n: u32) -> Option<TraceFlow> {
        let me = self.row(n).filter(|r| r.stream != NONE)?;
        let mut last: Option<f64> = None;
        let mut t0 = me.ts;
        let mut points = Vec::new();
        for r in self.rows.iter().filter(|r| r.stream == me.stream).take(MAX_POINTS) {
            if last.is_none() {
                t0 = r.ts;
            }
            points.push(FlowPoint { n: r.n, at: r.ts - t0, gap: last.map_or(0.0, |l| (r.ts - l) * 1000.0), lost: r.lost.into() });
            last = Some(r.ts);
        }
        let c = calls.get(me.call as usize);
        let side = c.and_then(|c| c.streams.iter().find(|s| s.0 == me.stream as usize)).and_then(|s| s.1);
        let stream = c.and_then(|c| Some(stream_row(cap, c, cap.streams.get(me.stream as usize)?, side)));
        Some(TraceFlow { call: c.map(|_| me.call), start: c.map_or(0.0, |c| t0 - c.start(cap)), stream, points })
    }

    /// Una trama por dentro.
    pub fn frame(&self, cap: &Capture, calls: &[Call], block: &Block, n: u32) -> Option<TraceFrame> {
        let raw = block.get(n)?;
        let r = self.row(n)?;
        let m = cap.msgs.get(r.msg as usize);
        let cx = Context {
            frame: n,
            when: format!("{:.6} s desde el principio de la captura", r.ts - cap.first).replace('.', ","),
            cut: (raw.orig as usize > raw.data.len()).then_some(raw.orig),
            fits: r.dst.and_then(|d| cap.mss.get(&d)).map(|v| u32::from(v.0) + 40),
            codec: (r.stream != NONE).then(|| self.codec(cap, calls, r)),
            sip: m.map(|m| (&*m.raw, m.sip.label(), m.frames.as_slice())),
        };
        let mut nodes = desglose::nodes(raw.link, &raw.data, &cx);
        let shown = raw.data.len().min(MAX_SHOWN);
        for x in &mut nodes {
            x.to = x.to.min(shown as u32);
            x.from = x.from.min(x.to);
        }
        Some(TraceFrame {
            n,
            nodes,
            bytes: raw.data.get(..shown)?.to_vec(),
            size: raw.data.len() as u32,
            audio: r.stream != NONE,
            call: (r.call != NONE).then_some(r.call),
        })
    }

    /// Guarda las tramas de la vista en un pcapng nuevo.
    pub fn save(&self, v: &View, mut rd: Reader, out: &mut impl Write, stop: &AtomicBool) -> Result<u32, Fallo> {
        let mut want = v.rows.iter().filter_map(|i| self.rows.get(*i as usize)).map(|r| r.n).peekable();
        let mut links: Vec<u32> = Vec::new();
        let mut done = 0;
        block(out, 0x0a0d_0d0a, &[&0x1a2b_3c4du32.to_le_bytes()[..], &[1, 0, 0, 0], &[0xff; 8]].concat())?;
        while let Some(n) = want.peek().copied() {
            let Some(f) = rd.next()? else { break };
            if f.n % 4096 == 0 && stop.load(Ordering::Relaxed) {
                return Err(Fallo::Cancelado);
            }
            if f.n < n {
                continue;
            }
            want.next();
            let which = match links.iter().position(|l| *l == f.link) {
                Some(i) => i,
                None => {
                    block(out, 1, &[&(f.link as u16).to_le_bytes()[..], &[0; 6]].concat())?;
                    links.push(f.link);
                    links.len() - 1
                }
            };
            let us = (f.ts.max(0.0) * 1e6).round() as u64;
            let mut b = Vec::with_capacity(f.data.len() + 24);
            for x in [which as u32, (us >> 32) as u32, us as u32, f.data.len() as u32, f.orig] {
                b.extend(x.to_le_bytes());
            }
            b.extend(f.data);
            b.resize(b.len().div_ceil(4) * 4, 0);
            block(out, 6, &b)?;
            done += 1;
        }
        out.flush().map_err(Fallo::Io)?;
        Ok(done)
    }
}

fn block(out: &mut impl Write, kind: u32, body: &[u8]) -> Result<(), Fallo> {
    let len = (body.len() as u32 + 12).to_le_bytes();
    [&kind.to_le_bytes()[..], &len, body, &len].iter().try_for_each(|b| out.write_all(b)).map_err(Fallo::Io)
}

impl Block {
    fn get(&self, n: u32) -> Option<&Raw> {
        self.frames.get(n.checked_sub(self.first)? as usize)
    }
    pub fn has(&self, n: u32) -> bool {
        self.get(n).is_some()
    }
    /// Lee `n` y las de su alrededor.
    pub fn read(mut rd: Reader, n: u32) -> Result<Block, Fallo> {
        let first = n.saturating_sub(200).max(1);
        let mut out = Block { first, frames: Vec::new() };
        let mut size = 0;
        while let Some(f) = rd.next()? {
            if f.n < first {
                continue;
            }
            size += f.data.len();
            out.frames.push(Raw { link: f.link, orig: f.orig, data: f.data.to_vec() });
            if f.n >= n && (f.n >= n.saturating_add(600) || size > 16 << 20) {
                break;
            }
        }
        Ok(out)
    }
}
