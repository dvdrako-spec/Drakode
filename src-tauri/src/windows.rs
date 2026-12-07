//! 1.7: sacar una pestaña a otra ventana (p. ej. a otro monitor).
//!
//! La ventana nueva es otra copia de la interfaz de Drakode (mismo proceso, así
//! que las sesiones SSH abiertas se comparten). Lo que tiene que abrir se le
//! pasa aquí («handoff»): la ventana lo recoge una sola vez al arrancar.

use crate::error::{lock, CmdResult, E};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

static HANDOFF: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);
static NEXT: AtomicU32 = AtomicU32::new(1);

/// Crea una ventana nueva de Drakode que abrirá `handoff` (JSON de la interfaz).
#[tauri::command]
pub async fn window_detach(app: AppHandle, handoff: String, title: String) -> CmdResult<String> {
    if handoff.len() > 8 * 1024 * 1024 {
        return Err(E::msg("Demasiado contenido para pasar a otra ventana"));
    }
    let mut cfg = app.config().app.windows.first().cloned().ok_or_else(|| E::msg("Sin configuración de ventana"))?;
    let label = format!("drakode-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    cfg.label = label.clone();
    cfg.title = if title.trim().is_empty() { "Drakode".into() } else { format!("{} · Drakode", title.trim()) };
    cfg.center = false;
    lock(&HANDOFF).get_or_insert_with(Default::default).insert(label.clone(), handoff);
    let mut b = tauri::WebviewWindowBuilder::from_config(&app, &cfg).map_err(|e| E::msg(e.to_string()))?.devtools(cfg!(debug_assertions));
    if let Some(dir) = crate::store::webview_dir() {
        b = b.data_directory(dir);
    }
    // Un poco desplazada de la principal para que se vea que es otra.
    if let Some(main) = app.get_webview_window("main") {
        if let (Ok(p), Ok(f)) = (main.outer_position(), main.scale_factor()) {
            b = b.position(p.x as f64 / f + 48.0, p.y as f64 / f + 48.0);
        }
    }
    let w = b.build().map_err(|e| {
        lock(&HANDOFF).as_mut().map(|m| m.remove(&label));
        E::msg(format!("No se pudo abrir la ventana: {e}"))
    })?;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(3));
        if !w.is_visible().unwrap_or(true) {
            let _ = w.show();
        }
    });
    Ok(label)
}

/// Lo que esta ventana tiene que abrir (solo una vez); None en la principal.
#[tauri::command]
pub async fn window_handoff(window: tauri::Window) -> CmdResult<Option<String>> {
    Ok(lock(&HANDOFF).as_mut().and_then(|m| m.remove(window.label())))
}
