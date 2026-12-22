//! Prueba de conexión y pruebas automáticas (1.5.2).
//!
//! Lo que la interfaz no puede hacer sola para probar Drakode en el entorno de
//! pruebas (un Linux por SSH/SFTP, un Windows por RDP y una web):
//! - comprobar que se llega a un puerto,
//! - comprobar que la web responde y, si pide usuario con autenticación
//!   básica, que lo acepta,
//! - preparar archivos de prueba y calcular su huella SHA-256 para ver que
//!   llegan iguales,
//! - cortar a propósito una sesión SSH para probar la reconexión,
//! - guardar capturas e informes en Documentos\Drakode\pruebas.
//!
//! Ninguna contraseña se escribe en disco ni en el registro: llegan como
//! `Secret` (se borran con ceros al soltarlas).

use crate::error::{lock, CmdResult, E};
use crate::secrets::Secret;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub ok: bool,
    pub ms: u64,
    pub error: String,
}

/// ¿Se llega a `host:port`? (conexión TCP, 8 s como mucho).
#[tauri::command]
pub async fn test_probe(host: String, port: u16) -> CmdResult<Probe> {
    let host = host.trim().to_string();
    if host.is_empty() {
        return Err(E::msg("Falta la IP"));
    }
    let t0 = Instant::now();
    let r = tokio::time::timeout(Duration::from_secs(8), tokio::net::TcpStream::connect((host.as_str(), port))).await;
    let ms = t0.elapsed().as_millis() as u64;
    Ok(match r {
        Ok(Ok(_)) => Probe { ok: true, ms, error: String::new() },
        Ok(Err(e)) => Probe { ok: false, ms, error: format!("No se llega a {host}:{port}: {e}") },
        Err(_) => Probe { ok: false, ms, error: format!("{host}:{port} no responde en 8 s (¿cortafuegos o IP equivocada?)") },
    })
}

// ---------- web ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebCheck {
    /// Código HTTP de la última respuesta.
    pub status: u16,
    /// "basic_ok" (usuario aceptado), "form" (formulario de entrada: se
    /// prueba en la pestaña), "none" (no pide usuario).
    pub login: String,
    pub detail: String,
    /// Dirección final (tras redirecciones).
    pub url: String,
}

struct Resp {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl Resp {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

/// Lee la respuesta (cabeceras y como mucho 256 KB de cuerpo).
async fn read_resp<S: AsyncRead + Unpin>(s: &mut S) -> CmdResult<Resp> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 16384];
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        match tokio::time::timeout(left, s.read(&mut chunk)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > 256 * 1024 {
                    break;
                }
            }
            // Algunos servidores cortan TLS sin avisar al acabar: lo leído vale.
            Ok(Err(_)) => break,
            Err(_) => break,
        }
    }
    parse_resp(&buf).ok_or_else(|| E::msg("La web no devolvió una respuesta HTTP válida"))
}

fn parse_resp(buf: &[u8]) -> Option<Resp> {
    let end = buf.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&buf[..end]);
    let mut lines = head.lines();
    let first = lines.next()?;
    let status: u16 = first.split_whitespace().nth(1)?.parse().ok()?;
    let headers = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_string(), v.trim().to_string())).collect();
    let body = String::from_utf8_lossy(&buf[end + 4..]).into_owned();
    Some(Resp { status, headers, body })
}

fn has_password_field(html: &str) -> bool {
    let low = html.to_ascii_lowercase().replace(['"', '\''], "");
    low.contains("type=password")
}

fn known_web() -> HashMap<String, String> {
    crate::store::read_json("known_web.json").unwrap_or_default()
}

async fn request<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S, host: &str, path: &str, auth: Option<&str>) -> CmdResult<Resp> {
    let mut req = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: Drakode (prueba de conexion)\r\nAccept: text/html,*/*\r\nConnection: close\r\n");
    if let Some(a) = auth {
        req.push_str(&format!("Authorization: Basic {a}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.map_err(|e| E::msg(format!("No se pudo hablar con la web: {e}")))?;
    s.flush().await.ok();
    let r = read_resp(s).await;
    // La cabecera con la contraseña se borra de memoria.
    zeroize::Zeroize::zeroize(&mut req);
    r
}

/// Una petición GET (HTTP o HTTPS). Con HTTPS, el certificado se acepta si es
/// válido o si su huella es la recordada para ese equipo (la misma lista que
/// la pestaña web); si no, error "cert_unknown"/"cert_changed" con la huella.
async fn get(url: &tauri::Url, accept: Option<&str>, auth: Option<&str>) -> CmdResult<Resp> {
    let host = url.host_str().ok_or_else(|| E::msg("Dirección sin equipo"))?.to_string();
    let port = url.port_or_known_default().unwrap_or(443);
    let host_hdr = if url.port().is_some() { format!("{host}:{port}") } else { host.clone() };
    let path = match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_string(),
    };
    let tcp = tokio::time::timeout(Duration::from_secs(8), tokio::net::TcpStream::connect((host.as_str(), port)))
        .await
        .map_err(|_| E::code("timeout", format!("{host}:{port} no responde en 8 s")))?
        .map_err(|e| E::code("connect", format!("No se llega a {host}:{port}: {e}")))?;
    if url.scheme() != "https" {
        let mut tcp = tcp;
        return request(&mut tcp, &host_hdr, &path, auth).await;
    }
    let key = format!("{host}:{port}");
    let saved = known_web().get(&key).cloned();
    let seen: Arc<Mutex<Option<String>>> = Arc::default();
    let (cb_seen, cb_saved, cb_accept) = (seen.clone(), saved.clone(), accept.map(str::to_string));
    let callback: ironrdp_tls::CertificateValidationCallback = Arc::new(move |der: &[u8], _endpoint: &str, _err: &str| {
        let fp = crate::rdp::cert_fingerprint(der);
        *lock(&cb_seen) = Some(fp.clone());
        cb_saved.as_deref() == Some(fp.as_str()) || cb_accept.as_deref() == Some(fp.as_str())
    });
    let mut tls = match ironrdp_tls::upgrade_with_certificate_validation_callback(tcp, &host, callback).await {
        Ok((t, _)) => t,
        Err(e) => {
            if let Some(fp) = lock(&seen).clone() {
                if saved.as_deref() != Some(fp.as_str()) && accept != Some(fp.as_str()) {
                    return Err(match saved {
                        None => E::code("cert_unknown", format!("{key}|{fp}")),
                        Some(old) => E::code("cert_changed", format!("{key}|{fp}|{old}")),
                    });
                }
            }
            return Err(E::code("connect", format!("TLS con {host}: {e}")));
        }
    };
    if let (Some(fp), Some(a)) = (lock(&seen).clone(), accept) {
        if a == fp {
            // Aceptado: la pestaña web tampoco volverá a preguntar.
            let _ = crate::store::update_json("known_web.json", |m: &mut HashMap<String, String>| {
                m.insert(key, fp);
            });
        }
    }
    request(&mut tls, &host_hdr, &path, auth).await
}

/// ¿Responde la web? Si pide usuario con autenticación básica, se prueba con
/// el usuario y la contraseña; si tiene formulario, se prueba luego en la pestaña.
#[tauri::command]
pub async fn test_web_check(url: String, user: String, password: Option<Secret>, accept: Option<String>) -> CmdResult<WebCheck> {
    let mut target = url.trim().to_string();
    if target.is_empty() {
        return Err(E::msg("Falta la dirección"));
    }
    if !target.contains("://") {
        target = format!("https://{target}");
    }
    let mut u = tauri::Url::parse(&target).map_err(|e| E::msg(format!("Dirección no válida: {e}")))?;
    let mut resp = get(&u, accept.as_deref(), None).await?;
    // Redirecciones (como mucho 4, y solo dentro del mismo equipo).
    for _ in 0..4 {
        if !(300..400).contains(&resp.status) {
            break;
        }
        let Some(loc) = resp.header("location").map(str::to_string) else { break };
        let next = u.join(&loc).map_err(|e| E::msg(format!("Redirección no válida: {e}")))?;
        if next.host_str() != u.host_str() {
            return Ok(WebCheck {
                status: resp.status,
                login: "none".into(),
                detail: format!("La web responde y redirige a otro equipo ({next})"),
                url: next.to_string(),
            });
        }
        u = next;
        resp = get(&u, accept.as_deref(), None).await?;
    }
    let basic = resp.status == 401 && resp.header("www-authenticate").is_some_and(|v| v.to_ascii_lowercase().starts_with("basic"));
    if basic {
        let Some(pw) = password.filter(|p| !p.is_empty()) else {
            return Err(E::code("need_secret", "La web pide usuario y contraseña: escríbelos"));
        };
        use base64::Engine;
        let mut plain = Secret::new(format!("{user}:{}", pw.as_str()));
        let token = Secret::new(base64::engine::general_purpose::STANDARD.encode(plain.as_bytes()));
        zeroize::Zeroize::zeroize(&mut *plain);
        let r = get(&u, accept.as_deref(), Some(token.as_str())).await?;
        if r.status == 401 || r.status == 403 {
            return Err(E::code("auth_failed", format!("La web no aceptó el usuario o la contraseña (HTTP {})", r.status)));
        }
        return Ok(WebCheck { status: r.status, login: "basic_ok".into(), detail: format!("Usuario aceptado (HTTP {})", r.status), url: u.to_string() });
    }
    if resp.status >= 500 {
        return Err(E::code("http", format!("La web responde con un error del servidor (HTTP {})", resp.status)));
    }
    let form = has_password_field(&resp.body);
    let detail = if form {
        format!("Responde (HTTP {}). Tiene formulario de entrada: el usuario se prueba en la pestaña", resp.status)
    } else {
        format!("Responde (HTTP {})", resp.status)
    };
    Ok(WebCheck { status: resp.status, login: if form { "form" } else { "none" }.into(), detail, url: u.to_string() })
}

// ---------- archivos de prueba ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestFile {
    /// Ruta relativa con «/».
    pub rel: String,
    pub size: u64,
    pub sha256: String,
}

fn sha256_file(p: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(p)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

/// Bytes que no se repiten (cambian en cada prueba), para que un fallo de la
/// transferencia no pase desapercibido.
fn noise(len: usize) -> Vec<u8> {
    let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let mut x = (seed as u64) | 1;
    let mut v = Vec::with_capacity(len);
    while v.len() < len {
        // xorshift64
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        v.extend_from_slice(&x.to_le_bytes());
    }
    v.truncate(len);
    v
}

/// Crea en `dir` los archivos que se suben y se bajan en la prueba: un texto
/// con eñes y acentos, un binario de 1 MB y una subcarpeta con nombre con espacios.
#[tauri::command]
pub async fn test_files_prepare(dir: String) -> CmdResult<Vec<TestFile>> {
    let base = PathBuf::from(&dir);
    let files: Vec<(&str, Vec<u8>)> = vec![
        ("prueba-texto.txt", "Prueba de Drakode: año, señal, camión, pingüino.\r\nSegunda línea.\r\n".repeat(50).into_bytes()),
        ("prueba-binaria.bin", noise(1024 * 1024)),
        ("carpeta de prueba/año ñ.txt", "Archivo dentro de una carpeta.\n".as_bytes().to_vec()),
    ];
    let mut out = Vec::new();
    for (rel, bytes) in files {
        let p = base.join(rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| E::io(&parent.to_string_lossy(), e))?;
        }
        std::fs::write(&p, &bytes).map_err(|e| E::io(&p.to_string_lossy(), e))?;
        out.push(TestFile { rel: rel.to_string(), size: bytes.len() as u64, sha256: hex::encode(Sha256::digest(&bytes)) });
    }
    Ok(out)
}

/// Huella SHA-256 de archivos de este equipo ("" si no existe).
#[tauri::command]
pub async fn test_sha256(paths: Vec<String>) -> CmdResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| sha256_file(Path::new(p)).unwrap_or_default()).collect())
        .await
        .map_err(|e| E::msg(e.to_string()))
}

/// Añade una línea a un archivo de prueba (para que la sincronización tenga algo que subir).
#[tauri::command]
pub async fn test_touch(path: String) -> CmdResult<String> {
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new().append(true).open(&path).map_err(|e| E::io(&path, e))?;
    writeln!(f, "Cambio de la prueba de sincronización: {}", chrono::Local::now().format("%H:%M:%S")).map_err(|e| E::io(&path, e))?;
    drop(f);
    sha256_file(Path::new(&path)).map_err(|e| E::io(&path, e))
}

// ---------- SSH ----------

/// Corta a propósito la sesión SSH (como si se cayera la red) sin olvidar la
/// contraseña en memoria, para probar que la terminal se reconecta sola.
#[tauri::command]
pub async fn test_drop(state: tauri::State<'_, crate::sftp::Sftp>, conn_id: String) -> CmdResult<()> {
    let live = state.get(&conn_id).await?;
    live.handle.disconnect(russh::Disconnect::ByApplication, "prueba de reconexión de Drakode", "es").await.map_err(|e| E::msg(e.to_string()))?;
    Ok(())
}

// ---------- informe ----------

/// Carpeta de esta tanda de pruebas: Documentos\Drakode\pruebas\AAAA-MM-DD HH.MM.SS
#[tauri::command]
pub async fn test_report_dir() -> CmdResult<String> {
    let base = match crate::store::portable_root() {
        Some(p) => p.join("pruebas"),
        None => dirs::document_dir().or_else(dirs::home_dir).unwrap_or_default().join("Drakode").join("pruebas"),
    };
    let dir = base.join(chrono::Local::now().format("%Y-%m-%d %H.%M.%S").to_string());
    std::fs::create_dir_all(&dir).map_err(|e| E::io(&dir.to_string_lossy(), e))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// Guarda una imagen (PNG en base64, sin «data:…,») de la interfaz.
#[tauri::command]
pub async fn test_save_png(path: String, data: String) -> CmdResult<String> {
    use base64::Engine;
    let b64 = data.split_once(',').map(|(_, b)| b).unwrap_or(&data);
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64.trim()).map_err(|e| E::msg(format!("Imagen no válida: {e}")))?;
    std::fs::write(&path, bytes).map_err(|e| E::io(&path, e))?;
    Ok(path)
}

/// Copia un archivo (la captura de la web va a la carpeta del cliente: se
/// copia también a la del informe).
#[tauri::command]
pub async fn test_copy(from: String, to: String) -> CmdResult<()> {
    std::fs::copy(&from, &to).map_err(|e| E::io(&from, e))?;
    Ok(())
}

/// El CSV del informe, listo para Excel en español: separador «;», UTF-8 con
/// BOM y saltos de línea de Windows.
pub fn csv(rows: &[Vec<String>]) -> String {
    let esc = |s: &str| {
        let s = s.replace(['\r', '\n'], " ");
        if s.contains([';', '"']) {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else {
            s
        }
    };
    let mut out = String::from("\u{feff}");
    for r in rows {
        out.push_str(&r.iter().map(|c| esc(c)).collect::<Vec<_>>().join(";"));
        out.push_str("\r\n");
    }
    out
}

/// Escribe el CSV del informe. Por si acaso, nada que parezca la contraseña
/// llega al archivo: la interfaz manda aquí las que se usaron (solo en memoria)
/// y se tachan.
#[tauri::command]
pub async fn test_write_csv(path: String, rows: Vec<Vec<String>>, hide: Vec<Secret>) -> CmdResult<String> {
    let mut rows = rows;
    for r in rows.iter_mut() {
        for c in r.iter_mut() {
            for s in hide.iter().filter(|s| s.len() >= 3) {
                if c.contains(s.as_str()) {
                    *c = c.replace(s.as_str(), "********");
                }
            }
        }
    }
    std::fs::write(&path, csv(&rows)).map_err(|e| E::io(&path, e))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_for_spanish_excel() {
        let rows = vec![vec!["prueba".into(), "resultado".into()], vec!["SSH; conectar".into(), "dijo \"no\"\nadiós".into()]];
        let c = csv(&rows);
        assert!(c.starts_with('\u{feff}'));
        assert_eq!(c, "\u{feff}prueba;resultado\r\n\"SSH; conectar\";\"dijo \"\"no\"\" adiós\"\r\n");
    }

    #[test]
    fn http_response() {
        let r = parse_resp(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"\r\n\r\nhola").unwrap();
        assert_eq!(r.status, 401);
        assert!(r.header("www-authenticate").unwrap().starts_with("Basic"));
        assert_eq!(r.body, "hola");
        assert!(parse_resp(b"basura").is_none());
    }

    #[test]
    fn login_forms() {
        assert!(has_password_field("<input name=p TYPE='password'>"));
        assert!(has_password_field("<input type=\"password\" id=x>"));
        assert!(!has_password_field("<input type=\"text\">"));
    }

    #[tokio::test]
    async fn files_and_hashes() {
        let d = tempfile::tempdir().unwrap();
        let files = test_files_prepare(d.path().to_string_lossy().into_owned()).await.unwrap();
        assert_eq!(files.len(), 3);
        let paths: Vec<String> = files.iter().map(|f| d.path().join(&f.rel).to_string_lossy().into_owned()).collect();
        let sums = test_sha256(paths.clone()).await.unwrap();
        for (f, s) in files.iter().zip(&sums) {
            assert_eq!(&f.sha256, s);
        }
        let after = test_touch(paths[0].clone()).await.unwrap();
        assert_ne!(after, files[0].sha256);
    }

    #[tokio::test]
    async fn closed_port() {
        // Puerto 1 de este equipo: nadie escucha.
        let p = test_probe("127.0.0.1".into(), 1).await.unwrap();
        assert!(!p.ok);
        assert!(!p.error.is_empty());
    }

    #[tokio::test]
    async fn web_check_plain_http() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            for i in 0..2 {
                let (mut s, _) = l.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let resp = if i == 0 {
                    assert!(!req.contains("Authorization"));
                    "HTTP/1.1 401 No\r\nWWW-Authenticate: Basic realm=\"demo\"\r\nContent-Length: 0\r\n\r\n".to_string()
                } else if req.contains("Authorization: Basic ZGFueTpjbGF2ZQ==") {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".to_string()
                } else {
                    "HTTP/1.1 401 No\r\nContent-Length: 0\r\n\r\n".to_string()
                };
                s.write_all(resp.as_bytes()).await.unwrap();
            }
        });
        let r = test_web_check(format!("http://127.0.0.1:{port}/"), "dany".into(), Some(Secret::new("clave".into())), None).await.unwrap();
        assert_eq!(r.login, "basic_ok");
        assert_eq!(r.status, 200);
    }
}
