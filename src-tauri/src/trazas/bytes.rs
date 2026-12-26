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

/// ¿Coinciden los primeros `bits`?
pub fn prefix(a: &[u8], b: &[u8], bits: u8) -> bool {
    let mut left = u32::from(bits);
    a.iter().zip(b).all(|(x, y)| {
        let take = left.min(8);
        left -= take;
        let mask = if take == 0 { 0 } else { 0xffu8 << (8 - take) };
        x & mask == y & mask
    })
}

/// Dónde empieza `part` dentro de `whole`, si es un trozo suyo.
pub fn offset(part: &[u8], whole: &[u8]) -> usize {
    (part.as_ptr() as usize).saturating_sub(whole.as_ptr() as usize).min(whole.len())
}
