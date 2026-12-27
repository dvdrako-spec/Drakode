//! Drakode: editor ligero con archivos remotos SFTP y visor de registros.

mod admin;
mod backup;
mod bitwarden;
mod bwparse;
mod bwwrite;
mod clip;
mod diag;
mod dircmp;
mod encoding;
mod error;
mod fsops;
mod history;
mod ide;
mod known;
mod localfiles;
mod logs;
mod material;
mod ocr;
mod pcregen;
mod profiles;
mod pruebas;
mod rdm;
mod rdp;
mod rdpclip;
mod rdpsound;
mod routes;
mod run;
mod safesave;
mod search;
mod secrets;
mod sftp;
mod sql;
mod sshconfig;
mod sshx;
mod store;
mod sync;
mod system;
mod term;
mod tools;
mod transfers;
mod tray;
mod trazas;
mod trazas_cmd;
mod trazas_probe;
mod tunnels;
mod web;
mod windows;

use std::sync::Arc;
use tauri::{Emitter, Manager};

/// Aplica Mica (Windows 11) o lo quita. En Windows 10 no hace nada.
#[tauri::command]
fn set_mica(window: tauri::Window, enabled: bool, dark: bool) -> Result<bool, String> {
    #[cfg(windows)]
    {
        use tauri::window::{Effect, EffectsBuilder};
        let _ = window.set_theme(Some(if dark { tauri::Theme::Dark } else { tauri::Theme::Light }));
        // 2.0: sin Mica en máquinas virtuales o con el adaptador de vídeo básico
        // (sin aceleración): ahí el efecto va lento y se ve mal.
        if enabled && windows_build() >= 22000 && !gpu().basic {
            window.set_effects(EffectsBuilder::new().effect(Effect::Mica).build()).map_err(|e| e.to_string())?;
            return Ok(true);
        }
        let _ = window.set_effects(None);
        Ok(false)
    }
    #[cfg(not(windows))]
    {
        let _ = (window, enabled, dark);
        Ok(false)
    }
}

/// 2.0: tarjeta gráfica: nombre y si es básica o de máquina virtual (sin
/// aceleración de verdad). Con eso se quita Mica y la terminal no usa la GPU.
#[derive(serde::Serialize, Clone, Default)]
pub struct GpuInfo {
    pub name: String,
    pub basic: bool,
}

fn gpu() -> GpuInfo {
    static GPU: std::sync::OnceLock<GpuInfo> = std::sync::OnceLock::new();
    GPU.get_or_init(|| {
        #[cfg(windows)]
        {
            use winreg::enums::HKEY_LOCAL_MACHINE;
            let class = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
            let mut names = Vec::new();
            if let Ok(k) = winreg::RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(class) {
                for sub in k.enum_keys().flatten().filter(|s| s.chars().all(|c| c.is_ascii_digit())) {
                    if let Ok(d) = k.open_subkey(&sub).and_then(|s| s.get_value::<String, _>("DriverDesc")) {
                        names.push(d);
                    }
                }
            }
            let is_basic = |n: &str| {
                let l = n.to_lowercase();
                ["basic display", "basic render", "vmware", "virtualbox", "hyper-v", "qxl", "red hat", "parallels", "citrix", "remotefx", "virtio"]
                    .iter()
                    .any(|x| l.contains(x))
            };
            // Con una tarjeta de verdad y además el adaptador básico, cuenta la de verdad.
            let real = names.iter().find(|n| !is_basic(n)).cloned();
            match real {
                Some(n) => GpuInfo { name: n, basic: false },
                None => GpuInfo { name: names.first().cloned().unwrap_or_default(), basic: true },
            }
        }
        #[cfg(not(windows))]
        {
            GpuInfo::default()
        }
    })
    .clone()
}

#[tauri::command]
fn gpu_info() -> GpuInfo {
    gpu()
}

/// Número de compilación de Windows (Windows 11 es >= 22000), leído una sola
/// vez del registro. En 1.0 se lanzaba «cmd /C ver» en cada cambio de tema.
#[cfg(windows)]
fn windows_build() -> u32 {
    static BUILD: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
    *BUILD.get_or_init(|| {
        use winreg::enums::HKEY_LOCAL_MACHINE;
        winreg::RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
            .and_then(|k| k.get_value::<String, _>("CurrentBuildNumber"))
            .ok()
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(0)
    })
}

fn args_paths(args: &[String], cwd: &std::path::Path) -> Vec<String> {
    args.iter()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        // «"C:\"» llega como «C:"»: la barra final se come la comilla.
        .map(|a| match a.strip_suffix('"') {
            Some(p) if p.ends_with(':') => format!("{p}\\"),
            Some(p) => p.to_string(),
            None => a.clone(),
        })
        .filter(|a| !a.is_empty())
        // Relativas a la carpeta desde la que se llamó, no a la de Drakode.
        .map(|a| cwd.join(&a).to_string_lossy().to_string())
        .collect()
}

/// Rutas pasadas al abrir Drakode («Abrir con…» o arrastrar sobre el icono).
#[tauri::command]
async fn startup_paths() -> Result<Vec<String>, String> {
    Ok(args_paths(&std::env::args().collect::<Vec<_>>(), &std::env::current_dir().unwrap_or_default()))
}

#[tauri::command]
async fn app_version() -> Result<String, String> {
    Ok(env!("CARGO_PKG_VERSION").to_string())
}

/// 1.7: nombre de este equipo (para saber de dónde viene la configuración sincronizada).
#[tauri::command]
async fn machine_name() -> Result<String, String> {
    Ok(std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "este equipo".into()))
}

/// Registro de diagnóstico: la interfaz anota aquí las operaciones lentas.
#[tauri::command]
async fn diag_log(text: String) -> Result<String, String> {
    use std::io::Write;
    let p = store::cache_dir().join("diagnostico.log");
    // Se recorta si crece demasiado.
    if std::fs::metadata(&p).map(|m| m.len() > 512 * 1024).unwrap_or(false) {
        let _ = std::fs::remove_file(&p);
    }
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&p).map_err(|e| e.to_string())?;
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    for line in text.lines() {
        let _ = writeln!(f, "{now} {line}");
    }
    Ok(p.to_string_lossy().to_string())
}

static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// Milisegundos desde que arrancó el proceso (para medir el arranque).
#[tauri::command]
fn startup_ms() -> u64 {
    START.get().map(|t| t.elapsed().as_millis() as u64).unwrap_or(0)
}

/// 1.8: momentos del arranque (ms desde el inicio del proceso), para ver en el
/// informe dónde se va el tiempo: preparación de Rust y creación de la ventana.
static MARKS: std::sync::Mutex<Vec<(&'static str, u64)>> = std::sync::Mutex::new(Vec::new());

fn mark(what: &'static str) {
    let ms = START.get().map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
    error::lock(&MARKS).push((what, ms));
}

#[tauri::command]
fn startup_marks() -> String {
    error::lock(&MARKS).iter().map(|(w, ms)| format!("{w} {ms} ms")).collect::<Vec<_>>().join(", ")
}

#[tauri::command]
async fn diag_path() -> Result<String, String> {
    Ok(store::cache_dir().join("diagnostico.log").to_string_lossy().to_string())
}

// ---------- «Abrir con Drakode» en el menú contextual del Explorador ----------

#[cfg(windows)]
const MENU_KEYS: [(&str, &str); 3] = [
    (r"Software\Classes\*\shell\Drakode", "%1"),
    (r"Software\Classes\Directory\shell\Drakode", "%1"),
    (r"Software\Classes\Directory\Background\shell\Drakode", "%V"),
];

/// Quita el «Abrir con Nodo» de las versiones anteriores (solo si apunta a nodo.exe).
fn remove_old_context_menu() {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
        for key in [r"Software\Classes\*\shell\Nodo", r"Software\Classes\Directory\shell\Nodo", r"Software\Classes\Directory\Background\shell\Nodo"] {
            let cmd: String = hk.open_subkey(format!(r"{key}\command")).and_then(|k| k.get_value("")).unwrap_or_default();
            if cmd.to_lowercase().contains("nodo.exe") {
                let _ = hk.delete_subkey_all(key);
            }
        }
    }
}

#[tauri::command]
async fn context_menu_status() -> Result<bool, String> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
        Ok(hk.open_subkey(MENU_KEYS[0].0).is_ok())
    }
    #[cfg(not(windows))]
    Ok(false)
}

#[tauri::command]
async fn context_menu_set(enable: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        let hk = winreg::RegKey::predef(HKEY_CURRENT_USER);
        let exe = std::env::current_exe().map_err(|e| e.to_string())?.to_string_lossy().to_string();
        for (key, arg) in MENU_KEYS {
            if enable {
                let (k, _) = hk.create_subkey(key).map_err(|e| e.to_string())?;
                k.set_value("", &"Abrir con Drakode").map_err(|e| e.to_string())?;
                k.set_value("Icon", &format!("\"{exe}\",0")).map_err(|e| e.to_string())?;
                let (c, _) = k.create_subkey("command").map_err(|e| e.to_string())?;
                c.set_value("", &format!("\"{exe}\" \"{arg}\"")).map_err(|e| e.to_string())?;
            } else {
                let _ = hk.delete_subkey_all(key);
            }
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = enable;
        Err("Solo en Windows".into())
    }
}

/// Si algo falla por dentro, se apunta en diagnostico.log en vez de perderse.
/// La interfaz guarda un borrador de emergencia de las pestañas sin guardar,
/// así que aunque Drakode llegara a cerrarse se pueden recuperar al reabrir.
fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        use std::io::Write;
        let p = store::cache_dir().join("diagnostico.log");
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&p) {
            let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
            let at = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
            let msg =
                info.payload().downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| info.payload().downcast_ref::<String>().cloned()).unwrap_or_default();
            let _ = writeln!(f, "{now} FALLO INTERNO en {at}: {msg}");
        }
        default(info);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = START.set(std::time::Instant::now());
    install_panic_hook();
    let context = tauri::generate_context!();
    // Actualización automática: solo si tauri.conf.json lleva la clave pública
    // de verdad (la release no deja publicar sin ella).
    let updater = context
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|p| p.as_str())
        .is_some_and(|p| !p.trim().is_empty() && !p.starts_with("PENDIENTE"));
    let mut builder = tauri::Builder::default();
    if updater {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    builder
        // Una sola ventana: «Abrir con Drakode» con Drakode ya abierto pasa la ruta
        // a la ventana existente (casi instantáneo) en vez de arrancar otro Drakode.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let paths = args_paths(&argv, std::path::Path::new(&cwd));
            let _ = app.emit("open-paths", paths);
            if let Some(w) = app.get_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(sftp::Sftp::default())
        .manage(logs::Logs::default())
        .manage(Arc::new(transfers::Transfers::default()))
        .manage(sync::Plans::default())
        .manage(term::Terms::default())
        .manage(run::Runs::default())
        .manage(tunnels::Tunnels::default())
        .manage(ide::Lsp::default())
        .manage(rdp::Rdps::default())
        .manage(sql::Sqls::default())
        .manage(trazas_cmd::Traces::default())
        .manage(web::Webs::default())
        .setup(|app| {
            mark("rust");
            // Antes de nada: traer los datos de Nodo (nombre hasta la 1.3.0) si es la primera vez.
            system::note_version(&store::app_dir(), env!("CARGO_PKG_VERSION"));
            if let Ok(dir) = app.path().resource_dir() {
                bitwarden::set_resource_dir(dir);
            }
            store::migrate_documents();
            std::thread::spawn(remove_old_context_menu);
            // Drakode en «Abrir con» de Windows (.txt, .log, .pdf…) sin tener que activarlo.
            std::thread::spawn(localfiles::ensure_file_assoc);
            transfers::spawn_worker(app.handle().clone());
            // 2.1: icono en la bandeja (recientes, Bitwarden). Si falla, se sigue sin él.
            if let Err(e) = tray::install(app.handle()) {
                eprintln!("Sin icono en la bandeja: {e}");
            }
            // Limpieza de caché y restos de la 1.1, sin retrasar el arranque.
            std::thread::spawn(store::cleanup);
            // La ventana se crea aquí para poder llevar WebView2 a la carpeta
            // portable. Se enseña desde la interfaz tras el primer pintado
            // (sin parpadeo en blanco); por si acaso, a los 2 s se enseña igual.
            if let Some(cfg) = app.config().app.windows.first().cloned() {
                // Sin herramientas de desarrollador en la ventana principal (las
                // tienen solo las pestañas web).
                let mut b = tauri::WebviewWindowBuilder::from_config(app.handle(), &cfg)?.devtools(cfg!(debug_assertions));
                if let Some(dir) = store::webview_dir() {
                    b = b.data_directory(dir);
                }
                // Solo al compilar para pruebas: por aquí la maneja tests/real en Windows.
                #[cfg(debug_assertions)]
                if let Some(port) = std::env::var("DRAKODE_TEST_CDP").ok().and_then(|p| p.parse::<u16>().ok()) {
                    let args = cfg.additional_browser_args.clone().unwrap_or_default();
                    b = b.additional_browser_args(&format!("{args} --remote-debugging-port={port}"));
                }
                let w = b.build()?;
                mark("ventana creada");
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_mica,
            system::notify,
            system::global_key_set,
            system::previous_version,
            system::install_previous,
            diag::conn_diagnose,
            gpu_info,
            clip::clip_seq,
            bitwarden::bw_copy_item,
            bitwarden::bw_note,
            startup_paths,
            app_version,
            machine_name,
            diag_log,
            diag_path,
            startup_ms,
            context_menu_status,
            context_menu_set,
            fsops::documents_dir,
            search::folder_search,
            search::folder_replace,
            run::run_script,
            run::run_stop,
            run::run_input,
            store::app_paths,
            store::portable_create,
            search::folder_replace_undo,
            tunnels::tunnel_local,
            tunnels::tunnel_states,
            tunnels::tunnel_start,
            tunnels::tunnel_stop,
            routes::routes_get,
            routes::route_client,
            routes::route_learn,
            routes::routes_old,
            routes::routes_retire,
            routes::route_check,
            material::client_material,
            material::material_peek,
            sftp::conn_login,
            bwwrite::bw_account,
            bwwrite::bw_logout,
            bwwrite::bw_save,
            tunnels::tunnel_check,
            tunnels::tunnel_free_port,
            tools::ssh_keygen,
            tools::ssh_pubkey,
            tools::rdp_open,
            startup_marks,
            web::session_capture,
            web::capture_save,
            sftp::ssh_exec,
            sql::sql_open,
            sql::sql_query,
            sql::sql_tables,
            sql::sql_close,
            trazas_cmd::trace_open,
            trazas_cmd::trace_cancel,
            trazas_cmd::trace_call,
            trazas_cmd::trace_message,
            trazas_cmd::trace_close,
            trazas_cmd::trace_sound,
            trazas_cmd::trace_frames,
            trazas_cmd::trace_rows,
            trazas_cmd::trace_find,
            trazas_cmd::trace_frame,
            trazas_cmd::trace_flow,
            trazas_cmd::trace_frames_save,
            trazas_cmd::trace_sound_save,
            trazas_probe::trace_probe,
            trazas_probe::trace_probe_script,
            admin::conn_admin,
            admin::sudo_secret,
            admin::ssh_reboot,
            admin::ssh_drop,
            admin::ssh_who,
            admin::disk_volumes,
            admin::disk_usage,
            admin::disk_biggest,
            term::term_open_local,
            term::term_open,
            term::term_write,
            term::term_resize,
            term::term_close,
            term::term_hold,
            logs::log_timeline,
            logs::log_only_new,
            logs::log_search,
            logs::log_open_merged,
            fsops::read_text_file,
            fsops::write_text_file,
            fsops::clear_readonly,
            fsops::list_dir,
            fsops::stat_path,
            fsops::create_file,
            fsops::create_dir,
            fsops::rename_path,
            fsops::delete_path,
            fsops::home_dir,
            fsops::walk_files,
            fsops::read_for_compare,
            store::load_store,
            store::save_store,
            store::save_settings,
            store::app_data_dir,
            sshconfig::import_ssh_config,
            sftp::conn_list,
            sftp::conn_save,
            sftp::conn_quick,
            rdm::import_rdm,
            sync::sync_plan,
            sync::sync_apply,
            backup::config_backup,
            pcregen::pcregen_sets,
            pcregen::pcregen_add,
            pcregen::pcregen_look,
            pcregen::pcregen_start,
            pcregen::pcregen_stop,
            pcregen::pcregen_fetch,
            sftp::conn_delete,
            sftp::sftp_test,
            sftp::sftp_connect,
            sftp::sftp_disconnect,
            sftp::sftp_connected,
            sftp::sftp_list,
            sftp::sftp_read_text,
            sftp::file_peek,
            sftp::sftp_write_text,
            sftp::sftp_overwrite_text,
            sftp::sftp_check_saved,
            sftp::sftp_mkdir,
            sftp::sftp_create_file,
            sftp::sftp_rename,
            sftp::sftp_remove,
            sftp::sftp_stat,
            sftp::sftp_realpath,
            transfers::transfer_enqueue,
            transfers::transfer_cancel,
            transfers::transfer_pause,
            transfers::transfer_resume,
            history::history_add,
            history::history_list,
            history::history_read,
            logs::log_open_local,
            logs::log_open_remote,
            logs::log_close,
            logs::log_lines,
            logs::log_context,
            logs::log_filter,
            logs::log_refresh,
            logs::log_find_faults,
            profiles::profiles_load,
            profiles::profiles_save,
            profiles::profiles_defaults,
            sshx::ssh_agent_keys,
            sshx::sftp_perms,
            sshx::sftp_chmod,
            sshx::known_hosts_list,
            sshx::known_hosts_remove,
            rdp::rdp_connect,
            rdp::rdp_input,
            rdp::rdp_resize,
            rdp::rdp_clipboard,
            rdp::rdp_fetch,
            ocr::ocr_read,
            clip::clip_write,
            clip::clip_read,
            rdp::rdp_redraw,
            rdp::rdp_close,
            rdp::rdp_cad,
            rdp::rdp_check,
            sftp::conn_temp,
            sftp::team_load,
            pruebas::test_probe,
            pruebas::test_web_check,
            pruebas::test_files_prepare,
            pruebas::test_sha256,
            pruebas::test_touch,
            pruebas::test_drop,
            pruebas::test_report_dir,
            pruebas::test_save_png,
            pruebas::test_copy,
            pruebas::test_write_csv,
            web::web_open,
            web::web_bounds,
            web::web_visible,
            web::web_nav,
            web::web_close,
            web::web_devtools,
            web::web_cert_accept,
            web::web_cert_days,
            tray::tray_set,
            web::web_login,
            web::web_has_login,
            web::web_login_state,
            web::web_capture,
            web::web_ping,
            ide::ide_tools,
            ide::ide_tool_install,
            ide::shellcheck_run,
            ide::format_external,
            ide::lsp_start,
            ide::lsp_send,
            ide::lsp_stop,
            ide::lsp_shadow_dir,
            dircmp::dir_compare,
            dircmp::dir_compare_read,
            dircmp::hex_read,
            localfiles::open_with_system,
            localfiles::read_binary_file,
            localfiles::powershell_admin,
            localfiles::sudo_inline,
            localfiles::file_assoc_status,
            localfiles::file_assoc_set,
            localfiles::open_default_apps,
            localfiles::open_dev_settings,
            bitwarden::bw_status,
            bitwarden::bw_parse_note,
            bitwarden::bw_parse_name,
            bitwarden::bw_unlock,
            bitwarden::bw_login_code,
            bitwarden::bw_login_cancel,
            bitwarden::bw_lock,
            bitwarden::bw_import_plan,
            bitwarden::bw_import_apply,
            bitwarden::bw_team_load,
            bitwarden::bw_team_clear,
            sftp::conn_delete_many,
            bitwarden::bw_why,
            bitwarden::bw_sync,
            bitwarden::bw_state,
            bitwarden::bw_copy,
            bitwarden::bw_entries,
            bitwarden::bw_allow_whole_vault,
            bitwarden::bw_check,
            term::term_type_secret,
            windows::window_detach,
            windows::window_handoff,
            windows::window_at_cursor,
            windows::window_send,
            windows::window_to_cursor,
        ])
        .run(context)
        .expect("error al iniciar Drakode");
}

#[cfg(test)]
mod tests {
    #[test]
    fn paths_from_the_command_line() {
        let v = |a: &[&str]| super::args_paths(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>(), std::path::Path::new("/trabajo"));
        // En Windows la relativa se une con «\».
        let rel = format!("/trabajo{}a.txt", std::path::MAIN_SEPARATOR);
        assert_eq!(v(&["drakode", "--algo", "a.txt", "/x/b.txt"]), vec![rel.as_str(), "/x/b.txt"]);
        #[cfg(windows)]
        assert_eq!(v(&["drakode", "C:\""]), vec!["C:\\"]);
        assert_eq!(v(&["drakode", "/con espacio\""]), vec!["/con espacio"]);
        assert!(v(&["drakode"]).is_empty());
    }
}
