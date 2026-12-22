//! Sincronizar una carpeta de este equipo con una del servidor (como WinSCP).
//!
//! 1. `sync_plan` recorre las dos carpetas y devuelve lo que haría, sin tocar
//!    nada: la interfaz lo enseña como vista previa y se puede desmarcar.
//! 2. `sync_apply` borra lo que sobra (si se pidió) y manda a la cola de
//!    transferencias lo que hay que copiar, archivo a archivo.
//!
//! Se copia un archivo si falta en el destino, si su tamaño es distinto o si
//! el del origen es más reciente (con 2 s de margen: FAT y algunos equipos
//! redondean la hora).

use crate::error::{CmdResult, E};
use crate::sftp::{self, Live, Sftp};
use crate::transfers::{self, JobReq};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// Más de esto no se recorre (para no quedarse colgado en una carpeta enorme).
const MAX_FILES: usize = 20_000;
const SLACK_SECS: i64 = 2;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FileInfo {
    pub size: u64,
    pub mtime: i64,
}

pub type Tree = BTreeMap<String, FileInfo>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SyncAction {
    /// upload | download | deleteRemote | deleteLocal
    #[ts(type = "\"upload\" | \"download\" | \"deleteRemote\" | \"deleteLocal\"")]
    pub action: String,
    /// Ruta relativa con «/».
    pub rel: String,
    pub size: u64,
    /// new | newer | size | extra
    #[ts(type = "\"new\" | \"newer\" | \"size\" | \"extra\"")]
    pub reason: String,
}

#[derive(Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SyncPlan {
    pub actions: Vec<SyncAction>,
    pub local_files: u32,
    pub remote_files: u32,
    /// Iguales en los dos lados.
    pub same: u32,
    /// Se paró al llegar a MAX_FILES.
    pub truncated: bool,
}

/// Coincidencia sencilla con comodines * y ? (sin distinguir mayúsculas).
pub fn glob_match(pat: &str, text: &str) -> bool {
    let p: Vec<char> = pat.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti, mut star, mut mark) = (0usize, 0usize, None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// ¿Se deja fuera? Cada patrón se compara con el nombre y con la ruta relativa.
pub fn excluded(rel: &str, exclude: &[String]) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    name.ends_with(".drakode-part") || exclude.iter().map(|x| x.trim()).filter(|x| !x.is_empty()).any(|x| glob_match(x, name) || glob_match(x, rel))
}

pub fn local_tree(root: &Path, exclude: &[String]) -> std::io::Result<(Tree, bool)> {
    let mut out = Tree::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        for ent in std::fs::read_dir(&dir)? {
            // Un error no se salta: el archivo parecería «sobrante» en el otro lado.
            let ent = ent?;
            let name = ent.file_name().to_string_lossy().to_string();
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if excluded(&r, exclude) {
                continue;
            }
            let Ok(ft) = ent.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                stack.push((ent.path(), r));
            } else if let Ok(m) = ent.metadata() {
                let mtime = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs() as i64).unwrap_or(0);
                out.insert(r, FileInfo { size: m.len(), mtime });
                if out.len() >= MAX_FILES {
                    return Ok((out, true));
                }
            }
        }
    }
    Ok((out, false))
}

pub async fn remote_tree(l: &Live, root: &str, exclude: &[String]) -> CmdResult<(Tree, bool)> {
    let mut out = Tree::new();
    if !l.sftp()?.try_exists(root.to_string()).await.map_err(|e| E::msg(format!("«{root}»: {e}")))? {
        return Ok((out, false));
    }
    let mut stack = vec![(root.to_string(), String::new(), vec![])];
    while let Some((dir, rel, chain)) = stack.pop() {
        for e in sftp::list(l, &dir).await? {
            let r = if rel.is_empty() { e.name.clone() } else { format!("{rel}/{}", e.name) };
            if excluded(&r, exclude) {
                continue;
            }
            if e.dir {
                if let Some(c) = sftp::enter_dir(l, &e, &chain).await {
                    stack.push((e.path, r, c));
                }
            } else {
                out.insert(r, FileInfo { size: e.size, mtime: e.modified });
                if out.len() >= MAX_FILES {
                    return Ok((out, true));
                }
            }
        }
    }
    Ok((out, false))
}

/// Qué hacer para que `dst` quede como `src`. `up`: el origen es este equipo.
pub fn plan(src: &Tree, dst: &Tree, up: bool, delete_extra: bool) -> (Vec<SyncAction>, u32) {
    let copy = if up { "upload" } else { "download" };
    let mut out = Vec::new();
    let mut same = 0;
    for (rel, s) in src {
        let reason = match dst.get(rel) {
            None => "new",
            Some(d) if d.size != s.size => "size",
            Some(d) if s.mtime > d.mtime + SLACK_SECS => "newer",
            Some(_) => {
                same += 1;
                continue;
            }
        };
        out.push(SyncAction { action: copy.into(), rel: rel.clone(), size: s.size, reason: reason.into() });
    }
    if delete_extra {
        let del = if up { "deleteRemote" } else { "deleteLocal" };
        for (rel, d) in dst {
            if !src.contains_key(rel) {
                out.push(SyncAction { action: del.into(), rel: rel.clone(), size: d.size, reason: "extra".into() });
            }
        }
    }
    (out, same)
}

fn local_path(root: &str, rel: &str) -> PathBuf {
    rel.split('/').fold(PathBuf::from(root), |p, part| p.join(crate::fsops::local_name(part)))
}

#[tauri::command]
pub async fn sync_plan(
    state: tauri::State<'_, Sftp>,
    conn_id: String,
    local: String,
    remote: String,
    direction: String,
    delete_extra: bool,
    exclude: Vec<String>,
) -> CmdResult<SyncPlan> {
    let l = state.get(&conn_id).await?;
    let root = PathBuf::from(&local);
    if !root.is_dir() {
        return Err(E::msg(format!("No existe la carpeta «{local}»")));
    }
    let ex = exclude.clone();
    let (lt, lcut) = tokio::task::spawn_blocking(move || local_tree(&root, &ex)).await.map_err(|e| E::msg(e.to_string()))?.map_err(|e| E::io(&local, e))?;
    let up = direction == "up";
    // Bajar de una carpeta que no existe con «borrar lo que sobra» vaciaría la de aquí.
    if !up && !l.sftp()?.try_exists(remote.clone()).await.map_err(|e| E::msg(format!("«{remote}»: {e}")))? {
        return Err(E::msg(format!("No existe la carpeta «{remote}» en el servidor")));
    }
    let (rt, rcut) = remote_tree(&l, &remote, &exclude).await?;
    // Con la lista a medias no se sabe qué sobra: no se propone borrar nada.
    let delete_extra = delete_extra && !lcut && !rcut;
    let (actions, same) = if up { plan(&lt, &rt, true, delete_extra) } else { plan(&rt, &lt, false, delete_extra) };
    Ok(SyncPlan { actions, local_files: lt.len() as u32, remote_files: rt.len() as u32, same, truncated: lcut || rcut })
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SyncApplied {
    /// Elementos mandados a la cola de transferencias.
    pub queued: u32,
    pub deleted: u32,
    pub errors: Vec<String>,
}

/// Aplica las acciones elegidas: borra lo que sobra y encola las copias.
#[tauri::command]
pub async fn sync_apply(app: AppHandle, conn_id: String, local: String, remote: String, actions: Vec<SyncAction>) -> CmdResult<SyncApplied> {
    let l = app.state::<Sftp>().get(&conn_id).await?;
    let mut deleted = 0;
    let mut errors = Vec::new();
    let mut jobs = Vec::new();
    for a in actions {
        if a.rel.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
            errors.push(format!("Ruta no válida: «{}»", a.rel));
            continue;
        }
        let lp = local_path(&local, &a.rel);
        let rp = sftp::join(&remote, &a.rel);
        match a.action.as_str() {
            "upload" => jobs.push(JobReq {
                conn_id: conn_id.clone(),
                direction: "up".into(),
                local: lp.to_string_lossy().to_string(),
                remote: rp,
                exact: true,
                resume: false,
                ..Default::default()
            }),
            "download" => jobs.push(JobReq {
                conn_id: conn_id.clone(),
                direction: "down".into(),
                local: lp.to_string_lossy().to_string(),
                remote: rp,
                exact: true,
                resume: false,
                ..Default::default()
            }),
            "deleteRemote" => match l.sftp()?.remove_file(rp.clone()).await {
                Ok(()) => deleted += 1,
                Err(e) => errors.push(format!("«{rp}»: {e}")),
            },
            "deleteLocal" => match trash::delete(&lp) {
                Ok(()) => deleted += 1,
                Err(e) => errors.push(format!("«{}»: {e}", lp.to_string_lossy())),
            },
            other => errors.push(format!("Acción desconocida «{other}»")),
        }
    }
    let queued = jobs.len() as u32;
    if !jobs.is_empty() {
        transfers::transfer_enqueue(app.clone(), jobs).await?;
    }
    Ok(SyncApplied { queued, deleted, errors })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(items: &[(&str, u64, i64)]) -> Tree {
        items.iter().map(|(r, s, m)| (r.to_string(), FileInfo { size: *s, mtime: *m })).collect()
    }

    #[test]
    fn plan_upload() {
        let local = tree(&[("a.txt", 10, 100), ("b.txt", 5, 200), ("sub/c.cfg", 7, 300), ("same.txt", 3, 50), ("fat.txt", 3, 51)]);
        let remote = tree(&[("b.txt", 5, 100), ("sub/c.cfg", 8, 900), ("same.txt", 3, 60), ("fat.txt", 3, 50), ("viejo.log", 1, 1)]);
        let (acts, same) = plan(&local, &remote, true, false);
        let got: Vec<(&str, &str, &str)> = acts.iter().map(|a| (a.action.as_str(), a.rel.as_str(), a.reason.as_str())).collect();
        assert_eq!(got, vec![("upload", "a.txt", "new"), ("upload", "b.txt", "newer"), ("upload", "sub/c.cfg", "size")]);
        assert_eq!(same, 2);
        let (acts, _) = plan(&local, &remote, true, true);
        assert_eq!(acts.last().unwrap(), &SyncAction { action: "deleteRemote".into(), rel: "viejo.log".into(), size: 1, reason: "extra".into() });
    }

    #[test]
    fn plan_download() {
        let remote = tree(&[("x", 1, 10)]);
        let local = tree(&[("y", 1, 10)]);
        let (acts, _) = plan(&remote, &local, false, true);
        assert_eq!(acts.iter().map(|a| a.action.as_str()).collect::<Vec<_>>(), vec!["download", "deleteLocal"]);
    }

    #[test]
    fn globs() {
        assert!(glob_match("*.log", "messages.LOG"));
        assert!(glob_match("core.*", "core.1234"));
        assert!(glob_match("tmp/*", "tmp/a/b"));
        assert!(!glob_match("*.log", "a.log.gz"));
        assert!(glob_match("a?c", "abc"));
        assert!(excluded("x/y.drakode-part", &[]));
        assert!(excluded("logs/a.log", &["*.log".into()]));
        assert!(excluded("logs/a.txt", &["logs/*".into()]));
        assert!(!excluded("a.txt", &["".into(), "*.log".into()]));
    }

    #[test]
    fn local_walk() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("sub/deep")).unwrap();
        std::fs::write(d.path().join("a.txt"), "hola").unwrap();
        std::fs::write(d.path().join("sub/deep/b.cfg"), "x").unwrap();
        std::fs::write(d.path().join("sub/c.log"), "x").unwrap();
        let (t, cut) = local_tree(d.path(), &["*.log".into()]).unwrap();
        assert!(!cut);
        assert_eq!(t.keys().cloned().collect::<Vec<_>>(), vec!["a.txt", "sub/deep/b.cfg"]);
        assert_eq!(t["a.txt"].size, 4);
    }
}
