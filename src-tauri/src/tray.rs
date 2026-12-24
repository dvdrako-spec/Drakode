//! 2.1: icono en la bandeja de Windows (junto al reloj): conexiones recientes,
//! desbloquear Bitwarden y enseñar Drakode. La interfaz manda la lista con
//! `tray_set` y recibe lo que se pulsa en el evento «tray».

use crate::error::{CmdResult, E};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

const ID: &str = "drakode-tray";

// `get_window` y no `get_webview_window`: con una pestaña web abierta la ventana
// tiene varios navegadores dentro y la segunda no la encuentra.
pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Crea el icono (sin menú de conexiones hasta que llegue `tray_set`).
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let menu = build(app, &[], false)?;
    let mut b = TrayIconBuilder::with_id(ID).tooltip("Drakode").menu(&menu).show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon().cloned() {
        b = b.icon(icon);
    }
    b.on_menu_event(|app, ev| {
        let id = ev.id().as_ref().to_string();
        match id.as_str() {
            "show" => show_main(app),
            // Como la X de la ventana: pregunta por lo que haya sin guardar.
            "quit" => {
                show_main(app);
                for (_, w) in app.windows() {
                    let _ = w.close();
                }
            }
            _ => {
                show_main(app);
                let _ = app.emit("tray", id);
            }
        }
    })
    .on_tray_icon_event(|tray, ev| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
            show_main(tray.app_handle());
        }
    })
    .build(app)?;
    Ok(())
}

fn build(app: &AppHandle, recent: &[(String, String)], bw_locked: bool) -> tauri::Result<Menu<tauri::Wry>> {
    let m = Menu::new(app)?;
    m.append(&MenuItem::with_id(app, "show", "Abrir Drakode", true, None::<&str>)?)?;
    m.append(&MenuItem::with_id(app, "palette", "Buscar conexión…  (Ctrl+K)", true, None::<&str>)?)?;
    if !recent.is_empty() {
        m.append(&PredefinedMenuItem::separator(app)?)?;
        m.append(&MenuItem::with_id(app, "title", "Recientes", false, None::<&str>)?)?;
        for (id, label) in recent.iter().take(10) {
            m.append(&MenuItem::with_id(app, format!("open:{id}"), label, true, None::<&str>)?)?;
        }
    }
    m.append(&PredefinedMenuItem::separator(app)?)?;
    let bw = if bw_locked { "Desbloquear Bitwarden…" } else { "Bloquear Bitwarden" };
    m.append(&MenuItem::with_id(app, if bw_locked { "bw-unlock" } else { "bw-lock" }, bw, true, None::<&str>)?)?;
    m.append(&PredefinedMenuItem::separator(app)?)?;
    m.append(&MenuItem::with_id(app, "quit", "Salir de Drakode", true, None::<&str>)?)?;
    Ok(m)
}

/// La interfaz manda las recientes (id, nombre) y el estado de Bitwarden.
#[tauri::command]
pub async fn tray_set(app: AppHandle, recent: Vec<(String, String)>, bw_locked: bool) -> CmdResult<()> {
    let Some(t) = app.tray_by_id(ID) else { return Ok(()) };
    let menu = build(&app, &recent, bw_locked).map_err(|e| E::msg(e.to_string()))?;
    t.set_menu(Some(menu)).map_err(|e| E::msg(e.to_string()))
}
