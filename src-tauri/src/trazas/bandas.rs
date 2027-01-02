//! Cuándo suena, calla, se corta o está en espera cada lado de la llamada.

use super::hechos::{Call, Capture, Side};
use super::rtp::Hear;
use super::tipos::{Band, BandKind, Bands};

/// Lo más fino que se distingue, y cuántos trozos se guardan como mucho.
const CELL: f64 = 0.25;
const MAX_CELLS: f64 = 4000.0;
/// Sin el final a la vista, lo que se enseña después del último audio.
const TAIL: f64 = 30.0;

/// Con dos flujos a la vez manda el que se oye.
fn rank(k: BandKind) -> u8 {
    match k {
        BandKind::Corte => 0,
        BandKind::Espera => 1,
        BandKind::Confort => 2,
        BandKind::SinOir => 3,
        BandKind::Silencio => 4,
        BandKind::Bajo => 5,
        BandKind::Sonido => 6,
    }
}

pub fn bands(cap: &Capture, c: &Call) -> Option<Bands> {
    let (start, _) = c.answer?;
    let last = c.streams.iter().filter_map(|s| cap.streams.get(s.0)).map(|s| s.last).reduce(f64::max)?;
    let end = if c.bye.is_some() { c.end(cap) } else { cap.last.min(last + TAIL) };
    if c.fax || end - start < CELL {
        return None;
    }
    let t0 = c.start(cap);
    let size = ((end - start) / MAX_CELLS).max(CELL);
    let side = |s| side(cap, c, s, start, end, size, t0);
    Some(Bands { from: start - t0, to: end - t0, caller: side(Side::Caller), callee: side(Side::Callee) })
}

fn side(cap: &Capture, c: &Call, side: Side, start: f64, end: f64, size: f64, t0: f64) -> Vec<Band> {
    let secret = c.ends.iter().flatten().any(|e| e.srtp);
    let count = ((end - start) / size).ceil() as usize;
    let mut cells = vec![BandKind::Corte; count];
    let place = |t: f64| ((t - start) / size).round().max(0.0) as usize;
    let mut paint = |from: f64, to: f64, kind: BandKind| {
        let (a, b) = (place(from).min(count), place(to).min(count));
        // Un trozo muy corto también tiene que verse.
        let b = if b == a && to > start && from < end { (a + 1).min(count) } else { b };
        for cell in cells.get_mut(a..b.max(a)).into_iter().flatten().filter(|x| rank(**x) < rank(kind)) {
            *cell = kind;
        }
    };
    for (i, p) in c.phases.iter().enumerate() {
        let can = if side == Side::Caller { p.caller_sends } else { p.callee_sends };
        if !can {
            paint(p.from, c.phases.get(i + 1).map_or(end, |n| n.from), BandKind::Espera);
        }
    }
    for s in c.flows(cap, side) {
        for (i, r) in s.runs.iter().enumerate() {
            let kind = match r.kind {
                _ if secret => BandKind::SinOir,
                Hear::Loud => BandKind::Sonido,
                Hear::Faint => BandKind::Bajo,
                Hear::Mute => BandKind::Silencio,
                Hear::Noise => BandKind::Confort,
                Hear::Unknown => BandKind::SinOir,
            };
            // Tras el ruido de confort no llega nada hasta que se vuelve a hablar.
            let to = if r.kind == Hear::Noise { s.runs.get(i + 1).map_or(end, |n| n.from) } else { r.to };
            paint(r.from, to, kind);
        }
    }
    let mut out: Vec<Band> = Vec::new();
    for (i, kind) in cells.into_iter().enumerate() {
        let (from, to) = (start + i as f64 * size - t0, (start + (i + 1) as f64 * size).min(end) - t0);
        match out.last_mut() {
            Some(l) if l.kind == kind => l.to = to,
            _ => out.push(Band { kind, from, to }),
        }
    }
    smooth(out)
}

/// El audio tarda unas centésimas en arrancar y en parar: eso no es un corte.
fn smooth(mut v: Vec<Band>) -> Vec<Band> {
    let short = |b: &Band| b.kind == BandKind::Corte && b.to - b.from < 0.6;
    if v.len() > 1 && v.first().is_some_and(short) {
        let from = v.remove(0).from;
        if let Some(n) = v.first_mut() {
            n.from = from;
        }
    }
    if v.len() > 1 && v.last().is_some_and(short) {
        let to = v.pop().map(|b| b.to);
        if let (Some(l), Some(to)) = (v.last_mut(), to) {
            l.to = to;
        }
    }
    v
}
