//! 2.5: lo que Drakode pide a Windows fuera de su ventana: avisos, un atajo
//! que funciona desde cualquier programa y volver a la versión anterior.

use crate::error::{CmdResult, E};
use crate::store;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter};

// ---------- avisos de Windows ----------

/// `key`: la pestaña que se enseña al pulsar el aviso (evento «notify-open»).
#[tauri::command]
pub async fn notify(app: AppHandle, title: String, body: String, key: String) -> CmdResult<()> {
    #[cfg(windows)]
    {
        toast::show(&app, &title, &body, key).map_err(|e| E::msg(format!("Windows no enseña el aviso: {e}")))
    }
    #[cfg(not(windows))]
    {
        let _ = (app, title, body, key);
        Ok(())
    }
}

#[cfg(windows)]
mod toast {
    use super::*;
    use windows::core::{IInspectable, HSTRING};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::TypedEventHandler;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

    const AUMID: &str = "es.dany.drakode";

    pub fn show(app: &AppHandle, title: &str, body: &str, key: String) -> Result<(), String> {
        // Con esto Windows sabe el nombre también en la versión portable.
        let hk = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
        if let Ok((k, _)) = hk.create_subkey(format!(r"Software\Classes\AppUserModelId\{AUMID}")) {
            let _ = k.set_value("DisplayName", &"Drakode");
        }
        let run = || -> windows::core::Result<()> {
            let xml = XmlDocument::new()?;
            xml.LoadXml(&HSTRING::from(xml_of(title, body)))?;
            let t = ToastNotification::CreateToastNotification(&xml)?;
            let app = app.clone();
            t.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, _| {
                crate::tray::show_main(&app);
                let _ = app.emit("notify-open", key.clone());
                Ok(())
            }))?;
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(AUMID))?.Show(&t)
        };
        run().map_err(|e| e.message().to_string())
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn xml_of(title: &str, body: &str) -> String {
    let esc = |s: &str| {
        s.chars()
            .filter(|c| !c.is_control())
            .take(300)
            .collect::<String>()
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    format!("<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>", esc(title), esc(body))
}

// ---------- atajo de Windows ----------

/// Cambia el atajo que trae Drakode desde cualquier programa ("" = ninguno).
#[tauri::command]
pub fn global_key_set(app: AppHandle, key: String) -> CmdResult<()> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let g = app.global_shortcut();
    g.unregister_all().map_err(|e| E::msg(e.to_string()))?;
    if key.trim().is_empty() {
        return Ok(());
    }
    g.on_shortcut(key.trim(), |app, _, ev| {
        if ev.state == ShortcutState::Pressed {
            crate::tray::show_main(app);
            let _ = app.emit("tray", "palette");
        }
    })
    .map_err(|e| E::msg(format!("No se puede usar «{key}»: {e}")))
}

// ---------- versión anterior ----------

/// Hasta la 2.4.0 no se apuntaba: es la que había antes de la primera que lo hace.
const FIRST_KNOWN: &str = "2.4.0";
const MARK: &str = "version.json";
const COPIES: &str = "antes-de-actualizar";

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
struct Mark {
    current: String,
    previous: String,
}

fn num(v: &str) -> Option<(u32, u32, u32)> {
    let mut it = v.split('.').map(|x| x.parse().ok());
    let out = (it.next()??, it.next()??, it.next()??);
    it.next().is_none().then_some(out)
}

fn read_mark(dir: &Path) -> Option<Mark> {
    serde_json::from_slice(&std::fs::read(dir.join(MARK)).ok()?).ok()
}

/// Al arrancar una versión nueva: se copian conexiones y ajustes tal como
/// estaban y se apunta de cuál se viene. No detiene nunca el arranque.
pub fn note_version(dir: &Path, now: &str) {
    let old = read_mark(dir);
    if old.as_ref().is_some_and(|m| m.current == now) {
        return;
    }
    let had_data = dir.join("settings.json").exists() || dir.join("connections.json").exists();
    if old.is_none() && !had_data {
        let _ = save_mark(dir, &Mark { current: now.into(), previous: String::new() });
        return;
    }
    let from = old.map(|m| m.current).unwrap_or_else(|| FIRST_KNOWN.into());
    copy_config(dir, now);
    let previous = if num(&from) < num(now) { from } else { String::new() };
    let _ = save_mark(dir, &Mark { current: now.into(), previous });
}

fn save_mark(dir: &Path, m: &Mark) -> CmdResult<()> {
    crate::fsops::write_atomic(&dir.join(MARK), &serde_json::to_vec_pretty(m)?)?;
    Ok(())
}

fn copy_config(dir: &Path, now: &str) {
    let root = dir.join(COPIES);
    let to = root.join(now);
    if std::fs::create_dir_all(&to).is_err() {
        return;
    }
    for f in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if f.path().extension().is_some_and(|x| x == "json") && f.file_name() != MARK {
            let _ = std::fs::copy(f.path(), to.join(f.file_name()));
        }
    }
    // Se guardan las tres últimas.
    let mut all: Vec<(_, PathBuf)> =
        std::fs::read_dir(&root).into_iter().flatten().flatten().filter_map(|d| Some((num(&d.file_name().to_string_lossy())?, d.path()))).collect();
    all.sort();
    while all.len() > 3 {
        let _ = std::fs::remove_dir_all(all.remove(0).1);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Previous {
    /// "" si no hay ninguna a la que volver.
    pub version: String,
    /// Carpeta con las conexiones y ajustes de antes de actualizar.
    pub copy: String,
}

#[tauri::command]
pub async fn previous_version() -> CmdResult<Previous> {
    let dir = store::app_dir();
    let v = read_mark(&dir).map(|m| m.previous).unwrap_or_default();
    let copy = dir.join(COPIES).join(env!("CARGO_PKG_VERSION"));
    Ok(Previous { version: v, copy: if copy.is_dir() { copy.to_string_lossy().into() } else { String::new() } })
}

/// Baja el instalador de esa versión de GitHub, comprueba su firma (la misma
/// comprobación que al actualizar) y lo instala. Windows cierra Drakode.
#[tauri::command]
pub async fn install_previous(app: AppHandle) -> CmdResult<()> {
    use tauri_plugin_updater::UpdaterExt;
    let v = previous_version().await?.version;
    if num(&v).is_none() {
        return Err(E::msg("No hay ninguna versión anterior apuntada"));
    }
    let fail = |e: tauri_plugin_updater::Error| E::msg(e.to_string());
    let url = format!("https://github.com/dvdrako-spec/Drakode/releases/download/v{v}/latest.json").parse().map_err(|_| E::msg("Dirección no válida"))?;
    let want = v.clone();
    let up = app
        .updater_builder()
        .endpoints(vec![url])
        .map_err(fail)?
        .version_comparator(move |_, r| r.version.to_string() == want)
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(fail)?
        .check()
        .await
        .map_err(fail)?
        .ok_or_else(|| E::msg(format!("La versión {v} ya no está en GitHub")))?;
    let mut got = 0u64;
    let mut shown = 0;
    let win = app.clone();
    up.download_and_install(
        move |n, total| {
            got += n as u64;
            let pct = total.filter(|t| *t > 0).map_or(0, |t| got * 100 / t);
            if pct >= shown + 5 {
                shown = pct;
                let _ = win.emit("previous-progress", pct);
            }
        },
        || {},
    )
    .await
    .map_err(fail)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_where_it_comes_from() {
        let t = tempfile::tempdir().unwrap();
        let d = t.path();
        // Equipo nuevo: no hay versión anterior.
        note_version(d, "2.5.0");
        assert_eq!(read_mark(d).unwrap().previous, "");
        std::fs::remove_file(d.join(MARK)).unwrap();
        // Con datos y sin marca: viene de la 2.4.0.
        std::fs::write(d.join("settings.json"), "{\"a\":1}").unwrap();
        note_version(d, "2.5.0");
        assert_eq!(read_mark(d).unwrap(), Mark { current: "2.5.0".into(), previous: "2.4.0".into() });
        assert_eq!(std::fs::read_to_string(d.join(COPIES).join("2.5.0/settings.json")).unwrap(), "{\"a\":1}");
        // Arrancar otra vez no la pisa.
        std::fs::write(d.join("settings.json"), "{\"a\":2}").unwrap();
        note_version(d, "2.5.0");
        assert_eq!(std::fs::read_to_string(d.join(COPIES).join("2.5.0/settings.json")).unwrap(), "{\"a\":1}");
        for v in ["2.5.1", "2.6.0", "2.10.0"] {
            note_version(d, v);
        }
        assert_eq!(read_mark(d).unwrap().previous, "2.6.0");
        assert_eq!(std::fs::read_dir(d.join(COPIES)).unwrap().count(), 3);
        assert!(!d.join(COPIES).join("2.5.0").exists(), "se quita la más vieja, no la 2.10.0");
        // Tras volver atrás no se ofrece «la anterior» (sería la nueva).
        note_version(d, "2.6.0");
        assert_eq!(read_mark(d).unwrap().previous, "");
    }

    #[test]
    fn notice_is_safe_xml() {
        let x = xml_of("a <b> & \"c\"", "l1\u{7}");
        assert!(x.contains("a &lt;b&gt; &amp; &quot;c&quot;") && x.contains("<text>l1</text>"));
    }
}
