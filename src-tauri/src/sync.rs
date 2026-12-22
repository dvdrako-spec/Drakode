//! Sincronizar una carpeta de este equipo con una del servidor (como WinSCP).
//!
//! 1. `sync_plan` recorre las dos carpetas y devuelve lo que haría, sin tocar
//!    nada: la interfaz lo enseña como vista previa y se puede desmarcar.
//! 2. `sync_apply` manda a la cola de transferencias lo que se eligió copiar.
//! 3. Borrar lo que sobra es lo último (2.3.1): solo si todas las copias han
//!    acabado bien, se ha vuelto a mirar las dos carpetas y siguen siendo las
//!    de la vista previa. Ante cualquier duda no se borra nada.
//!
//! Se copia un archivo si falta en el destino, si su tamaño es distinto o si
//! el del origen es más reciente (con 2 s de margen: FAT y algunos equipos
//! redondean la hora).

use crate::error::{lock, CmdResult, E};
use crate::sftp::{self, Live, Sftp};
use crate::transfers::{self, End, JobReq};
use serde::Serialize;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

/// Más de esto no se recorre (para no quedarse colgado en una carpeta enorme).
const MAX_FILES: usize = 20_000;
const SLACK_SECS: i64 = 2;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FileInfo {
    pub size: u64,
    pub mtime: i64,
}

pub type Tree = BTreeMap<String, FileInfo>;

/// Lo que hay en una carpeta y lo que no se ha podido saber de ella.
#[derive(Debug, Clone, Default)]
pub struct Walk {
    pub tree: Tree,
    /// Se paró al llegar a MAX_FILES.
    pub truncated: bool,
    /// Enlaces que no se siguen: lo que lleve su nombre en el otro lado no sobra.
    pub skipped: Vec<String>,
    /// No se pudieron leer: con uno solo ya no se sabe qué sobra.
    pub unknown: Vec<String>,
}

impl Walk {
    fn complete(&self) -> bool {
        !self.truncated && self.unknown.is_empty()
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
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
    /// Con esto se aplica: lo que se copia y se borra sale de este plan.
    pub id: String,
    pub actions: Vec<SyncAction>,
    pub local_files: u32,
    pub remote_files: u32,
    /// Iguales en los dos lados.
    pub same: u32,
    /// Se paró al llegar a MAX_FILES.
    pub truncated: bool,
    /// Por qué no se propone borrar nada, si se pidió («» si no hay problema).
    pub no_delete: String,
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

pub fn local_tree(root: &Path, exclude: &[String]) -> std::io::Result<Walk> {
    let mut out = Walk::default();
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
            let m = match ent.file_type() {
                Ok(t) if t.is_symlink() => {
                    out.skipped.push(r);
                    continue;
                }
                Ok(t) if t.is_dir() => {
                    stack.push((ent.path(), r));
                    continue;
                }
                Ok(_) => ent.metadata(),
                Err(e) => Err(e),
            };
            let Ok(m) = m else {
                out.unknown.push(r);
                continue;
            };
            out.tree.insert(r, FileInfo { size: m.len(), mtime: crate::fsops::modified_secs(&m) });
            if out.tree.len() >= MAX_FILES {
                out.truncated = true;
                return Ok(out);
            }
        }
    }
    Ok(out)
}

pub async fn remote_tree(l: &Live, root: &str, exclude: &[String]) -> CmdResult<Walk> {
    let mut out = Walk::default();
    if !l.sftp()?.try_exists(root.to_string()).await.map_err(|e| E::msg(format!("«{root}»: {e}")))? {
        return Ok(out);
    }
    let mut stack = vec![(root.to_string(), String::new(), vec![])];
    while let Some((dir, rel, chain)) = stack.pop() {
        for e in sftp::list(l, &dir).await? {
            let r = if rel.is_empty() { e.name.clone() } else { format!("{rel}/{}", e.name) };
            if excluded(&r, exclude) {
                continue;
            }
            if e.dir {
                match sftp::enter_dir(l, &e, &chain).await {
                    Some(c) => stack.push((e.path, r, c)),
                    None => out.skipped.push(r),
                }
            } else {
                out.tree.insert(r, FileInfo { size: e.size, mtime: e.modified });
                if out.tree.len() >= MAX_FILES {
                    out.truncated = true;
                    return Ok(out);
                }
            }
        }
    }
    Ok(out)
}

/// El nombre con el que un archivo acaba en un disco de Windows: «a:b» se
/// guarda como «a_b», y «LEEME» y «leeme» son el mismo.
fn folded(rel: &str) -> String {
    rel.split('/').map(crate::fsops::local_name).collect::<Vec<_>>().join("/").to_lowercase()
}

/// Qué hacer para que `dst` quede como `src`. `up`: el origen es este equipo.
/// Sin las dos listas completas no se propone borrar nada.
pub fn plan(src: &Walk, dst: &Walk, up: bool, delete_extra: bool) -> (Vec<SyncAction>, u32) {
    let copy = if up { "upload" } else { "download" };
    let mut out = Vec::new();
    let mut same = 0;
    for (rel, s) in &src.tree {
        let reason = match dst.tree.get(rel) {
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
    if delete_extra && src.complete() && dst.complete() {
        let del = if up { "deleteRemote" } else { "deleteLocal" };
        // No sobra lo que está en el origen con otras mayúsculas o detrás de un enlace.
        let known: HashSet<String> = src.tree.keys().map(|r| folded(r)).collect();
        let links: Vec<String> = src.skipped.iter().map(|r| folded(r)).collect();
        for (rel, d) in &dst.tree {
            let f = folded(rel);
            if !known.contains(&f) && !links.iter().any(|l| f == *l || f.strip_prefix(l.as_str()).is_some_and(|x| x.starts_with('/'))) {
                out.push(SyncAction { action: del.into(), rel: rel.clone(), size: d.size, reason: "extra".into() });
            }
        }
    }
    (out, same)
}

/// Un plan ya enseñado: lo que había en los dos lados cuando se hizo.
#[derive(Clone)]
pub struct Reviewed {
    pub conn_id: String,
    pub local: String,
    pub remote: String,
    pub up: bool,
    pub exclude: Vec<String>,
    /// Las dos carpetas de verdad (por si una cambia de sitio).
    pub roots: (PathBuf, String),
    pub src: Walk,
    pub dst: Walk,
    pub actions: Vec<SyncAction>,
}

/// Los últimos planes enseñados. Cada uno se aplica una sola vez.
#[derive(Default)]
pub struct Plans(Mutex<VecDeque<(String, Reviewed)>>);

async fn look(l: &Live, local: &str, remote: &str, exclude: &[String]) -> CmdResult<((PathBuf, String), Walk, Walk)> {
    let (root, ex) = (PathBuf::from(local), exclude.to_vec());
    let (real, lt) = tokio::task::spawn_blocking(move || Ok((std::fs::canonicalize(&root)?, local_tree(&root, &ex)?)))
        .await
        .map_err(|e| E::msg(e.to_string()))?
        .map_err(|e: std::io::Error| E::io(local, e))?;
    let rt = remote_tree(l, remote, exclude).await?;
    // Al subir, la carpeta del servidor puede no existir todavía.
    let rreal = l.sftp()?.canonicalize(remote).await.map(|p| p.to_string()).unwrap_or_else(|_| remote.to_string());
    Ok(((real, rreal), lt, rt))
}

/// Compara las dos carpetas sin tocar nada.
pub async fn review(l: &Live, conn_id: &str, local: &str, remote: &str, up: bool, delete_extra: bool, exclude: &[String]) -> CmdResult<(Reviewed, u32)> {
    if !Path::new(local).is_dir() {
        return Err(E::msg(format!("No existe la carpeta «{local}»")));
    }
    // Bajar de una carpeta que no existe con «borrar lo que sobra» vaciaría la de aquí.
    if !up && !l.sftp()?.try_exists(remote.to_string()).await.map_err(|e| E::msg(format!("«{remote}»: {e}")))? {
        return Err(E::msg(format!("No existe la carpeta «{remote}» en el servidor")));
    }
    let (roots, lt, rt) = look(l, local, remote, exclude).await?;
    let (src, dst) = if up { (lt, rt) } else { (rt, lt) };
    let (actions, same) = plan(&src, &dst, up, delete_extra);
    let r = Reviewed { conn_id: conn_id.into(), local: local.into(), remote: remote.into(), up, exclude: exclude.to_vec(), roots, src, dst, actions };
    Ok((r, same))
}

fn local_path(root: &str, rel: &str) -> PathBuf {
    rel.split('/').fold(PathBuf::from(root), |p, part| p.join(crate::fsops::local_name(part)))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sync_plan(
    state: tauri::State<'_, Sftp>,
    plans: tauri::State<'_, Plans>,
    conn_id: String,
    local: String,
    remote: String,
    direction: String,
    delete_extra: bool,
    exclude: Vec<String>,
) -> CmdResult<SyncPlan> {
    let l = state.get(&conn_id).await?;
    let up = direction == "up";
    let (r, same) = review(&l, &conn_id, &local, &remote, up, delete_extra, &exclude).await?;
    let (lt, rt) = if up { (&r.src, &r.dst) } else { (&r.dst, &r.src) };
    let truncated = lt.truncated || rt.truncated;
    let no_delete = match lt.unknown.iter().chain(&rt.unknown).next() {
        _ if !delete_extra => String::new(),
        Some(f) => format!("No se borrará nada: no se ha podido leer «{f}» y no es seguro saber qué sobra."),
        None if truncated => "No se borrará nada: la lista de archivos no está completa.".into(),
        None => String::new(),
    };
    let out = SyncPlan {
        id: sftp::new_id(),
        actions: r.actions.clone(),
        local_files: lt.tree.len() as u32,
        remote_files: rt.tree.len() as u32,
        same,
        truncated,
        no_delete,
    };
    let mut q = lock(&plans.0);
    q.push_back((out.id.clone(), r));
    if q.len() > 6 {
        q.pop_front();
    }
    Ok(out)
}

/// Cómo va una sincronización. Llega a la interfaz con el evento «sync».
#[derive(Debug, Clone, Default, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SyncProgress {
    pub id: String,
    /// copying | checking | deleting | done | stopped (no se borró lo pedido)
    #[ts(type = "\"copying\" | \"checking\" | \"deleting\" | \"done\" | \"stopped\"")]
    pub state: String,
    /// Copias que aún no han acabado.
    pub queued: u32,
    pub copied: u32,
    pub failed: u32,
    pub cancelled: u32,
    /// Cambios de la vista previa que se desmarcaron.
    pub skipped: u32,
    pub deleted: u32,
    /// Borrados pedidos que no se han hecho.
    pub kept: u32,
    pub errors: Vec<String>,
}

fn is_delete(a: &SyncAction) -> bool {
    a.reason == "extra"
}

fn jobs(r: &Reviewed, chosen: &[SyncAction]) -> Vec<JobReq> {
    chosen
        .iter()
        .filter(|a| !is_delete(a))
        .map(|a| JobReq {
            conn_id: r.conn_id.clone(),
            direction: if r.up { "up" } else { "down" }.into(),
            local: local_path(&r.local, &a.rel).to_string_lossy().to_string(),
            remote: sftp::join(&r.remote, &a.rel),
            exact: true,
            ..Default::default()
        })
        .collect()
}

/// ¿Lo que hay ahora es lo que se revisó? `copied`: las copias ya se han hecho
/// y tienen que estar en el destino. Devuelve el motivo si algo no cuadra.
fn still_valid(r: &Reviewed, chosen: &[SyncAction], src: &Walk, dst: &Walk, copied: bool) -> Result<(), String> {
    if !src.complete() || !dst.complete() {
        return Err("no se han podido leer enteras las dos carpetas".into());
    }
    if let Some(f) = src.tree.keys().find(|k| !r.src.tree.contains_key(*k)).or_else(|| r.src.tree.keys().find(|k| !src.tree.contains_key(*k))) {
        return Err(format!("«{f}» ha aparecido o desaparecido en el origen desde la comparación"));
    }
    let set = |w: &Walk| w.skipped.iter().cloned().collect::<HashSet<_>>();
    if set(src) != set(&r.src) {
        return Err("los enlaces del origen han cambiado desde la comparación".into());
    }
    for a in chosen {
        let (now, was) = if is_delete(a) { (dst.tree.get(&a.rel), r.dst.tree.get(&a.rel)) } else { (src.tree.get(&a.rel), r.src.tree.get(&a.rel)) };
        if now != was {
            return Err(format!("«{}» ha cambiado desde la comparación", a.rel));
        }
        if copied && !is_delete(a) && dst.tree.get(&a.rel).map(|d| d.size) != now.map(|s| s.size) {
            return Err(format!("«{}» no ha quedado igual en el destino", a.rel));
        }
    }
    Ok(())
}

/// Vuelve a mirar las dos carpetas y comprueba que el plan sigue valiendo.
async fn recheck(l: &Live, r: &Reviewed, chosen: &[SyncAction], copied: bool) -> CmdResult<()> {
    let (roots, lt, rt) = look(l, &r.local, &r.remote, &r.exclude).await?;
    if roots != r.roots {
        return Err(E::code("stale_plan", "una de las carpetas ya no es la misma que se comparó"));
    }
    let (src, dst) = if r.up { (lt, rt) } else { (rt, lt) };
    still_valid(r, chosen, &src, &dst, copied).map_err(|e| E::code("stale_plan", e))
}

/// Borra un archivo que sobra si sigue siendo el que se revisó.
async fn delete_one(l: &Live, r: &Reviewed, rel: &str) -> CmdResult<()> {
    let was = r.dst.tree.get(rel).copied();
    let changed = E::msg(format!("«{rel}» ha cambiado: no se borra"));
    if r.up {
        let rp = sftp::join(&r.remote, rel);
        let m = l.sftp()?.metadata(rp.clone()).await;
        // De un enlace roto solo se puede mirar el propio enlace.
        let m = if m.is_err() { l.sftp()?.symlink_metadata(rp.clone()).await } else { m };
        let m = m.map_err(|e| E::msg(format!("«{rp}»: {e}")))?;
        if m.is_dir() || Some(FileInfo { size: m.size.unwrap_or(0), mtime: m.mtime.unwrap_or(0) as i64 }) != was {
            return Err(changed);
        }
        return l.sftp()?.remove_file(rp.clone()).await.map_err(|e| E::msg(format!("«{rp}»: {e}")));
    }
    let lp = local_path(&r.local, rel);
    tokio::task::spawn_blocking(move || {
        let m = std::fs::symlink_metadata(&lp).map_err(|e| E::io(&lp.to_string_lossy(), e))?;
        if !m.is_file() || Some(FileInfo { size: m.len(), mtime: crate::fsops::modified_secs(&m) }) != was {
            return Err(changed);
        }
        trash::delete(&lp).map_err(|e| E::msg(format!("«{}»: {e}", lp.display())))
    })
    .await
    .map_err(|e| E::msg(e.to_string()))?
}

/// Tras las copias: comprueba y borra, o explica por qué no. `ends` tiene que
/// traer el final de todas las copias pedidas.
pub async fn finish(
    l: CmdResult<&Live>,
    r: &Reviewed,
    chosen: &[SyncAction],
    ends: &[End],
    mut p: SyncProgress,
    report: impl Fn(&SyncProgress),
) -> SyncProgress {
    let dels: Vec<&SyncAction> = chosen.iter().filter(|a| is_delete(a)).collect();
    p.kept = dels.len() as u32;
    p.state = "done".into();
    if dels.is_empty() {
        return p;
    }
    let stop = |mut p: SyncProgress, why: String| {
        p.state = "stopped".into();
        p.errors.push(format!("No se ha borrado nada: {why}. Compara otra vez."));
        p
    };
    let good = ends.iter().filter(|e| e.state == "done").count();
    if good != chosen.len() - dels.len() || good != ends.len() {
        return stop(p, "no todas las copias han llegado bien".into());
    }
    let l = match l {
        Ok(l) => l,
        Err(e) => return stop(p, e.message),
    };
    p.state = "checking".into();
    report(&p);
    if let Err(e) = recheck(l, r, chosen, true).await {
        return stop(p, e.message);
    }
    p.state = "deleting".into();
    report(&p);
    for a in dels {
        match delete_one(l, r, &a.rel).await {
            Ok(()) => {
                p.deleted += 1;
                p.kept -= 1;
            }
            Err(e) => p.errors.push(e.message),
        }
        if p.deleted % 20 == 0 {
            report(&p);
        }
    }
    p.state = if p.kept == 0 { "done" } else { "stopped" }.into();
    p
}

/// Aplica lo elegido de un plan (posiciones en `actions`). Vuelve en cuanto las
/// copias están en la cola; lo demás se cuenta con el evento «sync».
#[tauri::command]
pub async fn sync_apply(app: AppHandle, plan_id: String, chosen: Vec<usize>) -> CmdResult<SyncProgress> {
    let found = {
        let plans = app.state::<Plans>();
        let mut q = lock(&plans.0);
        q.iter().position(|(id, _)| *id == plan_id).and_then(|i| q.remove(i))
    };
    let Some((_, r)) = found else {
        return Err(E::code("stale_plan", "La comparación ha caducado: compara otra vez"));
    };
    let l = app.state::<Sftp>().get(&r.conn_id).await?;
    let picked: HashSet<usize> = chosen.into_iter().collect();
    let sel: Vec<SyncAction> = r.actions.iter().enumerate().filter(|(i, _)| picked.contains(i)).map(|(_, a)| a.clone()).collect();
    if let Some(a) = sel.iter().find(|a| a.rel.split('/').any(|p| p.is_empty() || p == "." || p == "..")) {
        return Err(E::msg(format!("Ruta no válida: «{}»", a.rel)));
    }
    if sel.iter().any(is_delete) {
        recheck(&l, &r, &sel, false).await?;
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut jobs = jobs(&r, &sel);
    let total = jobs.len();
    for j in &mut jobs {
        j.on_end = Some(tx.clone());
    }
    drop(tx);
    let mut p =
        SyncProgress { id: plan_id, state: "copying".into(), queued: total as u32, skipped: (r.actions.len() - sel.len()) as u32, ..Default::default() };
    if total > 0 {
        transfers::transfer_enqueue(app.clone(), jobs).await?;
    }
    let first = p.clone();
    tauri::async_runtime::spawn(async move {
        let mut ends: Vec<End> = Vec::new();
        while ends.len() < total {
            let Some(e) = rx.recv().await else { break };
            // Una que falló y se reintenta a mano ya se contó.
            if ends.iter().any(|x| x.id == e.id) {
                continue;
            }
            p.queued -= 1;
            match e.state.as_str() {
                "done" => p.copied += 1,
                "cancelled" => p.cancelled += 1,
                _ => {
                    p.failed += 1;
                    p.errors.push(format!("{}: {}", e.name, e.message));
                }
            }
            ends.push(e);
            let _ = app.emit("sync", &p);
        }
        // Puede haberse reconectado mientras copiaba.
        let l = app.state::<Sftp>().get(&r.conn_id).await;
        let live = l.as_ref().map(|l| &**l).map_err(|e| E::code(&e.code, e.message.clone()));
        let p = finish(live, &r, &sel, &ends, p, |p| {
            let _ = app.emit("sync", p);
        })
        .await;
        let _ = app.emit("sync", &p);
    });
    Ok(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(items: &[(&str, u64, i64)]) -> Walk {
        Walk { tree: items.iter().map(|(r, s, m)| (r.to_string(), FileInfo { size: *s, mtime: *m })).collect(), ..Default::default() }
    }

    #[test]
    fn doubtful_lists_never_delete() {
        let src = tree(&[("a", 1, 1), ("LEEME.txt", 1, 1), ("a:b", 1, 1)]);
        let dst = tree(&[("a", 1, 1), ("leeme.TXT", 1, 1), ("sobra", 1, 1), ("enlace/x", 1, 1), ("enlace2", 1, 1)]);
        let dels = |s: &Walk, d: &Walk| plan(s, d, false, true).0.into_iter().filter(is_delete).map(|a| a.rel).collect::<Vec<_>>();
        assert_eq!(dels(&src, &dst), vec!["enlace/x", "enlace2", "sobra"], "otras mayúsculas no es sobrar");
        // Detrás de un enlace que no se sigue tampoco.
        assert_eq!(dels(&Walk { skipped: vec!["enlace".into()], ..src.clone() }, &dst), vec!["enlace2", "sobra"]);
        for bad in [Walk { truncated: true, ..src.clone() }, Walk { unknown: vec!["z".into()], ..src.clone() }] {
            assert!(dels(&bad, &dst).is_empty());
            assert!(dels(&src, &Walk { tree: dst.tree.clone(), ..bad }).is_empty());
        }
    }

    #[test]
    fn stale_plans_are_refused() {
        let src = tree(&[("a", 1, 10), ("b", 2, 10)]);
        let dst = tree(&[("b", 2, 10), ("sobra", 3, 5)]);
        let (actions, _) = plan(&src, &dst, true, true);
        assert_eq!(actions.len(), 2);
        let r = Reviewed {
            conn_id: String::new(),
            local: String::new(),
            remote: String::new(),
            up: true,
            exclude: vec![],
            roots: Default::default(),
            src: src.clone(),
            dst: dst.clone(),
            actions: actions.clone(),
        };
        let after = tree(&[("a", 1, 99), ("b", 2, 10), ("sobra", 3, 5)]);
        let ok = |s: &Walk, d: &Walk, copied| still_valid(&r, &actions, s, d, copied).is_ok();
        assert!(ok(&src, &dst, false) && ok(&src, &after, true));
        assert!(!ok(&src, &dst, true), "falta la copia");
        assert!(!ok(&src, &tree(&[("a", 0, 99), ("b", 2, 10), ("sobra", 3, 5)]), true), "copia incompleta");
        assert!(!ok(&tree(&[]), &after, true), "el origen se ha quedado vacío");
        assert!(!ok(&tree(&[("a", 1, 10), ("b", 2, 10), ("sobra", 3, 5)]), &after, true), "ya no sobra");
        assert!(!ok(&tree(&[("a", 1, 11), ("b", 2, 10)]), &after, true), "el origen cambió mientras se copiaba");
        assert!(!ok(&src, &tree(&[("a", 1, 99), ("b", 2, 10), ("sobra", 3, 6)]), true), "lo que se iba a borrar ha cambiado");
        assert!(!ok(&Walk { unknown: vec!["x".into()], ..src.clone() }, &after, true));
        assert!(!ok(&src, &Walk { truncated: true, ..after.clone() }, true));
        assert!(!ok(&Walk { skipped: vec!["sobra".into()], ..src.clone() }, &after, true));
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
        let w = local_tree(d.path(), &["*.log".into()]).unwrap();
        assert!(w.complete());
        let t = w.tree;
        assert_eq!(t.keys().cloned().collect::<Vec<_>>(), vec!["a.txt", "sub/deep/b.cfg"]);
        assert_eq!(t["a.txt"].size, 4);
    }
}
