//! Utilidades de conexión: generar claves SSH y abrir Escritorio remoto (mstsc).

use crate::error::{CmdResult, E};
use serde::Serialize;
use std::path::PathBuf;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewKey {
    pub private_path: String,
    pub public_path: String,
    /// Línea para authorized_keys («ssh-ed25519 AAAA… comentario»).
    pub public: String,
}

/// Genera una clave Ed25519 en formato OpenSSH (con frase de paso opcional).
#[tauri::command]
pub async fn ssh_keygen(path: String, passphrase: String, comment: String) -> CmdResult<NewKey> {
    use russh::keys::ssh_key::LineEnding;
    use russh::keys::{Algorithm, PrivateKey};
    let p = PathBuf::from(&path);
    let pubp = PathBuf::from(format!("{path}.pub"));
    if p.exists() || pubp.exists() {
        return Err(E::msg(format!("Ya existe «{path}». Elige otro nombre para no sobrescribir una clave.")));
    }
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| E::io(&path, e))?;
    }
    let mut key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).map_err(|e| E::msg(format!("No se pudo generar la clave: {e}")))?;
    key.set_comment(comment.trim());
    let public = key.public_key().to_openssh().map_err(|e| E::msg(e.to_string()))?;
    let key = if passphrase.is_empty() {
        key
    } else {
        key.encrypt(&mut rand::rng(), passphrase.as_bytes()).map_err(|e| E::msg(format!("No se pudo cifrar la clave: {e}")))?
    };
    let text = key.to_openssh(LineEnding::LF).map_err(|e| E::msg(e.to_string()))?;
    std::fs::write(&p, text.as_bytes()).map_err(|e| E::io(&path, e))?;
    std::fs::write(&pubp, format!("{public}\n")).map_err(|e| E::io(&path, e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
    }
    Ok(NewKey { private_path: path.clone(), public_path: pubp.to_string_lossy().to_string(), public })
}

/// La parte pública de una clave (del .pub de al lado o, si no hay, de la privada sin frase).
#[tauri::command]
pub async fn ssh_pubkey(path: String) -> CmdResult<String> {
    let pubp = format!("{path}.pub");
    if let Ok(s) = std::fs::read_to_string(&pubp) {
        return Ok(s.trim().to_string());
    }
    let k = russh::keys::load_secret_key(&path, None).map_err(|_| E::msg(format!("No encuentro «{pubp}» y la clave tiene frase de paso.")))?;
    k.public_key().to_openssh().map_err(|e| E::msg(e.to_string()))
}

/// Abre el Escritorio remoto de Windows (mstsc) con un .rdp temporal.
#[tauri::command]
pub async fn rdp_open(host: String, port: u16, user: String, name: String) -> CmdResult<()> {
    if host.trim().is_empty() {
        return Err(E::msg("Falta el equipo"));
    }
    let addr = if port == 0 || port == 3389 { host.clone() } else { format!("{host}:{port}") };
    let mut rdp = String::new();
    rdp.push_str(&format!("full address:s:{addr}\r\n"));
    if !user.trim().is_empty() {
        rdp.push_str(&format!("username:s:{}\r\n", user.trim()));
    }
    rdp.push_str("prompt for credentials:i:1\r\nscreen mode id:i:1\r\nsmart sizing:i:1\r\ndynamic resolution:i:1\r\nauthentication level:i:2\r\n");
    let safe: String = name.chars().map(|c| if c.is_alphanumeric() { c } else { '-' }).collect();
    let file = crate::store::cache_dir().join(format!("rdp-{safe}.rdp"));
    std::fs::write(&file, rdp.as_bytes()).map_err(|e| E::io(&file.to_string_lossy(), e))?;
    #[cfg(windows)]
    {
        std::process::Command::new("mstsc.exe")
            .arg(&file)
            .spawn()
            .map_err(|e| E::msg(format!("No se pudo abrir el Escritorio remoto: {e}")))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = file;
        Err(E::msg("El Escritorio remoto (mstsc) solo está en Windows"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn keygen_writes_both_files() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("id_nodo").to_string_lossy().to_string();
        let k = ssh_keygen(p.clone(), "frase".into(), "dany@nodo".into()).await.unwrap();
        assert!(k.public.starts_with("ssh-ed25519 "));
        assert!(k.public.ends_with("dany@nodo"));
        // La privada se puede abrir con su frase (la misma función que usa la conexión).
        assert!(russh::keys::load_secret_key(&p, Some("frase")).is_ok());
        assert!(russh::keys::load_secret_key(&p, None).is_err());
        assert_eq!(ssh_pubkey(p.clone()).await.unwrap(), k.public);
        assert!(ssh_keygen(p, String::new(), String::new()).await.is_err());
    }
}
