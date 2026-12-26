//! Capa fina entre la pestaña «Trazas» y el motor (`trazas/`), que no sabe
//! nada de Tauri. Nada de lo que lleva una captura pasa a diagnostico.log.

use crate::error::{lock, CmdResult, E};
use crate::trazas::{self, tipos::*, Fallo, Trace};
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, State};

#[derive(Default)]
pub struct Traces {
    open: Mutex<HashMap<u32, Arc<Trace>>>,
    /// Lecturas en marcha, para poder pararlas.
    jobs: Mutex<HashMap<u32, Arc<AtomicBool>>>,
    next: AtomicU32,
}

impl Traces {
    fn get(&self, id: u32) -> CmdResult<Arc<Trace>> {
        lock(&self.open).get(&id).cloned().ok_or_else(|| E::msg("La traza ya está cerrada"))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TraceOpened {
    pub id: u32,
    pub summary: TraceSummary,
}

#[derive(Serialize, Clone)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TraceProgress {
    pub job: u32,
    /// De 0 a 1.
    pub done: f64,
}

fn explain(path: &str, f: Fallo) -> E {
    match f {
        Fallo::Io(e) => E::io(path, e),
        Fallo::NoEsCaptura => E::code("trace_format", "El archivo no es una captura pcap ni pcapng"),
        Fallo::Filtro(m) => E::code("trace_filter", m),
        Fallo::Cancelado => E::code("cancelled", "Análisis cancelado"),
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> CmdResult<T> + Send + 'static) -> CmdResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|_| E::msg("El análisis se interrumpió"))?
}

/// Lee y analiza una captura. `job` lo pone la interfaz, para cancelar.
#[tauri::command]
pub async fn trace_open(app: tauri::AppHandle, state: State<'_, Traces>, path: String, job: u32) -> CmdResult<TraceOpened> {
    let stop = Arc::new(AtomicBool::new(false));
    lock(&state.jobs).insert(job, stop.clone());
    let r = blocking(move || {
        let mut last = 0.0;
        let tell = |done: f64| {
            if done - last >= 0.02 {
                last = done;
                let _ = app.emit("trace", TraceProgress { job, done });
            }
        };
        trazas::analyze(Path::new(&path), &stop, tell).map_err(|f| explain(&path, f))
    })
    .await;
    lock(&state.jobs).remove(&job);
    let t = r?;
    let id = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    let summary = t.summary.clone();
    lock(&state.open).insert(id, Arc::new(t));
    Ok(TraceOpened { id, summary })
}

#[tauri::command]
pub async fn trace_cancel(state: State<'_, Traces>, job: u32) -> CmdResult<()> {
    if let Some(s) = lock(&state.jobs).get(&job) {
        s.store(true, Ordering::Relaxed);
    }
    Ok(())
}

/// Lo que hace falta para enseñar una llamada.
#[tauri::command]
pub async fn trace_call(state: State<'_, Traces>, id: u32, index: u32) -> CmdResult<CallDetail> {
    let t = state.get(id)?;
    blocking(move || t.call(index).ok_or_else(|| E::msg("Esa llamada no está en la traza"))).await
}

/// Un mensaje SIP entero. La interfaz lo pinta como texto.
#[tauri::command]
pub async fn trace_message(state: State<'_, Traces>, id: u32, index: u32, n: u32) -> CmdResult<String> {
    state.get(id)?.message(index, n).ok_or_else(|| E::msg("Ese mensaje no está en la traza"))
}

/// El audio de una llamada, para la pestaña: el largo del JSON, el JSON con lo
/// que lleva y el WAV. `job` lo pone la interfaz, para cancelar.
#[tauri::command]
pub async fn trace_sound(state: State<'_, Traces>, id: u32, index: u32, job: u32) -> CmdResult<tauri::ipc::Response> {
    let t = state.get(id)?;
    let stop = Arc::new(AtomicBool::new(false));
    lock(&state.jobs).insert(job, stop.clone());
    let r = blocking(move || {
        let (info, wav) = t.sound(index, &stop).map_err(|f| explain("la captura", f))?.ok_or_else(|| E::msg("Esa llamada no está en la traza"))?;
        let head = serde_json::to_vec(&info).map_err(|e| E::msg(e.to_string()))?;
        Ok([&(head.len() as u32).to_le_bytes()[..], &head, &wav].concat())
    })
    .await;
    lock(&state.jobs).remove(&job);
    Ok(tauri::ipc::Response::new(r?))
}

/// Las tramas que se ven en la vista avanzada: de una llamada o de toda la
/// captura, por tipo y con un filtro escrito.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn trace_frames(
    state: State<'_, Traces>,
    id: u32,
    job: u32,
    call: Option<u32>,
    sip: bool,
    rtp: bool,
    other: bool,
    filter: String,
) -> CmdResult<TraceView> {
    let t = state.get(id)?;
    let stop = Arc::new(AtomicBool::new(false));
    lock(&state.jobs).insert(job, stop.clone());
    let r = blocking(move || t.frames(&trazas::Query { call, sip, rtp, other, filter }, &stop).map_err(|f| explain("la captura", f))).await;
    lock(&state.jobs).remove(&job);
    r
}

#[tauri::command]
pub async fn trace_rows(state: State<'_, Traces>, id: u32, view: u32, from: u32, count: u32) -> CmdResult<Vec<TraceRow>> {
    let t = state.get(id)?;
    blocking(move || Ok(t.rows(view, from, count))).await
}

/// Posición de una trama en la lista, y si está de verdad o es la siguiente.
#[tauri::command]
pub async fn trace_find(state: State<'_, Traces>, id: u32, n: u32) -> CmdResult<Option<(u32, bool)>> {
    let t = state.get(id)?;
    blocking(move || Ok(t.find(n))).await
}

#[tauri::command]
pub async fn trace_frame(state: State<'_, Traces>, id: u32, n: u32) -> CmdResult<TraceFrame> {
    let t = state.get(id)?;
    blocking(move || t.frame(n).map_err(|f| explain("la captura", f))?.ok_or_else(|| E::msg("Esa trama no está en la captura"))).await
}

/// El audio de la trama `n`, punto a punto, para la gráfica.
#[tauri::command]
pub async fn trace_flow(state: State<'_, Traces>, id: u32, n: u32) -> CmdResult<Option<TraceFlow>> {
    let t = state.get(id)?;
    blocking(move || Ok(t.flow(n))).await
}

/// Guarda las tramas que se ven en una captura nueva.
#[tauri::command]
pub async fn trace_frames_save(state: State<'_, Traces>, id: u32, path: String) -> CmdResult<u32> {
    let t = state.get(id)?;
    blocking(move || t.save(Path::new(&path), &AtomicBool::new(false)).map_err(|f| explain(&path, f))).await
}

/// Guarda el audio en un WAV que ha elegido la persona.
#[tauri::command]
pub async fn trace_sound_save(state: State<'_, Traces>, id: u32, index: u32, path: String) -> CmdResult<()> {
    let t = state.get(id)?;
    blocking(move || {
        let (_, wav) =
            t.sound(index, &AtomicBool::new(false)).map_err(|f| explain("la captura", f))?.ok_or_else(|| E::msg("Esa llamada no está en la traza"))?;
        std::fs::write(&path, wav).map_err(|e| E::io(&path, e))
    })
    .await
}

#[tauri::command]
pub async fn trace_close(state: State<'_, Traces>, id: u32) -> CmdResult<()> {
    lock(&state.open).remove(&id);
    Ok(())
}
