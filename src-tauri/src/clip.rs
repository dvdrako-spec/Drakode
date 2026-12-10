//! Portapapeles de texto (1.9).
//!
//! En la 1.8 copiar y pegar fallaba a ratos: la interfaz usaba el portapapeles
//! del navegador (`navigator.clipboard`), que en WebView2 falla sin avisar si
//! la ventana no tiene el foco del documento o si otro programa (o el puente
//! del escritorio remoto) tiene el portapapeles abierto en ese momento. Aquí se
//! usa el de Windows directamente y se reintenta unas cuantas veces.

use crate::error::{CmdResult, E};
use std::time::Duration;

const TRIES: u32 = 12;

fn retry<T>(mut f: impl FnMut() -> Result<T, arboard::Error>) -> Result<T, arboard::Error> {
    let mut last = None;
    for i in 0..TRIES {
        match f() {
            Ok(v) => return Ok(v),
            // Vacío o sin texto: no hay que reintentar.
            Err(e @ arboard::Error::ContentNotAvailable) => return Err(e),
            Err(e) => last = Some(e),
        }
        std::thread::sleep(Duration::from_millis(25 + 25 * i as u64));
    }
    Err(last.unwrap_or(arboard::Error::ClipboardOccupied))
}

/// Copia texto al portapapeles de Windows.
#[tauri::command]
pub async fn clip_write(text: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || write_text(&text)).await.map_err(|e| E::msg(e.to_string()))?
}

pub fn write_text(text: &str) -> CmdResult<()> {
    retry(|| arboard::Clipboard::new().and_then(|mut c| c.set_text(text.to_string())))
        .map_err(|e| E::code("clipboard", format!("No se pudo copiar al portapapeles: {e}")))
}

/// Lee el texto del portapapeles de Windows ("" si no hay texto).
#[tauri::command]
pub async fn clip_read() -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(|| match retry(|| arboard::Clipboard::new().and_then(|mut c| c.get_text())) {
        Ok(t) => Ok(t),
        Err(arboard::Error::ContentNotAvailable) => Ok(String::new()),
        Err(e) => Err(E::code("clipboard", format!("No se pudo leer el portapapeles: {e}"))),
    })
    .await
    .map_err(|e| E::msg(e.to_string()))?
}
