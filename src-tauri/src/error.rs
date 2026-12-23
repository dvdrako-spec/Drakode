//! Error común de los comandos: llega a la interfaz como `{ code, message }`.

use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct E {
    pub code: String,
    pub message: String,
}

pub type CmdResult<T> = Result<T, E>;

/// Toma un candado aunque otro hilo haya fallado con él cogido: los datos
/// siguen siendo válidos para leer, y así un fallo no tumba toda la app.
pub fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl E {
    pub fn msg(m: impl Into<String>) -> Self {
        E { code: "error".into(), message: m.into() }
    }
    pub fn code(code: &str, m: impl Into<String>) -> Self {
        E { code: code.into(), message: m.into() }
    }
    pub fn io(path: &str, e: std::io::Error) -> Self {
        let m = match e.kind() {
            // Ya trae su explicación (p. ej. por qué no se guardó).
            _ if e.get_ref().is_some() => format!("«{path}»: {e}"),
            std::io::ErrorKind::NotFound => format!("No existe «{path}»"),
            std::io::ErrorKind::PermissionDenied => format!("Sin permiso para «{path}»"),
            _ => format!("«{path}»: {e}"),
        };
        E { code: "io".into(), message: m }
    }
}

impl std::fmt::Display for E {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<anyhow::Error> for E {
    fn from(e: anyhow::Error) -> Self {
        E::msg(format!("{e:#}"))
    }
}

impl From<std::io::Error> for E {
    fn from(e: std::io::Error) -> Self {
        E::msg(e.to_string())
    }
}

impl From<serde_json::Error> for E {
    fn from(e: serde_json::Error) -> Self {
        E::msg(format!("JSON no válido: {e}"))
    }
}

impl From<regex::Error> for E {
    fn from(e: regex::Error) -> Self {
        E::code("regex", format!("Expresión regular no válida: {e}"))
    }
}
