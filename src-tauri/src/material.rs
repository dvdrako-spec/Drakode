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

/// Lo que se ve de un archivo en su miniatura.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MaterialPeek {
    /// PNG o JPEG en base64 (vacío si es texto).
    pub image: String,
    /// Las líneas que caben (sin colores).
    pub text: String,
    /// Lo que dura una grabación, en segundos.
    #[ts(type = "number")]
    pub secs: u64,
}

const LINES: usize = 14;

/// Quita colores y órdenes de la terminal.
fn plain(s: &str) -> String {
    let mut out = String::new();
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\x1b' => match it.next() {
                Some('[') => {
                    for x in it.by_ref() {
                        if ('@'..='~').contains(&x) {
                            break;
                        }
                    }
                }
                // Título de la ventana: hasta BEL o ESC \.
                Some(']') => {
                    while let Some(x) = it.next() {
                        if x == '\x07' || (x == '\x1b' && it.next().is_some()) {
                            break;
                        }
                    }
                }
                Some('(' | ')') => {
                    it.next();
                }
                _ => {}
            },
            '\x08' => {
                if !out.ends_with('\n') {
                    out.pop();
                }
            }
            '\n' | '\t' => out.push(c),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

fn part(p: &Path, max: u64, tail: bool) -> std::io::Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(p)?;
    let len = f.metadata()?.len();
    if tail && len > max {
        f.seek(SeekFrom::Start(len - max))?;
    }
    let mut v = Vec::new();
    f.take(max).read_to_end(&mut v)?;
    Ok(v)
}

fn peek(p: &Path) -> std::io::Result<MaterialPeek> {
    use base64::Engine;
    let ext = p.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    let mut out = MaterialPeek { image: String::new(), text: String::new(), secs: 0 };
    match ext.as_str() {
        "png" | "jpg" | "jpeg" => {
            if p.metadata()?.len() <= 24 * 1024 * 1024 {
                out.image = base64::engine::general_purpose::STANDARD.encode(std::fs::read(p)?);
            }
        }
        "cast" => {
            // Lo último que se vio. La primera línea leída puede estar a medias.
            let raw = part(p, 64 * 1024, true)?;
            let mut text = String::new();
            for l in String::from_utf8_lossy(&raw).lines() {
                let Ok((at, kind, data)) = serde_json::from_str::<(f64, String, String)>(l) else { continue };
                out.secs = at.max(0.0) as u64;
                if kind == "o" {
                    text.push_str(&data);
                }
            }
            let text = plain(&text);
            let l: Vec<&str> = text.trim_end().lines().collect();
            out.text = l[l.len().saturating_sub(LINES)..].join("\n");
        }
        _ => {
            let raw = part(p, 8 * 1024, false)?;
            out.text = plain(&String::from_utf8_lossy(&raw)).lines().take(LINES).collect::<Vec<_>>().join("\n");
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn material_peek(path: String) -> CmdResult<MaterialPeek> {
    let e = |e: String| crate::error::E::msg(e);
    tokio::task::spawn_blocking(move || peek(Path::new(&path))).await.map_err(|x| e(x.to_string()))?.map_err(|x| e(x.to_string()))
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

    #[test]
    fn peeks() {
        let t = tempfile::tempdir().unwrap();
        let f = t.path().join("a.cast");
        std::fs::write(
            &f,
            "{\"version\":2}\n[0.5,\"o\",\"\\u001b[32mhola\\u001b[0m\\r\\n\"]\n[1.0,\"r\",\"80x24\"]\n[245.2,\"o\",\"\\u001b]0;x\\u0007fixn\\bn\"]\n",
        )
        .unwrap();
        let p = peek(&f).unwrap();
        assert_eq!((p.text.as_str(), p.secs, p.image.as_str()), ("hola\nfixn", 245, ""));
        let f = t.path().join("b.txt");
        std::fs::write(&f, (1..40).map(|n| format!("l{n}\r\n")).collect::<String>()).unwrap();
        let p = peek(&f).unwrap();
        assert_eq!(p.text.lines().count(), LINES);
        assert!(p.text.starts_with("l1\nl2"));
        let f = t.path().join("c.PNG");
        std::fs::write(&f, [1, 2, 3]).unwrap();
        assert_eq!(peek(&f).unwrap().image, "AQID");
        assert!(peek(&t.path().join("no")).is_err());
    }
}
