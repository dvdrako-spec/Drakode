//! Guardar un archivo en el servidor sin arriesgar el que hay (2.3.1).
//!
//! `save` escribe un temporal en la misma carpeta, comprueba que llegó entero,
//! le pone el dueño y los permisos del original y lo cambia por él de golpe.
//! Nunca escribe encima del original. Si no se puede así, devuelve:
//! - `unsafe_replace`: el servidor no da esa garantía (carpeta sin permiso,
//!   otro dueño, sin renombrado atómico). La interfaz avisa y deja elegir:
//!   cancelar, guardar aquí o `overwrite`, que antes baja una copia.
//! - `unconfirmed`: se pidió el cambio y no llegó la respuesta. No se afirma ni
//!   que sí ni que no: se mira con `holds` al volver a conectar.
//! - cualquier otro error: el original sigue como estaba.

use crate::error::{lock, CmdResult, E};
use crate::sftp::{join, new_id, parent};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::fs::{File, Metadata};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{OpenFlags, StatusCode};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const INTACT: &str = "El archivo del servidor sigue como estaba.";
/// Al escribir encima se guarda antes una copia aquí: con más de esto, no.
const MAX_BACKUP: u64 = 200 * 1024 * 1024;

/// ¿Ha contestado el servidor que no existe? (Otro error no es «no existe».)
pub fn is_missing(e: &SftpError) -> bool {
    matches!(e, SftpError::Status(s) if s.status_code == StatusCode::NoSuchFile)
}

/// ¿Es una respuesta del servidor? Si no, se perdió por el camino.
fn answered(e: &SftpError) -> bool {
    matches!(e, SftpError::Status(s) if !matches!(s.status_code, StatusCode::NoConnection | StatusCode::ConnectionLost))
}

fn intact(path: &str, why: impl std::fmt::Display) -> E {
    E::msg(format!("No se ha guardado «{path}»: {why}. {INTACT}"))
}

fn not_safe(path: &str, why: impl std::fmt::Display) -> E {
    E::code("unsafe_replace", format!("«{path}» no se puede cambiar de forma segura: {why}. {INTACT}"))
}

/// Temporales que se quedaron en el servidor por un corte (conexión → rutas).
/// Se borran en cuanto se vuelve a hablar con él.
static LEFT: Mutex<Option<HashMap<String, Vec<String>>>> = Mutex::new(None);

async fn drop_tmp(s: &SftpSession, conn: &str, tmp: &str) {
    match s.remove_file(tmp).await {
        Err(e) if !answered(&e) => lock(&LEFT).get_or_insert_default().entry(conn.into()).or_default().push(tmp.into()),
        _ => {}
    }
}

async fn clean_left(s: &SftpSession, conn: &str) {
    let old = lock(&LEFT).as_mut().and_then(|m| m.remove(conn)).unwrap_or_default();
    for t in old {
        drop_tmp(s, conn, &t).await;
    }
}

/// El archivo de verdad (siguiendo un enlace) y sus datos; None si es nuevo.
pub async fn resolve(s: &SftpSession, path: &str) -> CmdResult<(String, Option<Metadata>)> {
    let m = match s.symlink_metadata(path).await {
        Ok(m) => m,
        Err(e) if is_missing(&e) => return Ok((path.to_string(), None)),
        Err(e) => return Err(intact(path, format!("no se puede comprobar cómo está ({e})"))),
    };
    let (real, m) = if m.is_symlink() {
        let real = s.canonicalize(path).await.map_err(|e| intact(path, format!("es un enlace y no se puede seguir ({e})")))?.to_string();
        let m = s.symlink_metadata(real.clone()).await.map_err(|e| intact(path, format!("es un enlace y no se puede leer su destino ({e})")))?;
        if m.is_symlink() {
            return Err(not_safe(path, "es un enlace y el servidor no dice a dónde lleva"));
        }
        (real, m)
    } else {
        (path.to_string(), m)
    };
    if m.permissions.is_some() && !m.file_type().is_file() {
        return Err(intact(path, "no es un archivo normal"));
    }
    Ok((real, Some(m)))
}

async fn fill(s: &SftpSession, path: &str, flags: OpenFlags, attrs: Metadata, bytes: &[u8]) -> Result<(), (bool, String)> {
    let mut f = s.open_with_flags_and_attributes(path, flags, attrs).await.map_err(|e| (!answered(&e), e.to_string()))?;
    let r = async {
        f.write_all(bytes).await?;
        f.flush().await?;
        f.sync_all().await?;
        f.shutdown().await
    };
    r.await.map_err(|e: std::io::Error| (true, e.to_string()))
}

/// Guarda `bytes` en `path` (nuevo o ya existente). Ver el principio del archivo.
pub async fn save(s: &SftpSession, conn: &str, path: &str, bytes: &[u8]) -> CmdResult<()> {
    clean_left(s, conn).await;
    let (real, orig) = resolve(s, path).await?;
    let name: String = real.rsplit('/').next().unwrap_or(&real).chars().take(60).collect();
    let tmp = join(&parent(&real), &format!(".{name}.{}.drakode-tmp", new_id()));
    let mut attrs = Metadata::empty();
    if orig.is_some() {
        // Solo para el dueño hasta que se le ponen los permisos del original.
        attrs.permissions = Some(0o600);
    }
    if let Err((opened, e)) = fill(s, &tmp, OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE, attrs, bytes).await {
        if opened {
            drop_tmp(s, conn, &tmp).await;
            return Err(intact(path, format!("falló al enviarlo ({e})")));
        }
        let why = format!("el servidor no deja crear un temporal en su carpeta ({e})");
        return Err(if orig.is_some() { not_safe(path, why) } else { intact(path, why) });
    }
    let done = publish(s, path, &tmp, bytes.len() as u64, &real, orig.as_ref()).await;
    match &done {
        Err(e) if e.code == "unconfirmed" => lock(&LEFT).get_or_insert_default().entry(conn.into()).or_default().push(tmp),
        Err(_) => drop_tmp(s, conn, &tmp).await,
        Ok(()) => {}
    }
    done
}

/// Cambia el archivo `real` (con los datos `orig`; None si es nuevo) por el
/// temporal `tmp`, que tiene que ocupar `len`. Si falla no borra el temporal.
pub async fn publish(s: &SftpSession, path: &str, tmp: &str, len: u64, real: &str, orig: Option<&Metadata>) -> CmdResult<()> {
    prepare(s, path, tmp, len, orig).await?;
    let moved = match orig {
        Some(_) => s.posix_rename(tmp, real).await,
        // El renombrado normal no pisa un archivo que haya aparecido entre medias.
        None => s.rename(tmp, real).await.map(|_| true),
    };
    let why = match moved {
        Ok(true) => return Ok(()),
        Err(e) if !answered(&e) => {
            return Err(E::code(
                "unconfirmed",
                format!(
                "Resultado sin confirmar: se cortó la conexión justo al guardar «{path}» y no se sabe si el cambio llegó a hacerse. No hay archivos a medias."
            ),
            ))
        }
        Err(e) => format!("el servidor no deja sustituirlo ({e})"),
        Ok(false) => "el servidor no permite sustituir un archivo de golpe".into(),
    };
    if orig.is_some() {
        return Err(not_safe(path, why));
    }
    let there = s.try_exists(real).await.unwrap_or(false);
    Err(intact(path, if there { "ya existe: apareció mientras se guardaba".into() } else { why }))
}

/// Abre el archivo provisional de una subida, junto al de verdad. `offset`: se
/// sigue uno que ya estaba a medias.
pub async fn open_part(s: &SftpSession, path: &str, part: &str, replaces: bool, offset: u64) -> CmdResult<File> {
    let mut attrs = Metadata::empty();
    if replaces {
        // Solo para el dueño hasta que se le ponen los permisos del original.
        attrs.permissions = Some(0o600);
    }
    let flags = OpenFlags::CREATE | OpenFlags::WRITE | if offset > 0 { OpenFlags::empty() } else { OpenFlags::TRUNCATE };
    s.open_with_flags_and_attributes(part, flags, attrs).await.map_err(|e| {
        let why = format!("el servidor no deja crear un archivo en su carpeta ({e})");
        if replaces && answered(&e) {
            not_safe(path, why)
        } else {
            intact(path, why)
        }
    })
}

/// Comprueba el temporal y le pone el dueño y los permisos del original.
async fn prepare(s: &SftpSession, path: &str, tmp: &str, len: u64, orig: Option<&Metadata>) -> CmdResult<()> {
    let lost = |e: SftpError| intact(path, format!("no se pudo comprobar lo enviado ({e})"));
    let mut m = s.metadata(tmp).await.map_err(lost)?;
    if m.size != Some(len) {
        return Err(intact(path, format!("llegaron {} bytes de {len}", m.size.unwrap_or(0))));
    }
    let Some(o) = orig else { return Ok(()) };
    if (m.uid, m.gid) != (o.uid, o.gid) {
        let mut a = Metadata::empty();
        (a.uid, a.gid) = (o.uid, o.gid);
        if let Err(e) = s.set_metadata(tmp, a).await {
            return Err(if answered(&e) { not_safe(path, "es de otro usuario o grupo y cambiaría de dueño") } else { lost(e) });
        }
        m = s.metadata(tmp).await.map_err(lost)?;
        if (m.uid, m.gid) != (o.uid, o.gid) {
            return Err(not_safe(path, "es de otro usuario o grupo y cambiaría de dueño"));
        }
    }
    // Después del dueño: cambiarlo quita los permisos especiales (setuid, setgid).
    let Some(p) = o.permissions.map(|p| p & 0o7777) else {
        return Err(not_safe(path, "el servidor no dice qué permisos tiene"));
    };
    let mut a = Metadata::empty();
    a.permissions = Some(p);
    if let Err(e) = s.set_metadata(tmp, a).await {
        return Err(if answered(&e) { not_safe(path, format!("no se pueden conservar sus permisos ({e})")) } else { lost(e) });
    }
    // El servidor puede quitar los especiales sin decirlo.
    if p & 0o7000 != 0 && s.metadata(tmp).await.map_err(lost)?.permissions.map(|x| x & 0o7777) != Some(p) {
        return Err(not_safe(path, "no se pueden conservar sus permisos especiales"));
    }
    Ok(())
}

pub async fn read(s: &SftpSession, path: &str) -> Result<Vec<u8>, String> {
    let mut f = s.open(path).await.map_err(|e| e.to_string())?;
    let mut v = Vec::new();
    f.read_to_end(&mut v).await.map_err(|e| e.to_string())?;
    Ok(v)
}

async fn put_and_check(s: &SftpSession, path: &str, bytes: &[u8]) -> Result<(), String> {
    fill(s, path, OpenFlags::TRUNCATE | OpenFlags::WRITE, Metadata::empty(), bytes).await.map_err(|(_, e)| e)?;
    if read(s, path).await? != bytes {
        return Err("lo que hay en el servidor no es lo que se envió".into());
    }
    Ok(())
}

/// Baja a `dir` una copia entera de lo que hay ahora, antes de escribir encima.
pub async fn keep_copy(s: &SftpSession, path: &str, dir: &Path) -> CmdResult<(PathBuf, Vec<u8>)> {
    let size = s.metadata(path).await.map_err(|e| intact(path, format!("no se puede comprobar cómo está ({e})")))?.size.unwrap_or(0);
    if size > MAX_BACKUP {
        return Err(intact(path, format!("ocupa {} MB, demasiado para hacer antes una copia", size / 1024 / 1024)));
    }
    let old = read(s, path).await.map_err(|e| intact(path, format!("no se pudo hacer antes una copia ({e})")))?;
    if (old.len() as u64) < size {
        return Err(intact(path, "no se pudo hacer antes una copia (llegó incompleta)"));
    }
    let name = crate::fsops::local_name(path.rsplit('/').next().unwrap_or(path));
    let copy = dir.join(format!("{}_{}_{name}", chrono::Local::now().format("%Y-%m-%d_%H%M%S"), new_id()));
    std::fs::create_dir_all(dir)
        .and_then(|_| crate::fsops::write_atomic(&copy, &old))
        .map_err(|e| intact(path, format!("no se pudo hacer antes una copia en este equipo ({e})")))?;
    Ok((copy, old))
}

/// Escribe encima del archivo del servidor, solo cuando la persona lo ha
/// elegido tras `unsafe_replace`. Antes baja una copia a `dir` y sin ella no
/// empieza. Devuelve dónde está la copia.
pub async fn overwrite(s: &SftpSession, path: &str, bytes: &[u8], dir: &Path) -> CmdResult<PathBuf> {
    let (copy, old) = keep_copy(s, path, dir).await?;
    let Err(e) = put_and_check(s, path, bytes).await else { return Ok(copy) };
    let state = if put_and_check(s, path, &old).await.is_ok() { "Se ha vuelto a dejar como estaba" } else { "Puede haber quedado a medias" };
    Err(E::msg(format!("Falló al escribir «{path}» ({e}). {state}. La versión anterior está en «{}»", copy.display())))
}

/// Tras un «sin confirmar»: ¿el archivo del servidor es exactamente `bytes`?
pub async fn holds(s: &SftpSession, conn: &str, path: &str, bytes: &[u8]) -> CmdResult<bool> {
    let same = match s.metadata(path).await {
        Err(e) if is_missing(&e) => false,
        Err(e) => return Err(E::msg(format!("«{path}»: {e}"))),
        Ok(m) => m.size == Some(bytes.len() as u64) && read(s, path).await.map_err(|e| E::msg(format!("«{path}»: {e}")))? == bytes,
    };
    clean_left(s, conn).await;
    Ok(same)
}

/// Crea un archivo vacío. Nunca vacía uno que ya exista.
pub async fn create_empty(s: &SftpSession, path: &str) -> CmdResult<()> {
    match s.open_with_flags(path, OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE).await {
        Ok(mut f) => f.shutdown().await.map_err(|e| E::msg(format!("«{path}»: {e}"))),
        Err(_) if s.symlink_metadata(path).await.is_ok() => Err(E::msg(format!("Ya existe «{path}»"))),
        Err(e) => Err(E::msg(format!("«{path}»: {e}"))),
    }
}

/// Servidor SFTP en memoria con averías a la carta: estas pruebas no necesitan
/// red y corren también en Windows.
#[cfg(test)]
pub mod fake {
    use super::*;
    use russh_sftp::protocol::{Attrs, Data, File as Named, FileAttributes, Handle, Name, Packet, SftpHandle, SftpString, Status, Version};
    use std::collections::BTreeMap;
    use std::sync::Arc;

    #[derive(Clone, Copy, PartialEq, Debug, Default)]
    pub enum Fault {
        #[default]
        None,
        /// La conexión se cae al escribir (deja lo escrito hasta ahí).
        CutOnWrite,
        DiskFull,
        /// La carpeta no deja crear archivos.
        ReadOnlyDir,
        NoPosixRename,
        RenameDenied,
        /// Hace el cambio, pero la respuesta no llega.
        LostAfterRename,
        /// La petición de cambio no llega.
        LostBeforeRename,
        ChownDenied,
        StatDenied,
        /// Al leer se corta a mitad, como si el archivo acabara ahí.
        ShortRead,
        /// Anuncia un tamaño de 1 byte para todo.
        SizeLies,
    }

    #[derive(Clone, Debug, PartialEq)]
    pub struct Node {
        pub data: Vec<u8>,
        pub mode: u32,
        pub uid: u32,
    }

    #[derive(Default)]
    pub struct Disk {
        pub files: BTreeMap<String, Node>,
        pub links: BTreeMap<String, String>,
        pub fault: Fault,
        /// Aperturas de un archivo ya existente con TRUNCATE.
        pub truncated: Vec<String>,
    }

    pub type Shared = Arc<std::sync::Mutex<Disk>>;

    pub fn disk(files: &[(&str, &str)], fault: Fault) -> Shared {
        let files = files.iter().map(|(p, d)| (p.to_string(), Node { data: d.as_bytes().to_vec(), mode: 0o640, uid: 1000 })).collect();
        Arc::new(std::sync::Mutex::new(Disk { files, fault, ..Default::default() }))
    }

    pub async fn connect(d: &Shared) -> SftpSession {
        let (c, s) = tokio::io::duplex(1 << 20);
        russh_sftp::server::run(s, Server(d.clone())).await;
        let s = SftpSession::new(c).await.unwrap();
        s.set_timeout(1);
        s
    }

    struct Server(Shared);

    impl Server {
        fn fault(&self) -> Fault {
            lock(&self.0).fault
        }
        fn real(&self, p: &str) -> String {
            lock(&self.0).links.get(p).cloned().unwrap_or_else(|| p.to_string())
        }
        fn attrs(&self, id: u32, p: &str) -> Result<Attrs, StatusCode> {
            let d = lock(&self.0);
            if d.fault == Fault::StatDenied {
                return Err(StatusCode::PermissionDenied);
            }
            let mut a = FileAttributes::empty();
            if d.links.contains_key(p) {
                a.permissions = Some(0o120777);
            } else if let Some(n) = d.files.get(p) {
                a.size = Some(if d.fault == Fault::SizeLies { 1 } else { n.data.len() as u64 });
                a.permissions = Some(0o100000 | n.mode);
                (a.uid, a.gid, a.mtime, a.atime) = (Some(n.uid), Some(n.uid), Some(7), Some(7));
            } else {
                return Err(StatusCode::NoSuchFile);
            }
            Ok(Attrs { id, attrs: a })
        }
        fn swap(&self, from: &str, to: &str) -> Result<(), StatusCode> {
            let mut d = lock(&self.0);
            let n = d.files.remove(from).ok_or(StatusCode::NoSuchFile)?;
            d.files.insert(to.into(), n);
            Ok(())
        }
    }

    fn ok(id: u32) -> Status {
        Status { id, status_code: StatusCode::Ok, error_message: String::new(), language_tag: String::new() }
    }

    fn text(b: impl AsRef<[u8]>) -> String {
        String::from_utf8_lossy(b.as_ref()).into_owned()
    }

    impl russh_sftp::server::Handler for Server {
        type Error = StatusCode;
        fn unimplemented(&self) -> StatusCode {
            StatusCode::OpUnsupported
        }
        async fn init(&mut self, _v: u32, _e: HashMap<String, String>) -> Result<Version, StatusCode> {
            let mut v = Version::new();
            if self.fault() != Fault::NoPosixRename {
                v.extensions.insert("posix-rename@openssh.com".into(), "1".into());
            }
            Ok(v)
        }
        async fn open(&mut self, id: u32, f: SftpString, flags: OpenFlags, a: FileAttributes) -> Result<Handle, StatusCode> {
            let p = self.real(&text(&f));
            let mut d = lock(&self.0);
            let there = d.files.contains_key(&p);
            if there && flags.contains(OpenFlags::EXCLUDE) {
                return Err(StatusCode::Failure);
            }
            if !there {
                if !flags.contains(OpenFlags::CREATE) {
                    return Err(StatusCode::NoSuchFile);
                }
                if d.fault == Fault::ReadOnlyDir {
                    return Err(StatusCode::PermissionDenied);
                }
                d.files.insert(p.clone(), Node { data: vec![], mode: a.permissions.unwrap_or(0o644) & 0o7777, uid: 1000 });
            } else if flags.contains(OpenFlags::TRUNCATE) {
                d.truncated.push(p.clone());
                d.files.get_mut(&p).unwrap().data.clear();
            }
            Ok(Handle { id, handle: p.into() })
        }
        async fn close(&mut self, id: u32, _h: SftpHandle) -> Result<Status, StatusCode> {
            Ok(ok(id))
        }
        async fn read(&mut self, id: u32, h: SftpHandle, off: u64, len: u32) -> Result<Data, StatusCode> {
            let d = lock(&self.0);
            let n = d.files.get(&text(&h)).ok_or(StatusCode::NoSuchFile)?;
            let end = if d.fault == Fault::ShortRead { n.data.len() / 2 } else { n.data.len() };
            let a = off as usize;
            if a >= end {
                return Err(StatusCode::Eof);
            }
            Ok(Data { id, data: n.data[a..end.min(a + len as usize)].to_vec() })
        }
        async fn write(&mut self, id: u32, h: SftpHandle, off: u64, data: Vec<u8>) -> Result<Status, StatusCode> {
            let fault = self.fault();
            if fault == Fault::DiskFull {
                return Err(StatusCode::Failure);
            }
            {
                let mut d = lock(&self.0);
                let n = d.files.get_mut(&text(&h)).ok_or(StatusCode::NoSuchFile)?;
                n.data.resize(off as usize, 0);
                n.data.extend_from_slice(if fault == Fault::CutOnWrite { &data[..data.len() / 2] } else { &data });
            }
            if fault == Fault::CutOnWrite {
                std::future::pending::<()>().await;
            }
            Ok(ok(id))
        }
        async fn lstat(&mut self, id: u32, p: SftpString) -> Result<Attrs, StatusCode> {
            self.attrs(id, &text(&p))
        }
        async fn stat(&mut self, id: u32, p: SftpString) -> Result<Attrs, StatusCode> {
            self.attrs(id, &self.real(&text(&p)))
        }
        async fn setstat(&mut self, id: u32, p: SftpString, a: FileAttributes) -> Result<Status, StatusCode> {
            let mut d = lock(&self.0);
            if a.uid.is_some() && d.fault == Fault::ChownDenied {
                return Err(StatusCode::PermissionDenied);
            }
            let n = d.files.get_mut(&text(&p)).ok_or(StatusCode::NoSuchFile)?;
            n.uid = a.uid.unwrap_or(n.uid);
            n.mode = a.permissions.map_or(n.mode, |m| m & 0o7777);
            Ok(ok(id))
        }
        async fn remove(&mut self, id: u32, p: SftpString) -> Result<Status, StatusCode> {
            lock(&self.0).files.remove(&text(&p)).map(|_| ok(id)).ok_or(StatusCode::NoSuchFile)
        }
        async fn realpath(&mut self, id: u32, p: SftpString) -> Result<Name, StatusCode> {
            Ok(Name { id, files: vec![Named::dummy(self.real(&text(&p)))] })
        }
        async fn rename(&mut self, id: u32, a: SftpString, b: SftpString) -> Result<Status, StatusCode> {
            if lock(&self.0).files.contains_key(&text(&b)) {
                return Err(StatusCode::Failure);
            }
            self.swap(&text(&a), &text(&b)).map(|_| ok(id))
        }
        async fn extended(&mut self, id: u32, _r: String, data: Vec<u8>) -> Result<Packet, StatusCode> {
            // posix-rename: dos cadenas con su longitud delante.
            let n = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
            let (a, b) = (text(&data[4..4 + n]), text(&data[8 + n..]));
            match self.fault() {
                Fault::RenameDenied => return Err(StatusCode::PermissionDenied),
                Fault::LostBeforeRename => std::future::pending().await,
                _ => {}
            }
            self.swap(&a, &b)?;
            if self.fault() == Fault::LostAfterRename {
                std::future::pending::<()>().await;
            }
            Ok(ok(id).into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::*;
    use super::*;

    fn text(d: &Shared, p: &str) -> String {
        String::from_utf8(lock(d).files[p].data.clone()).unwrap()
    }
    fn tmps(d: &Shared) -> usize {
        lock(d).files.keys().filter(|k| k.contains("drakode-tmp")).count()
    }

    #[tokio::test]
    async fn replaces_keeping_owner_and_mode() {
        let d = disk(&[("/etc/a.conf", "original")], Fault::None);
        lock(&d).files.get_mut("/etc/a.conf").unwrap().uid = 0;
        let s = connect(&d).await;
        save(&s, "ok", "/etc/a.conf", b"nuevo").await.unwrap();
        assert_eq!(lock(&d).files["/etc/a.conf"], Node { data: b"nuevo".to_vec(), mode: 0o640, uid: 0 });
        // Archivo nuevo, y a través de un enlace: el enlace sigue siéndolo.
        save(&s, "ok", "/etc/nuevo", b"n").await.unwrap();
        assert_eq!(text(&d, "/etc/nuevo"), "n");
        lock(&d).links.insert("/enlace".into(), "/etc/a.conf".into());
        save(&s, "ok", "/enlace", b"por el enlace").await.unwrap();
        assert_eq!(text(&d, "/etc/a.conf"), "por el enlace");
        assert!(!lock(&d).files.contains_key("/enlace"));
        lock(&d).links.insert("/roto".into(), "/no".into());
        assert!(save(&s, "ok", "/roto", b"x").await.is_err());
        assert_eq!((tmps(&d), lock(&d).truncated.len()), (0, 0));
    }

    /// Ninguna avería cambia un byte del original ni abre el archivo para vaciarlo.
    #[tokio::test]
    async fn faults_leave_the_original() {
        for (fault, code) in [
            (Fault::CutOnWrite, "error"),
            (Fault::DiskFull, "error"),
            (Fault::StatDenied, "error"),
            (Fault::ReadOnlyDir, "unsafe_replace"),
            (Fault::NoPosixRename, "unsafe_replace"),
            (Fault::RenameDenied, "unsafe_replace"),
            (Fault::ChownDenied, "unsafe_replace"),
            (Fault::LostBeforeRename, "unconfirmed"),
        ] {
            let d = disk(&[("/a", "original")], fault);
            if fault == Fault::ChownDenied {
                lock(&d).files.get_mut("/a").unwrap().uid = 0;
            }
            let key = format!("{fault:?}");
            let e = save(&connect(&d).await, &key, "/a", b"contenido nuevo").await.unwrap_err();
            assert_eq!(e.code, code, "{fault:?}: {e}");
            assert_eq!(text(&d, "/a"), "original", "{fault:?}");
            assert!(lock(&d).truncated.is_empty(), "{fault:?}");
            // Al volver a hablar con el servidor no queda ningún temporal y se guarda.
            lock(&d).fault = Fault::None;
            save(&connect(&d).await, &key, "/a", b"contenido nuevo").await.unwrap();
            assert_eq!((text(&d, "/a").as_str(), tmps(&d)), ("contenido nuevo", 0), "{fault:?}");
        }
    }

    #[tokio::test]
    async fn lost_answer_is_checked_not_guessed() {
        for (fault, done) in [(Fault::LostAfterRename, true), (Fault::LostBeforeRename, false)] {
            let d = disk(&[("/a", "original")], fault);
            let e = save(&connect(&d).await, "perdida", "/a", b"nuevo").await.unwrap_err();
            assert_eq!(e.code, "unconfirmed");
            lock(&d).fault = Fault::None;
            let s = connect(&d).await;
            assert_eq!(holds(&s, "perdida", "/a", b"nuevo").await.unwrap(), done);
            assert_eq!(text(&d, "/a"), if done { "nuevo" } else { "original" }, "siempre una versión entera");
            assert_eq!(tmps(&d), 0);
        }
    }

    #[tokio::test]
    async fn new_files_never_appear_half_written() {
        for fault in [Fault::CutOnWrite, Fault::DiskFull, Fault::ReadOnlyDir] {
            let d = disk(&[], fault);
            assert!(save(&connect(&d).await, &format!("n{fault:?}"), "/a", b"nuevo").await.is_err());
            assert!(!lock(&d).files.contains_key("/a"));
        }
        let d = disk(&[("/a", "algo")], Fault::None);
        let s = connect(&d).await;
        assert!(create_empty(&s, "/a").await.unwrap_err().message.contains("Ya existe"));
        assert_eq!(text(&d, "/a"), "algo");
        create_empty(&s, "/b").await.unwrap();
        assert_eq!(text(&d, "/b"), "");
    }

    #[tokio::test]
    async fn overwrite_needs_a_copy_first() {
        let t = tempfile::tempdir().unwrap();
        // Sin copia completa no se toca.
        for fault in [Fault::ShortRead, Fault::StatDenied] {
            let d = disk(&[("/a", "original")], fault);
            assert!(overwrite(&connect(&d).await, "/a", b"nuevo", t.path()).await.is_err());
            assert_eq!(text(&d, "/a"), "original");
        }
        assert_eq!(std::fs::read_dir(t.path()).unwrap().count(), 0);
        let d = disk(&[("/a", "original")], Fault::ReadOnlyDir);
        let copy = overwrite(&connect(&d).await, "/a", b"nuevo", t.path()).await.unwrap();
        assert_eq!(text(&d, "/a"), "nuevo");
        assert_eq!(std::fs::read_to_string(copy).unwrap(), "original");
        // Si falla al escribir, el error dice dónde está la versión anterior.
        let d = disk(&[("/a", "original")], Fault::DiskFull);
        let e = overwrite(&connect(&d).await, "/a", b"nuevo", t.path()).await.unwrap_err();
        assert!(e.message.contains(&*t.path().to_string_lossy()), "{e}");
    }
}
