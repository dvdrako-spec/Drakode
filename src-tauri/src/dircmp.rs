//! Comparar dos carpetas (1.5) y leer trozos de archivos binarios para el
//! visor hexadecimal. Cada lado puede ser una carpeta de este equipo o de
//! cualquier servidor conectado (`conn` vacío = este equipo).

use crate::error::{CmdResult, E};
use crate::sftp::Sftp;
use crate::sync::{self, Tree};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Side {
    /// Id de la conexión SSH, o vacío para este equipo.
    pub conn: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CmpItem {
    pub rel: String,
    /// "left" (solo a la izquierda) | "right" | "diff" | "same"
    #[ts(type = "\"left\" | \"right\" | \"diff\" | \"same\"")]
    pub state: String,
    pub left_size: u64,
    pub right_size: u64,
    pub left_mtime: i64,
    pub right_mtime: i64,
}

#[derive(Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CmpResult {
    pub items: Vec<CmpItem>,
    pub truncated: bool,
}

/// Compara por tamaño y fecha (2 s de margen). Con `content`, los de igual
/// tamaño y fecha distinta se marcan iguales si el contenido coincide (lo
/// decide quien llama, aquí solo se clasifica).
pub fn classify(l: &Tree, r: &Tree) -> Vec<CmpItem> {
    let mut out = Vec::new();
    for (rel, a) in l {
        let item = match r.get(rel) {
            None => CmpItem { rel: rel.clone(), state: "left".into(), left_size: a.size, right_size: 0, left_mtime: a.mtime, right_mtime: 0 },
            Some(b) => {
                let same = a.size == b.size && (a.mtime - b.mtime).abs() <= 2;
                CmpItem {
                    rel: rel.clone(),
                    state: if same { "same" } else { "diff" }.into(),
                    left_size: a.size,
                    right_size: b.size,
                    left_mtime: a.mtime,
                    right_mtime: b.mtime,
                }
            }
        };
        out.push(item);
    }
    for (rel, b) in r {
        if !l.contains_key(rel) {
            out.push(CmpItem { rel: rel.clone(), state: "right".into(), left_size: 0, right_size: b.size, left_mtime: 0, right_mtime: b.mtime });
        }
    }
    out.sort_by(|a, b| a.rel.cmp(&b.rel));
    out
}

/// La lista y si está a medias.
fn cut(w: sync::Walk) -> (Tree, bool) {
    let part = w.truncated || !w.unknown.is_empty();
    (w.tree, part)
}

async fn tree(state: &Sftp, side: &Side, exclude: &[String]) -> CmdResult<(Tree, bool)> {
    if side.conn.is_empty() {
        let root = PathBuf::from(&side.path);
        if !root.is_dir() {
            return Err(E::msg(format!("No existe la carpeta «{}»", side.path)));
        }
        let ex = exclude.to_vec();
        let p = side.path.clone();
        tokio::task::spawn_blocking(move || sync::local_tree(&root, &ex)).await.map_err(|e| E::msg(e.to_string()))?.map(cut).map_err(|e| E::io(&p, e))
    } else {
        let l = state.get(&side.conn).await?;
        sync::remote_tree(&l, &side.path, exclude).await.map(cut)
    }
}

async fn read_side(state: &Sftp, side: &Side, rel: &str) -> CmdResult<Vec<u8>> {
    if side.conn.is_empty() {
        let p = rel.split('/').fold(PathBuf::from(&side.path), |p, x| p.join(x));
        std::fs::read(&p).map_err(|e| E::io(&p.to_string_lossy(), e))
    } else {
        let l = state.get(&side.conn).await?;
        crate::sftp::read_all(&l, &crate::sftp::join(&side.path, rel)).await
    }
}

#[tauri::command]
pub async fn dir_compare(state: tauri::State<'_, Sftp>, left: Side, right: Side, exclude: Vec<String>, content: bool) -> CmdResult<CmpResult> {
    let (lt, lc) = tree(&state, &left, &exclude).await?;
    let (rt, rc) = tree(&state, &right, &exclude).await?;
    let mut items = classify(&lt, &rt);
    if content {
        // Mismo tamaño pero fecha distinta: se mira el contenido (hasta 8 MB).
        for it in items.iter_mut().filter(|i| i.state == "diff" && i.left_size == i.right_size && i.left_size <= 8 * 1024 * 1024) {
            // Uno sin permiso de lectura se queda como distinto y se sigue con los demás.
            let (Ok(a), Ok(b)) = (read_side(&state, &left, &it.rel).await, read_side(&state, &right, &it.rel).await) else { continue };
            if a == b {
                it.state = "same".into();
            }
        }
    }
    Ok(CmpResult { items, truncated: lc || rc })
}

/// Texto de un archivo de uno de los lados (para abrir la comparación).
#[tauri::command]
pub async fn dir_compare_read(state: tauri::State<'_, Sftp>, side: Side, rel: String) -> CmdResult<String> {
    let bytes = read_side(&state, &side, &rel).await?;
    Ok(crate::encoding::decode(&bytes).text)
}

// ---------- visor hexadecimal ----------

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HexChunk {
    #[ts(type = "number")]
    pub size: u64,
    #[ts(type = "number")]
    pub offset: u64,
    /// Bytes en base64.
    pub data: String,
}

const HEX_MAX: u64 = 1024 * 1024;

#[tauri::command]
pub async fn hex_read(state: tauri::State<'_, Sftp>, conn: String, path: String, offset: u64, len: u64) -> CmdResult<HexChunk> {
    let len = len.min(HEX_MAX);
    let (size, bytes) = if conn.is_empty() {
        use std::io::{Read, Seek, SeekFrom};
        let p = path.clone();
        tokio::task::spawn_blocking(move || -> CmdResult<(u64, Vec<u8>)> {
            let mut f = std::fs::File::open(&p).map_err(|e| E::io(&p, e))?;
            let size = f.metadata()?.len();
            f.seek(SeekFrom::Start(offset))?;
            let mut buf = Vec::new();
            f.take(len).read_to_end(&mut buf)?;
            Ok((size, buf))
        })
        .await
        .map_err(|e| E::msg(e.to_string()))??
    } else {
        let l = state.get(&conn).await?;
        let size = crate::sftp::remote_size(&l, &path).await?;
        (size, crate::sftp::read_from(&l, &path, offset, len).await?)
    };
    Ok(HexChunk { size, offset, data: base64::engine::general_purpose::STANDARD.encode(bytes) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::FileInfo;

    #[test]
    fn classify_sides() {
        let mut l = Tree::new();
        let mut r = Tree::new();
        l.insert("a.txt".into(), FileInfo { size: 1, mtime: 100 });
        l.insert("b.txt".into(), FileInfo { size: 2, mtime: 100 });
        l.insert("c.txt".into(), FileInfo { size: 3, mtime: 100 });
        r.insert("b.txt".into(), FileInfo { size: 2, mtime: 101 });
        r.insert("c.txt".into(), FileInfo { size: 4, mtime: 100 });
        r.insert("d.txt".into(), FileInfo { size: 5, mtime: 100 });
        let v = classify(&l, &r);
        let st: Vec<(&str, &str)> = v.iter().map(|i| (i.rel.as_str(), i.state.as_str())).collect();
        assert_eq!(st, vec![("a.txt", "left"), ("b.txt", "same"), ("c.txt", "diff"), ("d.txt", "right")]);
    }
}
