//! Lo que el motor le cuenta a quien lo use (la pestaña de Drakode u otro).
//! Los tipos de TypeScript solo se generan al hacer `cargo test`.

use serde::Serialize;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Level {
    Info,
    Aviso,
    Problema,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Verdict {
    /// Sin fallos en lo que se ha podido comprobar.
    Ok,
    Aviso,
    Problema,
    NoConcluyente,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Finding {
    pub code: String,
    pub level: Level,
    /// La captura lo demuestra. Si no, solo dice qué falta para saberlo.
    pub conclusive: bool,
    pub title: String,
    pub explanation: String,
    pub check: Vec<String>,
    pub escalate: bool,
    /// Números de paquete, como los enseña Wireshark.
    pub frames: Vec<u32>,
    /// Mensajes del flujo a los que se refiere.
    pub messages: Vec<u32>,
    /// Código del hallazgo que puede explicar este.
    pub parent: String,
    /// Prueba que lo confirma o lo descarta, si la hay.
    pub probe: Option<Probe>,
}

/// Qué probar desde `from`, el equipo que mandó el mensaje.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Probe {
    pub from: String,
    pub ip: String,
    /// Puerto SIP por UDP; a cero, solo ping.
    pub port: u16,
    /// Lo que ocupaba el mensaje que pudo no caber; a cero, el tamaño no importa.
    pub bytes: u16,
    /// Salió partido en varios paquetes.
    pub split: bool,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CallRow {
    pub index: u32,
    /// Lleva INVITE; si no, es un registro, un sondeo…
    pub call: bool,
    pub method: String,
    pub call_id: String,
    pub from: String,
    pub to: String,
    pub ips: Vec<String>,
    /// Segundos desde 1970.
    pub start: f64,
    /// Segundos hablados, si se contestó y se ve el final.
    pub talk: Option<f64>,
    pub state: String,
    pub verdict: Verdict,
    /// El diagnóstico principal en una línea.
    pub headline: String,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TraceSummary {
    pub format: String,
    pub packets: u32,
    pub start: f64,
    pub seconds: f64,
    pub sip_messages: u32,
    pub rtp_streams: u32,
    pub warnings: Vec<Finding>,
    pub calls: Vec<CallRow>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Party {
    pub ip: String,
    pub role: String,
    pub agent: String,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FlowMessage {
    pub n: u32,
    pub frame: u32,
    /// Segundos desde el primer mensaje.
    pub at: f64,
    pub src: String,
    pub src_port: u16,
    pub dst: String,
    pub dst_port: u16,
    pub label: String,
    /// Audio que anuncia: dirección, códecs y sentido.
    pub sdp: String,
    pub kind: String,
    pub repeated: bool,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StreamRow {
    pub src: String,
    pub dst: String,
    /// «llamante», «llamado» o vacío si no se sabe.
    pub sender: String,
    pub codec: String,
    /// Se puede escuchar.
    pub playable: bool,
    pub packets: u32,
    pub first: f64,
    pub last: f64,
    pub loss: f64,
    pub jitter_mean: Option<f64>,
    pub jitter_max: Option<f64>,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Seen {
    Ok,
    Bad,
    Unknown,
}

/// Qué se ha podido comprobar y qué no.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Check {
    pub label: String,
    pub state: Seen,
    pub detail: String,
}

/// La misma llamada al otro lado de un equipo que la vuelve a hacer con otro
/// Call-ID (centralita, SBC). Es una deducción: por eso lleva el motivo.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Leg {
    pub index: u32,
    /// El tramo que sale de aquí; si no, el que llega.
    pub next: bool,
    pub title: String,
    pub why: String,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CallDetail {
    pub index: u32,
    pub parties: Vec<Party>,
    pub messages: Vec<FlowMessage>,
    /// Mensajes que no se mandan por ser demasiados.
    pub more: u32,
    pub streams: Vec<StreamRow>,
    /// Tramos en retención, en segundos desde el primer mensaje.
    pub holds: Vec<(f64, f64)>,
    pub findings: Vec<Finding>,
    pub checks: Vec<Check>,
    pub legs: Vec<Leg>,
}

/// Trozo que falta en el audio, en segundos desde que empieza.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Gap {
    pub caller: bool,
    pub from: f64,
    pub to: f64,
    pub packets: u32,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SoundInfo {
    pub rate: u32,
    /// Cuándo empieza el audio, en segundos desde el primer mensaje.
    pub start: f64,
    pub gaps: Vec<Gap>,
    /// Códecs que no se pueden escuchar.
    pub missing: Vec<String>,
    /// La llamada es más larga de lo que se deja escuchar.
    pub limited: bool,
}
