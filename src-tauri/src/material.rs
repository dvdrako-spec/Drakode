//! 2.5: lo que se ha guardado de un cliente (capturas, grabaciones, salidas,
//! informes y registros de sesión), esté en la carpeta que esté. Solo lee.

use crate::error::CmdResult;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Material {
    /// «captura», «grabacion», «salida», «informe» o «registro».
    pub kind: String,
    pub path: String,
    pub name: String,
    /// Última modificación, en segundos.
    #[ts(type = "number")]
    pub at: u64,
    #[ts(type = "number")]
    pub size: u64,
}

const MAX: usize = 2000;

/// Clave para comparar nombres: cada función cambia a su manera lo que no vale
/// en una carpeta, así que solo cuentan las letras y los números.
fn key(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

fn add(out: &mut Vec<Material>, kind: &str, p: &Path) {
    let Ok(m) = p.metadata() else { return };
    let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
    if !m.is_file() || m.len() == 0 || name.starts_with('.') || name.ends_with(".tmp") {
        return;
    }
    let at = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    out.push(Material { kind: kind.into(), path: p.to_string_lossy().into_owned(), name, at, size: m.len() });
}

fn children(p: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default()
}

/// `names`: los nombres de sus equipos (las salidas de antes de la 2.5 iban
/// todas juntas y solo se sabe de quién son por el equipo). `logs`: carpeta de
/// los registros de sesión.
fn find(base: &Path, logs: &Path, client: &str, names: &[String]) -> Vec<Material> {
    let k = key(client);
    let mut out = Vec::new();
    if k.is_empty() {
        return out;
    }
    let folder = |p: &Path| p.file_name().unwrap_or_default().to_string_lossy().into_owned();
    for (sub, kind) in [("capturas", "captura"), ("grabaciones", "grabacion"), ("salidas", "salida"), ("informes", "informe")] {
        for d in children(&base.join(sub)).into_iter().filter(|d| d.is_dir() && key(&folder(d)) == k) {
            children(&d).iter().for_each(|f| add(&mut out, kind, f));
        }
    }
    // Registros: «CLIENTE - SEDE\equipo\fecha.log».
    for d in children(logs).into_iter().filter(|d| d.is_dir() && key(folder(d).split(" - ").next().unwrap_or("")) == k) {
        for host in children(&d) {
            children(&host).iter().for_each(|f| add(&mut out, "registro", f));
        }
    }
    // Lo guardado antes de la 2.5, suelto en Documentos\Drakode.
    let hosts: Vec<String> = names.iter().map(|n| n.replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_").to_lowercase()).collect();
    for f in children(base) {
        let name = folder(&f).to_lowercase();
        let Some(stem) = name.strip_suffix(".txt") else { continue };
        if let Some(c) = stem.strip_prefix("informe_").and_then(|r| r.rsplit_once('_')).map(|(c, _)| c) {
            if key(c) == k {
                add(&mut out, "informe", &f);
            }
        } else if hosts
            .iter()
            .any(|h| !h.is_empty() && stem.strip_prefix(h.as_str()).is_some_and(|r| r.starts_with('_') && r[1..].starts_with(|c: char| c.is_ascii_digit())))
        {
            add(&mut out, "salida", &f);
        }
    }
    out.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.name.cmp(&b.name)));
    out.truncate(MAX);
    out
}

#[tauri::command]
pub async fn client_material(client: String, names: Vec<String>, logs: String) -> CmdResult<Vec<Material>> {
    let base = dirs::document_dir().unwrap_or_else(|| PathBuf::from(".")).join("Drakode");
    let logs = PathBuf::from(logs);
    tokio::task::spawn_blocking(move || find(&base, &logs, &client, &names)).await.map_err(|e| crate::error::E::msg(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn everything_of_a_client() {
        let t = tempfile::tempdir().unwrap();
        let b = t.path();
        let put = |p: &str| {
            let f = b.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, "x").unwrap();
        };
        for p in [
            "capturas/Hospital Norte/MX-ONE 2026-12-01 10.00.00.png",
            "capturas/Hospital Norte Sur/otro.png",
            "grabaciones/HOSPITAL NORTE/INC1_MX_2026.cast",
            "registros/Hospital Norte - Torre/MX-ONE/2026-12-01.log",
            "registros/Otro/MX-ONE/2026-12-01.log",
            "salidas/Hospital Norte/MX-ONE_2026-12-02.txt",
            "informes/Hospital Norte/Informe_Hospital Norte_2026-12-02.txt",
            // Lo de antes de la 2.5.
            "Informe_Hospital Norte_2026-11-02.txt",
            "Informe_Otro_2026-11-02.txt",
            "MX-ONE_2026-11-03_10-00.txt",
            "MX-ONE_notas.txt",
            "notas.txt",
        ] {
            put(p);
        }
        let l = find(b, &b.join("registros"), "Hospital Norte", &["MX-ONE".into()]);
        let count = |k: &str| l.iter().filter(|m| m.kind == k).count();
        assert_eq!((count("captura"), count("grabacion"), count("registro"), count("salida"), count("informe")), (1, 1, 1, 2, 2), "{l:#?}");
        assert!(find(b, &b.join("registros"), " ", &[]).is_empty());
    }
}
