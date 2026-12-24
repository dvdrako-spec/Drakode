//! Historial local: copia de cada archivo remoto al abrirlo y antes de cada
//! subida. Se guardan las últimas 50 versiones por archivo en
//! %APPDATA%\Drakode\history, aunque el servidor no tenga copias.

use crate::error::{CmdResult, E};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

pub const MAX_VERSIONS: usize = 50;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub id: String,
    /// segundos desde 1970
    pub ts: i64,
    /// "descargado" | "subido" | "guardado"
    pub kind: String,
    #[serde(default)]
    pub label: String,
    pub lines_changed: usize,
    pub size: usize,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Index {
    display: String,
    versions: Vec<Version>,
}

pub fn base() -> PathBuf {
    crate::store::app_dir().join("history")
}

fn dir_for(root: &std::path::Path, key: &str) -> PathBuf {
    let h = Sha256::digest(key.as_bytes());
    root.join(hex::encode(&h[..10]))
}

fn load(dir: &std::path::Path) -> Index {
    std::fs::read_to_string(dir.join("index.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save(dir: &std::path::Path, idx: &Index) -> CmdResult<()> {
    let s = serde_json::to_string_pretty(idx)?;
    crate::fsops::write_atomic(&dir.join("index.json"), s.as_bytes())?;
    Ok(())
}

pub fn changed_lines(a: &str, b: &str) -> usize {
    // Con límite: dos versiones enormes y muy distintas podían tardar minutos.
    let diff = similar::TextDiff::configure().timeout(std::time::Duration::from_millis(800)).diff_lines(a, b);
    let (mut ins, mut del) = (0usize, 0usize);
    for op in diff.ops() {
        match op.tag() {
            similar::DiffTag::Insert => ins += op.new_range().len(),
            similar::DiffTag::Delete => del += op.old_range().len(),
            similar::DiffTag::Replace => {
                ins += op.new_range().len();
                del += op.old_range().len();
            }
            similar::DiffTag::Equal => {}
        }
    }
    ins.max(del)
}

pub fn add_in(root: &std::path::Path, key: &str, display: &str, text: &str, kind: &str, label: &str) -> CmdResult<Option<Version>> {
    static BUSY: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _g = crate::error::lock(&BUSY);
    let dir = dir_for(root, key);
    std::fs::create_dir_all(&dir)?;
    let mut idx = load(&dir);
    idx.display = display.to_string();
    let prev = idx.versions.last().and_then(|v| std::fs::read_to_string(dir.join(format!("{}.txt", v.id))).ok());
    if let Some(p) = &prev {
        if p == text {
            // Mismo contenido que la última versión: solo se actualiza la etiqueta si se dio una.
            if !label.is_empty() {
                if let Some(v) = idx.versions.last_mut() {
                    v.label = label.to_string();
                }
                save(&dir, &idx)?;
            }
            return Ok(None);
        }
    }
    let now = chrono::Utc::now();
    let mut id = now.format("%Y%m%d%H%M%S%3f").to_string();
    while idx.versions.iter().any(|v| v.id == id) {
        id.push('x');
    }
    std::fs::write(dir.join(format!("{id}.txt")), text)?;
    let v = Version {
        id,
        ts: now.timestamp(),
        kind: kind.to_string(),
        label: label.to_string(),
        lines_changed: prev.as_deref().map(|p| changed_lines(p, text)).unwrap_or(0),
        size: text.len(),
    };
    idx.versions.push(v.clone());
    while idx.versions.len() > MAX_VERSIONS {
        let old = idx.versions.remove(0);
        let _ = std::fs::remove_file(dir.join(format!("{}.txt", old.id)));
    }
    save(&dir, &idx)?;
    Ok(Some(v))
}

pub fn list_in(root: &std::path::Path, key: &str) -> Vec<Version> {
    let mut v = load(&dir_for(root, key)).versions;
    v.reverse();
    v
}

pub fn read_in(root: &std::path::Path, key: &str, id: &str) -> CmdResult<String> {
    if id.contains(['/', '\\', '.']) {
        return Err(E::msg("Versión no válida"));
    }
    let p = dir_for(root, key).join(format!("{id}.txt"));
    std::fs::read_to_string(&p).map_err(|e| E::io(&p.to_string_lossy(), e))
}

#[tauri::command]
pub async fn history_add(key: String, display: String, text: String, kind: String, label: Option<String>) -> CmdResult<Option<Version>> {
    tokio::task::spawn_blocking(move || add_in(&base(), &key, &display, &text, &kind, label.as_deref().unwrap_or("")))
        .await
        .map_err(|e| E::msg(e.to_string()))?
}

#[tauri::command]
pub async fn history_list(key: String) -> Vec<Version> {
    list_in(&base(), &key)
}

#[tauri::command]
pub async fn history_read(key: String, id: String) -> CmdResult<String> {
    read_in(&base(), &key, &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_versions_and_skips_duplicates() {
        let root = tempfile::tempdir().unwrap();
        let k = "conn1:/etc/rutas.conf";
        assert!(add_in(root.path(), k, "x", "a\nb\n", "descargado", "").unwrap().is_some());
        assert!(add_in(root.path(), k, "x", "a\nb\n", "subido", "").unwrap().is_none());
        let v = add_in(root.path(), k, "x", "a\nc\n", "subido", "cambio").unwrap().unwrap();
        assert_eq!(v.lines_changed, 1);
        let l = list_in(root.path(), k);
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].label, "cambio");
        assert_eq!(read_in(root.path(), k, &l[1].id).unwrap(), "a\nb\n");
    }

    #[test]
    fn trims_to_max() {
        let root = tempfile::tempdir().unwrap();
        for i in 0..(MAX_VERSIONS + 5) {
            add_in(root.path(), "k", "x", &format!("v{i}"), "subido", "").unwrap();
        }
        assert_eq!(list_in(root.path(), "k").len(), MAX_VERSIONS);
    }
}
