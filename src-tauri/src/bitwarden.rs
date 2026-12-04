//! Bitwarden (1.5.4, preparación): encontrar la CLI `bw`, ver su estado y
//! apuntarla al servidor elegido (bitwarden.com, .eu o uno propio como
//! Vaultwarden). Drakode usa su propia carpeta de datos de `bw`, separada de
//! la que uses tú en la consola, y solo lee: nunca escribe en la bóveda ni
//! guarda contraseñas.

use crate::bwparse::{self, ItemName, NoteSection};
use crate::error::{CmdResult, E};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Carpeta de datos de `bw` propia de Drakode (BITWARDENCLI_APPDATA_DIR).
fn data_dir() -> PathBuf {
    crate::store::app_dir().join("bitwarden-cli")
}

/// Busca la CLI: la ruta de Ajustes, el PATH y los sitios donde la dejan npm, winget y scoop.
fn find_bw(custom: &str) -> Option<PathBuf> {
    let custom = custom.trim().trim_matches('"');
    if !custom.is_empty() {
        let p = PathBuf::from(custom);
        return p.is_file().then_some(p);
    }
    let names: &[&str] = if cfg!(windows) { &["bw.exe", "bw.cmd"] } else { &["bw"] };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(a) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(a).join("npm"));
    }
    if let Some(l) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(l).join(r"Microsoft\WinGet\Links"));
    }
    if let Some(h) = dirs::home_dir() {
        dirs.push(h.join(r"scoop\shims"));
    }
    dirs.iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file())
}

/// Ejecuta `bw` con su carpeta propia y sin preguntar nada por consola.
async fn run_bw(bw: &Path, args: &[&str]) -> CmdResult<String> {
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let mut cmd = tokio::process::Command::new(bw);
    cmd.args(args)
        .arg("--nointeraction")
        .env("BITWARDENCLI_APPDATA_DIR", &dir)
        .env("BW_NOINTERACTION", "true")
        .env_remove("BW_SESSION")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .map_err(|_| E::msg("La CLI de Bitwarden no responde (20 s)"))?
        .map_err(|e| E::msg(format!("No se pudo ejecutar «{}»: {e}", bw.display())))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    if !out.status.success() && stdout.trim().is_empty() {
        return Err(E::msg(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }
    Ok(stdout)
}

/// La última línea con JSON de la salida (la CLI a veces escribe avisos antes,
/// como «KeyIdBackfillError 404» contra Vaultwarden, que no impide nada).
fn last_json(s: &str) -> Option<serde_json::Value> {
    s.lines().rev().map(str::trim).filter(|l| l.starts_with('{')).find_map(|l| serde_json::from_str(l).ok())
}

/// Quita la barra final y pasa a minúsculas para comparar servidores.
fn norm_url(u: &str) -> String {
    u.trim().trim_end_matches('/').to_lowercase()
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BwStatus {
    pub installed: bool,
    pub path: String,
    pub version: String,
    /// `unauthenticated` (sin iniciar sesión), `locked`, `unlocked` o vacío si no se sabe.
    pub status: String,
    pub server_url: String,
    pub user_email: String,
    /// Si se ha cambiado el servidor de la CLI de Drakode en esta llamada.
    pub server_changed: bool,
    /// Aviso para enseñar (no impide seguir).
    pub warning: String,
}

/// Estado de la CLI. Si no hay sesión iniciada y el servidor no es el de
/// Ajustes, lo cambia (`bw config server`), cosa que la CLI solo deja hacer
/// sin sesión. Nunca pide ni lee contraseñas.
#[tauri::command]
pub async fn bw_status(server: String, cli: String) -> CmdResult<BwStatus> {
    let mut st = BwStatus::default();
    let Some(bw) = find_bw(&cli) else {
        return Ok(st);
    };
    st.installed = true;
    st.path = bw.to_string_lossy().to_string();
    st.version = run_bw(&bw, &["--version"]).await.map(|v| v.trim().to_string()).unwrap_or_default();
    let read = |s: &str| -> (String, String, String) {
        let j = last_json(s).unwrap_or_default();
        let g = |k: &str| j.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string();
        (g("status"), g("serverUrl"), g("userEmail"))
    };
    let out = run_bw(&bw, &["status"]).await?;
    (st.status, st.server_url, st.user_email) = read(&out);
    let want = server.trim();
    if !want.is_empty() && norm_url(want) != norm_url(&st.server_url) {
        if st.status == "unauthenticated" || st.status.is_empty() {
            run_bw(&bw, &["config", "server", want]).await?;
            st.server_changed = true;
            let out = run_bw(&bw, &["status"]).await?;
            (st.status, st.server_url, st.user_email) = read(&out);
        } else {
            st.warning = format!("La sesión abierta es de {}; para cambiar de servidor hay que cerrarla antes.", st.server_url);
        }
    }
    if st.server_url.is_empty() && !want.is_empty() && st.status == "unauthenticated" {
        // La CLI deja serverUrl vacío cuando es el de bitwarden.com.
        st.server_url = want.to_string();
    }
    Ok(st)
}

/// Prueba del lector de la guía de conexiones (Ajustes › Bitwarden): se pega
/// el texto de la nota y se ve qué entiende Drakode.
#[tauri::command]
pub async fn bw_parse_note(text: String) -> CmdResult<Vec<NoteSection>> {
    Ok(bwparse::parse_connections_note(&text))
}

#[tauri::command]
pub async fn bw_parse_name(name: String) -> CmdResult<Option<ItemName>> {
    Ok(bwparse::parse_item_name(&name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_tras_avisos() {
        let out = "KeyIdBackfillError: 404\n{\"serverUrl\":\"https://vw.lanmedia.com\",\"status\":\"locked\",\"userEmail\":\"a@b.c\"}\n";
        let j = last_json(out).unwrap();
        assert_eq!(j["status"], "locked");
        assert!(last_json("nada").is_none());
    }

    #[test]
    fn compara_servidores() {
        assert_eq!(norm_url("https://VW.lanmedia.com/"), norm_url("https://vw.lanmedia.com"));
    }

    #[test]
    fn ruta_propia_que_no_existe() {
        assert!(find_bw(r"C:\no\existe\bw.exe").is_none());
    }
}
