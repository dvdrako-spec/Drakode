//! Archivos de este equipo (1.5.4): abrir con el programa de Windows, leer un
//! archivo entero para los visores (PDF), PowerShell como administrador y
//! Drakode en el «Abrir con» de Windows para los archivos de texto.

use crate::error::{CmdResult, E};

/// Mayor tamaño que se carga entero en un visor (PDF).
const MAX_BINARY: u64 = 300 * 1024 * 1024;

/// Abre un archivo o carpeta con el programa que tenga asignado Windows
/// (Word, Excel, el visor de imágenes…). La interfaz pide confirmación antes
/// en los tipos que ejecutan algo (.exe, .bat, .ps1…).
#[tauri::command]
pub async fn open_with_system(path: String) -> CmdResult<()> {
    if !std::path::Path::new(&path).exists() {
        return Err(E::msg(format!("No existe «{path}»")));
    }
    tauri_plugin_opener::open_path(&path, None::<&str>).map_err(|e| E::msg(format!("Windows no pudo abrir «{path}»: {e}")))
}

/// Contenido completo de un archivo, en binario (sin pasar por base64).
#[tauri::command]
pub async fn read_binary_file(path: String) -> CmdResult<tauri::ipc::Response> {
    let meta = std::fs::metadata(&path).map_err(|e| E::io(&path, e))?;
    if meta.len() > MAX_BINARY {
        return Err(E::code("too_big", format!("«{path}» pesa más de 300 MB; ábrelo con su programa de Windows.")));
    }
    let bytes = tokio::fs::read(&path).await.map_err(|e| E::io(&path, e))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Texto de PowerShell en base64 UTF-16 (para -EncodedCommand, sin problemas de comillas).
#[cfg_attr(not(windows), allow(dead_code))]
fn encode_ps(script: &str) -> String {
    use base64::Engine;
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(utf16)
}

/// Lo que ejecuta la ventana elevada: entrar en la carpeta.
fn admin_inner(cwd: &str) -> String {
    if cwd.is_empty() {
        return "Set-Location -LiteralPath $HOME".into();
    }
    format!("Set-Location -LiteralPath '{}'", cwd.replace('\'', "''"))
}

/// Abre PowerShell como administrador en una ventana aparte (Windows pide
/// confirmación con su aviso de UAC). No puede ir dentro de una pestaña:
/// Drakode no corre como administrador y Windows no deja mezclar las dos.
#[tauri::command]
pub async fn powershell_admin(cwd: String) -> CmdResult<()> {
    let dir = if std::path::Path::new(&cwd).is_dir() { cwd } else { String::new() };
    let inner = encode_ps(&admin_inner(&dir));
    let outer = format!("Start-Process -FilePath powershell.exe -Verb RunAs -ArgumentList '-NoExit','-NoLogo','-EncodedCommand','{inner}'");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encode_ps(&outer)])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| E::msg(format!("No se pudo lanzar PowerShell: {e}")))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            if err.contains("cancel") {
                return Err(E::code("cancelled", "Cancelado en el aviso de Windows"));
            }
            return Err(E::msg(format!("No se pudo abrir PowerShell como administrador: {}", err.trim())));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = outer;
        Err(E::msg("Solo en Windows"))
    }
}

// ---------- Drakode en «Abrir con» de Windows ----------

/// Extensiones de texto que se ofrecen a Windows.
pub const TEXT_EXTS: [&str; 14] = ["txt", "log", "cfg", "conf", "sh", "ini", "json", "xml", "yaml", "yml", "md", "csv", "ps1", "py"];
#[cfg(windows)]
const PROGID: &str = r"Software\Classes\Drakode.Texto";
#[cfg(windows)]
const APP_KEY: &str = r"Software\Classes\Applications\drakode.exe";

/// ¿Está Drakode en el «Abrir con» de Windows?
#[tauri::command]
pub async fn file_assoc_status() -> CmdResult<bool> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
        Ok(hk.open_subkey(format!(r"{PROGID}\shell\open\command")).is_ok())
    }
    #[cfg(not(windows))]
    Ok(false)
}

/// Pone o quita Drakode en el «Abrir con» de los archivos de texto (solo este
/// usuario). Windows no deja que un programa se haga predeterminado solo: eso
/// lo elige la persona en «Abrir con › Elegir otra aplicación › Siempre».
#[tauri::command]
pub async fn file_assoc_set(enable: bool) -> CmdResult<()> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
        let exe = std::env::current_exe().map_err(|e| e.to_string()).map_err(E::msg)?.to_string_lossy().to_string();
        let w = |e: std::io::Error| E::msg(format!("Registro de Windows: {e}"));
        if enable {
            let (k, _) = hk.create_subkey(PROGID).map_err(w)?;
            k.set_value("", &"Archivo de texto (Drakode)").map_err(w)?;
            let (i, _) = k.create_subkey("DefaultIcon").map_err(w)?;
            i.set_value("", &format!("\"{exe}\",0")).map_err(w)?;
            let (c, _) = k.create_subkey(r"shell\open\command").map_err(w)?;
            c.set_value("", &format!("\"{exe}\" \"%1\"")).map_err(w)?;
            let (a, _) = hk.create_subkey(APP_KEY).map_err(w)?;
            a.set_value("FriendlyAppName", &"Drakode").map_err(w)?;
            let (ac, _) = a.create_subkey(r"shell\open\command").map_err(w)?;
            ac.set_value("", &format!("\"{exe}\" \"%1\"")).map_err(w)?;
            let (st, _) = a.create_subkey("SupportedTypes").map_err(w)?;
            for ext in TEXT_EXTS {
                st.set_value(format!(".{ext}"), &"").map_err(w)?;
                let (o, _) = hk.create_subkey(format!(r"Software\Classes\.{ext}\OpenWithProgids")).map_err(w)?;
                o.set_value("Drakode.Texto", &"").map_err(w)?;
            }
        } else {
            let _ = hk.delete_subkey_all(PROGID);
            let _ = hk.delete_subkey_all(APP_KEY);
            for ext in TEXT_EXTS {
                if let Ok(o) = hk.open_subkey_with_flags(format!(r"Software\Classes\.{ext}\OpenWithProgids"), winreg::enums::KEY_ALL_ACCESS) {
                    let _ = o.delete_value("Drakode.Texto");
                }
            }
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = enable;
        Err(E::msg("Solo en Windows"))
    }
}

/// Abre «Aplicaciones predeterminadas» de Windows para elegir Drakode.
#[tauri::command]
pub async fn open_default_apps() -> CmdResult<()> {
    tauri_plugin_opener::open_url("ms-settings:defaultapps", None::<&str>).map_err(|e| E::msg(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admin_inner_escapa_comillas() {
        assert_eq!(admin_inner(r"C:\Users\O'Neil\a b"), r"Set-Location -LiteralPath 'C:\Users\O''Neil\a b'");
        assert_eq!(admin_inner(""), "Set-Location -LiteralPath $HOME");
    }

    #[test]
    fn encode_ps_utf16() {
        // «ls» en UTF-16LE = 6C 00 73 00 → bABzAA==
        assert_eq!(encode_ps("ls"), "bABzAA==");
    }
}
