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
mod bytes;
mod captura;
mod hechos;
mod red;
mod reglas;
mod rtp;
mod sip;
mod tcp;
mod textos;
pub mod tipos;

#[cfg(test)]
mod generador;
#[cfg(test)]
mod pruebas;

use hechos::Capture;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tipos::*;

#[derive(Debug)]
pub enum Fallo {
    Io(std::io::Error),
    NoEsCaptura,
    Cancelado,
}

/// Una captura ya leída: el resumen y, bajo demanda, cada llamada.
pub struct Trace {
    path: PathBuf,
    cap: Capture,
    calls: Vec<hechos::Call>,
    findings: Vec<Vec<Finding>>,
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
    let cap = b.finish(&rd, dec.stats);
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
        warnings: reglas::capture(&cap, &calls, &deaf),
        calls: rows,
    };
    progress(1.0);
    Ok(Trace { path: PathBuf::new(), cap, calls, findings, summary })
}

impl Trace {
    pub fn call(&self, index: u32) -> Option<CallDetail> {
        let i = index as usize;
        let (c, f) = (self.calls.get(i)?, self.findings.get(i)?);
        Some(hechos::detail(&self.cap, &self.calls, c, f, index))
    }

    /// El audio de una llamada: qué lleva y un WAV con un lado en cada canal.
    pub fn sound(&self, index: u32, stop: &AtomicBool) -> Result<Option<(SoundInfo, Vec<u8>)>, Fallo> {
        self.sound_from(captura::Reader::open(&self.path)?, index, stop)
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
