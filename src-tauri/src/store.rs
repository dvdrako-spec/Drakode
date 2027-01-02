//! Dónde guarda Drakode sus datos.
//!
//! Instalado (normal):
//! - Ajustes, conexiones, perfiles, historial y respaldos: %APPDATA%\Drakode
//! - Caché (logs descargados, .gz descomprimidos, diagnóstico):
//!   %LOCALAPPDATA%\es.dany.drakode\cache. Se limpia sola (archivos de más de 3 días).
//!
//! Hasta la 1.3.0 la app se llamaba «Nodo» y guardaba todo en %APPDATA%\Nodo,
//! Documentos\Nodo y Documentos\nodo-fragmentos. La primera vez que arranca
//! Drakode copia esas carpetas a las nuevas (sin borrar las antiguas), así que
//! no se pierden conexiones, ajustes, perfiles, historial, fragmentos ni registros.
//!
//! En la 1.1 la caché y los respaldos iban a %LOCALAPPDATA%\Nodo, que era
//! también la carpeta donde se instalaba nodo.exe. Al arrancar se mueven los
//! respaldos y se borra la caché antigua de ahí (solo esos archivos).
//!
//! Portable: si junto a drakode.exe hay un archivo «portable» o «portable.txt»,
//! todo (incluido WebView2) se guarda en la carpeta «datos» de al lado.

use crate::error::{CmdResult, E};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};
use tauri::Emitter;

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

/// Nombre de la app hasta la 1.3.0.
const OLD_NAME: &str = "Nodo";

/// true si en este arranque se han copiado los datos de Nodo.
static MIGRATED: AtomicBool = AtomicBool::new(false);

/// ¿La carpeta existe y tiene algo dentro?
fn has_content(p: &Path) -> bool {
    std::fs::read_dir(p).map(|mut rd| rd.next().is_some()).unwrap_or(false)
}

/// Copia `old` a `new` si `new` todavía no tiene nada. Copia primero a una
/// carpeta temporal y la renombra al final: si se corta a medias, la próxima
/// vez se vuelve a intentar desde cero. Las carpetas antiguas no se tocan.
/// Devuelve false si había algo que copiar y no se pudo.
fn migrate_dir(old: &Path, new: &Path) -> bool {
    if has_content(new) || !old.is_dir() || !has_content(old) {
        return true;
    }
    let tmp = new.with_file_name(format!("{}.migrando", new.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()));
    let _ = std::fs::remove_dir_all(&tmp);
    let ok = copy_tree(old, &tmp).is_ok() && {
        // Si `new` existe pero vacía (p. ej. creada por otro arranque), se quita antes.
        let _ = std::fs::remove_dir(new);
        std::fs::rename(&tmp, new).is_ok()
    };
    if ok {
        MIGRATED.store(true, Ordering::Relaxed);
    } else {
        let _ = std::fs::remove_dir_all(&tmp);
    }
    ok
}

/// Copia las carpetas de Documentos de Nodo a las de Drakode. Se llama al
/// arrancar, antes de crear la ventana.
pub fn migrate_documents() {
    if is_portable() {
        return;
    }
    let Some(docs) = dirs::document_dir() else { return };
    migrate_dir(&docs.join(OLD_NAME), &docs.join("Drakode"));
    migrate_dir(&docs.join("nodo-fragmentos"), &docs.join("drakode-fragmentos"));
}

/// ¿Se han traído en este arranque los datos de Nodo?
pub fn migrated() -> bool {
    MIGRATED.load(Ordering::Relaxed)
}

pub fn app_dir() -> PathBuf {
    static D: OnceLock<PathBuf> = OnceLock::new();
    let d = D
        .get_or_init(|| match portable_root() {
            Some(p) => p,
            None => {
                let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
                let new = base.join("Drakode");
                let old = base.join(OLD_NAME);
                // Si no se pudo copiar, se sigue usando la carpeta de Nodo antes que empezar vacío.
                if migrate_dir(&old, &new) {
                    new
                } else {
                    old
                }
            }
        })
        .clone();
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn cache_dir() -> PathBuf {
    let d = match portable_root() {
        Some(p) => p.join("cache"),
        None => dirs::cache_dir().unwrap_or_else(std::env::temp_dir).join("es.dany.drakode").join("cache"),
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
    std::fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| SystemTime::now().duration_since(t).ok()).map(|d| d > age).unwrap_or(false)
}

fn is_cache_file(name: &str) -> bool {
    let n = name.to_lowercase();
    (n.starts_with("gz-") || n.starts_with("utf8-") || n.starts_with("remoto-") || n.starts_with("fusion-")) && n.ends_with(".log") || n == "diagnostico.log"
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
    // Archivos temporales del analizador de código (LSP) de otros días.
    if let Ok(rd) = std::fs::read_dir(cache_dir().join("lsp")) {
        for e in rd.flatten() {
            let p = e.path();
            if older_than(&p, Duration::from_secs(3 * 86400)) {
                let _ = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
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
    // Restos de la 1.1 en %LOCALAPPDATA%\Nodo (carpeta del programa de entonces).
    let Some(old) = dirs::cache_dir().map(|d| d.join(OLD_NAME)) else { return };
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

const ALLOWED: &[&str] = &[
    "settings",
    "recents",
    "filters",
    "session",
    "bookmarks",
    "closed",
    "borrador-emergencia",
    "ventana",
    "papelera",
    "sincronizar",
    "historial-comandos",
    "bw-access",
    "bw-access-equipo",
    "colores",
    "ultima-vez",
    "guia-pruebas",
    "notas-cliente",
];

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

/// Candado para leer-cambiar-escribir los .json propios: dos conexiones a la
/// vez no se pisan lo que guardan. No se mantiene durante un `await`.
pub fn files_lock() -> std::sync::MutexGuard<'static, ()> {
    static L: std::sync::Mutex<()> = std::sync::Mutex::new(());
    crate::error::lock(&L)
}

/// Como `read_json`, pero distingue «no existe» (None) de «no se puede leer»
/// (error): quien va a volver a escribir el archivo no debe tomarlo por vacío.
pub fn read_json_strict<T: serde::de::DeserializeOwned>(p: &Path) -> CmdResult<Option<T>> {
    match std::fs::read_to_string(p) {
        Ok(s) => serde_json::from_str(&s).map(Some).map_err(|e| E::code("json", format!("«{}» está dañado: {e}", p.to_string_lossy()))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        // Ni siquiera es texto.
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => Err(E::code("json", format!("«{}» está dañado: {e}", p.to_string_lossy()))),
        Err(e) => Err(E::io(&p.to_string_lossy(), e)),
    }
}

/// Cambia un .json propio (huellas conocidas, certificados…) con el candado
/// puesto. Si está dañado se aparta una copia y se empieza de nuevo.
pub fn update_json<T: serde::de::DeserializeOwned + serde::Serialize + Default>(file: &str, f: impl FnOnce(&mut T)) -> CmdResult<()> {
    let _g = files_lock();
    let p = app_dir().join(file);
    let mut v: T = match read_json_strict(&p) {
        Ok(v) => v.unwrap_or_default(),
        Err(e) if e.code == "json" => {
            keep_damaged(&p);
            T::default()
        }
        Err(e) => return Err(e),
    };
    f(&mut v);
    write_json(file, &v)
}

/// Aparta una copia de un .json que no se puede leer («X.json.danado»).
fn keep_damaged(p: &Path) {
    let mut n = p.as_os_str().to_os_string();
    n.push(".danado");
    let _ = std::fs::copy(p, PathBuf::from(n));
}

pub fn write_json<T: serde::Serialize>(file: &str, v: &T) -> CmdResult<()> {
    let p = app_dir().join(file);
    let s = serde_json::to_string_pretty(v)?;
    crate::fsops::write_atomic(&p, s.as_bytes()).map_err(|e| E::io(&p.to_string_lossy(), e))
}

#[tauri::command]
pub async fn load_store(name: String) -> CmdResult<serde_json::Value> {
    let p = store_path(&name)?;
    let _g = files_lock();
    match read_json_strict(&p) {
        Ok(v) => Ok(v.unwrap_or_default()),
        Err(e) => {
            // Se empieza de nuevo, pero lo dañado queda apartado por si se puede salvar.
            if e.code == "json" {
                keep_damaged(&p);
            }
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn save_store(window: tauri::Window, name: String, value: serde_json::Value) -> CmdResult<()> {
    let p = store_path(&name)?;
    let s = serde_json::to_string_pretty(&value)?;
    let _g = files_lock();
    crate::fsops::write_atomic(&p, s.as_bytes()).map_err(|e| E::io(&p.to_string_lossy(), e))?;
    if name.starts_with("bw-access") {
        let _ = window.emit("access-changed", window.label());
    }
    Ok(())
}

type Json = serde_json::Map<String, serde_json::Value>;

/// Lo que se ha guardado en los ajustes, para las demás ventanas. `rev` crece
/// con cada escritura: dice qué cambio es el último.
#[derive(serde::Serialize, Clone)]
struct SettingsChange<'a> {
    from: &'a str,
    rev: u64,
    patch: &'a Json,
}

#[derive(serde::Serialize)]
pub struct SettingsSaved {
    rev: u64,
    /// Los ajustes como han quedado en el disco.
    value: Json,
}

/// Lee, mezcla y escribe. `base`: con qué empezar si el archivo no existe o
/// está dañado (en ese caso se aparta una copia). Si no se puede leer, falla
/// sin tocarlo. Quien llama tiene puesto `files_lock`.
fn merge_json(p: &Path, patch: &Json, base: Json) -> CmdResult<Json> {
    let mut v = match read_json_strict::<Json>(p) {
        Ok(v) => v.unwrap_or(base),
        Err(e) if e.code == "json" => {
            keep_damaged(p);
            base
        }
        Err(e) => return Err(e),
    };
    v.extend(patch.iter().map(|(k, x)| (k.clone(), x.clone())));
    let s = serde_json::to_string_pretty(&v)?;
    crate::fsops::write_atomic(p, s.as_bytes()).map_err(|e| E::io(&p.to_string_lossy(), e))?;
    Ok(v)
}

/// 2.3.1: guarda solo los ajustes que han cambiado, encima de lo que haya en
/// el disco y con el candado puesto: dos ventanas a la vez no se pisan.
#[tauri::command]
pub async fn save_settings(window: tauri::Window, patch: Json, base: Json) -> CmdResult<SettingsSaved> {
    static REV: AtomicU64 = AtomicU64::new(0);
    let p = store_path("settings")?;
    let _g = files_lock();
    let value = merge_json(&p, &patch, base)?;
    let rev = REV.fetch_add(1, Ordering::Relaxed) + 1;
    let _ = window.emit("settings-changed", SettingsChange { from: window.label(), rev, patch: &patch });
    Ok(SettingsSaved { rev, value })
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
    /// En este arranque se han copiado los datos de Nodo.
    pub migrated: bool,
}

#[tauri::command]
pub async fn app_paths() -> CmdResult<Paths> {
    Ok(Paths {
        data: app_dir().to_string_lossy().to_string(),
        cache: cache_dir().to_string_lossy().to_string(),
        backups: backups_dir().to_string_lossy().to_string(),
        portable: is_portable(),
        migrated: migrated(),
    })
}

/// Crea una copia portable: drakode.exe + «portable.txt» (+ los ajustes y conexiones actuales).
#[tauri::command]
pub async fn portable_create(dir: String, copy_data: bool) -> CmdResult<String> {
    let exe = std::env::current_exe().map_err(|e| E::msg(e.to_string()))?;
    let dst = PathBuf::from(&dir);
    std::fs::create_dir_all(&dst).map_err(|e| E::io(&dir, e))?;
    let name = exe.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| "drakode.exe".into());
    std::fs::copy(&exe, dst.join(&name)).map_err(|e| E::io(&dir, e))?;
    std::fs::write(dst.join("portable.txt"), "Drakode en modo portable: los ajustes se guardan en la carpeta «datos» de al lado.\r\n")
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
    fn migrate_copies_once() {
        let t = tempfile::tempdir().unwrap();
        let old = t.path().join("Nodo");
        let new = t.path().join("Drakode");
        std::fs::create_dir_all(old.join("history")).unwrap();
        std::fs::write(old.join("connections.json"), "[1]").unwrap();
        std::fs::write(old.join("history").join("a.txt"), "x").unwrap();
        assert!(migrate_dir(&old, &new));
        assert_eq!(std::fs::read_to_string(new.join("connections.json")).unwrap(), "[1]");
        assert!(new.join("history").join("a.txt").is_file());
        assert!(old.join("connections.json").is_file(), "lo antiguo no se borra");
        assert!(!t.path().join("Drakode.migrando").exists());
        // Si ya hay datos nuevos, no se pisan.
        std::fs::write(new.join("connections.json"), "[2]").unwrap();
        assert!(migrate_dir(&old, &new));
        assert_eq!(std::fs::read_to_string(new.join("connections.json")).unwrap(), "[2]");
    }

    #[test]
    fn migrate_into_empty_dir() {
        let t = tempfile::tempdir().unwrap();
        let old = t.path().join("Nodo");
        let new = t.path().join("Drakode");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(&new).unwrap();
        std::fs::write(old.join("settings.json"), "{}").unwrap();
        assert!(migrate_dir(&old, &new));
        assert!(new.join("settings.json").is_file());
    }

    /// Todo lo que la interfaz guarda con `loadStore`/`saveStore` tiene que
    /// estar permitido aquí: si no, se perdía sin avisar.
    #[test]
    fn stores_used_by_the_interface_are_allowed() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src");
        let re = regex::Regex::new(r#"(?:loadStore|saveStore)(?:<[^(]*>)?\(\s*"([^"]+)""#).unwrap();
        let mut seen = 0;
        for f in std::fs::read_dir(src).unwrap().flatten().filter(|f| f.path().extension().is_some_and(|x| x == "ts")) {
            let text = std::fs::read_to_string(f.path()).unwrap();
            for c in re.captures_iter(&text) {
                seen += 1;
                assert!(ALLOWED.contains(&&c[1]), "«{}» ({}) no está en ALLOWED", &c[1], f.path().display());
            }
        }
        assert!(seen > 5, "la prueba ya no encuentra los almacenes ({seen})");
        for n in ["historial-comandos", "bw-access"] {
            assert!(ALLOWED.contains(&n));
        }
    }

    #[test]
    fn damaged_json_is_not_empty() {
        let t = tempfile::tempdir().unwrap();
        let p = t.path().join("a.json");
        assert!(read_json_strict::<Vec<u8>>(&p).unwrap().is_none());
        std::fs::write(&p, "[1,2").unwrap();
        assert_eq!(read_json_strict::<Vec<u8>>(&p).unwrap_err().code, "json");
        std::fs::write(&p, "[1,2]").unwrap();
        assert_eq!(read_json_strict::<Vec<u8>>(&p).unwrap(), Some(vec![1, 2]));
    }

    fn obj(v: serde_json::Value) -> Json {
        v.as_object().unwrap().clone()
    }

    /// Dos ventanas guardando a la vez claves distintas: sobreviven todas.
    #[test]
    fn two_windows_do_not_overwrite_each_other() {
        let t = tempfile::tempdir().unwrap();
        let p = t.path().join("settings.json");
        std::thread::scope(|s| {
            for w in ["a", "b"] {
                let p = &p;
                s.spawn(move || {
                    for i in 0..40 {
                        let _g = files_lock();
                        merge_json(p, &obj(serde_json::json!({ format!("{w}{i}"): i })), Json::new()).unwrap();
                    }
                });
            }
        });
        assert_eq!(read_json_strict::<Json>(&p).unwrap().unwrap().len(), 80);
    }

    #[test]
    fn settings_that_cannot_be_read_are_not_replaced() {
        let t = tempfile::tempdir().unwrap();
        let patch = obj(serde_json::json!({"theme": "dark"}));
        let base = obj(serde_json::json!({"theme": "light", "wrap": true}));
        // Una carpeta en su sitio: existe, pero no se puede leer.
        let dir = t.path().join("carpeta.json");
        std::fs::create_dir(&dir).unwrap();
        assert_ne!(merge_json(&dir, &patch, base.clone()).unwrap_err().code, "json");
        assert!(dir.is_dir());
        // Dañado (también si no es texto): se aparta y se sigue con lo que tenía la ventana.
        for (i, bad) in [&b"{\"theme\": "[..], b"\xff\xfe\x00"].into_iter().enumerate() {
            let p = t.path().join(format!("{i}.json"));
            std::fs::write(&p, bad).unwrap();
            let v = merge_json(&p, &patch, base.clone()).unwrap();
            assert_eq!(serde_json::Value::Object(v), serde_json::json!({"theme": "dark", "wrap": true}));
            assert_eq!(std::fs::read(t.path().join(format!("{i}.json.danado"))).unwrap(), bad);
        }
    }

    #[test]
    fn failed_settings_write_keeps_the_old_file() {
        let t = tempfile::tempdir().unwrap();
        let p = t.path().join("settings.json");
        std::fs::write(&p, r#"{"theme":"dark"}"#).unwrap();
        let mut ro = std::fs::metadata(&p).unwrap().permissions();
        let rw = ro.clone();
        ro.set_readonly(true);
        std::fs::set_permissions(&p, ro).unwrap();
        assert!(merge_json(&p, &obj(serde_json::json!({"theme": "light"})), Json::new()).is_err());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), r#"{"theme":"dark"}"#);
        std::fs::set_permissions(&p, rw).unwrap();
    }

    #[test]
    fn cache_names() {
        assert!(is_cache_file("gz-0123.log"));
        assert!(is_cache_file("remoto-ab.log"));
        assert!(is_cache_file("diagnostico.log"));
        assert!(!is_cache_file("drakode.exe"));
        assert!(!is_cache_file("uninstall.exe"));
        assert!(!is_cache_file("gz-x.txt"));
    }
}
