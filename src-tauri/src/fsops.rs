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

/// Error al guardar con su explicación (`E::io` la enseña tal cual).
fn refuse(kind: std::io::ErrorKind, why: impl std::fmt::Display) -> std::io::Error {
    std::io::Error::new(kind, format!("no se ha guardado: {why}. El archivo original sigue como estaba"))
}

/// Guarda sin tocar nunca el original a medias: prepara el contenido en un
/// temporal de la misma carpeta y lo cambia por el original de golpe. Si algo
/// de eso no se puede, falla y el original se queda como estaba (2.3.1: antes
/// se escribía encima).
///
/// Enlaces: uno simbólico a un archivo normal se admite y se cambia el archivo
/// al que apunta. Los rotos y lo que no es un archivo normal se rechazan.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic_with(path, |f| std::io::Write::write_all(f, bytes), replace_file)
}

fn write_atomic_with(
    path: &Path,
    fill: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>,
    replace: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    use std::io::ErrorKind;
    let (path, orig) = match std::fs::symlink_metadata(path) {
        // Solo «no existe» es un archivo nuevo; con otro error no se sabe qué hay.
        Err(e) if e.kind() == ErrorKind::NotFound => (path.to_path_buf(), None),
        Err(e) => return Err(refuse(e.kind(), format!("no se puede comprobar el archivo ({e})"))),
        Ok(m) if m.file_type().is_symlink() => {
            let real = std::fs::canonicalize(path).map_err(|e| refuse(e.kind(), format!("es un enlace y no se puede seguir ({e})")))?;
            let m = std::fs::metadata(&real).map_err(|e| refuse(e.kind(), format!("es un enlace y no se puede leer su destino ({e})")))?;
            (real, Some(m))
        }
        Ok(m) => (path.to_path_buf(), Some(m)),
    };
    if let Some(m) = &orig {
        if !m.is_file() {
            return Err(refuse(ErrorKind::InvalidInput, "no es un archivo normal"));
        }
        if m.permissions().readonly() {
            return Err(refuse(ErrorKind::PermissionDenied, "el archivo es de solo lectura"));
        }
    }
    let (tmp, mut f) = create_tmp(&path).map_err(|e| refuse(e.kind(), format!("no se puede preparar una copia temporal en su carpeta ({e})")))?;
    let ready = fill(&mut f).and_then(|_| f.sync_all()).and_then(|_| orig.as_ref().map_or(Ok(()), |m| copy_owner_and_mode(&tmp, m)));
    drop(f);
    if let Err(e) = ready {
        let _ = std::fs::remove_file(&tmp);
        return Err(refuse(e.kind(), e));
    }
    let done = if orig.is_some() { replace(&tmp, &path) } else { std::fs::rename(&tmp, &path) };
    done.map_err(|e| {
        // Si el original no está en su sitio, el temporal es lo único que queda.
        if orig.is_some() && !path.exists() {
            return std::io::Error::new(e.kind(), format!("el guardado se quedó a medias ({e}). Lo que escribiste está entero en «{}»", tmp.display()));
        }
        let _ = std::fs::remove_file(&tmp);
        let busy = cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33 | 1175 | 1224));
        refuse(e.kind(), if busy { format!("otro programa lo tiene abierto o no hay permiso para cambiarlo ({e})") } else { e.to_string() })
    })
}

/// Temporal exclusivo junto al original, con un nombre que no se confunde con él.
fn create_tmp(path: &Path) -> std::io::Result<(PathBuf, std::fs::File)> {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let name: String = path.file_name().map(|n| n.to_string_lossy().chars().take(60).collect()).unwrap_or_default();
    loop {
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tmp = dir.join(format!(".{name}.{}-{n}.drakode-tmp", std::process::id()));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp) {
            Ok(f) => return Ok((tmp, f)),
            // Quedó de un cierre brusco: se prueba con el siguiente nombre.
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
}

/// Dueño y permisos del original. En Windows no hace falta: los conserva
/// `ReplaceFileW` al cambiar un archivo por otro.
#[cfg(unix)]
fn copy_owner_and_mode(tmp: &Path, orig: &std::fs::Metadata) -> std::io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(tmp)?;
    if (m.uid(), m.gid()) != (orig.uid(), orig.gid()) {
        std::os::unix::fs::chown(tmp, Some(orig.uid()), Some(orig.gid()))?;
    }
    std::fs::set_permissions(tmp, orig.permissions())
}

#[cfg(not(unix))]
fn copy_owner_and_mode(_tmp: &Path, _orig: &std::fs::Metadata) -> std::io::Result<()> {
    Ok(())
}

#[cfg(not(windows))]
fn replace_file(tmp: &Path, path: &Path) -> std::io::Result<()> {
    std::fs::rename(tmp, path)
}

/// `ReplaceFileW` conserva permisos (ACL), atributos y fecha de creación del
/// original, que un renombrado perdería.
#[cfg(windows)]
fn replace_file(tmp: &Path, path: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn ReplaceFileW(
            replaced: *const u16,
            replacement: *const u16,
            backup: *const u16,
            flags: u32,
            exclude: *mut std::ffi::c_void,
            reserved: *mut std::ffi::c_void,
        ) -> i32;
    }
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<u16>>();
    // Con copia del original: sin ella, un fallo a mitad podría dejarnos sin él.
    let bak = tmp.with_extension("drakode-antes");
    let (wp, wt, wb) = (wide(path), wide(tmp), wide(&bak));
    let mut tries = 0;
    loop {
        // SAFETY: tres rutas acabadas en 0 que viven durante la llamada; los dos últimos parámetros son reservados.
        let ok = unsafe { ReplaceFileW(wp.as_ptr(), wt.as_ptr(), wb.as_ptr(), 0, std::ptr::null_mut(), std::ptr::null_mut()) };
        if ok != 0 {
            let _ = std::fs::remove_file(&bak);
            return Ok(());
        }
        let e = std::io::Error::last_os_error();
        // A mitad del cambio: el original está en la copia; se devuelve a su sitio.
        if !path.exists() && bak.exists() {
            let _ = std::fs::rename(&bak, path);
            return Err(e);
        }
        match e.raw_os_error() {
            // El antivirus o el indexador lo sueltan enseguida.
            Some(5 | 32 | 33 | 1175 | 1224) if tries < 5 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(40));
            }
            // La unidad (algunas de red) no conoce ReplaceFile: el renombrado
            // también cambia el archivo de golpe.
            Some(1 | 50 | 120) => return std::fs::rename(tmp, path),
            _ => return Err(e),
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
        // Los atributos son los del propio enlace: los de compatibilidad de Windows
        // («Configuración local», «Cookies»…) están ocultos aunque su destino no.
        let own = ent.metadata();
        let link = ent.file_type().is_ok_and(|t| t.is_symlink());
        out.push(Entry {
            hidden: is_hidden(&name, own.as_ref().unwrap_or(&meta)),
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
    // `create_new` no toca el que hubiera, ni aunque aparezca justo ahora.
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(E::msg(format!("Ya existe «{path}»"))),
        Err(e) => Err(E::io(&path, e)),
    }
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

    /// 2.3.1: pase lo que pase al guardar, el original sigue entero y no
    /// queda ningún temporal.
    #[test]
    fn failed_saves_leave_the_original() {
        use std::io::{Error, ErrorKind, Write};
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.conf");
        std::fs::write(&p, "original").unwrap();
        let intact = |what: &str| {
            assert_eq!(std::fs::read_to_string(&p).unwrap(), "original", "{what}");
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "{what}");
        };
        let full = |f: &mut std::fs::File| {
            f.write_all(b"nue")?;
            Err(Error::from(ErrorKind::StorageFull))
        };
        let e = write_atomic_with(&p, full, replace_file).unwrap_err();
        assert_eq!(e.kind(), ErrorKind::StorageFull);
        intact("disco lleno");
        let e = write_atomic_with(&p, |f| f.write_all(b"nuevo"), |_, _| Err(Error::from(ErrorKind::Unsupported))).unwrap_err();
        assert!(e.to_string().contains("sigue como estaba"), "{e}");
        intact("falla el reemplazo");

        let mut ro = std::fs::metadata(&p).unwrap().permissions();
        let rw = ro.clone();
        ro.set_readonly(true);
        std::fs::set_permissions(&p, ro).unwrap();
        assert!(E::io("a", write_atomic(&p, b"nuevo").unwrap_err()).message.contains("solo lectura"));
        intact("solo lectura");
        std::fs::set_permissions(&p, rw).unwrap();
        // Una carpeta con ese nombre no es un archivo.
        assert!(write_atomic(dir.path(), b"x").is_err());
        write_atomic(&p, b"nuevo").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "nuevo");
    }

    #[tokio::test]
    async fn create_never_empties_an_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.txt");
        std::fs::write(&p, "algo").unwrap();
        assert!(create_file(p.to_string_lossy().to_string()).await.is_err());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "algo");
    }

    #[cfg(unix)]
    #[test]
    fn save_keeps_mode_and_refuses_what_is_not_safe() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.sh");
        std::fs::write(&p, "a").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o750)).unwrap();
        write_atomic(&p, b"b").unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o750);
        let l = dir.path().join("roto");
        std::os::unix::fs::symlink(dir.path().join("no-existe"), &l).unwrap();
        assert!(write_atomic(&l, b"x").is_err());
        assert!(!dir.path().join("no-existe").exists());
        // Carpeta que no deja crear el temporal (root puede con todo: ahí no se prueba).
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let root = std::fs::write(dir.path().join("sonda"), "").is_ok();
        let r = write_atomic(&p, b"c");
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        if !root {
            assert!(r.is_err());
            assert_eq!(std::fs::read_to_string(&p).unwrap(), "b");
        }
    }

    /// Los permisos propios del archivo (ACL) y sus atributos sobreviven al guardar.
    #[cfg(windows)]
    #[test]
    fn save_keeps_windows_acl_and_attributes() {
        use std::os::windows::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.txt");
        std::fs::write(&p, "a").unwrap();
        let run = |cmd: &str, args: &[&str]| {
            let o = std::process::Command::new(cmd).args(args).arg(&p).output().unwrap();
            assert!(o.status.success(), "{o:?}");
            String::from_utf8_lossy(&o.stdout).to_string()
        };
        // Acceso de lectura para Todos (S-1-1-0), solo en este archivo, y oculto.
        let o = std::process::Command::new("icacls").arg(&p).args(["/grant", "*S-1-1-0:(R)"]).output().unwrap();
        assert!(o.status.success(), "{o:?}");
        run("attrib", &["+h"]);
        let before = run("icacls", &[]);
        write_atomic(&p, b"b").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "b");
        assert_eq!(run("icacls", &[]), before);
        assert_ne!(std::fs::metadata(&p).unwrap().file_attributes() & 0x2, 0, "sigue oculto");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    /// Otro programa lo tiene abierto sin compartir: no se guarda y no se toca.
    #[cfg(windows)]
    #[test]
    fn save_fails_clean_when_locked() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.txt");
        std::fs::write(&p, "original").unwrap();
        // Deja leer y escribir a otros (así funcionaba el rescate de antes), pero no cambiarlo.
        let held = std::fs::OpenOptions::new().read(true).share_mode(3).open(&p).unwrap();
        assert!(write_atomic(&p, b"nuevo").is_err());
        drop(held);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "original");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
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
