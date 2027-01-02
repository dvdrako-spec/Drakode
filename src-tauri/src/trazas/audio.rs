//! El audio de una llamada, para oírlo. Solo se lee cuando se pide: vuelve a
//! recorrer la captura y coloca cada paquete en su momento. Suena lo que pasó
//! por el punto de captura, no lo que arregle después cada teléfono.

use super::bytes::be16;
use super::captura::Reader;
use super::hechos::{self, Call, Capture, Side};
use super::red::{Decoder, L4};
use super::tipos::{Gap, SoundInfo};
use super::{rtp, Fallo};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

pub const RATE: u32 = 8000;
/// Con dos canales, unos 58 MB.
const MAX_SECS: u32 = 1800;
const MAX_LEN: usize = (RATE * MAX_SECS) as usize;
const MAX_GAPS: usize = 2000;

pub struct Sound {
    pub info: SoundInfo,
    /// Lo que manda el llamante y lo que manda el llamado.
    pub sides: [Vec<i16>; 2],
}

pub fn playable(codec: &str) -> bool {
    codec.eq_ignore_ascii_case("PCMA") || codec.eq_ignore_ascii_case("PCMU")
}

fn alaw(b: u8) -> i16 {
    let b = b ^ 0x55;
    let (exp, man) = (u32::from(b >> 4 & 7), i16::from(b & 15) << 4);
    let v = if exp == 0 { man + 8 } else { (man + 0x108) << (exp - 1) };
    if b & 0x80 != 0 {
        v
    } else {
        -v
    }
}

fn ulaw(b: u8) -> i16 {
    let b = !b;
    let v = (((i16::from(b & 15) << 3) + 0x84) << (b >> 4 & 7)) - 0x84;
    if b & 0x80 != 0 {
        -v
    } else {
        v
    }
}

/// Lo fuerte que suena cada byte, de 0 a 32.767.
const fn loudness(mu: bool) -> [u16; 256] {
    let mut t = [0u16; 256];
    let mut i = 0;
    while i < 256 {
        let b = if mu { !(i as u8) } else { i as u8 ^ 0x55 };
        let (exp, man) = (b as u32 >> 4 & 7, b as u32 & 15);
        let v = if mu {
            (((man << 3) + 0x84) << exp) - 0x84
        } else if exp == 0 {
            (man << 4) + 8
        } else {
            ((man << 4) + 0x108) << (exp - 1)
        };
        #[allow(clippy::indexing_slicing)]
        {
            t[i] = v as u16;
        }
        i += 1;
    }
    t
}
static ULAW: [u16; 256] = loudness(true);
static ALAW: [u16; 256] = loudness(false);

/// Lo más fuerte que suena un trozo de G.711, de 0 a 32.767.
pub fn peak(data: &[u8], mu: bool) -> u16 {
    let t = if mu { &ULAW } else { &ALAW };
    data.iter().filter_map(|b| t.get(usize::from(*b))).copied().max().unwrap_or(0)
}

/// Lo que lleva el paquete RTP, sin cabeceras ni relleno.
pub fn payload(b: &[u8]) -> Option<&[u8]> {
    let first = *b.first()?;
    let mut at = 12 + usize::from(first & 15) * 4;
    if first & 0x10 != 0 {
        at += 4 + usize::from(be16(b, at + 2)?) * 4;
    }
    let pad = if first & 0x20 != 0 { usize::from(*b.last()?) } else { 0 };
    b.get(at..b.len().checked_sub(pad)?)
}

/// Por dónde va cada flujo.
#[derive(Default)]
struct Head {
    /// Posición de una muestra y su hora RTP.
    anchor: Option<(i64, u32)>,
    seq: u16,
    end: i64,
}

pub fn sound(cap: &Capture, c: &Call, mut rd: Reader, stop: &AtomicBool) -> Result<Sound, Fallo> {
    let mut out = Sound { info: SoundInfo { rate: RATE, start: 0.0, gaps: Vec::new(), missing: Vec::new(), limited: false }, sides: Default::default() };
    if c.ends.iter().flatten().any(|e| e.srtp) {
        out.info.missing.push("SRTP (cifrado)".into());
        return Ok(out);
    }
    let flows: Vec<_> = c.streams.iter().filter_map(|(n, side)| Some((cap.streams.get(*n)?, (*side)?))).collect();
    let Some(t0) = flows.iter().map(|f| f.0.first).reduce(f64::min) else { return Ok(out) };
    out.info.start = t0 - c.start(cap);
    let mut heads: HashMap<_, (Side, Head)> = flows.iter().map(|(s, side)| ((s.src, s.dst, s.ssrc), (*side, Head::default()))).collect();
    // Tipo de carga → ley μ o no; lo que no se sabe tocar se apunta una vez.
    let mut kinds: HashMap<u8, Option<bool>> = HashMap::new();
    let mut dec = Decoder::default();
    let mut n = 0u32;
    while let Some(f) = rd.next()? {
        n = n.wrapping_add(1);
        if n % 4096 == 0 && stop.load(Ordering::Relaxed) {
            return Err(Fallo::Cancelado);
        }
        let Some(p) = dec.decode(&f).filter(|p| matches!(p.l4, L4::Udp)) else { continue };
        let Some(h) = rtp::header(&p.data) else { continue };
        let Some((side, head)) = heads.get_mut(&(p.src, p.dst, h.ssrc)) else { continue };
        let missing = &mut out.info.missing;
        let mu = *kinds.entry(h.pt).or_insert_with(|| {
            let name = hechos::codec(cap, c, h.pt);
            if playable(&name) {
                return Some(name.eq_ignore_ascii_case("PCMU"));
            }
            // Los tonos y el ruido de confort no son voz: no se echan en falta.
            if !name.eq_ignore_ascii_case("telephone-event") && !name.eq_ignore_ascii_case("CN") && !missing.contains(&name) {
                missing.push(name);
            }
            None
        });
        let (Some(mu), Some(data)) = (mu, payload(&p.data)) else { continue };
        let came = ((p.ts - t0) * f64::from(RATE)) as i64;
        let mut pos = head.anchor.map_or(came, |(at, ts)| at + i64::from(h.ts.wrapping_sub(ts) as i32));
        // El reloj del origen ha saltado: manda la hora de llegada.
        if (pos - came).abs() > i64::from(RATE / 2) {
            pos = came;
        }
        let jump = h.seq.wrapping_sub(head.seq);
        if head.anchor.is_some() && (2..3000).contains(&jump) && pos > head.end + 80 && out.info.gaps.len() < MAX_GAPS {
            let secs = |v: i64| v as f64 / f64::from(RATE);
            out.info.gaps.push(Gap { caller: *side == Side::Caller, from: secs(head.end), to: secs(pos), packets: u32::from(jump - 1) });
        }
        if head.anchor.is_none() || jump < 3000 {
            head.seq = h.seq;
        }
        head.anchor = Some((pos, h.ts));
        head.end = head.end.max(pos + data.len() as i64);
        let from = usize::try_from(pos.max(0)).unwrap_or(0);
        let to = from.saturating_add(data.len());
        if to > MAX_LEN {
            out.info.limited = true;
            continue;
        }
        let Some(track) = out.sides.get_mut(*side as usize) else { continue };
        if track.len() < to {
            track.resize(to, 0);
        }
        if let Some(room) = track.get_mut(from..to) {
            for (o, b) in room.iter_mut().zip(data) {
                *o = if mu { ulaw(*b) } else { alaw(*b) };
            }
        }
    }
    let len = out.sides.iter().map(Vec::len).max().unwrap_or(0);
    out.sides.iter_mut().for_each(|s| s.resize(len, 0));
    out.info.gaps.sort_by(|a, b| a.from.total_cmp(&b.from));
    Ok(out)
}

/// WAV de dos canales: el llamante a la izquierda y el llamado a la derecha.
pub fn wav(s: &Sound) -> Vec<u8> {
    let [a, b] = &s.sides;
    let size = (a.len() * 4) as u32;
    let mut o = Vec::with_capacity(44 + a.len() * 4);
    o.extend(b"RIFF");
    o.extend((36 + size).to_le_bytes());
    o.extend(b"WAVEfmt ");
    o.extend(16u32.to_le_bytes());
    o.extend([1, 0, 2, 0]);
    o.extend(RATE.to_le_bytes());
    o.extend((RATE * 4).to_le_bytes());
    o.extend([4, 0, 16, 0]);
    o.extend(b"data");
    o.extend(size.to_le_bytes());
    for (x, y) in a.iter().zip(b) {
        o.extend(x.to_le_bytes());
        o.extend(y.to_le_bytes());
    }
    o
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loudness_matches_the_decoder() {
        for b in 0..=255u8 {
            assert_eq!(i32::from(peak(&[b], false)), i32::from(alaw(b)).abs());
            assert_eq!(i32::from(peak(&[b], true)), i32::from(ulaw(b)).abs());
        }
    }
}
