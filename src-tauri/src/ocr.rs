//! 2.5: leer el texto de un trozo de la pantalla del escritorio remoto. Lo hace
//! Windows en este equipo (el mismo lector de Recortes): la imagen no sale de aquí.

use crate::error::{CmdResult, E};

/// Un renglón leído y dónde está, para juntar los que van a la misma altura.
#[derive(Debug, Clone, PartialEq)]
struct Line {
    x: f32,
    y: f32,
    h: f32,
    text: String,
}

/// En orden de lectura; lo que está a la misma altura (columnas), en un renglón.
fn arrange(mut l: Vec<Line>) -> String {
    l.sort_by(|a, b| (a.y + a.h / 2.0).total_cmp(&(b.y + b.h / 2.0)));
    let mut rows: Vec<Vec<Line>> = Vec::new();
    for x in l {
        let mid = x.y + x.h / 2.0;
        match rows.last_mut().filter(|r| (r[0].y + r[0].h / 2.0 - mid).abs() < r[0].h.min(x.h) / 2.0) {
            Some(r) => r.push(x),
            None => rows.push(vec![x]),
        }
    }
    let row = |mut r: Vec<Line>| {
        r.sort_by(|a, b| a.x.total_cmp(&b.x));
        r.into_iter().map(|x| x.text).collect::<Vec<_>>().join("\t")
    };
    rows.into_iter().map(row).collect::<Vec<_>>().join("\n")
}

#[cfg(windows)]
fn read(w: u32, h: u32, bgra: &[u8]) -> windows::core::Result<Option<String>> {
    use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;
    let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() else { return Ok(None) };
    let wr = DataWriter::new()?;
    wr.WriteBytes(bgra)?;
    let bmp = SoftwareBitmap::CreateCopyFromBuffer(&wr.DetachBuffer()?, BitmapPixelFormat::Bgra8, w as i32, h as i32)?;
    let res = engine.RecognizeAsync(&bmp)?.join()?;
    let mut lines = Vec::new();
    for l in res.Lines()? {
        let (mut x, mut y, mut b) = (f32::MAX, f32::MAX, 0f32);
        for word in l.Words()? {
            let r = word.BoundingRect()?;
            x = x.min(r.X);
            y = y.min(r.Y);
            b = b.max(r.Y + r.Height);
        }
        lines.push(Line { x, y, h: b - y, text: l.Text()?.to_string() });
    }
    Ok(Some(arrange(lines)))
}

#[cfg(windows)]
fn max_side() -> u32 {
    windows::Media::Ocr::OcrEngine::MaxImageDimension().unwrap_or(2600)
}

#[cfg(not(windows))]
fn max_side() -> u32 {
    10_000
}

/// Píxeles RGBA en el cuerpo y el tamaño en las cabeceras «w» y «h».
#[tauri::command]
pub async fn ocr_read(request: tauri::ipc::Request<'_>) -> CmdResult<String> {
    let n = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
    let (w, h) = (n("w"), n("h"));
    let tauri::ipc::InvokeBody::Raw(px) = request.body() else { return Err(E::msg("Falta la imagen")) };
    if w == 0 || h == 0 || px.len() as u64 != w as u64 * h as u64 * 4 {
        return Err(E::msg("Imagen no válida"));
    }
    if w.max(h) > max_side() {
        return Err(E::msg("El trozo es demasiado grande: elige uno más pequeño"));
    }
    #[cfg(windows)]
    {
        let mut px = px.clone();
        px.chunks_exact_mut(4).for_each(|p| p.swap(0, 2));
        let r = tauri::async_runtime::spawn_blocking(move || read(w, h, &px)).await.map_err(|e| E::msg(e.to_string()))?;
        match r {
            Ok(Some(t)) => Ok(t),
            Ok(None) => Err(E::msg("Windows no tiene instalado el lector de texto. Añádelo en Configuración › Hora e idioma › Idioma › tu idioma › Reconocimiento óptico de caracteres")),
            Err(e) => Err(E::msg(format!("Windows no ha podido leer la imagen: {e}"))),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = arrange(Vec::new());
        Err(E::msg("Copiar texto de la pantalla solo funciona en Windows"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn columns_stay_in_their_row() {
        let l = |x, y, text: &str| Line { x, y, h: 10.0, text: text.into() };
        let got = arrange(vec![l(200.0, 1.0, "En marcha"), l(5.0, 30.0, "Spooler"), l(5.0, 0.0, "Servicio"), l(200.0, 31.0, "Parado")]);
        assert_eq!(got, "Servicio\tEn marcha\nSpooler\tParado");
        assert_eq!(arrange(vec![]), "");
    }

    /// En Windows de verdad: el lector funciona y no se inventa nada.
    #[cfg(windows)]
    #[test]
    fn reads_nothing_from_blank() {
        // Sin lector instalado (Windows Server) devuelve None; con él, vacío.
        assert!(read(200, 100, &[255u8; 200 * 100 * 4]).unwrap().unwrap_or_default().is_empty());
    }
}
