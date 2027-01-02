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
    /// Se ha visto todo lo que hace falta y está bien.
    Ok,
    /// No hay ningún fallo, pero tampoco nada que dar por bueno: cancelada, sin contestar…
    Neutro,
    Aviso,
    Problema,
    NoConcluyente,
}

/// Qué pasó según los mensajes, sin opinar. Las dos últimas son de lo que no es
/// una llamada.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CallOutcome {
    Contestada,
    NoContestada,
    Cancelada,
    Ocupada,
    Rechazada,
    Redirigida,
    Error,
    SinRespuesta,
    Cortada,
    /// La captura no ve el principio, el final o uno de los dos lados.
    AMedias,
    Correcta,
    PideClave,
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
    /// Cuándo pasa, en segundos desde el primer mensaje.
    pub at: Option<f64>,
    /// El mensaje que tendría que estar y no está.
    pub absent: Option<Absent>,
}

/// Un mensaje que falta en el flujo: va detrás del número `after`.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Absent {
    pub after: u32,
    /// Quién tendría que mandarlo y a quién; vacíos si pudo ser cualquiera.
    pub src: String,
    pub dst: String,
    pub label: String,
}

/// Varias llamadas que fallan por lo mismo.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Cause {
    pub text: String,
    pub level: Level,
    pub calls: Vec<u32>,
}

/// Qué se oye en un trozo de la llamada.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum BandKind {
    Sonido,
    /// Se oye algo, pero no llega a ser voz.
    Bajo,
    Silencio,
    /// Ruido de confort: calla para ahorrar red.
    Confort,
    /// Llega, pero va cifrado o en otro códec.
    SinOir,
    Corte,
    Espera,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Band {
    pub kind: BandKind,
    pub from: f64,
    pub to: f64,
}

/// El audio de la llamada contestada, lado a lado y con la misma escala de
/// tiempo, en segundos desde el primer mensaje.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Bands {
    pub from: f64,
    pub to: f64,
    pub caller: Vec<Band>,
    pub callee: Vec<Band>,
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

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Kind {
    Llamada,
    Register,
    Options,
    /// SUBSCRIBE y NOTIFY.
    Suscripcion,
    Otros,
}

/// Las cuentas de los INVITE: `initial` tiene que ser `calls` más `unreadable`.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Invites {
    /// INVITE que abren una llamada, sin contar los repetidos.
    pub initial: u32,
    pub calls: u32,
    /// INVITE que no se han podido leer.
    pub unreadable: u32,
    /// Vueltas a llamar con la contraseña u otra oferta: son la misma llamada.
    pub retries: u32,
    /// Llamadas cuyo INVITE es anterior a la captura.
    pub late: u32,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CallRow {
    pub index: u32,
    /// Lleva INVITE; si no, es un registro, un sondeo…
    pub call: bool,
    pub kind: Kind,
    /// Peticiones que lleva y cuántas fallaron; solo si no es una llamada.
    pub times: u32,
    pub failed: u32,
    pub method: String,
    pub call_id: String,
    pub from: String,
    pub to: String,
    pub ips: Vec<String>,
    /// Segundos desde 1970.
    pub start: f64,
    /// Segundos hablados, si se contestó y se ve el final.
    pub talk: Option<f64>,
    pub outcome: CallOutcome,
    /// La respuesta SIP que lo dice, si fue un error.
    pub code: Option<u16>,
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
    pub invites: Invites,
    pub warnings: Vec<Finding>,
    /// Lo que se repite en varias llamadas.
    pub causes: Vec<Cause>,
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
    /// Lo repite quien lo manda.
    pub repeated: bool,
    /// Lo vio dos veces la captura: no salió dos veces.
    pub copy: bool,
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
    pub bands: Option<Bands>,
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

/// Una trama en la lista de la vista avanzada.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TraceRow {
    pub n: u32,
    /// Segundos desde que empieza la llamada o la captura.
    pub at: f64,
    /// Milisegundos desde la trama anterior de la lista.
    pub gap: f64,
    pub src: String,
    pub dst: String,
    pub src_port: u16,
    pub dst_port: u16,
    pub proto: String,
    pub bytes: u32,
    pub info: String,
    pub warn: bool,
}

/// Un campo de la trama y los bytes que ocupa.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Node {
    pub depth: u8,
    pub text: String,
    pub note: String,
    pub warn: bool,
    pub from: u32,
    pub to: u32,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TraceFrame {
    pub n: u32,
    pub nodes: Vec<Node>,
    pub bytes: Vec<u8>,
    /// Bytes que guardó la captura; `bytes` puede llevar menos.
    pub size: u32,
    pub audio: bool,
    pub call: Option<u32>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FlowPoint {
    pub n: u32,
    pub at: f64,
    pub gap: f64,
    pub lost: u32,
}

/// Un flujo de audio, trama a trama.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TraceFlow {
    pub call: Option<u32>,
    /// Cuándo empieza, en segundos desde el primer mensaje de la llamada.
    pub start: f64,
    pub stream: Option<StreamRow>,
    pub points: Vec<FlowPoint>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TraceView {
    pub view: u32,
    pub shown: u32,
    pub total: u32,
    /// La captura tiene más tramas de las que se enseñan.
    pub limited: bool,
}
