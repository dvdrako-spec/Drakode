//! Dónde guarda Nodo sus datos.
//!
//! Instalado (normal):
//! - Ajustes, conexiones, perfiles, historial y respaldos: %APPDATA%\Nodo
//! - Caché (logs descargados, .gz descomprimidos, diagnóstico):
//!   %LOCALAPPDATA%\es.dany.nodo\cache. Se limpia sola (archivos de más de 3 días).
//!
//! En la 1.1 la caché y los respaldos iban a %LOCALAPPDATA%\Nodo, que es
//! también la carpeta donde se instala nodo.exe. Al arrancar se mueven los
//! respaldos y se borra la caché antigua de ahí (solo esos archivos).
//!
//! Portable: si junto a nodo.exe hay un archivo «portable» o «portable.txt»,
//! todo (incluido WebView2) se guarda en la carpeta «datos» de al lado.

use crate::error::{CmdResult, E};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok()?.parent().map(|p| p.to_path_buf())
}

/// Carpeta de datos del modo portable, si está activo.
pub fn portable_root() -> Option<PathBuf> {
    static P: OnceLock<Option<PathBuf>> = OnceLock::new();
    P.get_or_init(|| {
        let dir = exe_dir()?;
        if dir.join("portable").is_file() || dir.join("portable.txt").is_file() {
            let d = dir.join("datos");
            let _ = std::fs::create_dir_all(&d);
            Some(d)
        } else {
            None
        }
    })
    .clone()
}

pub fn is_portable() -> bool {
    portable_root().is_some()
}

pub fn app_dir() -> PathBuf {
    let d = match portable_root() {
        Some(p) => p,
        None => dirs::config_dir().unwrap_or_else(|| PathBuf::from(".")).join("Nodo"),
    };
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn cache_dir() -> PathBuf {
    let d = match portable_root() {
        Some(p) => p.join("cache"),
        None => dirs::cache_dir().unwrap_or_else(std::env::temp_dir).join("es.dany.nodo").join("cache"),
    };
    let _ = std::fs::create_dir_all(&d);
    d
}

/// Copias de seguridad de «Reemplazar en la carpeta» (no se borran al desinstalar).
pub fn backups_dir() -> PathBuf {
    let d = app_dir().join("respaldos");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// Datos de WebView2 en modo portable (None = lo normal).
pub fn webview_dir() -> Option<PathBuf> {
    portable_root().map(|p| p.join("webview"))
}

fn older_than(p: &Path, age: Duration) -> bool {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .map(|d| d > age)
        .unwrap_or(false)
}

fn is_cache_file(name: &str) -> bool {
    let n = name.to_lowercase();
    (n.starts_with("gz-") || n.starts_with("utf8-") || n.starts_with("remoto-") || n.starts_with("fusion-")) && n.ends_with(".log")
        || n == "diagnostico.log"
}

/// Limpieza al arrancar (en segundo plano): caché vieja y restos de la 1.1.
pub fn cleanup() {
    // Caché actual: fuera lo de más de 3 días.
    if let Ok(rd) = std::fs::read_dir(cache_dir()) {
        for e in rd.flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            if p.is_file() && name != "diagnostico.log" && older_than(&p, Duration::from_secs(3 * 86400)) {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
    // Respaldos de más de 60 días.
    if let Ok(rd) = std::fs::read_dir(backups_dir()) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() && older_than(&p, Duration::from_secs(60 * 86400)) {
                let _ = std::fs::remove_dir_all(&p);
            }
        }
    }
    if is_portable() {
        return;
    }
    // Restos de la 1.1 en %LOCALAPPDATA%\Nodo (carpeta del programa).
    let Some(old) = dirs::cache_dir().map(|d| d.join("Nodo")) else { return };
    if !old.is_dir() {
        return;
    }
    let old_backups = old.join("respaldos");
    if old_backups.is_dir() {
        if let Ok(rd) = std::fs::read_dir(&old_backups) {
            for e in rd.flatten() {
                let dst = backups_dir().join(e.file_name());
                if !dst.exists() && std::fs::rename(e.path(), &dst).is_err() {
                    let _ = copy_tree(&e.path(), &dst);
                    let _ = std::fs::remove_dir_all(e.path());
                }
            }
        }
        let _ = std::fs::remove_dir(&old_backups);
    }
    if let Ok(rd) = std::fs::read_dir(&old) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if e.path().is_file() && is_cache_file(&name) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

pub fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for e in std::fs::read_dir(from)?.flatten() {
            copy_tree(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(from, to).map(|_| ())
    }
}

const ALLOWED: &[&str] = &["settings", "recents", "filters", "session", "bookmarks", "closed"];

fn store_path(name: &str) -> CmdResult<PathBuf> {
    if !ALLOWED.contains(&name) {
        return Err(E::msg(format!("Almacén desconocido: {name}")));
    }
    Ok(app_dir().join(format!("{name}.json")))
}

pub fn read_json<T: serde::de::DeserializeOwned>(file: &str) -> Option<T> {
    let p = app_dir().join(file);
    let s = std::fs::read_to_string(p).ok()?;
    serde_json::from_str(&s).ok()
}

pub fn write_json<T: serde::Serialize>(file: &str, v: &T) -> CmdResult<()> {
    let p = app_dir().join(file);
    let s = serde_json::to_string_pretty(v)?;
    crate::fsops::write_atomic(&p, s.as_bytes()).map_err(|e| E::io(&p.to_string_lossy(), e))
}

#[tauri::command]
pub async fn load_store(name: String) -> CmdResult<serde_json::Value> {
    let p = store_path(&name)?;
    match std::fs::read_to_string(&p) {
        Ok(s) => Ok(serde_json::from_str(&s).unwrap_or(serde_json::Value::Null)),
        Err(_) => Ok(serde_json::Value::Null),
    }
}

#[tauri::command]
pub async fn save_store(name: String, value: serde_json::Value) -> CmdResult<()> {
    let p = store_path(&name)?;
    let s = serde_json::to_string_pretty(&value)?;
    crate::fsops::write_atomic(&p, s.as_bytes()).map_err(|e| E::io(&p.to_string_lossy(), e))
}

#[tauri::command]
pub async fn app_data_dir() -> CmdResult<String> {
    Ok(app_dir().to_string_lossy().to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Paths {
    pub data: String,
    pub cache: String,
    pub backups: String,
    pub portable: bool,
}

#[tauri::command]
pub async fn app_paths() -> CmdResult<Paths> {
    Ok(Paths {
        data: app_dir().to_string_lossy().to_string(),
        cache: cache_dir().to_string_lossy().to_string(),
        backups: backups_dir().to_string_lossy().to_string(),
        portable: is_portable(),
    })
}

/// Crea una copia portable: nodo.exe + «portable.txt» (+ los ajustes y conexiones actuales).
#[tauri::command]
pub async fn portable_create(dir: String, copy_data: bool) -> CmdResult<String> {
    let exe = std::env::current_exe().map_err(|e| E::msg(e.to_string()))?;
    let dst = PathBuf::from(&dir);
    std::fs::create_dir_all(&dst).map_err(|e| E::io(&dir, e))?;
    let name = exe.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| "nodo.exe".into());
    std::fs::copy(&exe, dst.join(&name)).map_err(|e| E::io(&dir, e))?;
    std::fs::write(dst.join("portable.txt"), "Nodo en modo portable: los ajustes se guardan en la carpeta «datos» de al lado.\r\n")
        .map_err(|e| E::io(&dir, e))?;
    if copy_data {
        let data = dst.join("datos");
        std::fs::create_dir_all(&data).map_err(|e| E::io(&dir, e))?;
        if let Ok(rd) = std::fs::read_dir(app_dir()) {
            for e in rd.flatten() {
                let p = e.path();
                // Ajustes y conexiones sí; historial y respaldos no (pueden ocupar mucho).
                if p.is_file() && p.extension().map(|x| x == "json").unwrap_or(false) {
                    let _ = std::fs::copy(&p, data.join(e.file_name()));
                }
            }
        }
    }
    Ok(dst.join(name).to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_names() {
        assert!(is_cache_file("gz-0123.log"));
        assert!(is_cache_file("remoto-ab.log"));
        assert!(is_cache_file("diagnostico.log"));
        assert!(!is_cache_file("nodo.exe"));
        assert!(!is_cache_file("uninstall.exe"));
        assert!(!is_cache_file("gz-x.txt"));
    }
}
