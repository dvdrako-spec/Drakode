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

/// 2.5: ¿puede ir PowerShell como administrador dentro de una pestaña? Solo si
/// el técnico tiene activado el `sudo` de Windows 11 en modo «En línea».
/// Drakode no monta su propio puente con un proceso elevado: cualquier programa
/// sin permisos podría escribir por él en una consola de administrador.
#[tauri::command]
pub async fn sudo_inline() -> bool {
    #[cfg(windows)]
    {
        use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};
        let read = |k: &str| RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(k).and_then(|k| k.get_value::<u32, _>("Enabled")).ok();
        // 0 apagado, 1 ventana nueva, 2 sin teclado, 3 en línea. La directiva de la empresa solo puede rebajarlo.
        let on = read(r"SOFTWARE\Microsoft\Windows\CurrentVersion\Sudo") == Some(3) && read(r"SOFTWARE\Policies\Microsoft\Windows\Sudo").is_none_or(|p| p == 3);
        let exe = std::env::var_os("SystemRoot").map(|r| std::path::Path::new(&r).join("System32").join("sudo.exe"));
        on && exe.is_some_and(|p| p.is_file())
    }
    #[cfg(not(windows))]
    false
}

/// Abre PowerShell como administrador en una ventana aparte (Windows pide
/// confirmación con su aviso de UAC), si no hay `sudo` en línea.
#[tauri::command]
pub async fn powershell_admin(cwd: String) -> CmdResult<()> {
    let dir = if std::path::Path::new(&cwd).is_dir() { cwd } else { String::new() };
    let inner = encode_ps(&admin_inner(&dir));
    let outer = format!("Start-Process -FilePath powershell.exe -Verb RunAs -ArgumentList '-NoExit','-NoLogo','-EncodedCommand','{inner}'");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // En un hilo aparte: espera a que se conteste el aviso de Windows.
        let run = move || {
            std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encode_ps(&outer)])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
        };
        let out =
            tokio::task::spawn_blocking(run).await.map_err(|e| E::msg(e.to_string()))?.map_err(|e| E::msg(format!("No se pudo lanzar PowerShell: {e}")))?;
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
//
// Hasta la 1.6.1 Drakode solo salía en «Abrir con» si se activaba a mano en
// Ajustes (el instalador no lo hacía), no incluía .pdf y no avisaba al
// Explorador del cambio. Ahora lo registran el instalador y el propio Drakode
// al arrancar (si la persona no lo ha quitado), y se avisa al Explorador.

/// Extensiones de texto que se ofrecen a Windows.
pub const TEXT_EXTS: [&str; 14] = ["txt", "log", "cfg", "conf", "sh", "ini", "json", "xml", "yaml", "yml", "md", "csv", "ps1", "py"];
/// Tipos de documento (Drakode los abre en una pestaña propia).
pub const DOC_EXTS: [&str; 1] = ["pdf"];
#[cfg_attr(not(windows), allow(dead_code))]
const PROGID_TEXT: &str = "Drakode.Texto";
#[cfg_attr(not(windows), allow(dead_code))]
const PROGID_PDF: &str = "Drakode.PDF";

/// ProgID que se usa para cada extensión.
#[cfg_attr(not(windows), allow(dead_code))]
fn progid_for(ext: &str) -> &'static str {
    if DOC_EXTS.contains(&ext) {
        PROGID_PDF
    } else {
        PROGID_TEXT
    }
}

/// Todas las extensiones que se registran.
#[cfg_attr(not(windows), allow(dead_code))]
fn assoc_exts() -> impl Iterator<Item = &'static str> {
    TEXT_EXTS.iter().chain(DOC_EXTS.iter()).copied()
}

#[cfg(windows)]
const APP_KEY: &str = r"Software\Classes\Applications\drakode.exe";
/// Si existe, la persona quitó Drakode de «Abrir con» y no se vuelve a poner solo.
#[cfg(windows)]
const PREFS_KEY: &str = r"Software\Drakode";
#[cfg(windows)]
const OFF_VALUE: &str = "AbrirConQuitado";

/// Avisa al Explorador de que han cambiado las asociaciones de archivos
/// (si no, el menú «Abrir con» puede no enterarse hasta reiniciar sesión).
#[cfg(windows)]
fn notify_shell() {
    #[link(name = "shell32")]
    extern "system" {
        fn SHChangeNotify(event: i32, flags: u32, item1: *const std::ffi::c_void, item2: *const std::ffi::c_void);
    }
    const SHCNE_ASSOCCHANGED: i32 = 0x0800_0000;
    const SHCNF_IDLIST: u32 = 0;
    // SAFETY: llamada documentada de Win32 sin punteros (los dos ítems van nulos).
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, std::ptr::null(), std::ptr::null()) };
}

/// Orden que lanza Windows al abrir un archivo con Drakode.
#[cfg(windows)]
fn open_command(exe: &str) -> String {
    format!("\"{exe}\" \"%1\"")
}

#[cfg(windows)]
fn write_assoc(exe: &str) -> std::io::Result<()> {
    use winreg::enums::HKEY_CURRENT_USER;
    let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
    let cmd = open_command(exe);
    for (progid, name) in [(PROGID_TEXT, "Archivo de texto (Drakode)"), (PROGID_PDF, "Documento PDF (Drakode)")] {
        let (k, _) = hk.create_subkey(format!(r"Software\Classes\{progid}"))?;
        k.set_value("", &name)?;
        let (i, _) = k.create_subkey("DefaultIcon")?;
        i.set_value("", &format!("\"{exe}\",0"))?;
        let (o, _) = k.create_subkey(r"shell\open")?;
        o.set_value("FriendlyAppName", &"Drakode")?;
        let (c, _) = o.create_subkey("command")?;
        c.set_value("", &cmd)?;
    }
    let (a, _) = hk.create_subkey(APP_KEY)?;
    a.set_value("FriendlyAppName", &"Drakode")?;
    let (ac, _) = a.create_subkey(r"shell\open\command")?;
    ac.set_value("", &cmd)?;
    let (st, _) = a.create_subkey("SupportedTypes")?;
    for ext in assoc_exts() {
        st.set_value(format!(".{ext}"), &"")?;
        let (o, _) = hk.create_subkey(format!(r"Software\Classes\.{ext}\OpenWithProgids"))?;
        o.set_value(progid_for(ext), &"")?;
    }
    Ok(())
}

#[cfg(windows)]
fn remove_assoc() {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_ALL_ACCESS};
    let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
    let _ = hk.delete_subkey_all(format!(r"Software\Classes\{PROGID_TEXT}"));
    let _ = hk.delete_subkey_all(format!(r"Software\Classes\{PROGID_PDF}"));
    let _ = hk.delete_subkey_all(APP_KEY);
    for ext in assoc_exts() {
        if let Ok(o) = hk.open_subkey_with_flags(format!(r"Software\Classes\.{ext}\OpenWithProgids"), KEY_ALL_ACCESS) {
            let _ = o.delete_value(progid_for(ext));
        }
    }
}

/// ¿Está todo registrado y apuntando a este drakode.exe?
#[cfg(windows)]
fn assoc_ok(exe: &str) -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
    let want = open_command(exe).to_lowercase();
    let cmd_ok = |k: String| hk.open_subkey(k).and_then(|k| k.get_value::<String, _>("")).is_ok_and(|v| v.to_lowercase() == want);
    cmd_ok(format!(r"Software\Classes\{PROGID_TEXT}\shell\open\command"))
        && cmd_ok(format!(r"Software\Classes\{PROGID_PDF}\shell\open\command"))
        && assoc_exts().all(|ext| hk.open_subkey(format!(r"Software\Classes\.{ext}\OpenWithProgids")).and_then(|k| k.get_raw_value(progid_for(ext))).is_ok())
}

/// Al arrancar: pone Drakode en «Abrir con» (o corrige la ruta si el exe ha
/// cambiado de sitio), salvo que la persona lo quitara en Ajustes. En modo
/// portable no se toca el registro por su cuenta.
pub fn ensure_file_assoc() {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        if crate::store::is_portable() {
            return;
        }
        let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
        let off = hk.open_subkey(PREFS_KEY).and_then(|k| k.get_value::<u32, _>(OFF_VALUE)).is_ok_and(|v| v == 1);
        if off {
            return;
        }
        let Ok(exe) = std::env::current_exe() else { return };
        let exe = exe.to_string_lossy().to_string();
        if !assoc_ok(&exe) && write_assoc(&exe).is_ok() {
            notify_shell();
        }
    }
}

/// ¿Está Drakode en el «Abrir con» de Windows?
#[tauri::command]
pub async fn file_assoc_status() -> CmdResult<bool> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
        Ok(hk.open_subkey(format!(r"Software\Classes\{PROGID_TEXT}\shell\open\command")).is_ok())
    }
    #[cfg(not(windows))]
    Ok(false)
}

/// Pone o quita Drakode en el «Abrir con» de los archivos de texto y PDF (solo
/// este usuario). Windows no deja que un programa se haga predeterminado solo:
/// eso lo elige la persona en «Abrir con › Elegir otra aplicación › Siempre».
#[tauri::command]
pub async fn file_assoc_set(enable: bool) -> CmdResult<()> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
        let w = |e: std::io::Error| E::msg(format!("Registro de Windows: {e}"));
        if enable {
            let exe = std::env::current_exe().map_err(|e| e.to_string()).map_err(E::msg)?.to_string_lossy().to_string();
            write_assoc(&exe).map_err(w)?;
            if let Ok(p) = hk.open_subkey_with_flags(PREFS_KEY, winreg::enums::KEY_ALL_ACCESS) {
                let _ = p.delete_value(OFF_VALUE);
            }
        } else {
            remove_assoc();
            let (p, _) = hk.create_subkey(PREFS_KEY).map_err(w)?;
            p.set_value(OFF_VALUE, &1u32).map_err(w)?;
        }
        notify_shell();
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

/// 2.5: donde se activa el `sudo` de Windows 11.
#[tauri::command]
pub async fn open_dev_settings() -> CmdResult<()> {
    tauri_plugin_opener::open_url("ms-settings:developers", None::<&str>).map_err(|e| E::msg(e.to_string()))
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
    fn pdf_va_con_su_progid() {
        assert_eq!(progid_for("pdf"), "Drakode.PDF");
        assert_eq!(progid_for("txt"), "Drakode.Texto");
        assert!(assoc_exts().any(|e| e == "pdf"));
        assert_eq!(assoc_exts().count(), TEXT_EXTS.len() + DOC_EXTS.len());
    }

    #[test]
    fn encode_ps_utf16() {
        // «ls» en UTF-16LE = 6C 00 73 00 → bABzAA==
        assert_eq!(encode_ps("ls"), "bABzAA==");
    }
}
