//! Operaciones con archivos y carpetas locales.

use crate::encoding::{self, Encoding, Eol};
use crate::error::{CmdResult, E};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Archivos de texto mayores que esto se ofrecen en el visor de registros.
pub const BIG_FILE: u64 = 20 * 1024 * 1024;

#[derive(Serialize)]
pub struct TextDoc {
    pub path: String,
    pub text: String,
    pub encoding: Encoding,
    pub eol: Eol,
    pub binary: bool,
    pub size: u64,
    pub readonly: bool,
}

#[derive(Serialize, Clone, ts_rs::TS)]
#[ts(export)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    pub size: u64,
    /// segundos desde 1970
    pub modified: i64,
    pub hidden: bool,
    /// Es un enlace simbólico (`dir` dice si lleva a una carpeta).
    #[ts(optional, as = "Option<bool>")]
    pub link: bool,
}

#[derive(Serialize)]
pub struct Stat {
    pub exists: bool,
    pub dir: bool,
    pub size: u64,
    pub modified: i64,
}

pub fn modified_secs(m: &std::fs::Metadata) -> i64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs() as i64).unwrap_or(0)
}

#[tauri::command]
pub async fn read_text_file(path: String, encoding: Option<encoding::Encoding>) -> CmdResult<TextDoc> {
    let meta = std::fs::metadata(&path).map_err(|e| E::io(&path, e))?;
    if meta.is_dir() {
        return Err(E::msg(format!("«{path}» es una carpeta")));
    }
    if meta.len() > BIG_FILE {
        return Err(E::code("too_big", format!("El archivo pesa {} MB. Ábrelo en el visor de registros (solo lectura).", meta.len() / 1024 / 1024)));
    }
    let mut bytes = std::fs::read(&path).map_err(|e| E::io(&path, e))?;
    let gz = is_gz(&path, &bytes);
    if gz {
        bytes = match gunzip(&bytes, BIG_FILE) {
            Ok(b) => b,
            // Grande al descomprimir: se ofrece el visor de registros (no carga todo en memoria).
            Err(e) if e.kind() == std::io::ErrorKind::FileTooLarge => {
                return Err(E::code(
                    "too_big",
                    format!(
                        "«{}» descomprimido ocupa más de {} MB. Se abre en el visor de registros.",
                        std::path::Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
                        BIG_FILE / 1024 / 1024
                    ),
                ))
            }
            Err(e) => return Err(E::msg(format!("No se pudo descomprimir «{path}»: {e}"))),
        };
    }
    let d = match encoding {
        Some(e) => encoding::decode_as(&bytes, e),
        None => encoding::decode(&bytes),
    };
    Ok(TextDoc {
        path,
        text: d.text,
        encoding: d.encoding,
        eol: d.eol,
        binary: d.binary,
        size: meta.len(),
        // Un .gz se abre como copia de solo lectura.
        readonly: gz || meta.permissions().readonly(),
    })
}

pub fn is_gz(path: &str, bytes: &[u8]) -> bool {
    path.to_lowercase().ends_with(".gz") && bytes.starts_with(&[0x1f, 0x8b])
}

/// Descomprime gzip con un límite de tamaño de salida.
pub fn gunzip(bytes: &[u8], limit: u64) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::new();
    let dec = flate2::read::MultiGzDecoder::new(bytes);
    dec.take(limit + 1).read_to_end(&mut out)?;
    if out.len() as u64 > limit {
        return Err(std::io::Error::new(std::io::ErrorKind::FileTooLarge, format!("descomprimido ocupa más de {} MB", limit / 1024 / 1024)));
    }
    Ok(out)
}

#[tauri::command]
pub async fn write_text_file(path: String, text: String, encoding: Encoding, eol: Eol) -> CmdResult<i64> {
    let bytes = encoding::encode(&text, encoding, eol);
    write_atomic(Path::new(&path), &bytes).map_err(|e| E::io(&path, e))?;
    let m = std::fs::metadata(&path).map_err(|e| E::io(&path, e))?;
    Ok(modified_secs(&m))
}

/// Nombre de un archivo del servidor para guardarlo aquí. En Windows hay
/// nombres válidos en Linux que no se pueden crear («a:b», «con», «x.») o que
/// se saldrían de la carpeta («..\\x»).
pub fn local_name(name: &str) -> String {
    local_name_for(name, cfg!(windows))
}

fn local_name_for(name: &str, windows: bool) -> String {
    if name == "." || name == ".." || name.is_empty() {
        return "_".repeat(name.len().max(1));
    }
    if !windows {
        return name.replace(['/', '\0'], "_");
    }
    let mut s: String = name.chars().map(|c| if c.is_control() || r#"\/:*?"<>|"#.contains(c) { '_' } else { c }).collect();
    if s.ends_with(['.', ' ']) {
        s.pop();
        s.push('_');
    }
    let stem = s.split('.').next().unwrap_or("").trim_end().to_uppercase();
    let port = stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.ends_with(|c: char| c.is_ascii_digit() && c != '0');
    if port || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        s.insert(0, '_');
    }
    s
}

/// Escribe a un temporal en la misma carpeta y lo renombra, para no dejar
/// archivos a medias si algo falla.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // Nombre propio en cada guardado: dos a la vez no se mezclan.
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!(".{name}.{}-{n}.drakode-tmp", std::process::id()));
    // 1.5.3: un archivo de solo lectura no se toca (antes quedaba un temporal
    // de solo lectura huérfano que no se podía borrar).
    let orig = std::fs::metadata(path).ok();
    if orig.as_ref().is_some_and(|m| m.permissions().readonly()) {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "el archivo es de solo lectura"));
    }
    // Un enlace se escribe a través de él; renombrar encima lo sustituiría.
    let link = std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink());
    if link {
        return std::fs::write(path, bytes);
    }
    let mut f = match std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp) {
        Ok(f) => f,
        // Sin sitio: escribir encima dejaría el original a medias.
        Err(e) if e.kind() == std::io::ErrorKind::StorageFull => return Err(e),
        // La carpeta no deja crear archivos, pero quizá sí escribir en este.
        Err(_) => return std::fs::write(path, bytes),
    };
    // Si falla aquí (disco lleno, red caída) el original sigue intacto.
    let wrote = std::io::Write::write_all(&mut f, bytes).and_then(|_| f.sync_all());
    drop(f);
    if let Err(e) = wrote {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    // Conserva los permisos del original si existía.
    if let Some(m) = orig {
        let _ = std::fs::set_permissions(&tmp, m.permissions());
    }
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(_) => {
            // En algunas unidades de red el renombrado falla: escritura directa.
            let _ = std::fs::remove_file(&tmp);
            std::fs::write(path, bytes)
        }
    }
}

/// 1.5.3: quita el atributo de solo lectura de un archivo local.
#[allow(clippy::permissions_set_readonly_false)]
#[tauri::command]
pub async fn clear_readonly(path: String) -> CmdResult<()> {
    let m = std::fs::metadata(&path).map_err(|e| E::io(&path, e))?;
    let mut p = m.permissions();
    p.set_readonly(false);
    std::fs::set_permissions(&path, p).map_err(|e| E::io(&path, e))
}

#[tauri::command]
pub async fn list_dir(path: String) -> CmdResult<Vec<Entry>> {
    let rd = std::fs::read_dir(&path).map_err(|e| E::io(&path, e))?;
    let mut out = Vec::new();
    for ent in rd.flatten() {
        let p = ent.path();
        let name = ent.file_name().to_string_lossy().to_string();
        let meta = match std::fs::metadata(&p) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let link = ent.file_type().is_ok_and(|t| t.is_symlink());
        out.push(Entry {
            hidden: is_hidden(&name, &meta),
            name,
            path: p.to_string_lossy().to_string(),
            dir: meta.is_dir(),
            size: if meta.is_dir() { 0 } else { meta.len() },
            modified: modified_secs(&meta),
            link,
        });
    }
    sort_entries(&mut out);
    Ok(out)
}

pub fn sort_entries(v: &mut [Entry]) {
    v.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
}

#[cfg(windows)]
fn is_hidden(name: &str, meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    const SYSTEM: u32 = 0x4;
    let a = meta.file_attributes();
    (a & HIDDEN != 0 && a & SYSTEM != 0) || name.eq_ignore_ascii_case("desktop.ini")
}

#[cfg(not(windows))]
fn is_hidden(_name: &str, _meta: &std::fs::Metadata) -> bool {
    false
}

#[tauri::command]
pub async fn stat_path(path: String) -> CmdResult<Stat> {
    Ok(match std::fs::metadata(&path) {
        Ok(m) => Stat { exists: true, dir: m.is_dir(), size: m.len(), modified: modified_secs(&m) },
        Err(_) => Stat { exists: false, dir: false, size: 0, modified: 0 },
    })
}

#[tauri::command]
pub async fn create_file(path: String) -> CmdResult<()> {
    if Path::new(&path).exists() {
        return Err(E::msg(format!("Ya existe «{path}»")));
    }
    std::fs::write(&path, b"").map_err(|e| E::io(&path, e))
}

#[tauri::command]
pub async fn create_dir(path: String) -> CmdResult<()> {
    std::fs::create_dir_all(&path).map_err(|e| E::io(&path, e))
}

#[tauri::command]
pub async fn rename_path(from: String, to: String) -> CmdResult<()> {
    // Cambiar solo mayúsculas/minúsculas: en Windows el destino «existe» porque es el mismo.
    let same = cfg!(windows) && from.to_lowercase() == to.to_lowercase();
    if !same && Path::new(&to).exists() {
        return Err(E::msg(format!("Ya existe «{to}»")));
    }
    std::fs::rename(&from, &to).map_err(|e| E::io(&from, e))
}

/// Envía a la Papelera de reciclaje (no borra definitivamente).
#[tauri::command]
pub async fn delete_path(path: String) -> CmdResult<()> {
    trash::delete(&path).map_err(|e| E::msg(format!("No se pudo enviar a la papelera «{path}»: {e}")))
}

#[tauri::command]
pub async fn home_dir() -> CmdResult<String> {
    Ok(dirs::home_dir().map(|p| p.to_string_lossy().to_string()).unwrap_or_default())
}

#[tauri::command]
pub async fn documents_dir() -> CmdResult<String> {
    Ok(dirs::document_dir().or_else(dirs::home_dir).map(|p| p.to_string_lossy().to_string()).unwrap_or_default())
}

pub const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", "__pycache__", ".venv", "venv", ".idea", ".vs", "dist", "build"];

/// Lista archivos de una carpeta (recursivo, con límite) para Abrir rápido.
#[tauri::command]
pub async fn walk_files(root: String, limit: Option<usize>) -> CmdResult<Vec<String>> {
    let limit = limit.unwrap_or(20000);
    let mut out = Vec::new();
    let mut stack = vec![PathBuf::from(&root)];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for ent in rd.flatten() {
            let Ok(ft) = ent.file_type() else { continue };
            let name = ent.file_name();
            let name = name.to_string_lossy();
            if ft.is_dir() {
                if !SKIP_DIRS.contains(&name.as_ref()) {
                    stack.push(ent.path());
                }
            } else {
                out.push(ent.path().to_string_lossy().to_string());
                if out.len() >= limit {
                    return Ok(out);
                }
            }
        }
    }
    Ok(out)
}

/// Lee bytes y los decodifica (para comparar archivos, sin límite de tamaño razonable).
#[tauri::command]
pub async fn read_for_compare(path: String) -> CmdResult<String> {
    let meta = std::fs::metadata(&path).map_err(|e| E::io(&path, e))?;
    if meta.len() > BIG_FILE {
        return Err(E::msg("El archivo es demasiado grande para compararlo"));
    }
    let bytes = std::fs::read(&path).map_err(|e| E::io(&path, e))?;
    Ok(encoding::decode(&bytes).text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn write_and_read_keep_encoding() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.ps1").to_string_lossy().to_string();
        write_text_file(p.clone(), "a\nb".into(), Encoding::Utf16Le, Eol::Crlf).await.unwrap();
        let d = read_text_file(p.clone(), None).await.unwrap();
        assert_eq!(d.encoding, Encoding::Utf16Le);
        assert_eq!(d.eol, Eol::Crlf);
        assert_eq!(d.text, "a\nb");
        let list = list_dir(dir.path().to_string_lossy().to_string()).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "a.ps1");
    }

    #[tokio::test]
    async fn big_gz_goes_to_log_viewer() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("syslog.2.gz");
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let line = b"Nov 24 10:00:01 mx kernel: linea de prueba bastante larga para que ocupe\n";
        for _ in 0..(BIG_FILE as usize / line.len() + 10) {
            enc.write_all(line).unwrap();
        }
        std::fs::write(&p, enc.finish().unwrap()).unwrap();
        let e = read_text_file(p.to_string_lossy().to_string(), None).await.err().unwrap();
        assert_eq!(e.code, "too_big");
    }

    #[test]
    fn names_from_the_server() {
        let w = |n: &str| local_name_for(n, true);
        assert_eq!(w(".bashrc"), ".bashrc");
        assert_eq!(w("log 10:20.txt"), "log 10_20.txt");
        assert_eq!(w("..\\..\\x.exe"), ".._.._x.exe");
        assert_eq!(w(".."), "__");
        assert_eq!(w("fin."), "fin_");
        assert_eq!(w("con.txt"), "_con.txt");
        assert_eq!(w("com1"), "_com1");
        assert_eq!(w("comodo"), "comodo");
        assert_eq!(w("console.log"), "console.log");
        assert_eq!(local_name_for("a:b", false), "a:b");
    }

    #[tokio::test]
    async fn save_leaves_no_leftovers() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.txt");
        for i in 0..5 {
            write_atomic(&p, format!("v{i}").as_bytes()).unwrap();
        }
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "v4");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn save_keeps_links() {
        let dir = tempfile::tempdir().unwrap();
        let (p, l) = (dir.path().join("real.txt"), dir.path().join("enlace.txt"));
        std::fs::write(&p, "a").unwrap();
        std::os::unix::fs::symlink(&p, &l).unwrap();
        write_atomic(&l, b"b").unwrap();
        assert!(std::fs::symlink_metadata(&l).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "b");
    }

    #[tokio::test]
    async fn walk_skips_git() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        std::fs::write(dir.path().join(".git/x"), "").unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/m.py"), "").unwrap();
        let v = walk_files(dir.path().to_string_lossy().to_string(), None).await.unwrap();
        assert_eq!(v.len(), 1);
        assert!(v[0].ends_with("m.py"));
    }
}
