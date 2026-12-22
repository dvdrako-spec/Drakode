//! Buscar y reemplazar en toda una carpeta (Ctrl+Mayús+F).
//!
//! Antes de reemplazar se guarda una copia de cada archivo en
//! %APPDATA%\Drakode\respaldos\<fecha>\ (con un índice de rutas) para poder
//! deshacerlo con un botón. Los .gz se buscan por dentro (solo lectura) y los
//! archivos de más de 5 MB se saltan, pero se dicen cuáles.

use crate::encoding;
use crate::error::{CmdResult, E};
use crate::fsops::SKIP_DIRS;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

const MAX_FILE: u64 = 5 * 1024 * 1024;
/// Un .gz se descomprime para buscar dentro si al abrirlo no pasa de esto.
const MAX_GZ: u64 = 40 * 1024 * 1024;
const MAX_HITS: usize = 5000;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    pub search: String,
    #[serde(default)]
    pub replace: Option<String>,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    /// «*.conf, *.py, config»: vacío = todos
    #[serde(default)]
    pub include: String,
}

#[derive(Serialize)]
pub struct Hit {
    pub line: usize,
    /// columna en caracteres (base 0) y longitud en caracteres
    pub col: usize,
    pub len: usize,
    pub text: String,
    /// La línea tras reemplazar (solo si se pidió reemplazo).
    pub after: Option<String>,
}

#[derive(Serialize)]
pub struct FileHits {
    /// true si es un .gz (se busca dentro, pero no se reemplaza).
    pub gz: bool,
    pub path: String,
    pub rel: String,
    pub count: usize,
    pub hits: Vec<Hit>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub files: Vec<FileHits>,
    /// Archivos que no se miraron por grandes: (ruta relativa, bytes).
    pub skipped: Vec<(String, u64)>,
    pub total: usize,
    pub scanned: usize,
    pub truncated: bool,
    pub ms: u128,
}

fn build(q: &Query) -> CmdResult<regex::Regex> {
    if q.search.is_empty() {
        return Err(E::msg("Escribe qué buscar"));
    }
    let mut p = if q.is_regex { q.search.clone() } else { regex::escape(&q.search) };
    if q.whole_word {
        p = format!(r"\b(?:{p})\b");
    }
    regex::RegexBuilder::new(&p)
        .case_insensitive(!q.case_sensitive)
        .multi_line(true)
        .size_limit(20 << 20)
        .build()
        .map_err(|e| E::msg(format!("Expresión no válida: {e}")))
}

/// Patrones sencillos con * y ? contra el nombre del archivo.
fn glob_match(pat: &str, name: &str) -> bool {
    let p: Vec<char> = pat.to_lowercase().chars().collect();
    let n: Vec<char> = name.to_lowercase().chars().collect();
    fn rec(p: &[char], n: &[char]) -> bool {
        match p.first() {
            None => n.is_empty(),
            Some('*') => (0..=n.len()).any(|i| rec(&p[1..], &n[i..])),
            Some('?') => !n.is_empty() && rec(&p[1..], &n[1..]),
            Some(c) => n.first() == Some(c) && rec(&p[1..], &n[1..]),
        }
    }
    rec(&p, &n)
}

fn included(include: &str, name: &str) -> bool {
    let pats: Vec<&str> = include.split([',', ';']).map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    pats.is_empty() || pats.iter().any(|p| glob_match(p, name))
}

fn walk(root: &Path, include: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for ent in rd.flatten() {
            let Ok(ft) = ent.file_type() else { continue };
            let name = ent.file_name().to_string_lossy().to_string();
            if ft.is_dir() {
                if !SKIP_DIRS.contains(&name.as_str()) {
                    stack.push(ent.path());
                }
            } else if included(include, &name) {
                out.push(ent.path());
            }
        }
    }
    out.sort();
    out
}

fn replacement(q: &Query) -> Option<String> {
    q.replace.clone()
}

fn apply(re: &regex::Regex, q: &Query, text: &str, rep: &str) -> String {
    if q.is_regex {
        re.replace_all(text, rep).into_owned()
    } else {
        re.replace_all(text, regex::NoExpand(rep)).into_owned()
    }
}

#[tauri::command]
pub async fn folder_search(root: String, query: Query) -> CmdResult<SearchResult> {
    blocking(move || search_in(root, query)).await
}

/// En un hilo aparte: una carpeta grande no para las terminales.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> CmdResult<T> + Send + 'static) -> CmdResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| E::msg(format!("La tarea se interrumpió: {e}")))?
}

fn search_in(root: String, query: Query) -> CmdResult<SearchResult> {
    let t0 = std::time::Instant::now();
    let re = build(&query)?;
    let rep = replacement(&query);
    let rootp = PathBuf::from(&root);
    let mut files = Vec::new();
    let mut total = 0;
    let mut scanned = 0;
    let mut truncated = false;
    let mut skipped = Vec::new();
    for path in walk(&rootp, &query.include) {
        let Ok(meta) = std::fs::metadata(&path) else { continue };
        let rel_of = |p: &Path| p.strip_prefix(&rootp).map(|r| r.to_string_lossy().to_string()).unwrap_or_else(|_| p.to_string_lossy().to_string());
        let is_gz_name = path.extension().map(|e| e.eq_ignore_ascii_case("gz")).unwrap_or(false);
        if meta.len() > MAX_FILE {
            skipped.push((rel_of(&path), meta.len()));
            continue;
        }
        let Ok(mut bytes) = std::fs::read(&path) else { continue };
        let gz = is_gz_name && bytes.starts_with(&[0x1f, 0x8b]);
        if gz {
            match crate::fsops::gunzip(&bytes, MAX_GZ) {
                Ok(b) => bytes = b,
                Err(_) => {
                    skipped.push((rel_of(&path), meta.len()));
                    continue;
                }
            }
        }
        let d = encoding::decode(&bytes);
        if d.binary {
            continue;
        }
        scanned += 1;
        if !re.is_match(&d.text) {
            continue;
        }
        let mut hits = Vec::new();
        let mut count = 0;
        for (i, line) in d.text.split('\n').enumerate() {
            let mut first = None;
            let mut n = 0;
            for m in re.find_iter(line) {
                if m.start() == m.end() {
                    continue;
                }
                n += 1;
                if first.is_none() {
                    first = Some(m);
                }
            }
            if n == 0 {
                continue;
            }
            count += n;
            let m = first.unwrap();
            if total + hits.len() < MAX_HITS {
                let col = line[..m.start()].chars().count();
                let len = m.as_str().chars().count();
                let shown: String = line.chars().take(400).collect();
                hits.push(Hit { line: i + 1, col, len, text: shown, after: rep.as_ref().map(|r| apply(&re, &query, line, r).chars().take(400).collect()) });
            } else {
                truncated = true;
            }
        }
        total += count;
        let p = path.to_string_lossy().to_string();
        let rel = path.strip_prefix(&rootp).map(|r| r.to_string_lossy().to_string()).unwrap_or_else(|_| p.clone());
        files.push(FileHits { gz, path: p, rel, count, hits });
    }
    skipped.sort_by_key(|b| std::cmp::Reverse(b.1));
    Ok(SearchResult { files, skipped, total, scanned, truncated, ms: t0.elapsed().as_millis() })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceResult {
    pub changed: Vec<(String, usize)>,
    pub backup_dir: String,
    pub errors: Vec<String>,
}

/// Reemplaza en los archivos indicados, guardando antes una copia de cada uno.
/// Conserva la codificación y los finales de línea de cada archivo.
#[tauri::command]
pub async fn folder_replace(root: String, query: Query, paths: Vec<String>) -> CmdResult<ReplaceResult> {
    blocking(move || replace_in(root, query, paths)).await
}

fn replace_in(root: String, query: Query, paths: Vec<String>) -> CmdResult<ReplaceResult> {
    let re = build(&query)?;
    let rep = query.replace.clone().unwrap_or_default();
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let mut backup = crate::store::backups_dir().join(&stamp);
    // Dos reemplazos en el mismo segundo no comparten copia de seguridad.
    let mut k = 2;
    while backup.exists() {
        backup = crate::store::backups_dir().join(format!("{stamp}-{k}"));
        k += 1;
    }
    let rootp = PathBuf::from(&root);
    let mut changed = Vec::new();
    let mut errors = Vec::new();
    // Índice para deshacer: (original, copia).
    let mut manifest: Vec<(String, String)> = Vec::new();
    for p in paths {
        let path = PathBuf::from(&p);
        if path.extension().map(|e| e.eq_ignore_ascii_case("gz")).unwrap_or(false) {
            continue; // los .gz solo se buscan
        }
        let res = (|| -> std::io::Result<Option<usize>> {
            let bytes = std::fs::read(&path)?;
            let d = encoding::decode(&bytes);
            let n = re.find_iter(&d.text).filter(|m| m.start() != m.end()).count();
            if n == 0 {
                return Ok(None);
            }
            let rel = path.strip_prefix(&rootp).map(|r| r.to_path_buf()).unwrap_or_else(|_| PathBuf::from(path.file_name().unwrap_or_default()));
            let dst = backup.join(rel);
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let new_text = apply(&re, &query, &d.text, &rep);
            if encoding::loses(&new_text, d.encoding) {
                return Err(std::io::Error::other("el texto nuevo tiene caracteres que no caben en Windows-1252; no se ha tocado"));
            }
            std::fs::write(&dst, &bytes)?;
            manifest.push((p.clone(), dst.to_string_lossy().to_string()));
            let out = encoding::encode(&new_text, d.encoding, d.eol);
            crate::fsops::write_atomic(&path, &out)?;
            Ok(Some(n))
        })();
        match res {
            Ok(Some(n)) => changed.push((p, n)),
            Ok(None) => {}
            Err(e) => errors.push(format!("{p}: {e}")),
        }
    }
    if !manifest.is_empty() {
        let _ = std::fs::write(backup.join("drakode-indice.json"), serde_json::to_string_pretty(&manifest).unwrap_or_default());
    }
    Ok(ReplaceResult { changed, backup_dir: backup.to_string_lossy().to_string(), errors })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoResult {
    pub restored: Vec<String>,
    pub errors: Vec<String>,
}

/// «Deshacer reemplazo»: vuelve a poner cada archivo como estaba antes.
#[tauri::command]
pub async fn folder_replace_undo(backup_dir: String) -> CmdResult<UndoResult> {
    // Los respaldos hechos con Nodo (hasta la 1.3.0) usan «nodo-indice.json».
    let new_idx = PathBuf::from(&backup_dir).join("drakode-indice.json");
    let idx = if new_idx.is_file() { new_idx } else { PathBuf::from(&backup_dir).join("nodo-indice.json") };
    let s = std::fs::read_to_string(&idx).map_err(|_| E::msg("No encuentro el índice de esa copia de seguridad; no se puede deshacer automáticamente."))?;
    let manifest: Vec<(String, String)> = serde_json::from_str(&s)?;
    let mut restored = Vec::new();
    let mut errors = Vec::new();
    for (orig, copy) in manifest {
        match std::fs::read(&copy).and_then(|b| crate::fsops::write_atomic(Path::new(&orig), &b)) {
            Ok(()) => restored.push(orig),
            Err(e) => errors.push(format!("{orig}: {e}")),
        }
    }
    if errors.is_empty() {
        let _ = std::fs::rename(&idx, PathBuf::from(&backup_dir).join("drakode-indice.deshecho.json"));
    }
    Ok(UndoResult { restored, errors })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn search_and_replace_keep_encoding() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("nginx.conf"), "proxy_pass http://10.0.0.12:3000;\r\nallow 10.0.0.12;\r\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "nada\n").unwrap();
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        std::fs::write(dir.path().join(".git/x.conf"), "10.0.0.12").unwrap();
        let q = Query {
            search: "10.0.0.12".into(),
            replace: Some("10.0.0.15".into()),
            is_regex: false,
            case_sensitive: false,
            whole_word: false,
            include: "*.conf, *.txt".into(),
        };
        let r = folder_search(root.clone(), q.clone()).await.unwrap();
        assert_eq!(r.total, 2);
        assert_eq!(r.files.len(), 1);
        assert_eq!(r.files[0].hits[0].after.as_deref(), Some("proxy_pass http://10.0.0.15:3000;"));
        let paths = r.files.iter().map(|f| f.path.clone()).collect();
        let rr = folder_replace(root, q, paths).await.unwrap();
        assert_eq!(rr.changed.len(), 1);
        let after = std::fs::read_to_string(dir.path().join("nginx.conf")).unwrap();
        assert_eq!(after, "proxy_pass http://10.0.0.15:3000;\r\nallow 10.0.0.15;\r\n");
        assert!(std::path::Path::new(&rr.backup_dir).join("nginx.conf").exists());
        let u = folder_replace_undo(rr.backup_dir.clone()).await.unwrap();
        assert_eq!(u.restored.len(), 1);
        let back = std::fs::read_to_string(dir.path().join("nginx.conf")).unwrap();
        assert_eq!(back, "proxy_pass http://10.0.0.12:3000;\r\nallow 10.0.0.12;\r\n");
    }

    #[tokio::test]
    async fn search_inside_gz_and_report_big() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        enc.write_all(b"linea\nerror 0:34 LIM OUT OF ORDER\n").unwrap();
        std::fs::write(dir.path().join("messages.2.gz"), enc.finish().unwrap()).unwrap();
        std::fs::write(dir.path().join("grande.log"), vec![b'x'; (MAX_FILE + 1) as usize]).unwrap();
        let q = Query { search: "0:34".into(), replace: None, is_regex: false, case_sensitive: false, whole_word: false, include: String::new() };
        let r = folder_search(dir.path().to_string_lossy().to_string(), q).await.unwrap();
        assert_eq!(r.total, 1);
        assert!(r.files[0].gz);
        assert_eq!(r.skipped.len(), 1);
        assert_eq!(r.skipped[0].0, "grande.log");
    }

    #[test]
    fn globs() {
        assert!(glob_match("*.conf", "nginx.conf"));
        assert!(glob_match("config", "Config"));
        assert!(!glob_match("*.py", "a.pyc"));
        assert!(included("", "x"));
    }
}
