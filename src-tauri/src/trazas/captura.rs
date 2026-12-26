//! Lee pcap, pcapng y sus .gz paquete a paquete, sin cargar el archivo entero.
//! Lo que no cuadra se cuenta y se salta; un archivo cortado se lee hasta donde llega.

use super::bytes::{u16e, u32e};
use super::Fallo;
use std::fs::File;
use std::io::{ErrorKind, Read};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// tcpdump no pasa de aquí ni con «-s 0».
const MAX_FRAME: usize = 262_144;
const MAX_BLOCK: usize = 32 << 20;
const CHUNK: usize = 256 << 10;
/// Hasta dónde se busca el siguiente paquete bueno tras uno corrupto.
const RESYNC: usize = 1 << 20;
const MAX_IFACES: usize = 4096;
/// Un .gz pequeño puede desplegarse en algo enorme.
const MAX_UNPACKED: u64 = 16 << 30;

pub struct Frame<'a> {
    pub n: u32,
    pub ts: f64,
    pub link: u32,
    pub data: &'a [u8],
    /// Bytes que tenía el paquete; si guardó menos, `cut`.
    pub orig: u32,
    pub cut: bool,
}

struct Counted<R> {
    inner: R,
    read: Arc<AtomicU64>,
}

impl<R: Read> Read for Counted<R> {
    fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(b)?;
        self.read.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// Ventana deslizante sobre el archivo.
struct Window {
    r: Box<dyn Read + Send>,
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
    broken: bool,
    total: u64,
}

impl Window {
    fn have(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    /// ¿Hay `n` bytes por delante? Lee lo que haga falta.
    fn ensure(&mut self, n: usize) -> Result<bool, Fallo> {
        while self.have() < n {
            if self.eof {
                return Ok(false);
            }
            if self.pos >= CHUNK {
                self.buf.drain(..self.pos);
                self.pos = 0;
            }
            let old = self.buf.len();
            self.buf.resize(old + CHUNK, 0);
            let got = match self.buf.get_mut(old..) {
                Some(free) => self.r.read(free),
                None => Ok(0),
            };
            match got {
                Ok(n) => {
                    self.buf.truncate(old + n);
                    self.total += n as u64;
                    self.eof = n == 0;
                    if self.total > MAX_UNPACKED {
                        self.eof = true;
                        self.broken = true;
                    }
                }
                Err(e) => {
                    self.buf.truncate(old);
                    match e.kind() {
                        ErrorKind::Interrupted => {}
                        // Un .gz a medias o estropeado: vale lo leído hasta aquí.
                        ErrorKind::UnexpectedEof | ErrorKind::InvalidInput | ErrorKind::InvalidData => {
                            self.eof = true;
                            self.broken = true;
                        }
                        _ => return Err(Fallo::Io(e)),
                    }
                }
            }
        }
        Ok(true)
    }

    fn at(&self, off: usize, len: usize) -> &[u8] {
        let from = self.pos.saturating_add(off);
        self.buf.get(from..from.saturating_add(len)).unwrap_or_default()
    }

    fn skip(&mut self, n: usize) {
        self.pos = (self.pos + n).min(self.buf.len());
    }
}

#[derive(Clone, Copy)]
struct Iface {
    link: u32,
    snap: u32,
    /// Segundos por unidad de tiempo.
    unit: f64,
    offset: f64,
}

enum Kind {
    Pcap { big: bool, unit: f64, link: u32 },
    Ng { big: bool, ifaces: Vec<Iface> },
}

pub struct Reader {
    win: Window,
    kind: Kind,
    n: u32,
    last_ts: f64,
    /// Bytes del paquete ya entregado.
    done: usize,
    pub gz: bool,
    /// Bytes leídos del disco y tamaño del archivo, para el progreso.
    pub read: Arc<AtomicU64>,
    pub size: u64,
    /// El archivo termina a mitad de un paquete.
    pub cut: bool,
    pub corrupt: u64,
    /// Paquetes que perdió el propio programa de captura (pcapng).
    pub dropped: u64,
}

/// Cabecera de un paquete ya comprobada.
struct Head {
    ts: f64,
    link: u32,
    at: usize,
    len: usize,
    orig: u32,
    total: usize,
}

impl Reader {
    pub fn open(path: &Path) -> Result<Self, Fallo> {
        let f = File::open(path).map_err(Fallo::Io)?;
        let size = f.metadata().map(|m| m.len()).unwrap_or(0);
        Self::new(Box::new(f), size)
    }

    pub fn new(r: Box<dyn Read + Send>, size: u64) -> Result<Self, Fallo> {
        let read = Arc::new(AtomicU64::new(0));
        let mut win = Window { r: Box::new(Counted { inner: r, read: read.clone() }), buf: Vec::new(), pos: 0, eof: false, broken: false, total: 0 };
        let gz = win.ensure(2)? && win.at(0, 2) == [0x1f, 0x8b];
        if gz {
            let head = std::io::Cursor::new(std::mem::take(&mut win.buf));
            let rest = std::mem::replace(&mut win.r, Box::new(std::io::empty()));
            win = Window { r: Box::new(flate2::read::MultiGzDecoder::new(head.chain(rest))), buf: Vec::new(), pos: 0, eof: false, broken: false, total: 0 };
        }
        if !win.ensure(24)? {
            return Err(Fallo::NoEsCaptura);
        }
        let head = win.at(0, 24);
        let kind = match u32e(head, 0, true) {
            Some(0x0a0d_0d0a) => Kind::Ng { big: true, ifaces: Vec::new() },
            Some(m) => {
                let (big, unit) = match m {
                    0xa1b2_c3d4 => (true, 1e-6),
                    0xd4c3_b2a1 => (false, 1e-6),
                    0xa1b2_3c4d => (true, 1e-9),
                    0x4d3c_b2a1 => (false, 1e-9),
                    _ => return Err(Fallo::NoEsCaptura),
                };
                // Los 4 bits altos llevan otra cosa (la suma de control de cada trama).
                let link = u32e(head, 20, big).unwrap_or(0) & 0x0fff_ffff;
                win.skip(24);
                Kind::Pcap { big, unit, link }
            }
            None => return Err(Fallo::NoEsCaptura),
        };
        Ok(Reader { win, kind, n: 0, last_ts: 0.0, done: 0, gz, read, size, cut: false, corrupt: 0, dropped: 0 })
    }

    pub fn format(&self) -> String {
        let f = if matches!(self.kind, Kind::Pcap { .. }) { "pcap" } else { "pcapng" };
        if self.gz {
            format!("{f}.gz")
        } else {
            f.into()
        }
    }

    pub fn next(&mut self) -> Result<Option<Frame<'_>>, Fallo> {
        self.win.skip(std::mem::take(&mut self.done));
        let h = match self.kind {
            Kind::Pcap { .. } => self.pcap()?,
            Kind::Ng { .. } => self.ng()?,
        };
        self.cut |= self.win.broken;
        let Some(h) = h else { return Ok(None) };
        self.n = self.n.saturating_add(1);
        self.last_ts = h.ts;
        self.done = h.total;
        Ok(Some(Frame { n: self.n, ts: h.ts, link: h.link, data: self.win.at(h.at, h.len), orig: h.orig, cut: (h.len as u64) < u64::from(h.orig) }))
    }

    // ---------- pcap ----------

    /// La cabecera de paquete que habría en `off`, si es creíble. Con `strict`,
    /// además tiene que parecerse en fecha al último paquete bueno.
    fn pcap_head(&self, off: usize, strict: bool) -> Option<Head> {
        let Kind::Pcap { big, unit, link } = self.kind else { return None };
        let b = self.win.at(off, 16);
        let (s, frac, len, orig) = (u32e(b, 0, big)?, u32e(b, 4, big)?, u32e(b, 8, big)? as usize, u32e(b, 12, big)?);
        let ts = f64::from(s) + f64::from(frac) * unit;
        if len > MAX_FRAME || f64::from(frac) * unit >= 1.0 {
            return None;
        }
        if strict && (len < 14 || (orig as usize) < len || orig as usize > MAX_FRAME || (ts - self.last_ts).abs() > 3600.0) {
            return None;
        }
        Some(Head { ts, link, at: off + 16, len, orig, total: off + 16 + len })
    }

    fn pcap(&mut self) -> Result<Option<Head>, Fallo> {
        if !self.win.ensure(16)? {
            self.cut |= self.win.have() > 0;
            return Ok(None);
        }
        if let Some(h) = self.pcap_head(0, false) {
            if self.win.ensure(h.total)? {
                return Ok(Some(h));
            }
            self.cut = true;
            return Ok(None);
        }
        // Corrupto: se busca el siguiente que encaje con el que le sigue.
        self.corrupt += 1;
        for off in 1..RESYNC {
            if !self.win.ensure(off + 16)? {
                break;
            }
            let Some(h) = self.pcap_head(off, true) else { continue };
            if !self.win.ensure(h.total)? {
                continue;
            }
            let last = !self.win.ensure(h.total + 16)? && self.win.have() == h.total;
            if last || self.pcap_head(h.total, true).is_some() {
                return Ok(Some(h));
            }
        }
        self.cut = true;
        Ok(None)
    }

    // ---------- pcapng ----------

    /// Largo del bloque que hay en `off`, si su principio y su final coinciden.
    fn ng_len(&mut self, off: usize) -> Result<Option<usize>, Fallo> {
        let Kind::Ng { big, .. } = self.kind else { return Ok(None) };
        if !self.win.ensure(off + 12)? {
            return Ok(None);
        }
        let b = self.win.at(off, 12);
        let big = if u32e(b, 0, true) == Some(0x0a0d_0d0a) {
            match u32e(b, 8, true) {
                Some(0x1a2b_3c4d) => true,
                Some(0x4d3c_2b1a) => false,
                _ => return Ok(None),
            }
        } else {
            big
        };
        let Some(len) = u32e(b, 4, big).map(|l| l as usize) else { return Ok(None) };
        if len < 12 || len % 4 != 0 || len > MAX_BLOCK || !self.win.ensure(off + len)? {
            return Ok(None);
        }
        Ok((u32e(self.win.at(off + len - 4, 4), 0, big) == Some(len as u32)).then_some(len))
    }

    fn ng(&mut self) -> Result<Option<Head>, Fallo> {
        loop {
            if !self.win.ensure(12)? {
                self.cut |= self.win.have() > 0;
                return Ok(None);
            }
            let Some(len) = self.ng_len(0)? else {
                // ¿Se acaba el archivo a mitad de un bloque normal?
                let Kind::Ng { big, .. } = self.kind else { return Ok(None) };
                let said = u32e(self.win.at(4, 4), 0, big).unwrap_or(0) as usize;
                if (12..=MAX_BLOCK).contains(&said) && self.win.eof && self.win.have() < said {
                    self.cut = true;
                    return Ok(None);
                }
                self.corrupt += 1;
                let mut found = None;
                for off in (4..RESYNC).step_by(4) {
                    if !self.win.ensure(off + 12)? {
                        break;
                    }
                    if self.ng_len(off)?.is_some() {
                        found = Some(off);
                        break;
                    }
                }
                let Some(off) = found else {
                    self.cut = true;
                    return Ok(None);
                };
                self.win.skip(off);
                continue;
            };
            if let Some(h) = self.ng_block(len) {
                return Ok(Some(h));
            }
            self.win.skip(len);
        }
    }

    /// Paquete del bloque actual; los demás bloques solo se apuntan.
    fn ng_block(&mut self, len: usize) -> Option<Head> {
        let Kind::Ng { big, ifaces } = &mut self.kind else { return None };
        let b = self.win.at(0, len);
        if u32e(b, 0, true) == Some(0x0a0d_0d0a) {
            *big = u32e(b, 8, true) == Some(0x1a2b_3c4d);
            ifaces.clear();
            return None;
        }
        let big = *big;
        let body = b.get(8..len.saturating_sub(4)).unwrap_or_default();
        let (which, ts, cap, orig, at) = match u32e(b, 0, big)? {
            1 => {
                if ifaces.len() < MAX_IFACES {
                    let mut i = Iface { link: u32::from(u16e(body, 0, big)?), snap: u32e(body, 4, big)?, unit: 1e-6, offset: 0.0 };
                    options(body.get(8..).unwrap_or_default(), big, |code, v| match (code, v) {
                        (9, [r, ..]) => i.unit = if r & 0x80 != 0 { 2f64.powi(-i32::from(r & 0x7f)) } else { 10f64.powi(-i32::from(*r)) },
                        (14, v) if v.len() == 8 => {
                            let (a, z) = (u32e(v, 0, big).unwrap_or(0), u32e(v, 4, big).unwrap_or(0));
                            let (hi, lo) = if big { (a, z) } else { (z, a) };
                            i.offset = ((u64::from(hi) << 32) | u64::from(lo)) as i64 as f64;
                        }
                        _ => {}
                    });
                    ifaces.push(i);
                }
                return None;
            }
            5 => {
                let mut lost = 0u64;
                options(body.get(12..).unwrap_or_default(), big, |code, v| {
                    if (code == 5 || code == 7) && v.len() == 8 {
                        let (a, z) = (u32e(v, 0, big).unwrap_or(0), u32e(v, 4, big).unwrap_or(0));
                        let (hi, lo) = if big { (a, z) } else { (z, a) };
                        lost = lost.max((u64::from(hi) << 32) | u64::from(lo));
                    }
                });
                self.dropped = self.dropped.saturating_add(lost);
                return None;
            }
            3 => {
                let orig = u32e(body, 0, big)?;
                (0, None, (orig as usize).min(body.len().saturating_sub(4)), orig, 4)
            }
            t @ (6 | 2) => {
                let which = if t == 6 { u32e(body, 0, big)? as usize } else { usize::from(u16e(body, 0, big)?) };
                let raw = (u64::from(u32e(body, 4, big)?) << 32) | u64::from(u32e(body, 8, big)?);
                (which, Some(raw), u32e(body, 12, big)? as usize, u32e(body, 16, big)?, 20)
            }
            _ => return None,
        };
        let fits = cap <= MAX_FRAME && at + cap <= body.len();
        let Some(i) = ifaces.get(which).copied().filter(|_| fits) else {
            self.corrupt += 1;
            return None;
        };
        let cap = if ts.is_none() && i.snap > 0 { cap.min(i.snap as usize) } else { cap };
        let ts = ts.map(|t| t as f64 * i.unit + i.offset).filter(|t| t.is_finite()).unwrap_or(self.last_ts);
        Some(Head { ts, link: i.link, at: 8 + at, len: cap, orig, total: len })
    }
}

fn options(mut b: &[u8], big: bool, mut f: impl FnMut(u16, &[u8])) {
    while let (Some(code), Some(len)) = (u16e(b, 0, big), u16e(b, 2, big)) {
        let len = usize::from(len);
        if code == 0 {
            return;
        }
        let Some(v) = b.get(4..4 + len) else { return };
        f(code, v);
        b = b.get(4 + len.div_ceil(4) * 4..).unwrap_or_default();
    }
}
