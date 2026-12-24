//! 2.5: sonido del equipo remoto. El servidor lo manda en PCM y la interfaz lo
//! toca con Web Audio, sin pasar por ningún archivo.

use ironrdp_rdpsnd::client::RdpsndClientHandler;
use ironrdp_rdpsnd::pdu::{AudioFormat, PitchPdu, VolumePdu, WaveFormat};
use std::borrow::Cow;
use std::sync::Arc;

pub struct Sound {
    /// Cabecera de 8 bytes (muestras por segundo y canales) + PCM de 16 bits.
    pub play: Arc<dyn Fn(Vec<u8>) + Send + Sync>,
}

impl std::fmt::Debug for Sound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Sound")
    }
}

fn ok(f: &AudioFormat) -> bool {
    f.format == WaveFormat::PCM && f.bits_per_sample == 16 && matches!(f.n_channels, 1 | 2) && (8_000..=48_000).contains(&f.n_samples_per_sec)
}

impl RdpsndClientHandler for Sound {
    fn get_formats(&self) -> &[AudioFormat] {
        &[]
    }
    fn choose_formats(&self, server: &[AudioFormat]) -> Vec<AudioFormat> {
        // El de más calidad primero, que es el que suele usar Windows.
        let mut f: Vec<AudioFormat> = server.iter().filter(|f| ok(f)).cloned().collect();
        f.sort_by_key(|f| std::cmp::Reverse((f.n_channels, f.n_samples_per_sec)));
        f
    }
    fn wave(&mut self, f: &AudioFormat, _ts: u32, data: Cow<'_, [u8]>) {
        let mut out = Vec::with_capacity(8 + data.len());
        out.extend_from_slice(&f.n_samples_per_sec.to_le_bytes());
        out.extend_from_slice(&(f.n_channels as u32).to_le_bytes());
        out.extend_from_slice(&data);
        (self.play)(out);
    }
    fn set_volume(&mut self, _v: VolumePdu) {}
    fn set_pitch(&mut self, _p: PitchPdu) {}
    fn close(&mut self) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_sound() {
        let f = |format, n_channels, n_samples_per_sec, bits_per_sample| AudioFormat {
            format,
            n_channels,
            n_samples_per_sec,
            n_avg_bytes_per_sec: 0,
            n_block_align: 0,
            bits_per_sample,
            data: None,
        };
        let s = Sound { play: Arc::new(|_| {}) };
        let got = s.choose_formats(&[
            f(WaveFormat::PCM, 2, 22050, 16),
            f(WaveFormat::ADPCM, 2, 44100, 4),
            f(WaveFormat::PCM, 2, 44100, 16),
            f(WaveFormat::PCM, 2, 44100, 8),
        ]);
        assert_eq!(got.iter().map(|f| f.n_samples_per_sec).collect::<Vec<_>>(), [44100, 22050]);
    }
}
