//! Copia de configuración de un equipo: con un clic se bajan sus archivos
//! clave (y, si se quiere, la salida de algunos comandos) a
//! <carpeta>\<cliente>\<equipo>\<fecha_hora>\, con un resumen.txt.
//!
//! Una copia a medias se ve a medias (2.3.1): mientras se hace, y si no acaba
//! bien, su carpeta termina en « INCOMPLETA». manifiesto.json dice el estado de
//! cada archivo, y ninguno lleva su nombre hasta que ha llegado entero.
//!
//! Qué se copia lo decide la lista de cada tipo de equipo (Ajustes ›
//! Conexiones). Las rutas que no existen se apuntan en el resumen y no paran
//! la copia.

use crate::error::{CmdResult, E};
use crate::safesave::is_missing;
use crate::sftp::{self, Live, Sftp};
use crate::term::safe;
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_BYTES: u64 = 300 * 1024 * 1024;
const MAX_FILES: u32 = 5000;
const UNFINISHED: &str = " INCOMPLETA";
const MANIFEST: &str = "manifiesto.json";
const SUMMARY: &str = "resumen.txt";

#[derive(Debug, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BackupReq {
    pub conn_id: String,
    /// Carpeta base (Documentos\Drakode\copias si va vacía).
    pub base_dir: String,
    /// Cliente (la carpeta del árbol de conexiones) y nombre del equipo.
    pub client: String,
    pub host: String,
    /// Archivos o carpetas del servidor.
    pub paths: Vec<String>,
    /// Comandos cuya salida se guarda (cada uno en su .txt).
    pub commands: Vec<String>,
}

#[derive(Debug, Serialize, Default, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BackupReport {
    pub dir: String,
    /// Todo lo que existe se ha copiado entero.
    pub complete: bool,
    pub files: u32,
    pub bytes: u64,
    pub commands: u32,
    pub missing: Vec<String>,
    pub errors: Vec<String>,
}

/// Carpeta de esta copia: <base>\<cliente>\<equipo>\<AAAA-MM-DD_HHMM>.
pub fn backup_dir(base: &Path, client: &str, host: &str, stamp: &str) -> PathBuf {
    let client = if client.trim().is_empty() { "Sin cliente".to_string() } else { client.replace('/', " - ") };
    base.join(safe(&client)).join(safe(host)).join(stamp)
}

/// Dónde va un archivo del servidor dentro de la copia (se respeta su ruta).
pub fn local_for(dir: &Path, remote: &str) -> PathBuf {
    remote.split('/').filter(|p| !p.is_empty() && *p != "." && *p != "..").fold(dir.to_path_buf(), |p, part| p.join(crate::fsops::local_name(part)))
}

fn cmd_file(i: usize, cmd: &str) -> String {
    let short: String = cmd.chars().take(40).collect();
    format!("{:02}_{}.txt", i + 1, safe(&short.replace(' ', "_")))
}

/// Lo que ha pasado con cada archivo o comando (se guarda en manifiesto.json).
#[derive(Debug, Serialize, Default, Clone)]
pub struct Item {
    origen: String,
    /// Ruta dentro de la copia.
    #[serde(skip_serializing_if = "String::is_empty")]
    copia: String,
    /// completo | omitido | fallido | no existe
    estado: &'static str,
    bytes: u64,
    #[serde(skip_serializing_if = "String::is_empty")]
    sha256: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    motivo: String,
}

#[derive(Debug, Serialize, Default)]
struct Counts {
    completos: usize,
    omitidos: usize,
    fallidos: usize,
    no_existen: usize,
    bytes: u64,
}

#[derive(Debug, Serialize, Default)]
struct Manifest {
    /// «en curso» hasta el final: si Drakode se cierra a mitad, se queda así.
    estado: &'static str,
    equipo: String,
    inicio: String,
    fin: String,
    recuento: Counts,
    archivos: Vec<Item>,
    comandos: Vec<Item>,
}

impl Manifest {
    fn save(&mut self, dir: &Path) -> CmdResult<()> {
        let all = || self.archivos.iter().chain(&self.comandos);
        let n = |e: &str| all().filter(|i| i.estado == e).count();
        self.recuento = Counts {
            completos: n("completo"),
            omitidos: n("omitido"),
            fallidos: n("fallido"),
            no_existen: n("no existe"),
            bytes: self.archivos.iter().map(|i| i.bytes).sum(),
        };
        let s = serde_json::to_string_pretty(self)?;
        crate::fsops::write_atomic(&dir.join(MANIFEST), s.as_bytes()).map_err(|e| E::io(MANIFEST, e))
    }
}

struct Limits {
    bytes: u64,
    files: u32,
}

enum Fail {
    Missing,
    Limit,
    /// Seguir no tiene sentido (disco lleno).
    Stop(String),
    Other(String),
}

fn disk(e: std::io::Error, p: &Path) -> Fail {
    match e.kind() {
        std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded => Fail::Stop("no queda sitio en este equipo".into()),
        _ => Fail::Other(E::io(&p.to_string_lossy(), e).message),
    }
}

/// Baja un archivo a un nombre provisional y solo le pone el suyo cuando ha
/// llegado entero. `spent` suma todo lo que se lee, también lo que no sirvió.
async fn fetch(s: &SftpSession, remote: &str, local: &Path, size: u64, spent: &mut u64, max: u64) -> Result<(u64, String), Fail> {
    let part = crate::transfers::part_path(local);
    let r = fetch_part(s, remote, &part, size, spent, max).await;
    let r = r.and_then(|ok| std::fs::rename(&part, local).map(|_| ok).map_err(|e| disk(e, local)));
    if r.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    r
}

async fn fetch_part(s: &SftpSession, remote: &str, part: &Path, size: u64, spent: &mut u64, max: u64) -> Result<(u64, String), Fail> {
    let far = |e: String| Fail::Other(format!("«{remote}»: {e}"));
    if let Some(p) = part.parent() {
        std::fs::create_dir_all(p).map_err(|e| disk(e, p))?;
    }
    let mut fin = s.open(remote).await.map_err(|e| if is_missing(&e) { Fail::Missing } else { far(e.to_string()) })?;
    let mut fout = tokio::fs::File::create(part).await.map_err(|e| disk(e, part))?;
    let mut buf = vec![0u8; 128 * 1024];
    let (mut got, mut hash) = (0u64, Sha256::new());
    loop {
        let n = fin.read(&mut buf).await.map_err(|e| far(e.to_string()))?;
        if n == 0 {
            break;
        }
        *spent += n as u64;
        if *spent > max {
            return Err(Fail::Limit);
        }
        fout.write_all(&buf[..n]).await.map_err(|e| disk(e, part))?;
        hash.update(&buf[..n]);
        got += n as u64;
    }
    fout.flush().await.map_err(|e| disk(e, part))?;
    fout.sync_all().await.map_err(|e| disk(e, part))?;
    sftp::check_whole(s, remote, got, size).await.map_err(|e| Fail::Other(e.message))?;
    Ok((got, hex::encode(hash.finalize())))
}

/// Copia las rutas pedidas y apunta en el manifiesto qué ha pasado con cada
/// una. Devuelve por qué se paró antes de tiempo, si se paró.
async fn copy_files(s: &SftpSession, closed: impl Fn() -> bool, paths: &[&str], dir: &Path, max: &Limits, man: &mut Manifest) -> Option<String> {
    let mut stop: Option<String> = None;
    let (mut spent, mut count, mut saved) = (0u64, 0u32, Instant::now());
    let mut seen: HashSet<String> = HashSet::new();
    // Dos nombres del servidor que aquí serían el mismo («a:b» y «a_b», «X» y «x»).
    let mut used: HashSet<String> = [MANIFEST, SUMMARY].iter().map(|n| dir.join(n).to_string_lossy().to_lowercase()).collect();
    let item = |origen: &str, estado: &'static str, motivo: String| Item { origen: origen.into(), estado, motivo, ..Default::default() };
    for path in paths {
        if let Some(why) = &stop {
            man.archivos.push(item(path, "omitido", why.clone()));
            continue;
        }
        let meta = match s.metadata(*path).await {
            Ok(m) => m,
            Err(e) if is_missing(&e) => {
                man.archivos.push(item(path, "no existe", String::new()));
                continue;
            }
            Err(e) => {
                man.archivos.push(item(path, "fallido", e.to_string()));
                if closed() {
                    stop = Some("se cortó la conexión".into());
                }
                continue;
            }
        };
        let mut files: Vec<(String, u64)> = Vec::new();
        if meta.is_dir() {
            let mut stack = vec![(path.to_string(), vec![])];
            while let Some((d, chain)) = stack.pop() {
                match sftp::list_in(s, &d).await {
                    Ok(list) => {
                        for e in list {
                            if !e.dir {
                                files.push((e.path, e.size));
                            } else if let Some(c) = sftp::enter_in(s, &e, &chain).await {
                                stack.push((e.path, c));
                            } else {
                                man.archivos.push(item(&e.path, "omitido", "enlace a una carpeta que vuelve atrás o no se puede seguir".into()));
                            }
                        }
                    }
                    Err(e) => man.archivos.push(item(&d, "fallido", e.message)),
                }
            }
        } else {
            files.push((path.to_string(), meta.size.unwrap_or(0)));
        }
        for (f, size) in files {
            if !seen.insert(f.clone()) {
                continue;
            }
            if stop.is_none() && (count >= max.files || spent + size > max.bytes) {
                stop = Some(format!("es el límite de una copia ({} archivos o {} MB)", max.files, max.bytes / 1024 / 1024));
            }
            if let Some(why) = &stop {
                man.archivos.push(item(&f, "omitido", why.clone()));
                continue;
            }
            let base = local_for(dir, &f);
            let mut local = base.clone();
            let mut n = 2;
            while !used.insert(local.to_string_lossy().to_lowercase()) {
                let mut name = base.file_name().unwrap_or_default().to_os_string();
                name.push(format!("~{n}"));
                local = base.with_file_name(name);
                n += 1;
            }
            let it = match fetch(s, &f, &local, size, &mut spent, max.bytes).await {
                Ok((bytes, sha256)) => {
                    count += 1;
                    let copia = local.strip_prefix(dir).unwrap_or(&local).to_string_lossy().to_string();
                    Item { copia, bytes, sha256, ..item(&f, "completo", String::new()) }
                }
                Err(Fail::Missing) => item(&f, "no existe", String::new()),
                Err(Fail::Limit) => {
                    let why = format!("es el límite de una copia ({} MB)", max.bytes / 1024 / 1024);
                    stop = Some(why.clone());
                    item(&f, "omitido", why)
                }
                Err(Fail::Stop(why)) => {
                    stop = Some(why.clone());
                    item(&f, "fallido", why)
                }
                Err(Fail::Other(why)) => {
                    if closed() {
                        stop = Some("se cortó la conexión".into());
                    }
                    item(&f, "fallido", why)
                }
            };
            man.archivos.push(it);
            if saved.elapsed() > Duration::from_secs(2) {
                // Si no se puede escribir, el último guardado sigue diciendo «en curso».
                let _ = man.save(dir);
                saved = Instant::now();
            }
        }
    }
    stop
}

fn now() -> String {
    chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string()
}

/// Hace la copia en `dir`, que ya existe y es solo para ella.
pub async fn run(l: &Live, req: &BackupReq, dir: &Path) -> CmdResult<BackupReport> {
    let mut man = Manifest { estado: "en curso", equipo: req.host.clone(), inicio: now(), ..Default::default() };
    man.save(dir)?;
    let paths: Vec<&str> = req.paths.iter().map(|p| p.trim()).filter(|p| !p.is_empty()).collect();
    let max = Limits { bytes: MAX_BYTES, files: MAX_FILES };
    let mut stop = copy_files(l.sftp()?, || l.handle.is_closed(), &paths, dir, &max, &mut man).await;

    let cmds: Vec<&str> = req.commands.iter().map(|c| c.trim()).filter(|c| !c.is_empty()).collect();
    let cdir = dir.join("comandos");
    for (i, c) in cmds.iter().enumerate() {
        let mut it = Item { origen: c.to_string(), estado: "fallido", ..Default::default() };
        match sftp::exec(l, c, Duration::from_secs(60)).await {
            Ok(out) => {
                let mut text = format!("$ {c}\n{}", out.output);
                it.motivo = out.code.map(|c| format!("código {c}")).unwrap_or_default();
                // Sin código de salida ni corte por tiempo: la conexión se cayó a mitad.
                let lost = out.code.is_none() && l.handle.is_closed();
                if out.timed_out {
                    text.push_str("\n[cortado: tardó más de 60 s]\n");
                    it.motivo = "cortado: tardó más de 60 s".into();
                } else if lost {
                    text.push_str("\n[cortado: se perdió la conexión]\n");
                    it.motivo = "se cortó la conexión".into();
                } else {
                    it.estado = "completo";
                }
                let name = cmd_file(i, c);
                let wrote = std::fs::create_dir_all(&cdir).and_then(|_| crate::fsops::write_atomic(&cdir.join(&name), text.as_bytes()));
                if let Err(e) = wrote {
                    it.estado = "fallido";
                    it.motivo = E::io(&name, e).message;
                } else {
                    it.bytes = text.len() as u64;
                    it.copia = format!("comandos\\{name}");
                }
            }
            Err(e) => it.motivo = e.message,
        }
        man.comandos.push(it);
    }
    if stop.is_none() && l.handle.is_closed() {
        stop = Some("se cortó la conexión".into());
    }
    let whole = stop.is_none() && !man.archivos.iter().chain(&man.comandos).any(|i| i.estado == "fallido");
    man.fin = now();
    let text = summary(l, &man, whole, stop.as_deref());
    crate::fsops::write_atomic(&dir.join(SUMMARY), text.replace('\n', "\r\n").as_bytes()).map_err(|e| E::io(SUMMARY, e))?;
    // Lo último: hasta aquí el manifiesto dice «en curso».
    man.estado = if whole { "completa" } else { "incompleta" };
    man.save(dir)?;
    let pick = |e: &str| man.archivos.iter().filter(|i| i.estado == e).collect::<Vec<_>>();
    let mut errors: Vec<String> =
        man.archivos.iter().chain(&man.comandos).filter(|i| i.estado == "fallido").map(|i| format!("{}: {}", i.origen, i.motivo)).collect();
    if let Some(why) = stop {
        errors.insert(0, format!("Se paró antes de acabar: {why}"));
    }
    Ok(BackupReport {
        dir: dir.to_string_lossy().to_string(),
        complete: whole,
        files: pick("completo").len() as u32,
        bytes: man.recuento.bytes,
        commands: man.comandos.iter().filter(|i| i.estado == "completo").count() as u32,
        missing: pick("no existe").iter().map(|i| i.origen.clone()).collect(),
        errors,
    })
}

fn summary(l: &Live, man: &Manifest, whole: bool, stop: Option<&str>) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "Copia de configuración de {} ({}@{}:{})", man.equipo, l.conn.user, l.conn.host, l.conn.port);
    let _ = writeln!(s, "Fecha: {}", man.inicio);
    let _ = writeln!(s, "Estado: {}", if whole { "COMPLETA" } else { "INCOMPLETA: no sirve como copia de todo, mira abajo qué falta" });
    if let Some(why) = stop {
        let _ = writeln!(s, "Se paró antes de acabar: {why}");
    }
    for (title, items) in [("Archivos", &man.archivos), ("Comandos", &man.comandos)] {
        if items.is_empty() {
            continue;
        }
        let _ = writeln!(s, "\n{title}:");
        for i in items {
            let _ = match i.estado {
                "completo" if title == "Comandos" => writeln!(s, "  {}  → {} ({})", i.origen, i.copia, i.motivo),
                "completo" => writeln!(s, "  {} ({} bytes)", i.origen, i.bytes),
                "no existe" => writeln!(s, "  (no existe) {}", i.origen),
                e => writeln!(s, "  ({e}) {}: {}", i.origen, i.motivo),
            };
        }
    }
    s
}

/// Crea una carpeta solo para esta copia. Dos a la vez nunca comparten.
fn reserve(base: &Path, client: &str, host: &str, stamp: &str) -> CmdResult<PathBuf> {
    let mut n = 1;
    loop {
        let name = if n == 1 { stamp.to_string() } else { format!("{stamp}_{n}") };
        n += 1;
        let done = backup_dir(base, client, host, &name);
        let dir = backup_dir(base, client, host, &format!("{name}{UNFINISHED}"));
        if done.exists() {
            continue;
        }
        if let Some(p) = dir.parent() {
            std::fs::create_dir_all(p).map_err(|e| E::io(&p.to_string_lossy(), e))?;
        }
        // `create_dir` falla si ya existe: es lo que la hace exclusiva.
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(E::io(&dir.to_string_lossy(), e)),
        }
    }
}

/// Le quita el « INCOMPLETA» a una copia que ha acabado bien.
async fn publish(dir: PathBuf) -> PathBuf {
    let name = dir.file_name().unwrap_or_default().to_string_lossy().to_string();
    let Some(name) = name.strip_suffix(UNFINISHED) else { return dir };
    let mut to = dir.with_file_name(name);
    let mut n = 2;
    while to.exists() {
        to = dir.with_file_name(format!("{name}_{n}"));
        n += 1;
    }
    // El antivirus puede tener algo abierto un momento.
    for _ in 0..10 {
        if std::fs::rename(&dir, &to).is_ok() {
            return to;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    dir
}

/// La carpeta de las copias (Documentos\Drakode\copias si no se ha elegido otra).
pub fn base_or_default(dir: &str) -> PathBuf {
    match dir.trim() {
        "" => dirs::document_dir().unwrap_or_else(std::env::temp_dir).join("Drakode").join("copias"),
        d => PathBuf::from(d),
    }
}

/// Baja un solo archivo a una carpeta nueva «<fecha> <what>» del equipo.
/// Devuelve la carpeta y los bytes. Si falla, no deja nada.
#[allow(clippy::too_many_arguments)]
pub async fn fetch_one(l: &Live, remote: &str, size: u64, max: u64, base: &Path, client: &str, host: &str, what: &str) -> CmdResult<(PathBuf, u64)> {
    let stamp = format!("{} {what}", chrono::Local::now().format("%Y-%m-%d_%H%M"));
    let dir = reserve(base, client, host, &stamp)?;
    let name = crate::fsops::local_name(remote.rsplit('/').next().unwrap_or(remote));
    match fetch(l.sftp()?, remote, &dir.join(name), size, &mut 0, max).await {
        Ok((bytes, _)) => Ok((publish(dir).await, bytes)),
        Err(f) => {
            let _ = std::fs::remove_dir_all(&dir);
            Err(E::msg(match f {
                Fail::Missing => format!("«{remote}» ya no está en el servidor"),
                Fail::Limit => format!("«{remote}» pasa de {} MB", max / 1024 / 1024),
                Fail::Stop(why) | Fail::Other(why) => why,
            }))
        }
    }
}

#[tauri::command]
pub async fn config_backup(state: tauri::State<'_, Sftp>, req: BackupReq) -> CmdResult<BackupReport> {
    let l = state.get(&req.conn_id).await?;
    if req.paths.iter().all(|p| p.trim().is_empty()) && req.commands.iter().all(|c| c.trim().is_empty()) {
        return Err(E::msg("No hay nada que copiar: añade rutas o comandos para este tipo de equipo en Ajustes › Conexiones"));
    }
    let base = base_or_default(&req.base_dir);
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H%M").to_string();
    let dir = reserve(&base, &req.client, &req.host, &stamp)?;
    let mut rep = run(&l, &req, &dir).await.map_err(|e| E::code(&e.code, format!("{} Lo copiado hasta ahí está en «{}»", e.message, dir.display())))?;
    if rep.complete {
        rep.dir = publish(dir).await.to_string_lossy().to_string();
    }
    Ok(rep)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths() {
        let d = backup_dir(Path::new("C:/copias"), "CLIENTE EJEMPLO/MX-ONE", "mx1: 10.0.0.1", "2026-11-30_1015");
        let s = d.to_string_lossy().replace('\\', "/");
        assert_eq!(s, "C:/copias/CLIENTE EJEMPLO - MX-ONE/mx1_ 10.0.0.1/2026-11-30_1015");
        let f = local_for(Path::new("/x"), "/etc/opt/../hosts");
        assert_eq!(f, Path::new("/x").join("etc").join("opt").join("hosts"));
        assert_eq!(cmd_file(0, "status -system"), "01_status_-system.txt");
        assert_eq!(cmd_file(11, "cat /etc/hosts | grep a"), "12_cat__etc_hosts___grep_a.txt");
    }

    use crate::safesave::fake::{connect, disk, Fault};

    async fn copy(files: &[(&str, &str)], fault: Fault, paths: &[&str], bytes: u64) -> (tempfile::TempDir, Manifest, Option<String>) {
        let t = tempfile::tempdir().unwrap();
        let d = disk(files, fault);
        let mut man = Manifest { estado: "en curso", ..Default::default() };
        let stop = copy_files(&connect(&d).await, || false, paths, t.path(), &Limits { bytes, files: 100 }, &mut man).await;
        man.save(t.path()).unwrap();
        (t, man, stop)
    }

    fn states(m: &Manifest) -> Vec<&str> {
        m.archivos.iter().map(|i| i.estado).collect()
    }

    fn left(t: &tempfile::TempDir) -> usize {
        std::fs::read_dir(t.path()).unwrap().count()
    }

    #[tokio::test]
    async fn half_downloads_never_get_the_real_name() {
        // La lectura se corta a mitad.
        let (t, m, _) = copy(&[("/a", "contenido entero")], Fault::ShortRead, &["/a"], 1000).await;
        assert_eq!((states(&m), left(&t)), (vec!["fallido"], 1), "solo el manifiesto");
        // Sin permiso o sin respuesta no es «no existe».
        let (_, m, _) = copy(&[("/a", "x")], Fault::StatDenied, &["/a"], 1000).await;
        assert_eq!(states(&m), vec!["fallido"]);
        let (_, m, _) = copy(&[("/a", "x")], Fault::None, &["/no", "/a", "/a"], 1000).await;
        assert_eq!(states(&m), vec!["no existe", "completo"]);
        assert_eq!((m.recuento.completos, m.recuento.no_existen, m.recuento.bytes), (1, 1, 1));
    }

    #[tokio::test]
    async fn the_limit_counts_what_really_arrives() {
        // El servidor dice que cada uno ocupa 1 byte.
        let files = [("/a", "0123456789"), ("/b", "0123456789"), ("/c", "0")];
        let (t, m, stop) = copy(&files, Fault::SizeLies, &["/a", "/b", "/c"], 15).await;
        assert_eq!(states(&m), vec!["completo", "omitido", "omitido"]);
        assert!(stop.is_some());
        assert_eq!(left(&t), 2);
        // Y lo que falla también gasta.
        let files = [("/a", "0123456789"), ("/b", "0123456789")];
        let (_, m, stop) = copy(&files, Fault::ShortRead, &["/a", "/b"], 14).await;
        assert_eq!((states(&m), stop.is_some()), (vec!["fallido", "omitido"], true));
    }

    #[tokio::test]
    async fn manifest_starts_unfinished_and_names_do_not_clash() {
        let (t, m, _) = copy(&[("/X", "uno"), ("/x", "dos"), ("/manifiesto.json", "tres")], Fault::None, &["/X", "/x", "/manifiesto.json"], 1000).await;
        assert_eq!(states(&m), vec!["completo"; 3]);
        let read = |n: &str| std::fs::read_to_string(t.path().join(n)).unwrap();
        assert_eq!((read("X").as_str(), read("x~2").as_str(), read("manifiesto.json~2").as_str()), ("uno", "dos", "tres"));
        // Así queda si Drakode se cierra antes de terminar.
        assert!(read(MANIFEST).contains("\"en curso\""));
        assert_eq!(m.archivos[0].sha256, hex::encode(Sha256::digest("uno")));
    }

    #[tokio::test]
    async fn folders_are_exclusive_and_say_unfinished() {
        let t = tempfile::tempdir().unwrap();
        let base = t.path().to_path_buf();
        let all: Vec<_> = (0..8)
            .map(|_| {
                let b = base.clone();
                std::thread::spawn(move || reserve(&b, "C", "mx", "2026-12-22_1000").unwrap())
            })
            .collect();
        let dirs: HashSet<PathBuf> = all.into_iter().map(|h| h.join().unwrap()).collect();
        assert_eq!(dirs.len(), 8);
        assert!(dirs.iter().all(|d| d.to_string_lossy().ends_with(UNFINISHED)));
        let first = backup_dir(&base, "C", "mx", &format!("2026-12-22_1000{UNFINISHED}"));
        assert_eq!(publish(first.clone()).await, backup_dir(&base, "C", "mx", "2026-12-22_1000"));
        assert!(!first.exists());
        assert!(!reserve(&base, "C", "mx", "2026-12-22_1000").unwrap().ends_with(format!("2026-12-22_1000{UNFINISHED}")), "ese nombre ya está usado");
    }
}
