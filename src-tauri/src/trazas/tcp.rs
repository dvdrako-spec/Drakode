//! SIP sobre TCP: une los segmentos de cada sentido y saca los mensajes enteros.

use super::sip;
use std::collections::HashMap;
use std::net::SocketAddr;

const MAX_FLOWS: usize = 20_000;
const MAX_BUF: usize = 1 << 20;
const MAX_LATE: usize = 64;

#[derive(Default)]
struct Flow {
    next: u32,
    buf: Vec<u8>,
    frames: Vec<u32>,
    ts: f64,
    /// Llegados antes de tiempo: secuencia, datos, trama y hora.
    late: Vec<(u32, Vec<u8>, u32, f64)>,
}

pub struct Message {
    pub ts: f64,
    pub frames: Vec<u32>,
    pub data: Vec<u8>,
    /// Falta un trozo que no llegó.
    pub cut: bool,
}

#[derive(Default)]
pub struct Tcp {
    flows: HashMap<(SocketAddr, SocketAddr), Flow>,
}

impl Tcp {
    /// ¿Se está siguiendo ya esta conexión?
    pub fn knows(&self, from: SocketAddr, to: SocketAddr) -> bool {
        self.flows.contains_key(&(from, to))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn push(&mut self, from: SocketAddr, to: SocketAddr, seq: u32, syn: bool, data: &[u8], frame: u32, ts: f64) -> Vec<Message> {
        let key = (from, to);
        if syn {
            return self.flows.remove(&key).and_then(Flow::rest).into_iter().collect();
        }
        if data.is_empty() {
            return Vec::new();
        }
        if !self.flows.contains_key(&key) {
            if !sip::starts(data) || self.flows.len() >= MAX_FLOWS {
                return Vec::new();
            }
            self.flows.insert(key, Flow { next: seq, ..Default::default() });
        }
        let Some(f) = self.flows.get_mut(&key) else { return Vec::new() };
        let mut out = Vec::new();
        f.take(seq, data, frame, ts, &mut out);
        out
    }

    /// Los mensajes que se quedaron a medias al acabar la captura.
    pub fn rest(&mut self) -> Vec<(SocketAddr, SocketAddr, Message)> {
        std::mem::take(&mut self.flows).into_iter().filter_map(|((a, b), f)| Some((a, b, f.rest()?))).collect()
    }
}

impl Flow {
    fn rest(self) -> Option<Message> {
        sip::starts(&self.buf).then_some(Message { ts: self.ts, frames: self.frames, data: self.buf, cut: true })
    }

    fn take(&mut self, seq: u32, data: &[u8], frame: u32, ts: f64, out: &mut Vec<Message>) {
        if (seq.wrapping_sub(self.next) as i32) > 0 {
            self.late.push((seq, data.to_vec(), frame, ts));
            if self.late.len() < MAX_LATE && self.late.iter().map(|l| l.1.len()).sum::<usize>() < MAX_BUF {
                return;
            }
            // Falta un trozo que ya no va a llegar: se sigue por lo que haya.
            if sip::starts(&self.buf) {
                out.push(Message { ts: self.ts, frames: self.frames.clone(), data: std::mem::take(&mut self.buf), cut: true });
            }
            self.buf.clear();
            let base = self.next;
            self.next = self.late.iter().map(|l| l.0).min_by_key(|s| s.wrapping_sub(base)).unwrap_or(seq);
        } else {
            self.append(seq, data, frame, ts, out);
        }
        loop {
            let next = self.next;
            let Some(i) = self.late.iter().position(|l| (l.0.wrapping_sub(next) as i32) <= 0) else { break };
            let (seq, data, frame, ts) = self.late.swap_remove(i);
            self.append(seq, &data, frame, ts, out);
        }
    }

    fn append(&mut self, seq: u32, data: &[u8], frame: u32, ts: f64, out: &mut Vec<Message>) {
        // Lo que ya se tenía (una retransmisión) no se repite.
        let Some(new) = data.get(self.next.wrapping_sub(seq) as usize..).filter(|d| !d.is_empty()) else { return };
        self.next = self.next.wrapping_add(new.len() as u32);
        if self.buf.is_empty() {
            self.ts = ts;
            self.frames.clear();
        }
        self.buf.extend_from_slice(new);
        if self.frames.len() < 64 {
            self.frames.push(frame);
        }
        loop {
            let blank = self.buf.iter().take_while(|c| matches!(c, b'\r' | b'\n')).count();
            self.buf.drain(..blank);
            if self.buf.is_empty() {
                return;
            }
            // Un principio muy corto puede ser SIP aún sin terminar de llegar.
            if (self.buf.len() >= 16 && !sip::starts(&self.buf)) || self.buf.len() > MAX_BUF {
                self.buf.clear();
                return;
            }
            let Some(n) = sip::length(&self.buf) else { return };
            let msg: Vec<u8> = self.buf.drain(..n).collect();
            out.push(Message { ts: self.ts, frames: self.frames.clone(), data: msg, cut: false });
            self.ts = ts;
            self.frames = vec![frame];
        }
    }
}
