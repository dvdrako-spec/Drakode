//! Un flujo RTP resumido sobre la marcha: no se guarda ningún paquete.
//! Pérdida por números de secuencia y jitter según el RFC 3550.

use super::bytes::{be16, be32};
use std::net::SocketAddr;

pub struct Header {
    pub pt: u8,
    pub seq: u16,
    pub ts: u32,
    pub ssrc: u32,
}

/// Cabecera RTP, o `None` si no lo parece.
pub fn header(b: &[u8]) -> Option<Header> {
    let (first, second) = (*b.first()?, *b.get(1)?);
    let pt = second & 0x7f;
    // 72-76 son los tipos de RTCP vistos como RTP.
    if first >> 6 != 2 || (72..=76).contains(&pt) || b.len() < 12 + usize::from(first & 15) * 4 {
        return None;
    }
    Some(Header { pt, seq: be16(b, 2)?, ts: be32(b, 4)?, ssrc: be32(b, 8)? })
}

pub fn is_rtcp(b: &[u8]) -> bool {
    b.len() >= 8 && b.first().is_some_and(|x| x >> 6 == 2) && b.get(1).is_some_and(|t| (200..=207).contains(t))
}

/// Un hueco de más de un segundo sin paquetes.
#[derive(Debug, Clone, Copy)]
pub struct Gap {
    pub from: f64,
    pub to: f64,
    pub lost: u32,
}

const MAX_GAPS: usize = 256;
/// Un salto mayor es que el origen ha empezado a contar de nuevo.
const JUMP: u16 = 3000;
/// Jitter (ms) a partir del que se nota y a partir del que se rompe la voz.
pub const JITTER_WARN: f64 = 30.0;
pub const JITTER_BAD: f64 = 50.0;

#[derive(Debug)]
pub struct Stream {
    pub src: SocketAddr,
    pub dst: SocketAddr,
    pub ssrc: u32,
    pub first: f64,
    pub last: f64,
    pub first_frame: u32,
    pub last_frame: u32,
    pub packets: u64,
    pub repeated: u64,
    pub lost: u64,
    /// Mayor número de paquetes seguidos que faltan, y el primero que llegó después.
    pub burst: u32,
    pub burst_frame: u32,
    /// Tipos de carga vistos y cuántos.
    pub types: Vec<(u8, u64)>,
    pub last_pt: u8,
    pub gaps: Vec<Gap>,
    pub jitter_max: f64,
    pub jitter_frame: u32,
    pub jitter_warn: u64,
    pub jitter_bad: u64,
    jitter_sum: f64,
    jitter_n: u64,
    near: u64,
    max_seq: u16,
    window: u128,
    jitter: f64,
    prev: Option<(f64, u32, u32)>,
}

impl Stream {
    pub fn new(src: SocketAddr, dst: SocketAddr, h: &Header, ts: f64, frame: u32) -> Self {
        Stream {
            src,
            dst,
            ssrc: h.ssrc,
            first: ts,
            last: ts,
            first_frame: frame,
            last_frame: frame,
            packets: 0,
            repeated: 0,
            lost: 0,
            burst: 0,
            burst_frame: 0,
            types: Vec::new(),
            last_pt: h.pt,
            gaps: Vec::new(),
            jitter_max: 0.0,
            jitter_frame: 0,
            jitter_warn: 0,
            jitter_bad: 0,
            jitter_sum: 0.0,
            jitter_n: 0,
            near: 0,
            max_seq: h.seq.wrapping_sub(1),
            window: 0,
            jitter: 0.0,
            prev: None,
        }
    }

    /// `clock`: el reloj del códec, si se sabe. Sin él no se calcula el jitter.
    pub fn add(&mut self, h: &Header, ts: f64, frame: u32, clock: Option<u32>) {
        let ahead = h.seq.wrapping_sub(self.max_seq);
        if ahead == 0 || ahead > u16::MAX - 127 {
            // Llega tarde o repetido: la ventana dice cuál de los dos.
            let bit = 1u128 << (self.max_seq.wrapping_sub(h.seq) & 127);
            if self.window & bit != 0 || self.packets == 0 {
                self.repeated += 1;
                return;
            }
            self.window |= bit;
            self.lost = self.lost.saturating_sub(1);
            self.near += 1;
        } else {
            let mut lost = 0;
            if ahead > JUMP {
                self.window = 1;
            } else {
                lost = u32::from(ahead - 1);
                self.window = if ahead > 127 { 1 } else { (self.window << ahead) | 1 };
                self.near += u64::from(ahead <= 60);
                self.lost += u64::from(lost);
                if lost > self.burst {
                    self.burst = lost;
                    self.burst_frame = frame;
                }
            }
            if ts - self.last > 1.0 && self.packets > 0 && self.gaps.len() < MAX_GAPS {
                self.gaps.push(Gap { from: self.last, to: ts, lost });
            }
            self.max_seq = h.seq;
        }
        self.packets += 1;
        self.last = self.last.max(ts);
        self.last_frame = frame;
        self.last_pt = h.pt;
        match self.types.iter_mut().find(|t| t.0 == h.pt) {
            Some(t) => t.1 += 1,
            None => self.types.push((h.pt, 1)),
        }
        self.measure(h, ts, frame, clock);
    }

    fn measure(&mut self, h: &Header, ts: f64, frame: u32, clock: Option<u32>) {
        let Some(clock) = clock.filter(|c| *c > 0) else {
            self.prev = None;
            return;
        };
        let clock_ms = f64::from(clock) / 1000.0;
        if let Some((t, rts, c)) = self.prev.filter(|p| p.2 == clock) {
            let sent = f64::from(h.ts.wrapping_sub(rts) as i32) / clock_ms;
            let d = ((ts - t) * 1000.0 - sent).abs();
            // Tras una pausa el reloj del origen puede saltar: no es la red.
            if d < 1000.0 {
                self.jitter += (d - self.jitter) / 16.0;
                self.jitter_sum += self.jitter;
                self.jitter_n += 1;
                self.jitter_warn += u64::from(self.jitter >= JITTER_WARN);
                self.jitter_bad += u64::from(self.jitter >= JITTER_BAD);
                if self.jitter > self.jitter_max {
                    self.jitter_max = self.jitter;
                    self.jitter_frame = frame;
                }
            }
            debug_assert_eq!(c, clock);
        }
        self.prev = Some((ts, h.ts, clock));
    }

    pub fn jitter_mean(&self) -> Option<f64> {
        (self.jitter_n > 0).then(|| self.jitter_sum / self.jitter_n as f64)
    }

    pub fn loss(&self) -> f64 {
        let all = self.packets + self.lost;
        if all == 0 {
            0.0
        } else {
            self.lost as f64 * 100.0 / all as f64
        }
    }

    /// Cualquier UDP puede parecer RTP por casualidad: se pide continuidad.
    pub fn plausible(&self) -> bool {
        self.packets >= 5 && self.near * 10 >= self.packets * 8
    }

    /// El tipo de carga más usado.
    pub fn main_type(&self) -> u8 {
        self.types.iter().max_by_key(|t| t.1).map_or(self.last_pt, |t| t.0)
    }
}
