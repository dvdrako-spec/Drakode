//! 1.7: sacar una pestaña a otra ventana (p. ej. a otro monitor).
//!
//! La ventana nueva es otra copia de la interfaz de Drakode (mismo proceso, así
//! que las sesiones SSH abiertas se comparten). Lo que tiene que abrir se le
//! pasa aquí («handoff») y la ventana lo recoge al arrancar. Una pestaña también
//! se puede pasar a una ventana que ya está abierta (`window_send`): se le avisa
//! con «tab-handoff» y lo recoge igual.

use crate::error::{lock, CmdResult, E};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, Window};

/// Lo que cada ventana tiene pendiente de abrir, en orden.
static HANDOFF: Mutex<Option<HashMap<String, VecDeque<String>>>> = Mutex::new(None);
static NEXT: AtomicU32 = AtomicU32::new(1);
const MAX: usize = 8 * 1024 * 1024;

fn push(label: &str, handoff: String) {
    lock(&HANDOFF).get_or_insert_with(Default::default).entry(label.to_string()).or_default().push_back(handoff);
}

fn pop(label: &str) -> Option<String> {
    let mut all = lock(&HANDOFF);
    let map = all.as_mut()?;
    let queue = map.get_mut(label)?;
    let next = queue.pop_front();
    if queue.is_empty() {
        map.remove(label);
    }
    next
}

/// Ventanas con la interfaz de Drakode (las emergentes de una web no lo son).
fn ours(label: &str) -> bool {
    label == "main" || label.starts_with("drakode-")
}

/// Dónde poner una ventana de `size` para que el ratón quede sobre sus pestañas
/// sin que se salga del monitor (posición y tamaño, en píxeles reales).
fn place(cursor: (i32, i32), size: (i32, i32), scale: f64, area: Option<((i32, i32), (i32, i32))>) -> (i32, i32) {
    let off = |v: f64| (v * scale).round() as i32;
    let (mut x, mut y) = (cursor.0 - off(160.0), cursor.1 - off(20.0));
    if let Some(((ax, ay), (aw, ah))) = area {
        x = x.min(ax + aw - size.0).max(ax);
        y = y.min(ay + ah - size.1).max(ay);
    }
    (x, y)
}

/// Pone la ventana donde está el ratón. `logical`: su tamaño, sin escalar.
fn to_cursor(w: &Window, logical: (f64, f64)) -> tauri::Result<()> {
    let c = w.cursor_position()?;
    let cursor = (c.x as i32, c.y as i32);
    let mon = w.available_monitors()?.into_iter().find(|m| {
        let (p, s) = (m.position(), m.size());
        cursor.0 >= p.x && cursor.0 < p.x + s.width as i32 && cursor.1 >= p.y && cursor.1 < p.y + s.height as i32
    });
    let scale = mon.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let area = mon.as_ref().map(|m| {
        let a = m.work_area();
        ((a.position.x, a.position.y), (a.size.width as i32, a.size.height as i32))
    });
    let size = ((logical.0 * scale) as i32, (logical.1 * scale) as i32);
    let (x, y) = place(cursor, size, scale, area);
    w.set_position(PhysicalPosition::new(x, y))
}

/// Crea una ventana nueva de Drakode que abrirá `handoff` (JSON de la interfaz).
/// Con `at_cursor` sale donde se ha soltado la pestaña.
#[tauri::command]
pub async fn window_detach(app: AppHandle, handoff: String, title: String, at_cursor: Option<bool>) -> CmdResult<String> {
    if handoff.len() > MAX {
        return Err(E::msg("Demasiado contenido para pasar a otra ventana"));
    }
    let mut cfg = app.config().app.windows.first().cloned().ok_or_else(|| E::msg("Sin configuración de ventana"))?;
    let label = format!("drakode-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    cfg.label = label.clone();
    cfg.title = if title.trim().is_empty() { "Drakode".into() } else { format!("{} · Drakode", title.trim()) };
    cfg.center = false;
    let size = (cfg.width, cfg.height);
    push(&label, handoff);
    let mut b = tauri::WebviewWindowBuilder::from_config(&app, &cfg).map_err(|e| E::msg(e.to_string()))?.devtools(cfg!(debug_assertions));
    if let Some(dir) = crate::store::webview_dir() {
        b = b.data_directory(dir);
    }
    // Un poco desplazada de la principal para que se vea que es otra.
    if let Some(main) = app.get_window("main") {
        if let (Ok(p), Ok(f)) = (main.outer_position(), main.scale_factor()) {
            b = b.position(p.x as f64 / f + 48.0, p.y as f64 / f + 48.0);
        }
    }
    let w = b.build().map_err(|e| {
        lock(&HANDOFF).as_mut().map(|m| m.remove(&label));
        E::msg(format!("No se pudo abrir la ventana: {e}"))
    })?;
    if at_cursor == Some(true) {
        // Aún está escondida: no se la ve saltar.
        if let Some(win) = app.get_window(&label) {
            let _ = to_cursor(&win, size);
        }
    }
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(3));
        if !w.is_visible().unwrap_or(true) {
            let _ = w.show();
        }
    });
    Ok(label)
}

/// Lo siguiente que esta ventana tiene que abrir; None si no queda nada.
#[tauri::command]
pub async fn window_handoff(window: Window) -> CmdResult<Option<String>> {
    Ok(pop(window.label()))
}

/// Pasa una pestaña a otra ventana de Drakode ya abierta y la trae delante.
#[tauri::command]
pub async fn window_send(app: AppHandle, to: String, handoff: String) -> CmdResult<()> {
    if handoff.len() > MAX {
        return Err(E::msg("Demasiado contenido para pasar a otra ventana"));
    }
    let gone = || E::msg("La otra ventana de Drakode ya está cerrada");
    let w = app.get_window(&to).filter(|w| ours(w.label())).ok_or_else(gone)?;
    push(&to, handoff);
    if app.emit("tab-handoff", &to).is_err() {
        pop(&to);
        return Err(gone());
    }
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    Ok(())
}

/// Lleva esta ventana a donde está el ratón (se ha arrastrado fuera su única pestaña).
#[tauri::command]
pub async fn window_to_cursor(window: Window) -> CmdResult<()> {
    let go = || -> tauri::Result<()> {
        if window.is_maximized()? {
            window.unmaximize()?;
        }
        let s = window.outer_size()?;
        let f = window.scale_factor()?;
        to_cursor(&window, (s.width as f64 / f, s.height as f64 / f))
    };
    go().map_err(|e| E::msg(e.to_string()))
}

/// Qué ventana de Drakode hay bajo el ratón; None si es el escritorio u otro programa.
#[tauri::command]
pub async fn window_at_cursor(app: AppHandle) -> CmdResult<Option<String>> {
    Ok(at_cursor(&app))
}

#[cfg(windows)]
fn at_cursor(app: &AppHandle) -> Option<String> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetCursorPos, WindowFromPoint, GA_ROOT};
    let mut p = POINT::default();
    // SAFETY: solo consultas a Windows; `p` vive mientras se escribe en él y un
    // identificador de ventana que ya no exista devuelve uno nulo.
    let top = unsafe {
        GetCursorPos(&mut p).ok()?;
        GetAncestor(WindowFromPoint(p), GA_ROOT)
    };
    if top.is_invalid() {
        return None;
    }
    app.windows().into_iter().find(|(l, w)| ours(l) && w.hwnd().is_ok_and(|h| h.0 as isize == top.0 as isize)).map(|(l, _)| l)
}

/// Fuera de Windows no se sabe cuál está encima: primero la que tiene el foco.
#[cfg(not(windows))]
fn at_cursor(app: &AppHandle) -> Option<String> {
    let c = app.cursor_position().ok()?;
    let mut hits: Vec<(bool, String)> = app
        .windows()
        .into_iter()
        .filter(|(l, w)| ours(l) && w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
        .filter(|(_, w)| match (w.outer_position(), w.outer_size()) {
            (Ok(p), Ok(s)) => {
                let (x, y) = (c.x - p.x as f64, c.y - p.y as f64);
                x >= 0.0 && y >= 0.0 && x < s.width as f64 && y < s.height as f64
            }
            _ => false,
        })
        .map(|(l, w)| (!w.is_focused().unwrap_or(false), l))
        .collect();
    hits.sort();
    hits.into_iter().next().map(|(_, l)| l)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handoffs_wait_in_order() {
        push("prueba-1", "a".into());
        push("prueba-1", "b".into());
        push("prueba-2", "c".into());
        assert_eq!(pop("prueba-1").as_deref(), Some("a"));
        assert_eq!(pop("prueba-1").as_deref(), Some("b"));
        assert_eq!(pop("prueba-1"), None);
        assert_eq!(pop("prueba-2").as_deref(), Some("c"));
    }

    #[test]
    fn only_drakode_windows_take_tabs() {
        assert!(ours("main") && ours("drakode-3"));
        assert!(!ours("web-1") && !ours("web-1-pop-2"));
    }

    #[test]
    fn dropped_window_stays_inside_its_monitor() {
        let mon = Some(((1920, 0), (1920, 1040)));
        assert_eq!(place((2500, 100), (1280, 800), 1.0, mon), (2340, 80));
        // Cerca de la esquina de abajo a la derecha: entera dentro.
        assert_eq!(place((3830, 1030), (1280, 800), 1.0, mon), (2560, 240));
        // Más grande que el monitor: la barra de título, a la vista.
        assert_eq!(place((2000, 500), (2600, 1400), 1.0, mon), (1920, 0));
        assert_eq!(place((400, 300), (1280, 800), 1.5, None), (160, 270));
    }
}
