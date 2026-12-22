//! Copia de configuración de un equipo: con un clic se bajan sus archivos
//! clave (y, si se quiere, la salida de algunos comandos) a
//! <carpeta>\<cliente>\<equipo>\<fecha_hora>\, con un resumen.txt.
//!
//! Qué se copia lo decide la lista de cada tipo de equipo (Ajustes ›
//! Conexiones). Las rutas que no existen se apuntan en el resumen y no paran
//! la copia.

use crate::error::{CmdResult, E};
use crate::sftp::{self, Live, Sftp};
use crate::term::safe;
use serde::{Deserialize, Serialize};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_BYTES: u64 = 300 * 1024 * 1024;
const MAX_FILES: u32 = 5000;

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

async fn fetch(l: &Live, remote: &str, local: &Path) -> CmdResult<u64> {
    if let Some(p) = local.parent() {
        std::fs::create_dir_all(p).map_err(|e| E::io(&p.to_string_lossy(), e))?;
    }
    let mut fin = l.sftp()?.open(remote.to_string()).await.map_err(|e| E::msg(format!("«{remote}»: {e}")))?;
    let mut fout = tokio::fs::File::create(local).await.map_err(|e| E::io(&local.to_string_lossy(), e))?;
    let mut buf = vec![0u8; 128 * 1024];
    let mut n_total = 0u64;
    loop {
        let n = fin.read(&mut buf).await.map_err(|e| E::msg(format!("«{remote}»: {e}")))?;
        if n == 0 {
            break;
        }
        fout.write_all(&buf[..n]).await?;
        n_total += n as u64;
    }
    fout.flush().await?;
    Ok(n_total)
}

pub async fn run(l: &Live, req: &BackupReq, dir: &Path) -> CmdResult<BackupReport> {
    std::fs::create_dir_all(dir).map_err(|e| E::io(&dir.to_string_lossy(), e))?;
    let mut rep = BackupReport { dir: dir.to_string_lossy().to_string(), ..Default::default() };
    let mut summary = String::new();
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    let _ = writeln!(summary, "Copia de configuración de {} ({}@{}:{})", req.host, l.conn.user, l.conn.host, l.conn.port);
    let _ = writeln!(summary, "Fecha: {now}\n");
    let _ = writeln!(summary, "Archivos:");
    'paths: for path in req.paths.iter().map(|p| p.trim()).filter(|p| !p.is_empty()) {
        let meta = match l.sftp()?.metadata(path.to_string()).await {
            Ok(m) => m,
            Err(_) => {
                rep.missing.push(path.to_string());
                let _ = writeln!(summary, "  (no existe) {path}");
                continue;
            }
        };
        let mut files: Vec<(String, u64)> = Vec::new();
        if meta.is_dir() {
            let mut stack = vec![(path.to_string(), vec![])];
            while let Some((d, chain)) = stack.pop() {
                match sftp::list(l, &d).await {
                    Ok(list) => {
                        for e in list {
                            if e.dir {
                                if let Some(c) = sftp::enter_dir(l, &e, &chain).await {
                                    stack.push((e.path, c));
                                }
                            } else {
                                files.push((e.path, e.size));
                            }
                        }
                    }
                    Err(e) => rep.errors.push(e.message),
                }
            }
        } else {
            files.push((path.to_string(), meta.size.unwrap_or(0)));
        }
        for (f, size) in files {
            if rep.files >= MAX_FILES || rep.bytes + size > MAX_BYTES {
                rep.errors.push(format!("Se paró en {} archivos / {} MB: es el límite de una copia", rep.files, rep.bytes / 1024 / 1024));
                break 'paths;
            }
            match fetch(l, &f, &local_for(dir, &f)).await {
                Ok(n) => {
                    rep.files += 1;
                    rep.bytes += n;
                    let _ = writeln!(summary, "  {f} ({n} bytes)");
                }
                Err(e) => {
                    let _ = writeln!(summary, "  (error) {f}: {}", e.message);
                    rep.errors.push(e.message);
                }
            }
        }
    }
    let cmds: Vec<&str> = req.commands.iter().map(|c| c.trim()).filter(|c| !c.is_empty()).collect();
    if !cmds.is_empty() {
        let _ = writeln!(summary, "\nComandos:");
        let cdir = dir.join("comandos");
        std::fs::create_dir_all(&cdir).map_err(|e| E::io(&cdir.to_string_lossy(), e))?;
        for (i, c) in cmds.iter().enumerate() {
            match sftp::exec(l, c, Duration::from_secs(60)).await {
                Ok(out) => {
                    let mut text = format!("$ {c}\n{}", out.output);
                    if out.timed_out {
                        text.push_str("\n[cortado: tardó más de 60 s]\n");
                    }
                    let name = cmd_file(i, c);
                    std::fs::write(cdir.join(&name), text).map_err(|e| E::io(&name, e))?;
                    rep.commands += 1;
                    let code = out.code.map(|c| c.to_string()).unwrap_or_else(|| "?".into());
                    let _ = writeln!(summary, "  {c}  → comandos\\{name} (código {code})");
                }
                Err(e) => {
                    let _ = writeln!(summary, "  (error) {c}: {}", e.message);
                    rep.errors.push(format!("{c}: {}", e.message));
                }
            }
        }
    }
    if !rep.errors.is_empty() {
        let _ = writeln!(summary, "\nAvisos:");
        for e in &rep.errors {
            let _ = writeln!(summary, "  {e}");
        }
    }
    std::fs::write(dir.join("resumen.txt"), summary.replace('\n', "\r\n")).map_err(|e| E::io("resumen.txt", e))?;
    Ok(rep)
}

#[tauri::command]
pub async fn config_backup(state: tauri::State<'_, Sftp>, req: BackupReq) -> CmdResult<BackupReport> {
    let l = state.get(&req.conn_id).await?;
    if req.paths.iter().all(|p| p.trim().is_empty()) && req.commands.iter().all(|c| c.trim().is_empty()) {
        return Err(E::msg("No hay nada que copiar: añade rutas o comandos para este tipo de equipo en Ajustes › Conexiones"));
    }
    let base = if req.base_dir.trim().is_empty() {
        dirs::document_dir().unwrap_or_else(std::env::temp_dir).join("Drakode").join("copias")
    } else {
        PathBuf::from(req.base_dir.trim())
    };
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H%M").to_string();
    let mut dir = backup_dir(&base, &req.client, &req.host, &stamp);
    // Dos copias en el mismo minuto: no se pisan.
    let mut n = 2;
    while dir.exists() {
        dir = backup_dir(&base, &req.client, &req.host, &format!("{stamp}_{n}"));
        n += 1;
    }
    run(&l, &req, &dir).await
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
}
