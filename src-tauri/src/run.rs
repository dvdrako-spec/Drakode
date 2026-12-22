//! Ejecutar scripts (.py, .ps1, .bat/.cmd) con el intérprete instalado en el
//! equipo. La salida llega como eventos «run» a la interfaz y lo que escribe
//! el usuario en el panel llega al script por la entrada estándar (input(),
//! Read-Host, set /p).
//!
//! PowerShell va envuelto (ver `ps_wrapper`) para que:
//! - un error no capturado (Write-Error, Read-Host sin datos…) dé código 1,
//! - cada error diga la línea real del script y no la del envoltorio.

use crate::error::{CmdResult, E};
use serde::Serialize;
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};

#[derive(Default)]
pub struct Runs {
    next: AtomicU64,
    kill: tokio::sync::Mutex<HashMap<u64, tokio::sync::oneshot::Sender<()>>>,
    stdin: tokio::sync::Mutex<HashMap<u64, Arc<tokio::sync::Mutex<ChildStdin>>>>,
}

/// Envoltorio de PowerShell. Las comillas simples de la ruta ya van dobladas.
pub fn ps_wrapper(quoted_path: &str) -> String {
    format!(
        r#"[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
[Console]::InputEncoding=[System.Text.Encoding]::UTF8
$OutputEncoding=[System.Text.Encoding]::UTF8
$global:__drakodeFallo = $false
function __drakodeError($r) {{
  $global:__drakodeFallo = $true
  [Console]::Error.WriteLine($r.ToString())
  $m = [regex]::Match([string]$r.ScriptStackTrace, ',\s*(.+?\.ps1):\s*\S+\s+(\d+)')
  if ($m.Success) {{
    [Console]::Error.WriteLine('    En ' + $m.Groups[1].Value + ':' + $m.Groups[2].Value + ' Carácter:1')
  }} elseif ($r.InvocationInfo -and $r.InvocationInfo.ScriptName) {{
    [Console]::Error.WriteLine('    En ' + $r.InvocationInfo.ScriptName + ':' + $r.InvocationInfo.ScriptLineNumber + ' Carácter:' + $r.InvocationInfo.OffsetInLine)
  }}
}}
$LASTEXITCODE = 0
try {{
  & '{quoted_path}' 2>&1 | ForEach-Object {{ if ($_ -is [System.Management.Automation.ErrorRecord]) {{ __drakodeError $_ }} else {{ $_ }} }}
}} catch {{
  __drakodeError $_
}}
if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) {{ exit $LASTEXITCODE }}
if ($global:__drakodeFallo) {{ exit 1 }}
exit 0
"#
    )
}

fn encoded_command(script: &str) -> String {
    use base64::Engine;
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(utf16)
}

/// Detiene el proceso y todo lo que haya lanzado (un .bat que abre otros programas).
async fn kill_tree(child: &mut tokio::process::Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let mut c = Command::new("taskkill");
        c.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        no_window(&mut c);
        if let Ok(Ok(st)) = tokio::time::timeout(std::time::Duration::from_secs(5), c.status()).await {
            if st.success() {
                return;
            }
        }
    }
    let _ = child.kill().await;
}

#[derive(Serialize, Clone)]
struct RunEvent {
    id: u64,
    /// "out" | "err" | "exit"
    kind: &'static str,
    text: String,
    code: Option<i32>,
    ms: u128,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
    pub id: u64,
    pub command: String,
    pub interpreter: String,
}

fn decode(b: &[u8]) -> String {
    match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::WINDOWS_1252.decode(b).0.into_owned(),
    }
}

fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = cmd;
}

/// Prueba un intérprete y devuelve su descripción («Python 3.12 (C:\…\python.exe)»).
async fn probe(program: &str, args: &[&str]) -> Option<String> {
    let mut c = Command::new(program);
    c.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    no_window(&mut c);
    let out = tokio::time::timeout(std::time::Duration::from_secs(6), c.output()).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    Some(decode(&out.stdout).trim().to_string())
}

/// (programa, argumentos, versión) del intérprete de Python encontrado.
type PyFound = (String, Vec<String>, String);
static PY_CACHE: std::sync::OnceLock<tokio::sync::Mutex<Option<PyFound>>> = std::sync::OnceLock::new();

/// (programa, argumentos previos, descripción)
async fn python() -> CmdResult<(String, Vec<String>, String)> {
    let cell = PY_CACHE.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut g = cell.lock().await;
    if let Some(v) = g.clone() {
        return Ok(v);
    }
    let code = "import sys;print('Python %d.%d (%s)' % (sys.version_info[0], sys.version_info[1], sys.executable))";
    let candidates: &[(&str, &[&str])] =
        if cfg!(windows) { &[("py", &["-3"]), ("python", &[]), ("python3", &[])] } else { &[("python3", &[]), ("python", &[])] };
    for (prog, pre) in candidates {
        let mut args: Vec<&str> = pre.to_vec();
        args.extend(["-c", code]);
        if let Some(desc) = probe(prog, &args).await {
            let v = (prog.to_string(), pre.iter().map(|s| s.to_string()).collect(), desc);
            *g = Some(v.clone());
            return Ok(v);
        }
    }
    Err(E::msg("No encuentro Python en este equipo. Instálalo desde python.org (marca «Add python.exe to PATH») y vuelve a probar."))
}

#[tauri::command]
pub async fn run_script(app: AppHandle, runs: State<'_, Runs>, path: String) -> CmdResult<RunInfo> {
    let lower = path.to_lowercase();
    let dir = std::path::Path::new(&path).parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let name = std::path::Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let (mut cmd, command, interpreter) = if lower.ends_with(".py") || lower.ends_with(".pyw") {
        let (prog, pre, desc) = python().await?;
        let mut c = Command::new(&prog);
        c.args(&pre).arg("-u").arg(&path);
        c.env("PYTHONIOENCODING", "utf-8").env("PYTHONUNBUFFERED", "1").env("PYTHONUTF8", "1");
        (c, format!("python {name}"), desc)
    } else if lower.ends_with(".ps1") {
        let prog = if cfg!(windows) { "powershell.exe" } else { "pwsh" };
        let mut c = Command::new(prog);
        let quoted = path.replace('\'', "''");
        // Sin -NonInteractive: así Read-Host puede pedir datos (llegan por la entrada estándar).
        c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
        c.arg(encoded_command(&ps_wrapper(&quoted)));
        (c, format!("powershell {name}"), if cfg!(windows) { "Windows PowerShell".into() } else { "PowerShell".into() })
    } else if cfg!(windows) && (lower.ends_with(".bat") || lower.ends_with(".cmd")) {
        let mut c = Command::new("cmd.exe");
        // Con /S y comillas de más, cmd quita solo las de fuera: así valen las
        // rutas con «&», paréntesis o espacios.
        #[cfg(windows)]
        c.raw_arg(format!("/D /S /C \"\"{path}\"\""));
        #[cfg(not(windows))]
        c.args(["/D", "/C"]).arg(&path);
        (c, format!("cmd /c {name}"), "Símbolo del sistema".into())
    } else {
        return Err(E::msg("Solo se pueden ejecutar scripts .py, .ps1, .bat o .cmd"));
    };
    cmd.current_dir(&dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| E::msg(format!("No se pudo ejecutar: {e}")))?;
    let id = runs.next.fetch_add(1, Ordering::Relaxed) + 1;
    let (ktx, krx) = tokio::sync::oneshot::channel::<()>();
    runs.kill.lock().await.insert(id, ktx);
    if let Some(si) = child.stdin.take() {
        runs.stdin.lock().await.insert(id, Arc::new(tokio::sync::Mutex::new(si)));
    }
    let t0 = std::time::Instant::now();
    let app = Arc::new(app);

    let pipe = |mut r: Box<dyn tokio::io::AsyncRead + Unpin + Send>, kind: &'static str, app: Arc<AppHandle>| {
        tokio::spawn(async move {
            let mut buf = vec![0u8; 8192];
            let mut pending: Vec<u8> = Vec::new();
            loop {
                let n = match r.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                pending.extend_from_slice(&buf[..n]);
                // No partir un carácter UTF-8 por la mitad.
                let cut = match std::str::from_utf8(&pending) {
                    Ok(_) => pending.len(),
                    Err(e) if e.error_len().is_none() => e.valid_up_to(),
                    Err(_) => pending.len(),
                };
                if cut > 0 {
                    let text = decode(&pending[..cut]);
                    pending.drain(..cut);
                    let _ = app.emit("run", RunEvent { id, kind, text, code: None, ms: 0 });
                }
            }
            if !pending.is_empty() {
                let _ = app.emit("run", RunEvent { id, kind, text: decode(&pending), code: None, ms: 0 });
            }
        })
    };
    let so = pipe(Box::new(child.stdout.take().unwrap()), "out", app.clone());
    let se = pipe(Box::new(child.stderr.take().unwrap()), "err", app.clone());
    let app2 = app.clone();
    tokio::spawn(async move {
        let code = tokio::select! {
            st = child.wait() => st.ok().and_then(|s| s.code()),
            _ = krx => {
                kill_tree(&mut child).await;
                None
            }
        };
        // Lo que quede por leer. Con límite: un programa que el script dejó
        // abierto mantiene la salida y el panel se quedaba en «Ejecutando…».
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            let _ = so.await;
            let _ = se.await;
        })
        .await;
        let runs = app2.state::<Runs>();
        runs.kill.lock().await.remove(&id);
        runs.stdin.lock().await.remove(&id);
        let _ = app2.emit("run", RunEvent { id, kind: "exit", text: String::new(), code, ms: t0.elapsed().as_millis() });
    });
    Ok(RunInfo { id, command, interpreter })
}

#[tauri::command]
pub async fn run_stop(runs: State<'_, Runs>, id: u64) -> CmdResult<()> {
    let kill = runs.kill.lock().await.remove(&id);
    if let Some(tx) = kill {
        let _ = tx.send(());
    }
    runs.stdin.lock().await.remove(&id);
    Ok(())
}

/// Lo que escribe el usuario en el panel de salida (una línea, con su Intro).
/// `close` cierra la entrada (equivale a Ctrl+Z / fin de datos).
#[tauri::command]
pub async fn run_input(runs: State<'_, Runs>, id: u64, text: String, close: bool) -> CmdResult<()> {
    if close {
        runs.stdin.lock().await.remove(&id);
        return Ok(());
    }
    // Se suelta la lista antes de escribir: si el script no lee, la escritura
    // espera y no debe impedir pararlo ni usar los demás.
    let si = runs.stdin.lock().await.get(&id).cloned().ok_or_else(|| E::msg("El script ya no acepta datos"))?;
    let mut si = si.lock().await;
    let line = if cfg!(windows) { format!("{text}\r\n") } else { format!("{text}\n") };
    let send = async {
        si.write_all(line.as_bytes()).await?;
        si.flush().await
    };
    match tokio::time::timeout(std::time::Duration::from_secs(10), send).await {
        Ok(r) => r.map_err(|e| E::msg(format!("No se pudo enviar: {e}"))),
        Err(_) => Err(E::msg("El script no está leyendo lo que se le escribe")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapper_quotes_and_encodes() {
        let w = ps_wrapper("C:\\t\\it''s.ps1");
        assert!(w.contains("& 'C:\\t\\it''s.ps1'"));
        assert!(w.contains("exit 1"));
        let e = encoded_command("ñ");
        use base64::Engine;
        let raw = base64::engine::general_purpose::STANDARD.decode(e).unwrap();
        assert_eq!(raw, vec![0xF1, 0x00]);
    }
}
