//! Cola de transferencias SFTP (subir y bajar), una a la vez, con progreso.
//!
//! - Cada elemento se puede pausar, reanudar o cancelar. Al reanudar (o al
//!   reintentar tras un corte) se sigue donde se quedó: los archivos que ya
//!   están completos se saltan y el que estaba a medias continúa desde su
//!   tamaño actual (en el servidor, o en el «.drakode-part» local).
//! - La interfaz recibe eventos «transfer» con el estado de cada elemento.

use crate::error::{lock, CmdResult, E};
use crate::fsops::local_name;
use crate::sftp::{self, Live, Sftp};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::Notify;

#[derive(Debug, Clone, Deserialize, Serialize, Default, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "TransferReq")]
pub struct JobReq {
    pub conn_id: String,
    /// "up" (al servidor), "down" (al equipo) o "s2s" (de un servidor a
    /// otro: `conn_id` es el origen y `to_conn` el destino).
    #[ts(type = "\"up\" | \"down\" | \"s2s\"")]
    pub direction: String,
    /// Normalmente, al subir: el archivo o carpeta de aquí; al bajar: la carpeta de destino.
    pub local: String,
    /// Al subir: la carpeta de destino; al bajar: el archivo o carpeta del servidor.
    pub remote: String,
    /// true: `local` y `remote` son las rutas completas del archivo en los
    /// dos lados (lo usa la sincronización). Se crean las carpetas que falten.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub exact: bool,
    /// true: seguir donde se quedó (reanudar o reintentar).
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub resume: bool,
    /// Servidor de destino en las copias de servidor a servidor.
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub to_conn: String,
    /// Lo que ya se copió en intentos anteriores de esta misma petición.
    #[serde(skip)]
    #[ts(skip)]
    pub progress: Arc<Mutex<Copied>>,
    /// A quién avisar cuando acabe, bien o mal (lo usa la sincronización).
    #[serde(skip)]
    #[ts(skip)]
    pub on_end: Option<UnboundedSender<End>>,
}

/// Cómo acabó una transferencia. Una pausa no es un final.
#[derive(Debug, Clone, PartialEq)]
pub struct End {
    pub id: u64,
    /// done | error | cancelled
    pub state: String,
    pub name: String,
    pub message: String,
}

fn ended(req: &JobReq, p: &Progress) {
    if let Some(tx) = &req.on_end {
        let _ = tx.send(End { id: p.id, state: p.state.clone(), name: p.name.clone(), message: p.message.clone() });
    }
}

/// Lo que esta transferencia ha copiado de verdad. Antes, al reanudar, se
/// miraba solo el tamaño del destino: si allí había una versión vieja del
/// archivo se daba por buena o se le pegaba el final de la nueva.
#[derive(Debug, Default)]
pub struct Copied {
    /// Destinos terminados.
    finished: HashSet<String>,
    /// El destino que se quedó a medias y el tamaño que debía tener.
    partial: Option<(String, u64)>,
}

impl Copied {
    fn is_partial(&self, dst: &str, size: u64) -> bool {
        self.partial.as_ref().is_some_and(|(d, s)| d == dst && *s == size)
    }
    fn finish(&mut self, dst: String) {
        self.partial = None;
        self.finished.insert(dst);
    }
}

/// Desde dónde seguir un archivo a medias: 1 MB antes del final de lo que hay,
/// por si lo último no llegó a escribirse bien antes del corte.
fn resume_at(have: u64, size: u64) -> u64 {
    if have > size {
        return 0;
    }
    have.saturating_sub(1024 * 1024)
}

#[derive(Debug, Clone, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Progress {
    #[ts(type = "number")]
    pub id: u64,
    pub name: String,
    #[ts(type = "\"up\" | \"down\" | \"s2s\"")]
    pub direction: String,
    pub dest: String,
    /// queued | running | paused | done | error | cancelled
    #[ts(type = "\"queued\" | \"running\" | \"paused\" | \"done\" | \"error\" | \"cancelled\"")]
    pub state: String,
    #[ts(type = "number")]
    pub done: u64,
    #[ts(type = "number")]
    pub total: u64,
    /// Archivos terminados y en total (en carpetas).
    pub files_done: u32,
    pub files_total: u32,
    /// Bytes por segundo en esta tanda.
    #[ts(type = "number")]
    pub speed: u64,
    pub message: String,
}

impl Progress {
    #[cfg(test)]
    pub fn for_test() -> Self {
        Progress::new(1, &JobReq::default())
    }

    fn new(id: u64, req: &JobReq) -> Self {
        let up = req.direction == "up";
        let name = if up { name_of(&req.local) } else { name_of(&req.remote) };
        let dest = if req.direction == "s2s" {
            req.local.clone()
        } else if req.exact {
            if up {
                req.remote.clone()
            } else {
                req.local.clone()
            }
        } else if up {
            req.remote.clone()
        } else {
            req.local.clone()
        };
        Progress {
            id,
            name,
            direction: req.direction.clone(),
            dest,
            state: "queued".into(),
            done: 0,
            total: 0,
            files_done: 0,
            files_total: 0,
            speed: 0,
            message: String::new(),
        }
    }
}

/// Lo que se pide a un elemento que está en marcha.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Ctl {
    Pause,
    Cancel,
}

struct Job {
    id: u64,
    req: JobReq,
}

#[derive(Default)]
pub struct Transfers {
    queue: Mutex<VecDeque<Job>>,
    /// Órdenes para el elemento en marcha.
    ctl: Mutex<HashMap<u64, Ctl>>,
    /// Pausados o con error: se pueden reanudar/reintentar.
    parked: Mutex<HashMap<u64, (JobReq, Progress)>>,
    notify: Notify,
    next: AtomicU64,
}

fn name_of(p: &str) -> String {
    p.rsplit(['/', '\\']).find(|s| !s.is_empty()).unwrap_or(p).to_string()
}

fn emit(app: &AppHandle, p: &Progress) {
    let _ = app.emit("transfer", p);
}

#[tauri::command]
pub async fn transfer_enqueue(app: AppHandle, items: Vec<JobReq>) -> CmdResult<Vec<u64>> {
    let t = app.state::<Arc<Transfers>>();
    let mut ids = Vec::new();
    {
        let mut q = lock(&t.queue);
        for req in items {
            let id = t.next.fetch_add(1, Ordering::SeqCst) + 1;
            emit(&app, &Progress::new(id, &req));
            q.push_back(Job { id, req });
            ids.push(id);
        }
    }
    t.notify.notify_one();
    Ok(ids)
}

/// Saca un elemento de la cola (si aún no ha empezado).
fn take_queued(t: &Transfers, id: u64) -> Option<Job> {
    let mut q = lock(&t.queue);
    let i = q.iter().position(|j| j.id == id)?;
    q.remove(i)
}

#[tauri::command]
pub async fn transfer_cancel(app: AppHandle, id: u64) -> CmdResult<()> {
    let t = app.state::<Arc<Transfers>>();
    let parked = lock(&t.parked).remove(&id);
    let queued = take_queued(&t, id).map(|j| (j.req.clone(), Progress::new(j.id, &j.req)));
    if let Some((req, mut p)) = parked.or(queued) {
        p.state = "cancelled".into();
        p.speed = 0;
        emit(&app, &p);
        ended(&req, &p);
        return Ok(());
    }
    lock(&t.ctl).insert(id, Ctl::Cancel);
    Ok(())
}

#[tauri::command]
pub async fn transfer_pause(app: AppHandle, id: u64) -> CmdResult<()> {
    let t = app.state::<Arc<Transfers>>();
    if let Some(j) = take_queued(&t, id) {
        let mut p = Progress::new(j.id, &j.req);
        p.state = "paused".into();
        emit(&app, &p);
        lock(&t.parked).insert(id, (j.req, p));
        return Ok(());
    }
    lock(&t.ctl).insert(id, Ctl::Pause);
    Ok(())
}

/// Reanuda un elemento pausado, o reintenta uno que falló (sigue donde se quedó).
#[tauri::command]
pub async fn transfer_resume(app: AppHandle, id: u64) -> CmdResult<()> {
    let t = app.state::<Arc<Transfers>>();
    let Some((mut req, mut p)) = lock(&t.parked).remove(&id) else {
        return Err(E::msg("Esa transferencia ya no se puede reanudar"));
    };
    req.resume = true;
    p.state = "queued".into();
    p.message.clear();
    p.speed = 0;
    emit(&app, &p);
    lock(&t.queue).push_back(Job { id, req });
    t.notify.notify_one();
    Ok(())
}

pub fn spawn_worker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let t = app.state::<Arc<Transfers>>().inner().clone();
        loop {
            let job = { lock(&t.queue).pop_front() };
            let Some(job) = job else {
                t.notify.notified().await;
                continue;
            };
            // En su propia tarea: un fallo interno en una no para la cola.
            let (app2, t2, id, req) = (app.clone(), t.clone(), job.id, job.req.clone());
            if tokio::spawn(async move { run_job(&app2, &t2, job).await }).await.is_err() {
                let mut p = Progress::new(id, &req);
                p.state = "error".into();
                p.message = "Fallo interno en la transferencia".into();
                emit(&app, &p);
                ended(&req, &p);
                lock(&t.parked).insert(id, (req, p));
            }
        }
    });
}

async fn run_job(app: &AppHandle, t: &Transfers, job: Job) {
    let mut p = Progress::new(job.id, &job.req);
    p.state = "running".into();
    emit(app, &p);
    let sftp_state = app.state::<Sftp>();
    let res = match sftp_state.get(&job.req.conn_id).await {
        Err(e) => Err(e),
        Ok(live) if job.req.direction == "s2s" => match sftp_state.get(&job.req.to_conn).await {
            Err(e) => Err(e),
            Ok(to) => {
                let hooks = Hooks { emit: &|p: &Progress| emit(app, p), ctl: &|| lock(&t.ctl).remove(&job.id) };
                server_to_server(&live, &to, &job.req, &mut p, &hooks).await
            }
        },
        Ok(live) => {
            let hooks = Hooks { emit: &|p: &Progress| emit(app, p), ctl: &|| lock(&t.ctl).remove(&job.id) };
            run_transfer(&live, &job.req, &mut p, &hooks).await
        }
    };
    lock(&t.ctl).remove(&job.id);
    p.speed = 0;
    match res {
        Ok(()) => p.state = "done".into(),
        Err(e) if e.code == "cancelled" => p.state = "cancelled".into(),
        Err(e) if e.code == "paused" => {
            p.state = "paused".into();
            lock(&t.parked).insert(job.id, (job.req.clone(), p.clone()));
        }
        Err(e) => {
            p.state = "error".into();
            p.message = e.message;
            // Se puede reintentar: seguirá donde se quedó.
            lock(&t.parked).insert(job.id, (job.req.clone(), p.clone()));
        }
    }
    emit(app, &p);
    if p.state != "paused" {
        ended(&job.req, &p);
    }
}

/// Avisos de progreso y órdenes (pausa/cancelar) para una transferencia.
pub struct Hooks<'a> {
    pub emit: &'a (dyn Fn(&Progress) + Sync),
    pub ctl: &'a (dyn Fn() -> Option<Ctl> + Sync),
}

/// ¿Se ha pedido pausar o cancelar?
fn check(hooks: &Hooks<'_>) -> CmdResult<()> {
    match (hooks.ctl)() {
        Some(Ctl::Cancel) => Err(E::code("cancelled", "Cancelado")),
        Some(Ctl::Pause) => Err(E::code("paused", "En pausa")),
        None => Ok(()),
    }
}

const CHUNK: usize = 256 * 1024;

/// (carpetas que crear en el destino, archivos: (origen, destino, bytes)).
type Plan<S, D> = (Vec<D>, Vec<(S, D, u64)>);

fn local_tree(root: &Path, remote_root: &str) -> std::io::Result<Plan<PathBuf, String>> {
    let mut dirs = vec![remote_root.to_string()];
    let mut files = Vec::new();
    let mut stack = vec![(root.to_path_buf(), remote_root.to_string())];
    while let Some((ld, rd)) = stack.pop() {
        for ent in std::fs::read_dir(&ld)? {
            let ent = ent?;
            let name = ent.file_name().to_string_lossy().to_string();
            let r = sftp::join(&rd, &name);
            let m = if ent.file_type()?.is_symlink() {
                // Un enlace roto o que vuelve a una carpeta de más arriba se salta.
                let Ok(m) = std::fs::metadata(ent.path()) else { continue };
                if m.is_dir() && std::fs::canonicalize(&ld)?.starts_with(std::fs::canonicalize(ent.path())?) {
                    continue;
                }
                m
            } else {
                ent.metadata()?
            };
            if m.is_dir() {
                dirs.push(r.clone());
                stack.push((ent.path(), r));
            } else {
                files.push((ent.path(), r, m.len()));
            }
        }
    }
    Ok((dirs, files))
}

/// Crea en el servidor la carpeta y las que falten por encima (como mkdir -p).
pub async fn mkdir_p(l: &Live, dir: &str) -> CmdResult<()> {
    let s = l.sftp()?;
    if dir.is_empty() || s.try_exists(dir.to_string()).await.unwrap_or(false) {
        return Ok(());
    }
    let mut missing = vec![dir.to_string()];
    let mut cur = dir.to_string();
    while let Some(i) = cur.trim_end_matches('/').rfind('/') {
        cur = cur[..i].to_string();
        if cur.is_empty() || s.try_exists(cur.clone()).await.unwrap_or(false) {
            break;
        }
        missing.push(cur.clone());
    }
    for d in missing.into_iter().rev() {
        if !s.try_exists(d.clone()).await.unwrap_or(false) {
            s.create_dir(d.clone()).await.map_err(|e| E::msg(format!("«{d}»: {e}")))?;
        }
    }
    Ok(())
}

pub async fn run_transfer(l: &Live, req: &JobReq, p: &mut Progress, hooks: &Hooks<'_>) -> CmdResult<()> {
    if req.direction == "up" {
        upload(l, req, p, hooks).await
    } else {
        download(l, req, p, hooks).await
    }
}

/// Lleva la cuenta de bytes, avisa cada 200 ms y atiende pausa/cancelar.
struct Meter {
    start: std::time::Instant,
    last: std::time::Instant,
    moved: u64,
}

impl Meter {
    fn new() -> Self {
        let now = std::time::Instant::now();
        Meter { start: now, last: now, moved: 0 }
    }
    fn add(&mut self, n: usize, p: &mut Progress, hooks: &Hooks<'_>) -> CmdResult<()> {
        p.done += n as u64;
        self.moved += n as u64;
        check(hooks)?;
        if self.last.elapsed().as_millis() > 200 {
            let secs = self.start.elapsed().as_secs_f64().max(0.001);
            p.speed = (self.moved as f64 / secs) as u64;
            (hooks.emit)(p);
            self.last = std::time::Instant::now();
        }
        Ok(())
    }
}

async fn upload(l: &Live, req: &JobReq, p: &mut Progress, hooks: &Hooks<'_>) -> CmdResult<()> {
    use russh_sftp::protocol::OpenFlags;
    let local = Path::new(&req.local);
    let meta = std::fs::metadata(local).map_err(|e| E::io(&req.local, e))?;
    let (dirs, files) = if req.exact {
        let parent = sftp::parent(&req.remote);
        (vec![parent], vec![(local.to_path_buf(), req.remote.clone(), meta.len())])
    } else {
        let target = sftp::join(&req.remote, &name_of(&req.local));
        if meta.is_dir() {
            local_tree(local, &target).map_err(|e| E::io(&req.local, e))?
        } else {
            (vec![], vec![(local.to_path_buf(), target, meta.len())])
        }
    };
    p.total = files.iter().map(|f| f.2).sum();
    p.files_total = files.len() as u32;
    p.done = 0;
    p.files_done = 0;
    for d in dirs {
        mkdir_p(l, &d).await?;
    }
    let mut meter = Meter::new();
    for (src, dst, size) in files {
        // Al reanudar: lo que ya está entero se salta; lo que está a medias sigue.
        check(hooks)?;
        if req.resume && lock(&req.progress).finished.contains(&dst) {
            p.done += size;
            p.files_done += 1;
            continue;
        }
        let mut offset = 0u64;
        if req.resume && lock(&req.progress).is_partial(&dst, size) {
            if let Ok(m) = l.sftp()?.metadata(dst.clone()).await {
                offset = resume_at(m.size.unwrap_or(0), size);
            }
        }
        lock(&req.progress).partial = Some((dst.clone(), size));
        let mut fin = tokio::fs::File::open(&src).await.map_err(|e| E::io(&src.to_string_lossy(), e))?;
        let flags = if offset > 0 { OpenFlags::CREATE | OpenFlags::WRITE } else { OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE };
        let mut fout = l.sftp()?.open_with_flags(dst.clone(), flags).await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
        if offset > 0 {
            fin.seek(std::io::SeekFrom::Start(offset)).await?;
            fout.seek(std::io::SeekFrom::Start(offset)).await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
            p.done += offset;
        }
        let mut sent = offset;
        let mut buf = vec![0u8; CHUNK];
        loop {
            let n = fin.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            fout.write_all(&buf[..n]).await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
            sent += n as u64;
            if let Err(e) = meter.add(n, p, hooks) {
                let _ = fout.shutdown().await;
                return Err(e);
            }
        }
        fout.shutdown().await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
        let got = sftp::remote_size(l, &dst).await?;
        if got != sent {
            return Err(E::msg(format!("«{dst}» llegó con {got} bytes de {sent}")));
        }
        lock(&req.progress).finish(dst);
        p.files_done += 1;
    }
    Ok(())
}

/// Copia de un servidor a otro (1.5): se lee de uno y se escribe en el otro
/// por trozos, sin pasar por el disco de este equipo. Al reanudar se saltan
/// los archivos que ya están enteros y el que estaba a medias sigue.
async fn server_to_server(from: &Live, to: &Live, req: &JobReq, p: &mut Progress, hooks: &Hooks<'_>) -> CmdResult<()> {
    use russh_sftp::protocol::OpenFlags;
    let src_root = req.remote.clone();
    let meta = from.sftp()?.metadata(src_root.clone()).await.map_err(|e| E::msg(format!("«{src_root}»: {e}")))?;
    let target = sftp::join(&req.local, &name_of(&src_root));
    let mut dirs: Vec<String> = Vec::new();
    let mut files: Vec<(String, String, u64)> = Vec::new();
    if meta.is_dir() {
        let mut stack = vec![(src_root.clone(), target.clone(), vec![])];
        while let Some((sd, dd, chain)) = stack.pop() {
            check(hooks)?;
            dirs.push(dd.clone());
            for e in sftp::list(from, &sd).await? {
                let d = sftp::join(&dd, &e.name);
                if e.dir {
                    if let Some(c) = sftp::enter_dir(from, &e, &chain).await {
                        stack.push((e.path, d, c));
                    }
                } else {
                    files.push((e.path, d, e.size));
                }
            }
        }
    } else {
        dirs.push(req.local.clone());
        files.push((src_root.clone(), target, meta.size.unwrap_or(0)));
    }
    p.total = files.iter().map(|f| f.2).sum();
    p.files_total = files.len() as u32;
    p.done = 0;
    p.files_done = 0;
    for d in dirs {
        mkdir_p(to, &d).await?;
    }
    let mut meter = Meter::new();
    for (src, dst, size) in files {
        // Al reanudar: lo que ya está entero se salta; lo que está a medias sigue.
        check(hooks)?;
        if req.resume && lock(&req.progress).finished.contains(&dst) {
            p.done += size;
            p.files_done += 1;
            continue;
        }
        let mut offset = 0u64;
        if req.resume && lock(&req.progress).is_partial(&dst, size) {
            if let Ok(m) = to.sftp()?.metadata(dst.clone()).await {
                offset = resume_at(m.size.unwrap_or(0), size);
            }
        }
        lock(&req.progress).partial = Some((dst.clone(), size));
        let mut fin = from.sftp()?.open(src.clone()).await.map_err(|e| E::msg(format!("«{src}»: {e}")))?;
        let flags = if offset > 0 { OpenFlags::CREATE | OpenFlags::WRITE } else { OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE };
        let mut fout = to.sftp()?.open_with_flags(dst.clone(), flags).await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
        if offset > 0 {
            fin.seek(std::io::SeekFrom::Start(offset)).await.map_err(|e| E::msg(format!("«{src}»: {e}")))?;
            fout.seek(std::io::SeekFrom::Start(offset)).await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
            p.done += offset;
        }
        let mut buf = vec![0u8; CHUNK];
        loop {
            let n = fin.read(&mut buf).await.map_err(|e| E::msg(format!("«{src}»: {e}")))?;
            if n == 0 {
                break;
            }
            fout.write_all(&buf[..n]).await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
            if let Err(e) = meter.add(n, p, hooks) {
                let _ = fout.shutdown().await;
                return Err(e);
            }
        }
        fout.shutdown().await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
        lock(&req.progress).finish(dst);
        p.files_done += 1;
    }
    Ok(())
}

pub fn part_path(dst: &Path) -> PathBuf {
    let mut name = dst.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".drakode-part");
    dst.with_file_name(name)
}

async fn download(l: &Live, req: &JobReq, p: &mut Progress, hooks: &Hooks<'_>) -> CmdResult<()> {
    let remote = req.remote.clone();
    let meta = l.sftp()?.metadata(remote.clone()).await.map_err(|e| E::msg(format!("«{remote}»: {e}")))?;
    let mut files: Vec<(String, PathBuf, u64)> = Vec::new();
    if req.exact {
        let dst = PathBuf::from(&req.local);
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent).map_err(|e| E::io(&parent.to_string_lossy(), e))?;
        }
        files.push((remote.clone(), dst, meta.size.unwrap_or(0)));
    } else {
        let target = Path::new(&req.local).join(local_name(&name_of(&remote)));
        if meta.is_dir() {
            let mut stack = vec![(remote.clone(), target.clone(), vec![])];
            while let Some((rd, ld, chain)) = stack.pop() {
                check(hooks)?;
                std::fs::create_dir_all(&ld).map_err(|e| E::io(&ld.to_string_lossy(), e))?;
                for e in sftp::list(l, &rd).await? {
                    let lp = ld.join(local_name(&e.name));
                    if e.dir {
                        if let Some(c) = sftp::enter_dir(l, &e, &chain).await {
                            stack.push((e.path, lp, c));
                        }
                    } else {
                        files.push((e.path, lp, e.size));
                    }
                }
            }
        } else {
            files.push((remote.clone(), target, meta.size.unwrap_or(0)));
        }
    }
    p.total = files.iter().map(|f| f.2).sum();
    p.files_total = files.len() as u32;
    p.done = 0;
    p.files_done = 0;
    let mut meter = Meter::new();
    for (src, dst, size) in files {
        let tmp = part_path(&dst);
        let key = dst.to_string_lossy().to_string();
        check(hooks)?;
        if req.resume && lock(&req.progress).finished.contains(&key) {
            p.done += size;
            p.files_done += 1;
            continue;
        }
        let mut offset = 0u64;
        if req.resume && lock(&req.progress).is_partial(&key, size) {
            offset = resume_at(std::fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0), size);
        }
        lock(&req.progress).partial = Some((key.clone(), size));
        let mut fin = l.sftp()?.open(src.clone()).await.map_err(|e| E::msg(format!("«{src}»: {e}")))?;
        let mut fout = if offset > 0 {
            fin.seek(std::io::SeekFrom::Start(offset)).await.map_err(|e| E::msg(format!("«{src}»: {e}")))?;
            p.done += offset;
            let mut f = tokio::fs::OpenOptions::new().write(true).open(&tmp).await.map_err(|e| E::io(&tmp.to_string_lossy(), e))?;
            f.set_len(offset).await?;
            f.seek(std::io::SeekFrom::Start(offset)).await?;
            f
        } else {
            tokio::fs::File::create(&tmp).await.map_err(|e| E::io(&tmp.to_string_lossy(), e))?
        };
        let mut got = offset;
        let mut buf = vec![0u8; CHUNK];
        loop {
            let n = fin.read(&mut buf).await.map_err(|e| E::msg(format!("«{src}»: {e}")))?;
            if n == 0 {
                break;
            }
            fout.write_all(&buf[..n]).await?;
            got += n as u64;
            if let Err(e) = meter.add(n, p, hooks) {
                let _ = fout.flush().await;
                drop(fout);
                // Al cancelar se borra lo bajado; en pausa se deja para seguir.
                if e.code == "cancelled" {
                    let _ = std::fs::remove_file(&tmp);
                }
                return Err(e);
            }
        }
        fout.flush().await?;
        drop(fout);
        sftp::check_whole(l.sftp()?, &src, got, size).await?;
        // `rename` sustituye al que hubiera: si falla, el anterior sigue ahí.
        std::fs::rename(&tmp, &dst).map_err(|e| E::io(&dst.to_string_lossy(), e))?;
        lock(&req.progress).finish(key);
        p.files_done += 1;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_only_what_was_copied() {
        let mut c = Copied::default();
        assert!(!c.is_partial("/a", 10), "un archivo viejo del servidor no es una copia a medias");
        c.partial = Some(("/a".into(), 10));
        assert!(c.is_partial("/a", 10));
        assert!(!c.is_partial("/a", 11), "el origen ha cambiado: desde el principio");
        c.finish("/a".into());
        assert!(c.finished.contains("/a") && !c.is_partial("/a", 10));
        const MB: u64 = 1024 * 1024;
        assert_eq!(resume_at(3 * MB, 9 * MB), 2 * MB);
        assert_eq!(resume_at(10, 9 * MB), 0);
        assert_eq!(resume_at(10 * MB, 9 * MB), 0);
    }

    #[cfg(unix)]
    #[test]
    fn upload_tree_skips_loops() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir(d.path().join("sub")).unwrap();
        std::fs::write(d.path().join("sub/a.txt"), "a").unwrap();
        std::os::unix::fs::symlink(d.path(), d.path().join("sub/vuelta")).unwrap();
        std::os::unix::fs::symlink("/no/existe", d.path().join("roto")).unwrap();
        let (dirs, files) = local_tree(d.path(), "/r").unwrap();
        assert_eq!((dirs.len(), files.len()), (2, 1));
    }
}
