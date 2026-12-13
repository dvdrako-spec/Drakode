//! Integración Git ligera y puente opcional de Agentes / IA local (Ollama gratis,
//! Gemini CLI, Claude Code, Codex) + proveedores de secretos adicionales (1Password CLI).
//!
//! Nada aquí requiere suscripción ni bloquea el arranque: todo se detecta bajo demanda.

use crate::error::{CmdResult, E};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;

fn hidden_cmd(prog: &str) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(prog);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

// ============================================================================
// 1. Git ligero para el IDE (rama, gutter de cambios, diff contra HEAD)
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub is_repo: bool,
    pub branch: String,
    pub dirty: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLineMark {
    /// Número de línea 1-indexado en el archivo actual.
    pub line: u32,
    /// "add" | "mod" | "del"
    pub kind: String,
}

#[tauri::command]
pub async fn git_info(dir: String) -> CmdResult<GitInfo> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&dir);
        let work = if p.is_file() { p.parent().unwrap_or(p) } else { p };
        let out = hidden_cmd("git").args(["rev-parse", "--abbrev-ref", "HEAD"]).current_dir(work).output();
        let Ok(o) = out else {
            return Ok(GitInfo { is_repo: false, branch: String::new(), dirty: 0 });
        };
        if !o.status.success() {
            return Ok(GitInfo { is_repo: false, branch: String::new(), dirty: 0 });
        }
        let branch = String::from_utf8_lossy(&o.stdout).trim().to_string();
        let dirty = hidden_cmd("git")
            .args(["status", "--porcelain"])
            .current_dir(work)
            .output()
            .ok()
            .filter(|x| x.status.success())
            .map(|x| String::from_utf8_lossy(&x.stdout).lines().filter(|l| !l.trim().is_empty()).count() as u32)
            .unwrap_or(0);
        Ok(GitInfo { is_repo: true, branch, dirty })
    })
    .await
    .map_err(|e| E::msg(e.to_string()))?
}

/// Parsea `git diff -U0` en marcas por línea para el gutter del editor.
pub fn parse_git_diff_marks(diff: &str) -> Vec<GitLineMark> {
    let mut marks = Vec::new();
    for line in diff.lines() {
        // @@ -old_start[,old_count] +new_start[,new_count] @@
        if !line.starts_with("@@ ") {
            continue;
        }
        let Some(rest) = line.strip_prefix("@@ ") else { continue };
        let Some((hdr, _)) = rest.split_once(" @@") else { continue };
        let mut parts = hdr.split_whitespace();
        let (Some(old_p), Some(new_p)) = (parts.next(), parts.next()) else { continue };
        let parse_range = |s: &str| -> (u32, u32) {
            let s = s.trim_start_matches(['-', '+']);
            if let Some((a, b)) = s.split_once(',') {
                (a.parse().unwrap_or(0), b.parse().unwrap_or(0))
            } else {
                (s.parse().unwrap_or(0), 1)
            }
        };
        let (_, old_cnt) = parse_range(old_p);
        let (new_start, new_cnt) = parse_range(new_p);
        if new_cnt == 0 {
            marks.push(GitLineMark { line: new_start.max(1), kind: "del".into() });
        } else if old_cnt == 0 {
            for i in 0..new_cnt.min(2000) {
                marks.push(GitLineMark { line: new_start + i, kind: "add".into() });
            }
        } else {
            for i in 0..new_cnt.min(2000) {
                marks.push(GitLineMark { line: new_start + i, kind: "mod".into() });
            }
        }
    }
    marks
}

#[tauri::command]
pub async fn git_file_marks(path: String) -> CmdResult<Vec<GitLineMark>> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&path);
        let Some(parent) = p.parent() else { return Ok(vec![]) };
        let out = hidden_cmd("git").args(["diff", "-U0", "HEAD", "--"]).arg(p).current_dir(parent).output();
        let Ok(o) = out else { return Ok(vec![]) };
        if !o.status.success() {
            return Ok(vec![]);
        }
        Ok(parse_git_diff_marks(&String::from_utf8_lossy(&o.stdout)))
    })
    .await
    .map_err(|e| E::msg(e.to_string()))?
}

#[tauri::command]
pub async fn git_show_head(path: String) -> CmdResult<String> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&path);
        let Some(parent) = p.parent() else { return Err(E::msg("Ruta no válida")) };
        let rel = hidden_cmd("git")
            .args(["ls-files", "--full-name", "--"])
            .arg(p)
            .current_dir(parent)
            .output()
            .map_err(|e| E::msg(format!("Git no disponible: {e}")))?;
        let rel_path = String::from_utf8_lossy(&rel.stdout).trim().to_string();
        if rel_path.is_empty() {
            return Err(E::msg("Este archivo aún no está en Git"));
        }
        let spec = format!("HEAD:{rel_path}");
        let out = hidden_cmd("git").args(["show", &spec]).current_dir(parent).output().map_err(|e| E::msg(e.to_string()))?;
        if !out.status.success() {
            return Err(E::msg(String::from_utf8_lossy(&out.stderr).trim().to_string()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    })
    .await
    .map_err(|e| E::msg(e.to_string()))?
}

// ============================================================================
// 2. Detección de Agentes CLI (gratis/existentes) y Ollama local (100% gratis)
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub id: String,
    pub name: String,
    pub kind: String, // "cli" | "local_llm" | "offline"
    pub available: bool,
    pub detail: String,
    pub free: bool,
}

#[tauri::command]
pub async fn agents_detect(ollama_url: Option<String>) -> CmdResult<Vec<AgentStatus>> {
    let url = ollama_url.unwrap_or_else(|| "http://127.0.0.1:11434".to_string());
    let mut list = vec![AgentStatus {
        id: "offline".into(),
        name: "Analizador Drakode (sin IA)".into(),
        kind: "offline".into(),
        available: true,
        detail: "Reglas locales para MX-ONE, SIP y Linux · 0 suscripciones".into(),
        free: true,
    }];

    // Ollama local (gratis, privado en tu PC)
    let ollama_models = fetch_ollama_models(&url).await;
    list.push(AgentStatus {
        id: "ollama".into(),
        name: "Ollama (IA local gratuita)".into(),
        kind: "local_llm".into(),
        available: !ollama_models.is_empty(),
        detail: if ollama_models.is_empty() {
            format!("No detectado en {url} (gratis en ollama.com)")
        } else {
            format!("{} modelos: {}", ollama_models.len(), ollama_models.iter().take(3).cloned().collect::<Vec<_>>().join(", "))
        },
        free: true,
    });

    // Agentes CLI instalados en PATH
    let clis = [("gemini", "Gemini CLI", true), ("claude", "Claude Code", false), ("codex", "Codex CLI", false), ("op", "1Password CLI", false)];
    for (bin, name, free) in clis {
        if bin == "op" {
            continue;
        }
        let path = crate::ide::find_tool(bin);
        list.push(AgentStatus {
            id: bin.into(),
            name: name.into(),
            kind: "cli".into(),
            available: path.is_some(),
            detail: path.map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|| format!("«{bin}» no instalado en PATH")),
            free,
        });
    }
    Ok(list)
}

async fn fetch_ollama_models(base_url: &str) -> Vec<String> {
    let base = base_url.trim_end_matches('/');
    let host_port = base.trim_start_matches("http://").trim_start_matches("https://").split('/').next().unwrap_or("127.0.0.1:11434");
    let Ok(Ok(mut s)) = tokio::time::timeout(std::time::Duration::from_millis(600), tokio::net::TcpStream::connect(host_port)).await else {
        return vec![];
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let req = format!("GET /api/tags HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n\r\n");
    if s.write_all(req.as_bytes()).await.is_err() {
        return vec![];
    }
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), s.read_to_end(&mut buf)).await;
    let raw = String::from_utf8_lossy(&buf);
    let Some((_, body)) = raw.split_once("\r\n\r\n") else { return vec![] };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body.trim()) else { return vec![] };
    v.get("models")
        .and_then(|m| m.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.get("name").and_then(|n| n.as_str()).map(|s| s.to_string())).collect())
        .unwrap_or_default()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaReq {
    pub url: String,
    pub model: String,
    pub prompt: String,
}

/// Consulta directa a Ollama local (127.0.0.1) sin depender de librerías HTTP pesadas.
#[tauri::command]
pub async fn ollama_ask(req: OllamaReq) -> CmdResult<String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let base = req.url.trim_end_matches('/');
    let host_port = base.trim_start_matches("http://").trim_start_matches("https://").split('/').next().unwrap_or("127.0.0.1:11434");
    let mut s = tokio::time::timeout(std::time::Duration::from_secs(5), tokio::net::TcpStream::connect(host_port))
        .await
        .map_err(|_| E::msg("Ollama no respondió a tiempo"))?
        .map_err(|e| E::msg(format!("No se pudo conectar con Ollama ({host_port}): {e}")))?;

    let payload = serde_json::json!({
        "model": req.model,
        "prompt": req.prompt,
        "stream": false,
        "system": "Eres un ingeniero senior especialista en Linux, Mitel MX-ONE, SIP, redes y administración de sistemas. Responde en español, de forma concisa y práctica. Si propones comandos, ponlos en bloques de código claros y advierte si alguno afecta a producción."
    })
    .to_string();

    let http = format!(
        "POST /api/generate HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        payload.len(),
        payload
    );
    s.write_all(http.as_bytes()).await.map_err(|e| E::msg(e.to_string()))?;
    let mut buf = Vec::new();
    tokio::time::timeout(std::time::Duration::from_secs(90), s.read_to_end(&mut buf))
        .await
        .map_err(|_| E::msg("Tiempo de espera agotado esperando a Ollama"))?
        .map_err(|e| E::msg(e.to_string()))?;

    let raw = String::from_utf8_lossy(&buf);
    let Some((_, body)) = raw.split_once("\r\n\r\n") else {
        return Err(E::msg("Respuesta inválida de Ollama"));
    };
    // Si viene en chunked transfer-encoding, buscamos el primer '{' y el último '}'.
    let start = body.find('{').ok_or_else(|| E::msg("Ollama no devolvió JSON"))?;
    let end = body.rfind('}').ok_or_else(|| E::msg("Respuesta JSON incompleta"))?;
    let v: serde_json::Value = serde_json::from_str(&body[start..=end]).map_err(|e| E::msg(format!("JSON Ollama: {e}")))?;
    if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
        return Err(E::msg(format!("Ollama: {err}")));
    }
    Ok(v.get("response").and_then(|r| r.as_str()).unwrap_or("").trim().to_string())
}

// ============================================================================
// 3. Multi-Vault: detección de gestores (Bitwarden, 1Password CLI, KeePassXC)
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultProviderInfo {
    pub id: String,
    pub name: String,
    pub available: bool,
    pub detail: String,
}

#[tauri::command]
pub async fn vault_providers() -> CmdResult<Vec<VaultProviderInfo>> {
    let mut out = Vec::new();
    let op = crate::ide::find_tool("op");
    out.push(VaultProviderInfo {
        id: "1password".into(),
        name: "1Password CLI (op)".into(),
        available: op.is_some(),
        detail: op.map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|| "Instala «op» para usar secretos op://".into()),
    });
    let kp = crate::ide::find_tool("keepassxc-cli");
    out.push(VaultProviderInfo {
        id: "keepassxc".into(),
        name: "KeePassXC CLI (.kdbx)".into(),
        available: kp.is_some(),
        detail: kp.map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|| "Instala KeePassXC para bases locales .kdbx".into()),
    });
    Ok(out)
}

/// Obtiene un secreto puntual de 1Password CLI usando una referencia `op://Vault/Item/password`.
pub fn onepassword_read(secret_ref: &str) -> Option<crate::secrets::Secret> {
    let r = secret_ref.trim();
    if !r.starts_with("op://") {
        return None;
    }
    let op = crate::ide::find_tool("op")?;
    let out = hidden_cmd(&op.to_string_lossy()).args(["read", r]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let val = String::from_utf8_lossy(&out.stdout).trim_end_matches(['\r', '\n']).to_string();
    if val.is_empty() {
        None
    } else {
        Some(crate::secrets::Secret::new(val))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_hunks() {
        let diff = "\
@@ -5,0 +6,2 @@
+linea nueva 1
+linea nueva 2
@@ -12,1 +14,1 @@
-antes
+despues
@@ -20,2 +22,0 @@
-borrada1
-borrada2
";
        let marks = parse_git_diff_marks(diff);
        assert_eq!(marks.len(), 4);
        assert_eq!((marks[0].line, marks[0].kind.as_str()), (6, "add"));
        assert_eq!((marks[1].line, marks[1].kind.as_str()), (7, "add"));
        assert_eq!((marks[2].line, marks[2].kind.as_str()), (14, "mod"));
        assert_eq!((marks[3].line, marks[3].kind.as_str()), (22, "del"));
    }
}
