//! Analizador de capturas SIP y RTP. No depende de Tauri ni de la interfaz:
//! entra un archivo y sale un diagnóstico, para poder usarlo en otro sitio.
//!
//! Va por capas: `captura` (el archivo), `red` (hasta UDP y TCP), `sip`, `tcp`
//! y `rtp` (cada protocolo), `hechos` (qué pasó en cada llamada y qué pudo ver
//! la captura) y `reglas`, que solo consultan los hechos.
//!
//! La captura no es de fiar: aquí no se admiten índices ni `unwrap()`.
#![cfg_attr(not(test), deny(clippy::indexing_slicing, clippy::unwrap_used, clippy::expect_used, clippy::panic))]

mod audio;
mod bandas;
mod bytes;
mod captura;
mod desglose;
mod filtro;
mod hechos;
mod red;
mod reglas;
mod reparto;
mod rtp;
mod sip;
mod tcp;
mod textos;
pub mod tipos;
mod tramas;

#[cfg(test)]
mod generador;
#[cfg(test)]
mod pruebas;

use hechos::Capture;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use tipos::*;
pub use tramas::Query;

#[derive(Debug)]
pub enum Fallo {
    Io(std::io::Error),
    NoEsCaptura,
    /// No se entiende el filtro, y por qué.
    Filtro(String),
    Cancelado,
}

/// Una captura ya leída: el resumen y, bajo demanda, cada llamada.
pub struct Trace {
    path: PathBuf,
    cap: Capture,
    calls: Vec<hechos::Call>,
    findings: Vec<Vec<Finding>>,
    index: Mutex<Option<Arc<tramas::Index>>>,
    view: Mutex<tramas::View>,
    block: Mutex<tramas::Block>,
    pub summary: TraceSummary,
}

/// Lee y analiza `path`. `progress` recibe de 0 a 1.
pub fn analyze(path: &Path, cancel: &AtomicBool, progress: impl FnMut(f64)) -> Result<Trace, Fallo> {
    let mut t = analyze_reader(captura::Reader::open(path)?, cancel, progress)?;
    t.path = path.into();
    Ok(t)
}

fn analyze_reader(mut rd: captura::Reader, cancel: &AtomicBool, mut progress: impl FnMut(f64)) -> Result<Trace, Fallo> {
    let mut b = hechos::Builder::default();
    let mut dec = red::Decoder::default();
    let mut n = 0u32;
    let (read, size) = (rd.read.clone(), rd.size.max(1) as f64);
    while let Some(f) = rd.next()? {
        b.time(f.ts);
        if let Some(p) = dec.decode(&f) {
            b.packet(p);
        }
        n = n.wrapping_add(1);
        if n % 4096 == 0 {
            if cancel.load(Ordering::Relaxed) {
                return Err(Fallo::Cancelado);
            }
            progress((read.load(Ordering::Relaxed) as f64 / size).min(1.0));
        }
    }
    let orphans = dec.orphans();
    let cap = b.finish(&rd, dec.stats, orphans);
    let calls = hechos::calls(&cap);
    let deaf = hechos::deaf(&cap, &calls);
    let findings: Vec<Vec<Finding>> = (0..calls.len()).map(|i| reglas::call(&cap, &calls, &deaf, i)).collect();
    let rows = calls.iter().zip(&findings).enumerate().map(|(i, (c, f))| hechos::row(&cap, c, f, i as u32)).collect();
    let summary = TraceSummary {
        format: rd.format(),
        packets: u32::try_from(cap.stats.packets).unwrap_or(u32::MAX),
        start: cap.first,
        seconds: (cap.last - cap.first).max(0.0),
        sip_messages: cap.msgs.len() as u32,
        rtp_streams: cap.streams.len() as u32,
        invites: reparto::count(&cap, calls.iter().map(|c| (c.is_call, c.msgs.as_slice()))),
        causes: reglas::causes(&cap, &calls, &findings),
        warnings: reglas::capture(&cap, &calls, &deaf),
        calls: rows,
    };
    progress(1.0);
    Ok(Trace { path: PathBuf::new(), cap, calls, findings, index: Mutex::default(), view: Mutex::default(), block: Mutex::default(), summary })
}

/// Un fallo en otro hilo no deja la traza inservible: son datos que se rehacen.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Trace {
    fn reader(&self) -> Result<captura::Reader, Fallo> {
        captura::Reader::open(&self.path)
    }

    // ---------- trama a trama ----------

    /// Elige las tramas que se ven. La lista se hace la primera vez.
    pub fn frames(&self, q: &Query, stop: &AtomicBool) -> Result<TraceView, Fallo> {
        let ix = {
            let mut slot = lock(&self.index);
            match &*slot {
                Some(i) => i.clone(),
                None => slot.insert(Arc::new(tramas::index(&self.cap, &self.calls, self.reader()?, stop)?)).clone(),
            }
        };
        let mut view = lock(&self.view);
        *view = ix.view(&self.cap, &self.calls, q, view.id.wrapping_add(1)).map_err(Fallo::Filtro)?;
        Ok(TraceView { view: view.id, shown: view.len(), total: ix.total(), limited: ix.limited })
    }

    fn index(&self) -> Option<Arc<tramas::Index>> {
        lock(&self.index).clone()
    }

    /// Un trozo de la lista; nada si ya se está viendo otra cosa.
    pub fn rows(&self, view: u32, from: u32, count: u32) -> Vec<TraceRow> {
        let (Some(ix), v) = (self.index(), lock(&self.view)) else { return Vec::new() };
        if v.id != view {
            return Vec::new();
        }
        ix.list(&self.cap, &self.calls, &v, from, count)
    }

    /// Posición de una trama en la lista, y si está o es la siguiente.
    pub fn find(&self, n: u32) -> Option<(u32, bool)> {
        Some(self.index()?.find(&lock(&self.view), n))
    }

    pub fn frame(&self, n: u32) -> Result<Option<TraceFrame>, Fallo> {
        let Some(ix) = self.index() else { return Ok(None) };
        let mut b = lock(&self.block);
        if !b.has(n) {
            *b = tramas::Block::read(self.reader()?, n)?;
        }
        Ok(ix.frame(&self.cap, &self.calls, &b, n))
    }

    pub fn flow(&self, n: u32) -> Option<TraceFlow> {
        self.index()?.flow(&self.cap, &self.calls, n)
    }

    /// Guarda en `path` las tramas que se están viendo.
    pub fn save(&self, path: &Path, stop: &AtomicBool) -> Result<u32, Fallo> {
        let Some(ix) = self.index() else { return Ok(0) };
        let same = |p: &Path| p.canonicalize().ok();
        if same(path).is_some() && same(path) == same(&self.path) {
            return Err(Fallo::Io(std::io::Error::other("Es la captura que se está viendo: elige otro nombre")));
        }
        let rd = self.reader()?;
        let mut out = std::io::BufWriter::new(std::fs::File::create(path).map_err(Fallo::Io)?);
        ix.save(&lock(&self.view), rd, &mut out, stop)
    }

    // ---------- llamadas ----------

    pub fn call(&self, index: u32) -> Option<CallDetail> {
        let i = index as usize;
        let (c, f) = (self.calls.get(i)?, self.findings.get(i)?);
        Some(hechos::detail(&self.cap, &self.calls, c, f, index))
    }

    /// El audio de una llamada: qué lleva y un WAV con un lado en cada canal.
    pub fn sound(&self, index: u32, stop: &AtomicBool) -> Result<Option<(SoundInfo, Vec<u8>)>, Fallo> {
        self.sound_from(self.reader()?, index, stop)
    }

    fn sound_from(&self, rd: captura::Reader, index: u32, stop: &AtomicBool) -> Result<Option<(SoundInfo, Vec<u8>)>, Fallo> {
        let Some(c) = self.calls.get(index as usize) else { return Ok(None) };
        let s = audio::sound(&self.cap, c, rd, stop)?;
        let wav = audio::wav(&s);
        Ok(Some((s.info, wav)))
    }

    /// El mensaje `n` de una llamada, entero y tal cual llegó.
    pub fn message(&self, index: u32, n: u32) -> Option<String> {
        let c = self.calls.get(index as usize)?;
        let m = self.cap.msgs.get(*c.msgs.get((n as usize).checked_sub(1)?)?)?;
        Some(String::from_utf8_lossy(&m.raw).into_owned())
    }
}
