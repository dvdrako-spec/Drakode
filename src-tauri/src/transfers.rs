//! Cola de transferencias SFTP (subir y bajar), una a la vez, con progreso.
//! La interfaz recibe eventos "transfer" con el estado de cada elemento.

use crate::error::{CmdResult, E};
use crate::sftp::{self, Live, Sftp};
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Mutex, Notify};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobReq {
    pub conn_id: String,
    /// "up" (al servidor) o "down" (al equipo)
    pub direction: String,
    pub local: String,
    pub remote: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub id: u64,
    pub name: String,
    pub direction: String,
    pub dest: String,
    /// queued | running | done | error | cancelled
    pub state: String,
    pub done: u64,
    pub total: u64,
    pub message: String,
}

struct Job {
    id: u64,
    req: JobReq,
}

#[derive(Default)]
pub struct Transfers {
    queue: Mutex<VecDeque<Job>>,
    cancelled: Mutex<HashSet<u64>>,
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
        let mut q = t.queue.lock().await;
        for req in items {
            let id = t.next.fetch_add(1, Ordering::SeqCst) + 1;
            let (name, dest) = if req.direction == "up" { (name_of(&req.local), req.remote.clone()) } else { (name_of(&req.remote), req.local.clone()) };
            emit(&app, &Progress { id, name, direction: req.direction.clone(), dest, state: "queued".into(), done: 0, total: 0, message: String::new() });
            q.push_back(Job { id, req });
            ids.push(id);
        }
    }
    t.notify.notify_one();
    Ok(ids)
}

#[tauri::command]
pub async fn transfer_cancel(app: AppHandle, id: u64) -> CmdResult<()> {
    let t = app.state::<Arc<Transfers>>();
    t.cancelled.lock().await.insert(id);
    Ok(())
}

pub fn spawn_worker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let t = app.state::<Arc<Transfers>>().inner().clone();
        loop {
            let job = { t.queue.lock().await.pop_front() };
            let Some(job) = job else {
                t.notify.notified().await;
                continue;
            };
            run_job(&app, &t, job).await;
        }
    });
}

async fn run_job(app: &AppHandle, t: &Transfers, job: Job) {
    let up = job.req.direction == "up";
    let mut p = Progress {
        id: job.id,
        name: if up { name_of(&job.req.local) } else { name_of(&job.req.remote) },
        direction: job.req.direction.clone(),
        dest: if up { job.req.remote.clone() } else { job.req.local.clone() },
        state: "running".into(),
        done: 0,
        total: 0,
        message: String::new(),
    };
    if t.cancelled.lock().await.remove(&job.id) {
        p.state = "cancelled".into();
        emit(app, &p);
        return;
    }
    emit(app, &p);
    let sftp_state = app.state::<Sftp>();
    let res = match sftp_state.get(&job.req.conn_id).await {
        Err(e) => Err(e),
        Ok(live) => {
            if up {
                upload(app, t, &live, &job, &mut p).await
            } else {
                download(app, t, &live, &job, &mut p).await
            }
        }
    };
    match res {
        Ok(()) => p.state = "done".into(),
        Err(e) if e.code == "cancelled" => p.state = "cancelled".into(),
        Err(e) => {
            p.state = "error".into();
            p.message = e.message;
        }
    }
    emit(app, &p);
}

const CHUNK: usize = 256 * 1024;

/// Lista de (origen, destino, tamaño) para un árbol local.
/// (carpetas remotas que crear, archivos: (local, remoto, bytes)).
type LocalTree = (Vec<String>, Vec<(PathBuf, String, u64)>);

fn local_tree(root: &Path, remote_root: &str) -> std::io::Result<LocalTree> {
    let mut dirs = vec![remote_root.to_string()];
    let mut files = Vec::new();
    let mut stack = vec![(root.to_path_buf(), remote_root.to_string())];
    while let Some((ld, rd)) = stack.pop() {
        for ent in std::fs::read_dir(&ld)?.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            let r = sftp::join(&rd, &name);
            let m = ent.metadata()?;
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

async fn upload(app: &AppHandle, t: &Transfers, l: &Live, job: &Job, p: &mut Progress) -> CmdResult<()> {
    let local = Path::new(&job.req.local);
    let meta = std::fs::metadata(local).map_err(|e| E::io(&job.req.local, e))?;
    let target = sftp::join(&job.req.remote, &name_of(&job.req.local));
    let (dirs, files) = if meta.is_dir() {
        local_tree(local, &target).map_err(|e| E::io(&job.req.local, e))?
    } else {
        (vec![], vec![(local.to_path_buf(), target, meta.len())])
    };
    p.total = files.iter().map(|f| f.2).sum();
    for d in dirs {
        if !l.sftp()?.try_exists(d.clone()).await.unwrap_or(false) {
            l.sftp()?.create_dir(d.clone()).await.map_err(|e| E::msg(format!("«{d}»: {e}")))?;
        }
    }
    let mut last_emit = std::time::Instant::now();
    for (src, dst, _) in files {
        use russh_sftp::protocol::OpenFlags;
        let mut fin = tokio::fs::File::open(&src).await.map_err(|e| E::io(&src.to_string_lossy(), e))?;
        let mut fout = l
            .sftp()?
            .open_with_flags(dst.clone(), OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE)
            .await
            .map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
        let mut buf = vec![0u8; CHUNK];
        loop {
            let n = fin.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            fout.write_all(&buf[..n]).await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
            p.done += n as u64;
            if t.cancelled.lock().await.remove(&job.id) {
                let _ = fout.shutdown().await;
                return Err(E::code("cancelled", "Cancelado"));
            }
            if last_emit.elapsed().as_millis() > 200 {
                emit(app, p);
                last_emit = std::time::Instant::now();
            }
        }
        fout.shutdown().await.map_err(|e| E::msg(format!("«{dst}»: {e}")))?;
    }
    Ok(())
}

async fn download(app: &AppHandle, t: &Transfers, l: &Live, job: &Job, p: &mut Progress) -> CmdResult<()> {
    let remote = job.req.remote.clone();
    let meta = l.sftp()?.metadata(remote.clone()).await.map_err(|e| E::msg(format!("«{remote}»: {e}")))?;
    let target = Path::new(&job.req.local).join(name_of(&remote));
    let mut files: Vec<(String, PathBuf, u64)> = Vec::new();
    if meta.is_dir() {
        let mut stack = vec![(remote.clone(), target.clone())];
        while let Some((rd, ld)) = stack.pop() {
            std::fs::create_dir_all(&ld).map_err(|e| E::io(&ld.to_string_lossy(), e))?;
            for e in sftp::list(l, &rd).await? {
                let lp = ld.join(&e.name);
                if e.dir {
                    stack.push((e.path, lp));
                } else {
                    files.push((e.path, lp, e.size));
                }
            }
        }
    } else {
        files.push((remote.clone(), target, meta.size.unwrap_or(0)));
    }
    p.total = files.iter().map(|f| f.2).sum();
    let mut last_emit = std::time::Instant::now();
    for (src, dst, _) in files {
        let mut fin = l.sftp()?.open(src.clone()).await.map_err(|e| E::msg(format!("«{src}»: {e}")))?;
        let tmp = dst.with_extension("drakode-part");
        let mut fout = tokio::fs::File::create(&tmp).await.map_err(|e| E::io(&tmp.to_string_lossy(), e))?;
        let mut buf = vec![0u8; CHUNK];
        loop {
            let n = fin.read(&mut buf).await.map_err(|e| E::msg(format!("«{src}»: {e}")))?;
            if n == 0 {
                break;
            }
            fout.write_all(&buf[..n]).await?;
            p.done += n as u64;
            if t.cancelled.lock().await.remove(&job.id) {
                drop(fout);
                let _ = std::fs::remove_file(&tmp);
                return Err(E::code("cancelled", "Cancelado"));
            }
            if last_emit.elapsed().as_millis() > 200 {
                emit(app, p);
                last_emit = std::time::Instant::now();
            }
        }
        fout.flush().await?;
        drop(fout);
        if dst.exists() {
            let _ = std::fs::remove_file(&dst);
        }
        std::fs::rename(&tmp, &dst).map_err(|e| E::io(&dst.to_string_lossy(), e))?;
    }
    Ok(())
}
