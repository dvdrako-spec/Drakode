//! Herramientas del IDE (1.5):
//! - ShellCheck: revisa scripts de shell y marca los fallos en el editor.
//! - Formatear al guardar con herramientas externas (shfmt para shell, ruff
//!   para Python). JSON, YAML y XML se formatean en la interfaz.
//! - Servidores de lenguaje (LSP): errores en vivo y autocompletado para bash,
//!   Python y Rust. Drakode solo hace de puente: lanza el servidor y pasa los
//!   mensajes JSON-RPC entre él y la interfaz.
//!
//! Las herramientas se buscan primero en %APPDATA%\Drakode\herramientas y
//! luego en el PATH. ShellCheck, shfmt y rust-analyzer se pueden descargar
//! desde Drakode (GitHub Releases, versión fija).

use crate::error::{lock, CmdResult, E};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::Emitter;

pub fn tools_dir() -> PathBuf {
    crate::store::app_dir().join("herramientas")
}

fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// Busca un programa en la carpeta de herramientas y en el PATH.
pub fn find_tool(name: &str) -> Option<PathBuf> {
    let own = tools_dir().join(exe(name));
    if own.is_file() {
        return Some(own);
    }
    let path = std::env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) { vec![".exe".into(), ".cmd".into(), ".bat".into()] } else { vec![String::new()] };
    for dir in std::env::split_paths(&path) {
        for ext in &exts {
            let p = dir.join(format!("{name}{ext}"));
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn command(path: &Path) -> Command {
    // Los .cmd de npm (bash-language-server.cmd) hay que lanzarlos con cmd /C.
    let is_cmd = path.extension().map(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat")).unwrap_or(false);
    #[allow(unused_mut)]
    let mut c = if is_cmd {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(path);
        c
    } else {
        Command::new(path)
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

/// Herramientas que se pueden descargar: (nombre, url, ¿es zip?).
fn download_info(tool: &str) -> Option<(&'static str, &'static str, bool)> {
    if cfg!(windows) {
        match tool {
            "shellcheck" => Some(("shellcheck", "https://github.com/koalaman/shellcheck/releases/download/v0.11.0/shellcheck-v0.11.0.zip", true)),
            "shfmt" => Some(("shfmt", "https://github.com/mvdan/sh/releases/download/v3.12.0/shfmt_v3.12.0_windows_amd64.exe", false)),
            "rust-analyzer" => {
                Some(("rust-analyzer", "https://github.com/rust-lang/rust-analyzer/releases/latest/download/rust-analyzer-x86_64-pc-windows-msvc.zip", true))
            }
            _ => None,
        }
    } else {
        None
    }
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ToolStatus {
    pub name: String,
    /// Ruta encontrada (vacía si no está).
    pub path: String,
    /// Se puede descargar desde Drakode.
    pub downloadable: bool,
}

#[tauri::command]
pub async fn ide_tools() -> CmdResult<Vec<ToolStatus>> {
    let names = ["shellcheck", "shfmt", "ruff", "bash-language-server", "pylsp", "pyright-langserver", "rust-analyzer"];
    Ok(names
        .iter()
        .map(|n| ToolStatus {
            name: n.to_string(),
            path: find_tool(n).map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
            downloadable: download_info(n).is_some(),
        })
        .collect())
}

/// Descarga una herramienta a %APPDATA%\Drakode\herramientas (con PowerShell,
/// sin añadir un cliente HTTP a Drakode).
#[tauri::command]
pub async fn ide_tool_install(tool: String) -> CmdResult<String> {
    let Some((name, url, zip)) = download_info(&tool) else {
        return Err(E::msg(format!("«{tool}» no se puede descargar desde Drakode; instálalo a mano")));
    };
    let dir = tools_dir();
    std::fs::create_dir_all(&dir)?;
    let target = dir.join(exe(name));
    let tmp = dir.join(format!("{name}.descarga{}", if zip { ".zip" } else { "" }));
    let unpack = dir.join(format!("{name}-zip"));
    // Comillas simples dobladas: una carpeta de usuario como «O'Neil» rompía la orden.
    let q = |p: &Path| p.display().to_string().replace('\'', "''");
    let script = if zip {
        format!(
            "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol='Tls12'; \
             Invoke-WebRequest -UseBasicParsing -Uri '{url}' -OutFile '{tmp}'; \
             if (Test-Path '{unpack}') {{ Remove-Item -Recurse -Force '{unpack}' }}; \
             Expand-Archive -Force '{tmp}' '{unpack}'; \
             $f = Get-ChildItem -Recurse '{unpack}' -Filter '{exe}' | Select-Object -First 1; \
             Copy-Item -Force $f.FullName '{target}'; Remove-Item -Recurse -Force '{unpack}'; Remove-Item -Force '{tmp}'",
            tmp = q(&tmp),
            unpack = q(&unpack),
            target = q(&target),
            exe = exe(name)
        )
    } else {
        format!(
            "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol='Tls12'; \
             Invoke-WebRequest -UseBasicParsing -Uri '{url}' -OutFile '{tmp}'; Move-Item -Force '{tmp}' '{target}'",
            tmp = q(&tmp),
            target = q(&target)
        )
    };
    let out = tokio::task::spawn_blocking(move || {
        let mut c = command(Path::new("powershell.exe"));
        c.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
        c.output()
    })
    .await
    .map_err(|e| E::msg(e.to_string()))?
    .map_err(|e| E::msg(format!("No se pudo lanzar PowerShell: {e}")))?;
    if !out.status.success() || !target.is_file() {
        return Err(E::msg(format!("No se pudo descargar {name}: {}", String::from_utf8_lossy(&out.stderr).trim())));
    }
    Ok(target.to_string_lossy().to_string())
}

/// Ejecuta un programa pasándole `input` por la entrada estándar.
fn run_stdin(path: &Path, args: &[&str], input: &str, cwd: Option<&Path>) -> CmdResult<(bool, String, String)> {
    let mut c = command(path);
    c.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(d) = cwd {
        if d.is_dir() {
            c.current_dir(d);
        }
    }
    let mut child = c.spawn().map_err(|e| E::msg(format!("No se pudo lanzar {}: {e}", path.display())))?;
    let mut stdin = child.stdin.take().expect("stdin");
    let data = input.as_bytes().to_vec();
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&data);
    });
    let out = child.wait_with_output()?;
    let _ = writer.join();
    Ok((out.status.success(), String::from_utf8_lossy(&out.stdout).to_string(), String::from_utf8_lossy(&out.stderr).to_string()))
}

// ---------- ShellCheck ----------

#[derive(Serialize, Deserialize, ts_rs::TS, Debug)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ScDiag {
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
    /// "error" | "warning" | "info" | "style"
    pub level: String,
    pub code: u32,
    pub message: String,
}

pub fn parse_shellcheck(json: &str) -> Vec<ScDiag> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Raw {
        line: u32,
        column: u32,
        end_line: u32,
        end_column: u32,
        level: String,
        code: u32,
        message: String,
    }
    serde_json::from_str::<Vec<Raw>>(json)
        .unwrap_or_default()
        .into_iter()
        .map(|r| ScDiag { line: r.line, column: r.column, end_line: r.end_line, end_column: r.end_column, level: r.level, code: r.code, message: r.message })
        .collect()
}

/// Revisa un script. `shell` es «bash», «sh»… o vacío para que ShellCheck
/// lo deduzca del #!. Devuelve el error «no_tool» si no está instalado.
#[tauri::command]
pub async fn shellcheck_run(text: String, shell: String) -> CmdResult<Vec<ScDiag>> {
    let Some(path) = find_tool("shellcheck") else {
        return Err(E::code("no_tool", "shellcheck"));
    };
    tokio::task::spawn_blocking(move || {
        let mut args = vec!["-f", "json", "-x"];
        // Sin #! ShellCheck no sabe qué shell es: se le dice bash.
        let has_shebang = text.starts_with("#!");
        let sh = if shell.trim().is_empty() && !has_shebang { "bash".to_string() } else { shell };
        if !sh.trim().is_empty() {
            args.push("-s");
            args.push(sh.trim());
        }
        args.push("-");
        let (_, out, err) = run_stdin(&path, &args, &text, None)?;
        if out.trim().is_empty() && !err.trim().is_empty() {
            return Err(E::msg(format!("ShellCheck: {}", err.trim())));
        }
        Ok(parse_shellcheck(&out))
    })
    .await
    .map_err(|e| E::msg(e.to_string()))?
}

// ---------- formatear con herramientas externas ----------

/// Formatea con shfmt (shell) o ruff (Python). «no_tool» si no está.
#[tauri::command]
pub async fn format_external(lang: String, text: String, indent: u32) -> CmdResult<String> {
    let (tool, args): (&str, Vec<String>) = match lang.as_str() {
        "shell" => ("shfmt", vec!["-i".into(), indent.to_string(), "-".into()]),
        "python" => ("ruff", vec!["format".into(), "--stdin-filename".into(), "drakode.py".into(), "-".into()]),
        _ => return Err(E::msg("Este lenguaje no tiene formateador externo")),
    };
    let Some(path) = find_tool(tool) else {
        return Err(E::code("no_tool", tool));
    };
    tokio::task::spawn_blocking(move || {
        let a: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        let (ok, out, err) = run_stdin(&path, &a, &text, None)?;
        if !ok {
            return Err(E::msg(format!("{tool}: {}", err.trim().lines().next().unwrap_or("no se pudo formatear"))));
        }
        Ok(out)
    })
    .await
    .map_err(|e| E::msg(e.to_string()))?
}

// ---------- servidores de lenguaje (LSP) ----------

struct LspProc {
    child: Child,
    stdin: ChildStdin,
}

#[derive(Default)]
pub struct Lsp {
    procs: Mutex<HashMap<u32, Arc<Mutex<LspProc>>>>,
    next: Mutex<u32>,
}

#[derive(Serialize, Clone)]
struct LspEvent {
    id: u32,
    /// "msg" | "closed"
    kind: &'static str,
    data: String,
}

/// Programa y argumentos del servidor de cada lenguaje.
fn server_for(lang: &str) -> CmdResult<(PathBuf, Vec<&'static str>)> {
    let pick =
        |opts: &[(&str, &[&'static str])]| -> Option<(PathBuf, Vec<&'static str>)> { opts.iter().find_map(|(n, a)| find_tool(n).map(|p| (p, a.to_vec()))) };
    let found = match lang {
        "shell" => pick(&[("bash-language-server", &["start"])]),
        "python" => pick(&[("pylsp", &[]), ("pyright-langserver", &["--stdio"])]),
        "rust" => pick(&[("rust-analyzer", &[])]),
        _ => return Err(E::msg("Sin servidor de lenguaje para este tipo de archivo")),
    };
    found.ok_or_else(|| E::code("no_tool", lang.to_string()))
}

/// Lee mensajes con cabecera Content-Length del servidor.
pub fn read_message(r: &mut impl BufRead) -> std::io::Result<Option<String>> {
    let mut len: Option<usize> = None;
    loop {
        let mut line = String::new();
        if r.read_line(&mut line)? == 0 {
            return Ok(None);
        }
        let l = line.trim_end();
        if l.is_empty() {
            break;
        }
        if let Some(v) = l.strip_prefix("Content-Length:") {
            len = v.trim().parse().ok();
        }
    }
    let Some(n) = len else { return Ok(Some(String::new())) };
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf)?;
    Ok(Some(String::from_utf8_lossy(&buf).to_string()))
}

#[tauri::command]
pub async fn lsp_start(app: tauri::AppHandle, state: tauri::State<'_, Lsp>, lang: String, root: String) -> CmdResult<u32> {
    let (path, args) = server_for(&lang)?;
    let mut c = command(&path);
    c.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    if !root.is_empty() && Path::new(&root).is_dir() {
        c.current_dir(&root);
    }
    let mut child = c.spawn().map_err(|e| E::msg(format!("No se pudo lanzar {}: {e}", path.display())))?;
    let stdin = child.stdin.take().ok_or_else(|| E::msg("sin stdin"))?;
    let stdout = child.stdout.take().ok_or_else(|| E::msg("sin stdout"))?;
    let id = {
        let mut n = lock(&state.next);
        *n += 1;
        *n
    };
    lock(&state.procs).insert(id, Arc::new(Mutex::new(LspProc { child, stdin })));
    std::thread::spawn(move || {
        let mut r = BufReader::new(stdout);
        while let Ok(Some(msg)) = read_message(&mut r) {
            if !msg.is_empty() {
                let _ = app.emit("lsp", LspEvent { id, kind: "msg", data: msg });
            }
        }
        let _ = app.emit("lsp", LspEvent { id, kind: "closed", data: String::new() });
    });
    Ok(id)
}

#[tauri::command]
pub async fn lsp_send(state: tauri::State<'_, Lsp>, id: u32, msg: String) -> CmdResult<()> {
    let p = lock(&state.procs).get(&id).cloned().ok_or_else(|| E::code("closed", "El servidor de lenguaje se cerró"))?;
    let mut p = lock(&p);
    write!(p.stdin, "Content-Length: {}\r\n\r\n{msg}", msg.len())
        .and_then(|_| p.stdin.flush())
        .map_err(|_| E::code("closed", "El servidor de lenguaje se cerró"))
}

#[tauri::command]
pub async fn lsp_stop(state: tauri::State<'_, Lsp>, id: u32) -> CmdResult<()> {
    if let Some(p) = lock(&state.procs).remove(&id) {
        let _ = lock(&p).child.kill();
    }
    Ok(())
}

/// Carpeta donde se escriben las copias de los archivos remotos que ve el
/// servidor de lenguaje (rutas file:// reales).
#[tauri::command]
pub async fn lsp_shadow_dir() -> CmdResult<String> {
    let d = crate::store::cache_dir().join("lsp");
    std::fs::create_dir_all(&d)?;
    Ok(d.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shellcheck_json() {
        let j = r#"[{"file":"-","line":2,"endLine":2,"column":6,"endColumn":8,"level":"warning","code":2086,"message":"Double quote to prevent globbing.","fix":null}]"#;
        let v = parse_shellcheck(j);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].code, 2086);
        assert_eq!(v[0].level, "warning");
    }

    #[test]
    fn lsp_framing() {
        let raw = b"Content-Length: 17\r\nContent-Type: x\r\n\r\n{\"jsonrpc\":\"2.0\"}Content-Length: 2\r\n\r\n{}";
        let mut r = std::io::BufReader::new(&raw[..]);
        assert_eq!(read_message(&mut r).unwrap().unwrap(), "{\"jsonrpc\":\"2.0\"}");
        assert_eq!(read_message(&mut r).unwrap().unwrap(), "{}");
        assert!(read_message(&mut r).unwrap().is_none());
    }
}
