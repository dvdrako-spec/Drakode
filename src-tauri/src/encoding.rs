//! Detección y conversión de codificaciones y finales de línea.
//!
//! El editor trabaja siempre con texto en UTF-8 y saltos `\n`. Al abrir un
//! archivo se recuerda su codificación (UTF-8, UTF-8 con BOM, UTF-16 LE/BE o
//! Windows-1252) y su final de línea (LF o CRLF) para guardarlo exactamente
//! igual que estaba.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Encoding {
    #[serde(rename = "utf-8")]
    Utf8,
    #[serde(rename = "utf-8-bom")]
    Utf8Bom,
    #[serde(rename = "utf-16le")]
    Utf16Le,
    #[serde(rename = "utf-16be")]
    Utf16Be,
    #[serde(rename = "windows-1252")]
    Windows1252,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Eol {
    #[serde(rename = "LF")]
    Lf,
    #[serde(rename = "CRLF")]
    Crlf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Decoded {
    pub text: String,
    pub encoding: Encoding,
    pub eol: Eol,
    /// true si parece binario (muchos bytes nulos sin BOM UTF-16).
    pub binary: bool,
}

/// Decide la codificación de unos bytes y los convierte a texto con `\n`.
pub fn decode(bytes: &[u8]) -> Decoded {
    let (text, encoding, binary) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (String::from_utf8_lossy(&bytes[3..]).into_owned(), Encoding::Utf8Bom, false)
    } else if bytes.starts_with(&[0xFF, 0xFE]) {
        let (t, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(&bytes[2..]);
        (t.into_owned(), Encoding::Utf16Le, false)
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        let (t, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(&bytes[2..]);
        (t.into_owned(), Encoding::Utf16Be, false)
    } else if let Some(enc) = sniff_utf16_without_bom(bytes) {
        let codec = if enc == Encoding::Utf16Le { encoding_rs::UTF_16LE } else { encoding_rs::UTF_16BE };
        let (t, _) = codec.decode_without_bom_handling(bytes);
        (t.into_owned(), enc, false)
    } else {
        let sample = &bytes[..bytes.len().min(8192)];
        let binary = sample.iter().filter(|b| **b == 0).count() > 0;
        match std::str::from_utf8(bytes) {
            Ok(s) => (s.to_owned(), Encoding::Utf8, binary),
            Err(e) => {
                // Un archivo cortado a mitad de un carácter sigue siendo UTF-8.
                if e.error_len().is_none() && e.valid_up_to() + 4 > bytes.len() {
                    (String::from_utf8_lossy(bytes).into_owned(), Encoding::Utf8, binary)
                } else {
                    let (t, _, _) = encoding_rs::WINDOWS_1252.decode(bytes);
                    (t.into_owned(), Encoding::Windows1252, binary)
                }
            }
        }
    };

    let eol = detect_eol(&text);
    let text = if text.contains('\r') { normalize_newlines(&text) } else { text };
    Decoded { text, encoding, eol, binary }
}

/// 2.1: «Volver a abrir con…»: decodifica con la codificación pedida (para
/// arreglar tildes rotas cuando la detección automática se equivoca).
pub fn decode_as(bytes: &[u8], enc: Encoding) -> Decoded {
    let (text, skip) = match enc {
        Encoding::Utf8 | Encoding::Utf8Bom => {
            let b = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) { &bytes[3..] } else { bytes };
            (String::from_utf8_lossy(b).into_owned(), 0)
        }
        Encoding::Utf16Le => {
            (encoding_rs::UTF_16LE.decode_without_bom_handling(if bytes.starts_with(&[0xFF, 0xFE]) { &bytes[2..] } else { bytes }).0.into_owned(), 0)
        }
        Encoding::Utf16Be => {
            (encoding_rs::UTF_16BE.decode_without_bom_handling(if bytes.starts_with(&[0xFE, 0xFF]) { &bytes[2..] } else { bytes }).0.into_owned(), 0)
        }
        Encoding::Windows1252 => (encoding_rs::WINDOWS_1252.decode(bytes).0.into_owned(), 0),
    };
    let _ = skip;
    let eol = detect_eol(&text);
    let text = if text.contains('\r') { normalize_newlines(&text) } else { text };
    Decoded { text, encoding: enc, eol, binary: false }
}

/// UTF-16 sin BOM: muchos bytes nulos en posiciones alternas.
fn sniff_utf16_without_bom(bytes: &[u8]) -> Option<Encoding> {
    if bytes.len() < 4 || bytes.len() % 2 != 0 {
        return None;
    }
    let sample = &bytes[..bytes.len().min(4096)];
    let pairs = sample.len() / 2;
    let even_zero = sample.iter().step_by(2).filter(|b| **b == 0).count();
    let odd_zero = sample.iter().skip(1).step_by(2).filter(|b| **b == 0).count();
    if odd_zero * 10 >= pairs * 7 && even_zero * 10 <= pairs {
        Some(Encoding::Utf16Le)
    } else if even_zero * 10 >= pairs * 7 && odd_zero * 10 <= pairs {
        Some(Encoding::Utf16Be)
    } else {
        None
    }
}

/// El final de línea más frecuente. Sin saltos de línea: CRLF en Windows.
pub fn detect_eol(text: &str) -> Eol {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count() - crlf;
    if crlf == 0 && lf == 0 {
        if cfg!(windows) {
            Eol::Crlf
        } else {
            Eol::Lf
        }
    } else if crlf >= lf {
        Eol::Crlf
    } else {
        Eol::Lf
    }
}

fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Convierte el texto del editor (`\n`) en bytes con la codificación y el final de línea pedidos.
pub fn encode(text: &str, encoding: Encoding, eol: Eol) -> Vec<u8> {
    let normalized;
    let text = if text.contains('\r') {
        normalized = normalize_newlines(text);
        &normalized
    } else {
        text
    };
    let text: std::borrow::Cow<str> = match eol {
        Eol::Lf => text.into(),
        Eol::Crlf => text.replace('\n', "\r\n").into(),
    };
    match encoding {
        Encoding::Utf8 => text.as_bytes().to_vec(),
        Encoding::Utf8Bom => {
            let mut v = vec![0xEF, 0xBB, 0xBF];
            v.extend_from_slice(text.as_bytes());
            v
        }
        Encoding::Utf16Le => {
            let mut v = vec![0xFF, 0xFE];
            for u in text.encode_utf16() {
                v.extend_from_slice(&u.to_le_bytes());
            }
            v
        }
        Encoding::Utf16Be => {
            let mut v = vec![0xFE, 0xFF];
            for u in text.encode_utf16() {
                v.extend_from_slice(&u.to_be_bytes());
            }
            v
        }
        Encoding::Windows1252 => {
            let (b, _, lost) = encoding_rs::WINDOWS_1252.encode(&text);
            if !lost {
                return b.into_owned();
            }
            // Lo que no cabe se guarda como «?» (la librería pondría «&#8594;»).
            let mut v = Vec::with_capacity(text.len());
            let mut tmp = [0u8; 4];
            for c in text.chars() {
                let (b, _, lost) = encoding_rs::WINDOWS_1252.encode(c.encode_utf8(&mut tmp));
                v.extend_from_slice(if lost { b"?" } else { &b });
            }
            v
        }
    }
}

/// ¿Se perdería algo al guardar este texto con esa codificación?
pub fn loses(text: &str, encoding: Encoding) -> bool {
    encoding == Encoding::Windows1252 && encoding_rs::WINDOWS_1252.encode(text).2
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_does_not_fit_in_1252() {
        assert_eq!(encode("a→ñ€", Encoding::Windows1252, Eol::Lf), b"a?\xf1\x80");
        assert!(loses("a→", Encoding::Windows1252));
        assert!(!loses("añ€", Encoding::Windows1252) && !loses("→", Encoding::Utf8));
    }

    #[test]
    fn volver_a_abrir_con_otra_codificacion() {
        // «canción» en Windows-1252 leído a la fuerza como 1252 y como UTF-8.
        let b = [b'c', b'a', b'n', b'c', b'i', 0xF3, b'n'];
        assert_eq!(decode_as(&b, Encoding::Windows1252).text, "canción");
        assert_eq!(decode_as("canción".as_bytes(), Encoding::Utf8).text, "canción");
    }

    #[test]
    fn utf8_crlf_roundtrip() {
        let src = "uno\r\ndos ñ\r\ntres".as_bytes();
        let d = decode(src);
        assert_eq!(d.encoding, Encoding::Utf8);
        assert_eq!(d.eol, Eol::Crlf);
        assert_eq!(d.text, "uno\ndos ñ\ntres");
        assert_eq!(encode(&d.text, d.encoding, d.eol), src);
    }

    #[test]
    fn utf16le_bom_roundtrip() {
        let mut src = vec![0xFF, 0xFE];
        for u in "param(\r\n  $Ruta = \"C:\\Logs\"\r\n)".encode_utf16() {
            src.extend_from_slice(&u.to_le_bytes());
        }
        let d = decode(&src);
        assert_eq!(d.encoding, Encoding::Utf16Le);
        assert_eq!(d.eol, Eol::Crlf);
        assert!(d.text.starts_with("param(\n"));
        assert_eq!(encode(&d.text, d.encoding, d.eol), src);
    }

    #[test]
    fn utf16be_and_bom8() {
        let mut src = vec![0xFE, 0xFF];
        for u in "a\nb".encode_utf16() {
            src.extend_from_slice(&u.to_be_bytes());
        }
        let d = decode(&src);
        assert_eq!(d.encoding, Encoding::Utf16Be);
        assert_eq!(encode(&d.text, d.encoding, d.eol), src);

        let src = b"\xEF\xBB\xBFhola\n";
        let d = decode(src);
        assert_eq!(d.encoding, Encoding::Utf8Bom);
        assert_eq!(d.eol, Eol::Lf);
        assert_eq!(encode(&d.text, d.encoding, d.eol), src.to_vec());
    }

    #[test]
    fn windows1252_fallback() {
        let src = b"caf\xe9\r\n";
        let d = decode(src);
        assert_eq!(d.encoding, Encoding::Windows1252);
        assert_eq!(d.text, "café\n");
        assert_eq!(encode(&d.text, d.encoding, d.eol), src.to_vec());
    }

    #[test]
    fn utf16le_without_bom() {
        let mut src = vec![];
        for u in "hola mundo\r\n".encode_utf16() {
            src.extend_from_slice(&u.to_le_bytes());
        }
        let d = decode(&src);
        assert_eq!(d.encoding, Encoding::Utf16Le);
        assert_eq!(d.text, "hola mundo\n");
    }
}
