//! Lectura de números en un búfer que no es de fiar: fuera de rango, `None`.

pub fn be16(b: &[u8], at: usize) -> Option<u16> {
    let s = b.get(at..at.checked_add(2)?)?;
    Some(u16::from_be_bytes(s.try_into().ok()?))
}

pub fn be32(b: &[u8], at: usize) -> Option<u32> {
    let s = b.get(at..at.checked_add(4)?)?;
    Some(u32::from_be_bytes(s.try_into().ok()?))
}

/// Según el orden de bytes de la captura.
pub fn u16e(b: &[u8], at: usize, big: bool) -> Option<u16> {
    be16(b, at).map(|v| if big { v } else { v.swap_bytes() })
}

pub fn u32e(b: &[u8], at: usize, big: bool) -> Option<u32> {
    be32(b, at).map(|v| if big { v } else { v.swap_bytes() })
}
