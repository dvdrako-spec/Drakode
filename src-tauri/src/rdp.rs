//! Escritorio remoto en una pestaña (1.5), con IronRDP (Rust puro, sin mstsc).
//!
//! - La conexión va directa o por el SSH del cliente (túnel local automático).
//! - NLA (CredSSP) con usuario y contraseña. La contraseña no se guarda en
//!   disco: queda en memoria solo mientras la pestaña está abierta, para la
//!   reconexión automática, y se borra con ceros al cerrar.
//! - Certificado del servidor: como con SSH, se pregunta la primera vez y se
//!   recuerda su huella en known_rdp.json; si cambia, se avisa.
//! - La imagen llega a la interfaz por un canal binario (solo los trozos que
//!   cambian, como mucho ~30 veces por segundo); ratón y teclado vuelven como
//!   eventos y se mandan por Fast-Path.
//! - Redimensionar: canal Display Control (resolución dinámica y escala HiDPI).
//! - Portapapeles de texto en los dos sentidos (canal CLIPRDR).

use crate::error::{lock, CmdResult, E};
use crate::secrets::Secret;
use ironrdp_cliprdr::backend::CliprdrBackend;
use ironrdp_cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsRequest, FileContentsResponse, FormatDataRequest, FormatDataResponse,
    LockDataId, OwnedFormatDataResponse,
};
use ironrdp_cliprdr::CliprdrClient;
use ironrdp_connector::connection_activation::ConnectionActivationState;
use ironrdp_connector::{ClientConnector, Credentials, DesktopSize};
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_input::{Database, MouseButton, MousePosition, Operation, Scancode, WheelRotations};
use ironrdp_pdu::geometry::InclusiveRectangle;
use ironrdp_session::image::DecodedImage;
use ironrdp_session::{ActiveStage, ActiveStageBuilder, ActiveStageOutput};
use ironrdp_tokio::FramedWrite;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum InputEv {
    Move {
        x: u16,
        y: u16,
    },
    Button {
        b: u8,
        down: bool,
    },
    Wheel {
        vertical: bool,
        units: i16,
    },
    /// Código de exploración (scancode) del teclado; 0xE0xx = extendido.
    Key {
        code: u16,
        down: bool,
    },
    Unicode {
        ch: String,
        down: bool,
    },
    /// Suelta todo lo pulsado (al perder el foco).
    ReleaseAll,
}

enum Cmd {
    Input(Vec<InputEv>),
    Resize {
        w: u32,
        h: u32,
        scale: u32,
    },
    /// Texto copiado en este equipo: se ofrece al servidor.
    LocalClipboard(String, bool),
    ClipEv(ClipEvent),
    /// Vuelve a mandar la imagen entera (al volver a la pestaña).
    Redraw,
    Close,
}

#[derive(Default)]
pub struct Rdps {
    map: Mutex<HashMap<u32, UnboundedSender<Cmd>>>,
    /// Contraseñas en memoria para reconectar (se olvidan al cerrar la pestaña).
    secrets: Mutex<HashMap<String, Secret>>,
    next: AtomicU32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RdpEvent {
    id: u32,
    /// "connected" | "size" | "closed" | "clipboard" | "cursor"
    kind: &'static str,
    width: u16,
    height: u16,
    text: String,
    /// Corte por la red (se puede reconectar) o cierre normal.
    dropped: bool,
}

fn emit(app: &AppHandle, ev: RdpEvent) {
    let _ = app.emit("rdp", ev);
}

// ---------- certificados ----------

fn known() -> HashMap<String, String> {
    crate::store::read_json("known_rdp.json").unwrap_or_default()
}

fn remember(host: &str, fp: &str) {
    let _ = crate::store::update_json("known_rdp.json", |m: &mut HashMap<String, String>| {
        m.insert(host.to_string(), fp.to_string());
    });
}

pub fn cert_fingerprint(der: &[u8]) -> String {
    let h = Sha256::digest(der);
    h.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
}

// ---------- portapapeles ----------

#[derive(Debug)]
enum ClipEvent {
    RemoteFormats(Vec<ClipboardFormat>),
    DataRequest(ClipboardFormatId),
    RemoteText(String),
    Ready,
}

#[derive(Debug)]
struct ClipBackend {
    tx: UnboundedSender<Cmd>,
}

impl ironrdp_core::AsAny for ClipBackend {
    fn as_any(&self) -> &dyn core::any::Any {
        self
    }
    fn as_any_mut(&mut self) -> &mut dyn core::any::Any {
        self
    }
}

impl CliprdrBackend for ClipBackend {
    fn temporary_directory(&self) -> &str {
        ".cliprdr"
    }
    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        ClipboardGeneralCapabilityFlags::empty()
    }
    fn on_ready(&mut self) {
        let _ = self.tx.send(Cmd::ClipEv(ClipEvent::Ready));
    }
    fn on_request_format_list(&mut self) {
        let _ = self.tx.send(Cmd::ClipEv(ClipEvent::Ready));
    }
    fn on_process_negotiated_capabilities(&mut self, _c: ClipboardGeneralCapabilityFlags) {}
    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        let _ = self.tx.send(Cmd::ClipEv(ClipEvent::RemoteFormats(available_formats.to_vec())));
    }
    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        let _ = self.tx.send(Cmd::ClipEv(ClipEvent::DataRequest(request.format)));
    }
    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        if let Ok(s) = response.to_unicode_string() {
            let _ = self.tx.send(Cmd::ClipEv(ClipEvent::RemoteText(s.trim_end_matches('\0').to_string())));
        }
    }
    fn on_file_contents_request(&mut self, _r: FileContentsRequest) {}
    fn on_file_contents_response(&mut self, _r: FileContentsResponse<'_>) {}
    fn on_lock(&mut self, _id: LockDataId) {}
    fn on_unlock(&mut self, _id: LockDataId) {}
}

// ---------- red para Kerberos (no se usa: NTLM) ----------

struct NoNetwork;

impl ironrdp_tokio::NetworkClient for NoNetwork {
    async fn send(&mut self, _r: &ironrdp_connector::sspi::generator::NetworkRequest) -> ironrdp_connector::ConnectorResult<Vec<u8>> {
        Err(ironrdp_connector::general_err!("Kerberos no disponible: se usa NTLM"))
    }
}

// ---------- conectar ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpOpts {
    pub width: u16,
    pub height: u16,
    /// Escala de Windows en % (100, 125, 150…).
    pub scale: u32,
    /// 2.0: modo poco ancho de banda (VPN lentas): sin fondo, temas ni
    /// animaciones ni suavizado de letras; el servidor manda mucho menos.
    #[serde(default)]
    pub low_bandwidth: bool,
}

fn split_user(user: &str) -> (String, Option<String>) {
    if let Some((d, u)) = user.split_once('\\') {
        return (u.to_string(), Some(d.to_string()));
    }
    (user.to_string(), None)
}

fn config(user: &str, password: &str, size: DesktopSize, scale: u32, low: bool) -> ironrdp_connector::Config {
    use ironrdp_pdu::gcc::KeyboardType;
    use ironrdp_pdu::rdp::capability_sets::MajorPlatformType;
    use ironrdp_pdu::rdp::client_info::{PerformanceFlags, TimezoneInfo};
    let (username, domain) = split_user(user);
    ironrdp_connector::Config {
        credentials: Credentials::UsernamePassword { username, password: password.to_string() },
        domain,
        // TLS sin NLA también (como mstsc): el servidor elige; con NLA, CredSSP.
        enable_tls: true,
        enable_credssp: true,
        enable_standard_rdp_security: false,
        keyboard_type: KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_layout: 0,
        keyboard_functional_keys_count: 12,
        connection_type: if low { ironrdp_pdu::gcc::ConnectionType::Modem } else { ironrdp_pdu::gcc::ConnectionType::Lan },
        ime_file_name: String::new(),
        dig_product_id: String::new(),
        desktop_size: size,
        monitor_layout: None,
        bitmap: None,
        client_build: 0,
        client_name: "Drakode".to_owned(),
        client_dir: "C:\\Windows\\System32\\mstscax.dll".to_owned(),
        platform: if cfg!(windows) { MajorPlatformType::WINDOWS } else { MajorPlatformType::UNIX },
        enable_server_pointer: true,
        request_data: None,
        autologon: false,
        enable_audio_playback: false,
        enable_audio_capture: false,
        compression_type: None,
        pointer_software_rendering: false,
        multitransport_flags: None,
        support_dyn_vc_gfx_protocol: false,
        performance_flags: if low {
            PerformanceFlags::DISABLE_WALLPAPER
                | PerformanceFlags::DISABLE_FULLWINDOWDRAG
                | PerformanceFlags::DISABLE_MENUANIMATIONS
                | PerformanceFlags::DISABLE_THEMING
                | PerformanceFlags::DISABLE_CURSOR_SHADOW
                | PerformanceFlags::DISABLE_CURSORSETTINGS
        } else {
            PerformanceFlags::default()
        },
        desktop_scale_factor: if scale > 100 { scale } else { 0 },
        desktop_physical_size: None,
        desktop_orientation: None,
        device_scale_factor: if scale > 100 {
            Some(if scale >= 170 {
                180
            } else if scale >= 130 {
                140
            } else {
                100
            })
        } else {
            None
        },
        monitor_extended_layout: None,
        relative_mouse_input: false,
        hardware_id: None,
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: ironrdp_pdu::rdp::capability_sets::RailSupportLevel::empty(),
    }
}

/// Ancho par y dentro de lo que admite RDP.
fn fit(w: u16, h: u16) -> (u16, u16) {
    let w = (w.clamp(200, 8192)) & !1;
    (w, h.clamp(200, 8192))
}

/// Canal cifrado con el equipo: rustls (lo normal) o, en Windows, el TLS del
/// sistema (SChannel, el mismo que usa mstsc) para servidores antiguos que
/// solo hablan TLS 1.0/1.1 o cifrados que rustls no admite (cortan el saludo
/// TLS: «tls handshake eof»).
pub enum Tls {
    Rustls(Box<ironrdp_tls::TlsStream<tokio::net::TcpStream>>),
    #[cfg(windows)]
    Native(Box<tokio_native_tls::TlsStream<tokio::net::TcpStream>>),
}

impl tokio::io::AsyncRead for Tls {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut tokio::io::ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Tls::Rustls(s) => Pin::new(&mut **s).poll_read(cx, buf),
            #[cfg(windows)]
            Tls::Native(s) => Pin::new(&mut **s).poll_read(cx, buf),
        }
    }
}

impl tokio::io::AsyncWrite for Tls {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Tls::Rustls(s) => Pin::new(&mut **s).poll_write(cx, buf),
            #[cfg(windows)]
            Tls::Native(s) => Pin::new(&mut **s).poll_write(cx, buf),
        }
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Tls::Rustls(s) => Pin::new(&mut **s).poll_flush(cx),
            #[cfg(windows)]
            Tls::Native(s) => Pin::new(&mut **s).poll_flush(cx),
        }
    }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Tls::Rustls(s) => Pin::new(&mut **s).poll_shutdown(cx),
            #[cfg(windows)]
            Tls::Native(s) => Pin::new(&mut **s).poll_shutdown(cx),
        }
    }
}

/// Equipos (host:puerto) que en esta sesión solo entraron con el TLS de
/// Windows: la próxima vez se va directo, sin el intento con rustls.
static LEGACY_TLS: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);

fn is_legacy(key: &str) -> bool {
    lock(&LEGACY_TLS).as_ref().is_some_and(|s| s.contains(key))
}

#[cfg(windows)]
fn mark_legacy(key: &str) {
    lock(&LEGACY_TLS).get_or_insert_with(Default::default).insert(key.to_string());
}

/// Escala y modo poco ancho de banda (2.0) con los que se pide el escritorio.
#[derive(Clone, Copy)]
struct Look {
    scale: u32,
    low: bool,
}

/// TCP (directo o por el túnel SSH del cliente) y negociación X.224. Devuelve
/// el conector listo para el TLS.
async fn begin(
    app: &AppHandle,
    conn: &crate::sftp::Conn,
    secret: &Secret,
    size: DesktopSize,
    look: Look,
    tx: Option<UnboundedSender<Cmd>>,
) -> CmdResult<(tokio::net::TcpStream, ClientConnector, ironrdp_tokio::ShouldUpgrade)> {
    let port = rdp_port(conn);
    let (addr_host, addr_port) = if conn.via.trim().is_empty() {
        (conn.host.clone(), port)
    } else {
        let p = crate::tunnels::tunnel_local(app.clone(), conn.via.clone(), conn.host.clone(), port).await?;
        ("127.0.0.1".to_string(), p)
    };
    let tcp = tokio::time::timeout(std::time::Duration::from_secs(15), tokio::net::TcpStream::connect((addr_host.as_str(), addr_port)))
        .await
        .map_err(|_| E::code("timeout", format!("Sin respuesta de {}:{port} en 15 s", conn.host)))?
        .map_err(|e| E::code("connect", format!("No se pudo conectar con {}:{port}: {e}", conn.host)))?;
    // Ratón y teclado salen al momento, sin esperar a juntar paquetes.
    let _ = tcp.set_nodelay(true);
    let client_addr = tcp.local_addr().map_err(|e| E::msg(e.to_string()))?;

    let mut connector = ClientConnector::new(config(&conn.user, secret.as_str(), size, look.scale, look.low), client_addr);
    if let Some(tx) = tx {
        let drdynvc = ironrdp_dvc::DrdynvcClient::new().with_dynamic_channel(ironrdp_displaycontrol::client::DisplayControlClient::new(|_| Ok(Vec::new())));
        let cliprdr = CliprdrClient::new(Box::new(ClipBackend { tx }));
        connector = connector.with_static_channel(drdynvc).with_static_channel(cliprdr);
    }

    let mut framed = ironrdp_tokio::TokioFramed::new(tcp);
    let should_upgrade = ironrdp_tokio::connect_begin(&mut framed, &mut connector).await.map_err(|e| connector_err(&e))?;
    Ok((framed.into_inner_no_leftover(), connector, should_upgrade))
}

/// El certificado con el TLS de Windows: se acepta solo si su huella es la
/// recordada o la que el usuario acaba de aceptar (como con rustls cuando el
/// certificado no es de confianza, lo normal en estos equipos).
fn check_fp(fp: &str, saved: &Option<String>, accept: &Option<String>) -> CmdResult<()> {
    if saved.as_deref() == Some(fp) || accept.as_deref() == Some(fp) {
        return Ok(());
    }
    Err(match saved {
        None => E::code("cert_unknown", fp.to_string()),
        Some(old) => E::code("cert_changed", format!("{fp}|{old}")),
    })
}

/// TLS con SChannel (Windows): admite TLS 1.0/1.1 y los cifrados de los
/// Windows Server antiguos, igual que mstsc. Devuelve el canal y el DER del
/// certificado.
#[cfg(windows)]
async fn native_tls(tcp: tokio::net::TcpStream, host: &str) -> Result<(Tls, Vec<u8>), String> {
    use tokio::io::AsyncWriteExt as _;
    use tokio_native_tls::native_tls::{Protocol, TlsConnector};
    // La huella se comprueba a mano después (check_fp), como con rustls.
    let connector = TlsConnector::builder()
        .min_protocol_version(Some(Protocol::Tlsv10))
        .danger_accept_invalid_certs(true)
        .danger_accept_invalid_hostnames(true)
        .use_sni(false)
        .build()
        .map_err(|e| e.to_string())?;
    let mut s = tokio_native_tls::TlsConnector::from(connector).connect(host, tcp).await.map_err(|e| e.to_string())?;
    s.flush().await.map_err(|e| e.to_string())?;
    let der = s.get_ref().peer_certificate().map_err(|e| e.to_string())?.ok_or("el equipo no presenta certificado")?.to_der().map_err(|e| e.to_string())?;
    Ok((Tls::Native(Box::new(s)), der))
}

/// Abre la conexión RDP hasta dejarla lista (TCP, TLS con el certificado
/// comprobado, NLA). `tx`: canales de portapapeles y resolución dinámica (la
/// prueba de conexión no los necesita).
async fn establish_inner(
    app: &AppHandle,
    conn: &crate::sftp::Conn,
    secret: &Secret,
    accept: Option<String>,
    size: DesktopSize,
    look: Look,
    tx: Option<UnboundedSender<Cmd>>,
) -> CmdResult<(ironrdp_tokio::TokioFramed<Tls>, ironrdp_connector::ConnectionResult)> {
    let port = rdp_port(conn);
    let host_key = format!("{}:{port}", conn.host);
    let saved = known().get(&host_key).cloned();

    // 1) rustls (salvo que este equipo ya necesitara el TLS de Windows).
    let mut first_err: Option<String> = None;
    let mut done: Option<(Tls, Vec<u8>, ClientConnector, ironrdp_tokio::ShouldUpgrade)> = None;
    if !is_legacy(&host_key) {
        let (tcp, connector, should_upgrade) = begin(app, conn, secret, size, look, tx.clone()).await?;
        // Certificado: se acepta si es válido o si su huella es la recordada.
        let seen: Arc<Mutex<Option<String>>> = Arc::default();
        let cb_seen = seen.clone();
        let cb_saved = saved.clone();
        let cb_accept = accept.clone();
        let callback: ironrdp_tls::CertificateValidationCallback = Arc::new(move |der: &[u8], _endpoint: &str, _err: &str| {
            let fp = cert_fingerprint(der);
            *lock(&cb_seen) = Some(fp.clone());
            cb_saved.as_deref() == Some(fp.as_str()) || cb_accept.as_deref() == Some(fp.as_str())
        });
        match ironrdp_tls::upgrade_with_certificate_validation_callback(tcp, &conn.host, callback).await {
            Ok((tls, cert)) => {
                use x509_cert::der::Encode as _;
                let der = cert.to_der().map_err(|e| E::msg(e.to_string()))?;
                if let Some(fp) = lock(&seen).clone() {
                    if accept.as_deref() == Some(fp.as_str()) {
                        remember(&host_key, &fp);
                    }
                }
                done = Some((Tls::Rustls(Box::new(tls)), der, connector, should_upgrade));
            }
            Err(e) => {
                if let Some(fp) = lock(&seen).clone() {
                    // Certificado no aceptado: se pregunta al usuario.
                    check_fp(&fp, &saved, &accept)?;
                }
                first_err = Some(e.to_string());
            }
        }
    }

    // 2) El equipo cortó el saludo TLS (servidor antiguo): TLS de Windows.
    let (tls, der, connector, should_upgrade) = match done {
        Some(x) => x,
        None => {
            #[cfg(windows)]
            {
                let (tcp, connector, should_upgrade) = begin(app, conn, secret, size, look, tx.clone()).await?;
                match native_tls(tcp, &conn.host).await {
                    Ok((tls, der)) => {
                        let fp = cert_fingerprint(&der);
                        check_fp(&fp, &saved, &accept)?;
                        if accept.as_deref() == Some(fp.as_str()) {
                            remember(&host_key, &fp);
                        }
                        mark_legacy(&host_key);
                        (tls, der, connector, should_upgrade)
                    }
                    Err(e2) => {
                        let e1 = first_err.map(|e| format!("{e}; ")).unwrap_or_default();
                        return Err(E::code("connect", format!("TLS con {}: {e1}con el TLS de Windows: {e2}", conn.host)));
                    }
                }
            }
            #[cfg(not(windows))]
            {
                let _ = (&tx, &saved);
                return Err(E::code("connect", format!("TLS con {}: {}", conn.host, first_err.unwrap_or_default())));
            }
        }
    };

    let cert = {
        use x509_cert::der::Decode as _;
        x509_cert::Certificate::from_der(&der).map_err(|e| E::msg(format!("Certificado del servidor ilegible: {e}")))?
    };
    let server_public_key =
        ironrdp_tls::extract_tls_server_public_key(&cert).ok_or_else(|| E::msg("El certificado del servidor no tiene clave pública"))?.to_vec();
    let mut connector = connector;
    let upgraded = ironrdp_tokio::mark_as_upgraded(should_upgrade, &mut connector);
    let mut framed = ironrdp_tokio::TokioFramed::new(tls);
    let result = ironrdp_tokio::connect_finalize(upgraded, connector, &mut framed, &mut NoNetwork, conn.host.clone().into(), server_public_key, None)
        .await
        .and_then(ironrdp_connector::ConnectionOutcome::into_connected)
        .map_err(|e| connector_err(&e))?;
    Ok((framed, result))
}

/// `establish_inner` con un límite: un equipo que acepta la conexión y luego
/// no contesta dejaba la pestaña en «Conectando…» para siempre.
async fn establish(
    app: &AppHandle,
    conn: &crate::sftp::Conn,
    secret: &Secret,
    accept: Option<String>,
    size: DesktopSize,
    look: Look,
    tx: Option<UnboundedSender<Cmd>>,
) -> CmdResult<(ironrdp_tokio::TokioFramed<Tls>, ironrdp_connector::ConnectionResult)> {
    tokio::time::timeout(std::time::Duration::from_secs(60), establish_inner(app, conn, secret, accept, size, look, tx))
        .await
        .map_err(|_| E::code("timeout", format!("{} acepta la conexión pero no contesta (60 s)", conn.host)))?
}

/// Puerto RDP de la conexión (22 o vacío: 3389).
pub fn rdp_port(conn: &crate::sftp::Conn) -> u16 {
    if conn.port == 0 || conn.port == 22 {
        3389
    } else {
        conn.port
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn rdp_connect(
    app: AppHandle,
    rdps: tauri::State<'_, Rdps>,
    conn_id: String,
    password: Option<String>,
    accept: Option<String>,
    opts: RdpOpts,
    frames: Channel<InvokeResponseBody>,
) -> CmdResult<u32> {
    let conn = crate::sftp::conn_by_id(&app, &conn_id).ok_or_else(|| E::msg("La conexión ya no existe"))?;
    let secret: Secret = match password {
        Some(p) if !p.is_empty() => Secret::new(p),
        _ => {
            // El candado se suelta antes de llamar a `bw`, que tarda.
            let remembered = lock(&rdps.secrets).get(&conn_id).cloned();
            let found = match remembered {
                Some(s) => Some(s),
                None => crate::secrets::lookup_async(&conn).await,
            };
            found.ok_or_else(|| E::code("need_secret", "Escribe la contraseña"))?
        }
    };
    let (w, h) = fit(opts.width, opts.height);
    let (tx, rx) = unbounded_channel::<Cmd>();
    let (framed, result) =
        establish(&app, &conn, &secret, accept, DesktopSize { width: w, height: h }, Look { scale: opts.scale, low: opts.low_bandwidth }, Some(tx.clone()))
            .await
            .inspect_err(|e| {
                // La recordada ya no vale: que la próxima vez se vuelva a pedir.
                if e.code == "auth_failed" {
                    lock(&rdps.secrets).remove(&conn_id);
                }
            })?;

    // Conectado: la contraseña queda en memoria para reconectar.
    lock(&rdps.secrets).insert(conn_id.clone(), secret);
    let id = rdps.next.fetch_add(1, Ordering::Relaxed) + 1;
    lock(&rdps.map).insert(id, tx);
    let size = result.desktop_size;
    emit(&app, RdpEvent { id, kind: "connected", width: size.width, height: size.height, text: String::new(), dropped: false });
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let res = session(&app2, id, framed, result, rx, &frames).await;
        let dropped = res.is_err();
        if let Err(e) = &res {
            emit(&app2, RdpEvent { id, kind: "closed", width: 0, height: 0, text: e.clone(), dropped });
        } else {
            emit(&app2, RdpEvent { id, kind: "closed", width: 0, height: 0, text: String::new(), dropped });
        }
        lock(&app2.state::<Rdps>().map).remove(&id);
    });
    Ok(id)
}

/// Prueba de conexión (1.5.2): entra en el equipo (NLA) y cierra en seguida.
/// Si va bien, la contraseña queda en memoria (como al abrir la pestaña) para
/// que la pestaña de la prueba se abra sin volver a pedirla.
#[tauri::command]
pub async fn rdp_check(app: AppHandle, rdps: tauri::State<'_, Rdps>, conn_id: String, password: Option<String>, accept: Option<String>) -> CmdResult<String> {
    let conn = crate::sftp::conn_by_id(&app, &conn_id).ok_or_else(|| E::msg("La conexión ya no existe"))?;
    let secret: Secret = match password {
        Some(p) if !p.is_empty() => Secret::new(p),
        // 2.2: «Comprobar todos» no manda contraseña: se pide al gestor (Bitwarden).
        _ => match crate::secrets::lookup_async(&conn).await {
            Some(s) => s,
            None => return Err(E::code("need_secret", "Escribe la contraseña")),
        },
    };
    let (framed, result) = establish(&app, &conn, &secret, accept, DesktopSize { width: 1024, height: 768 }, Look { scale: 100, low: false }, None).await?;
    let size = result.desktop_size;
    // Se suelta la conexión: el servidor ve un cierre normal.
    let mut stream = framed.into_inner_no_leftover();
    let _ = tokio::io::AsyncWriteExt::shutdown(&mut stream).await;
    drop(stream);
    lock(&rdps.secrets).insert(conn_id, secret);
    Ok(format!("{} × {}", size.width, size.height))
}

/// La contraseña con la que se entró (en memoria).
pub fn remembered(app: &AppHandle, conn_id: &str) -> Option<Secret> {
    lock(&app.state::<Rdps>().secrets).get(conn_id).cloned()
}

pub fn forget(app: &AppHandle, conn_id: &str) {
    lock(&app.state::<Rdps>().secrets).remove(conn_id);
}

fn connector_err(e: &ironrdp_connector::ConnectorError) -> E {
    let m = format!("{e}");
    let low = m.to_lowercase();
    if low.contains("logon") || low.contains("credssp") || low.contains("authentication") || low.contains("access denied") || low.contains("sec_e_logon") {
        return E::code("auth_failed", "Usuario o contraseña no aceptados por el equipo");
    }
    E::code("connect", format!("Escritorio remoto: {m}"))
}

// ---------- sesión ----------

type Rect = (u16, u16, u16, u16);

/// Junta los rectángulos que cambian y los manda cada ~33 ms. Los que están
/// lejos van por separado: unir el reloj de una esquina con el cursor de la
/// otra mandaba la pantalla entera.
#[derive(Default)]
struct Dirty(Vec<Rect>);

fn area(r: &Rect) -> u64 {
    (r.2 as u64 + 1).saturating_sub(r.0 as u64) * (r.3 as u64 + 1).saturating_sub(r.1 as u64)
}

fn union(a: &Rect, b: &Rect) -> Rect {
    (a.0.min(b.0), a.1.min(b.1), a.2.max(b.2), a.3.max(b.3))
}

impl Dirty {
    const MAX: usize = 12;

    fn add(&mut self, r: &InclusiveRectangle) {
        let mut new = (r.left, r.top, r.right, r.bottom);
        // Se une con los que no obliguen a mandar mucho de más.
        while let Some(i) = self.0.iter().position(|o| area(&union(o, &new)) <= (area(o) + area(&new)) * 5 / 4) {
            new = union(&self.0.swap_remove(i), &new);
        }
        self.0.push(new);
        if self.0.len() > Self::MAX {
            let all = self.0.iter().skip(1).fold(self.0[0], |a, b| union(&a, b));
            self.0 = vec![all];
        }
    }
}

/// Trozo de imagen: cabecera de 12 bytes (x, y, ancho, alto, ancho total,
/// alto total, en u16 little-endian) + píxeles RGBA.
fn frame(image: &DecodedImage, l: u16, t: u16, r: u16, b: u16) -> Vec<u8> {
    let (iw, ih) = (image.width(), image.height());
    let r = r.min(iw.saturating_sub(1));
    let b = b.min(ih.saturating_sub(1));
    if l > r || t > b {
        return Vec::new();
    }
    let (w, h) = (r - l + 1, b - t + 1);
    let mut out = Vec::with_capacity(12 + w as usize * h as usize * 4);
    for v in [l, t, w, h, iw, ih] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    let stride = image.stride();
    let data = image.data();
    for y in t..=b {
        let start = y as usize * stride + l as usize * 4;
        let row = &data[start..start + w as usize * 4];
        // RgbA32: R, G, B, A. El alfa del escritorio no se usa: siempre opaco.
        for px in row.chunks_exact(4) {
            out.extend_from_slice(&[px[0], px[1], px[2], 255]);
        }
    }
    out
}

fn ops(ev: &InputEv) -> Vec<Operation> {
    match ev {
        InputEv::Move { x, y } => vec![Operation::MouseMove(MousePosition { x: *x, y: *y })],
        InputEv::Button { b, down } => {
            let Some(btn) = MouseButton::from_web_button(*b) else { return vec![] };
            vec![if *down { Operation::MouseButtonPressed(btn) } else { Operation::MouseButtonReleased(btn) }]
        }
        InputEv::Wheel { vertical, units } => vec![Operation::WheelRotations(WheelRotations { is_vertical: *vertical, rotation_units: *units })],
        InputEv::Key { code, down } => {
            let sc = Scancode::from_u16(*code);
            vec![if *down { Operation::KeyPressed(sc) } else { Operation::KeyReleased(sc) }]
        }
        InputEv::Unicode { ch, down } => ch.chars().map(|c| if *down { Operation::UnicodeKeyPressed(c) } else { Operation::UnicodeKeyReleased(c) }).collect(),
        InputEv::ReleaseAll => vec![],
    }
}

async fn session(
    app: &AppHandle,
    id: u32,
    framed: ironrdp_tokio::TokioFramed<Tls>,
    result: ironrdp_connector::ConnectionResult,
    mut rx: UnboundedReceiver<Cmd>,
    frames: &Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let (mut reader, mut writer) = ironrdp_tokio::split_tokio_framed(framed);
    let mut image = DecodedImage::new(PixelFormat::RgbA32, result.desktop_size.width, result.desktop_size.height);
    let activation_factory = result.activation_factory;
    let mut stage: ActiveStage = ActiveStageBuilder {
        static_channels: result.static_channels,
        user_channel_id: result.user_channel_id,
        io_channel_id: result.io_channel_id,
        message_channel_id: result.message_channel_id,
        share_id: result.share_id,
        compression_type: result.compression_type,
        enable_server_pointer: result.enable_server_pointer,
        pointer_software_rendering: result.pointer_software_rendering,
    }
    .build();
    let mut db = Database::new();
    let mut dirty = Dirty::default();
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(33));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // Al cerrar se espera un poco a que el equipo se despida, no para siempre.
    let mut give_up = tokio::time::Instant::now();
    let mut local_text = String::new();
    let mut user_closed = false;

    macro_rules! write {
        ($bytes:expr) => {
            match tokio::time::timeout(std::time::Duration::from_secs(if user_closed { 3 } else { 30 }), writer.write_all(&$bytes)).await {
                Ok(Ok(())) => {}
                _ if user_closed => return Ok(()),
                Ok(Err(e)) => return Err(format!("Se cortó la conexión: {e}")),
                Err(_) => return Err("Se cortó la conexión: el equipo dejó de contestar".into()),
            }
        };
    }

    loop {
        let outputs: Vec<ActiveStageOutput> = tokio::select! {
            r = reader.read_pdu() => {
                if user_closed && r.is_err() {
                    return Ok(());
                }
                let (action, payload) = r.map_err(|e| format!("Se cortó la conexión: {e}"))?;
                stage.process(&mut image, action, &payload, reader.last_read_at()).map_err(|e| format!("{e}"))?
            }
            cmd = rx.recv() => {
                let Some(cmd) = cmd else { return Ok(()) };
                match cmd {
                    Cmd::Close => {
                        user_closed = true;
                        give_up = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
                        stage.graceful_shutdown().map_err(|e| format!("{e}"))?
                    }
                    Cmd::Input(evs) => {
                        let mut events = Vec::new();
                        for ev in &evs {
                            if matches!(ev, InputEv::ReleaseAll) {
                                events.extend(db.release_all());
                            } else {
                                events.extend(db.apply(ops(ev)));
                            }
                        }
                        stage.process_fastpath_input(&mut image, &events).map_err(|e| format!("{e}"))?
                    }
                    Cmd::Resize { w, h, scale } => {
                        let (w, h) = fit(w.min(8192) as u16, h.min(8192) as u16);
                        match stage.encode_resize(w as u32, h as u32, if scale > 100 { Some(scale) } else { None }, None) {
                            Some(Ok(f)) => vec![ActiveStageOutput::ResponseFrame(f)],
                            _ => vec![],
                        }
                    }
                    Cmd::Redraw => {
                        let f = frame(&image, 0, 0, image.width(), image.height());
                        if !f.is_empty() {
                            let _ = frames.send(InvokeResponseBody::Raw(f));
                        }
                        vec![]
                    }
                    Cmd::LocalClipboard(text, force) => {
                        // 2.0: «force» vuelve a ofrecerlo aunque sea el mismo texto
                        // (Reiniciar portapapeles, si se quedó pillado).
                        if text.is_empty() || (text == local_text && !force) {
                            continue;
                        }
                        local_text = text;
                        clip_out(&mut stage, |c| c.initiate_copy(&[ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]))
                    }
                    Cmd::ClipEv(ev) => match ev {
                        ClipEvent::Ready => {
                            if local_text.is_empty() { vec![] } else {
                                clip_out(&mut stage, |c| c.initiate_copy(&[ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]))
                            }
                        }
                        ClipEvent::RemoteFormats(f) => {
                            if f.iter().any(|x| x.id == ClipboardFormatId::CF_UNICODETEXT) {
                                clip_out(&mut stage, |c| c.initiate_paste(ClipboardFormatId::CF_UNICODETEXT))
                            } else { vec![] }
                        }
                        ClipEvent::DataRequest(fmt) => {
                            let resp = if fmt == ClipboardFormatId::CF_UNICODETEXT {
                                OwnedFormatDataResponse::new_unicode_string(&crlf(&local_text))
                            } else {
                                OwnedFormatDataResponse::new_error()
                            };
                            clip_out(&mut stage, |c| c.submit_format_data(resp))
                        }
                        ClipEvent::RemoteText(t) => {
                            // Lo copiado en el servidor pasa al portapapeles de este equipo.
                            if !t.is_empty() && t != local_text {
                                local_text = t.clone();
                                set_local_clipboard(&t);
                                emit(app, RdpEvent { id, kind: "clipboard", width: 0, height: 0, text: String::new(), dropped: false });
                            }
                            vec![]
                        }
                    },
                }
            }
            _ = tokio::time::sleep_until(give_up), if user_closed => return Ok(()),
            // Sin cambios no hay reloj: una sesión quieta no gasta procesador.
            _ = tick.tick(), if !dirty.0.is_empty() => {
                for (l, t, r, b) in std::mem::take(&mut dirty.0) {
                    let f = frame(&image, l, t, r, b);
                    if !f.is_empty() {
                        let _ = frames.send(InvokeResponseBody::Raw(f));
                    }
                }
                vec![]
            }
        };

        for out in outputs {
            match out {
                ActiveStageOutput::ResponseFrame(f) => write!(f),
                ActiveStageOutput::GraphicsUpdate(r) => dirty.add(&r),
                ActiveStageOutput::PointerDefault => emit(app, RdpEvent { id, kind: "cursor", width: 0, height: 0, text: "default".into(), dropped: false }),
                ActiveStageOutput::PointerHidden => emit(app, RdpEvent { id, kind: "cursor", width: 0, height: 0, text: "none".into(), dropped: false }),
                ActiveStageOutput::PointerBitmap(p) => {
                    // Cursor del servidor (lo pinta la interfaz con CSS).
                    if let Some(url) = cursor_url(&p) {
                        emit(app, RdpEvent { id, kind: "cursor", width: p.hotspot_x, height: p.hotspot_y, text: url, dropped: false });
                    }
                }
                ActiveStageOutput::Terminate(_) => return if user_closed { Ok(()) } else { Err("El equipo cerró la sesión".into()) },
                ActiveStageOutput::DeactivateAll => {
                    // Reactivación (p. ej. tras cambiar la resolución).
                    let mut seq = activation_factory.create();
                    let mut buf = ironrdp_core::WriteBuf::new();
                    loop {
                        let written = ironrdp_tokio::single_sequence_step_read(&mut reader, &mut seq, &mut buf).await.map_err(|e| format!("{e}"))?;
                        if written.size().is_some() {
                            write!(buf.filled());
                        }
                        if let ConnectionActivationState::Finalized {
                            desktop_size,
                            share_id,
                            enable_server_pointer,
                            pointer_software_rendering,
                            static_channel_chunk_size,
                            ..
                        } = seq.connection_activation_state()
                        {
                            image = DecodedImage::new(PixelFormat::RgbA32, desktop_size.width, desktop_size.height);
                            stage.reactivate(
                                seq.io_channel_id(),
                                seq.user_channel_id(),
                                share_id,
                                enable_server_pointer,
                                pointer_software_rendering,
                                static_channel_chunk_size,
                            );
                            emit(
                                app,
                                RdpEvent { id, kind: "size", width: desktop_size.width, height: desktop_size.height, text: String::new(), dropped: false },
                            );
                            break;
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

/// Windows espera CRLF: con saltos sueltos, el Bloc de notas pegaba todo en una línea.
fn crlf(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\n', "\r\n")
}

fn clip_out<F>(stage: &mut ActiveStage, f: F) -> Vec<ActiveStageOutput>
where
    F: FnOnce(&mut CliprdrClient) -> ironrdp_pdu::PduResult<ironrdp_cliprdr::CliprdrSvcMessages<ironrdp_cliprdr::Client>>,
{
    let Some(c) = stage.get_svc_processor_mut::<CliprdrClient>() else { return vec![] };
    let Ok(msgs) = f(c) else { return vec![] };
    match stage.process_svc_processor_messages(msgs) {
        Ok(frame) if !frame.is_empty() => vec![ActiveStageOutput::ResponseFrame(frame)],
        _ => vec![],
    }
}

/// Cursor del servidor: «ancho x alto:» + RGBA en base64 (la interfaz lo
/// convierte en PNG para `cursor: url()`).
fn cursor_url(p: &ironrdp_graphics::pointer::DecodedPointer) -> Option<String> {
    use base64::Engine;
    if p.width == 0 || p.height == 0 || p.width > 256 || p.height > 256 || p.bitmap_data.len() != p.width as usize * p.height as usize * 4 {
        return None;
    }
    Some(format!("{}x{}:{}", p.width, p.height, base64::engine::general_purpose::STANDARD.encode(&p.bitmap_data)))
}

fn send(rdps: &Rdps, id: u32, cmd: Cmd) -> CmdResult<()> {
    let tx = lock(&rdps.map).get(&id).cloned().ok_or_else(|| E::code("closed", "La sesión de escritorio remoto está cerrada"))?;
    tx.send(cmd).map_err(|_| E::code("closed", "La sesión de escritorio remoto está cerrada"))
}

#[tauri::command]
pub async fn rdp_input(rdps: tauri::State<'_, Rdps>, id: u32, events: Vec<InputEv>) -> CmdResult<()> {
    send(&rdps, id, Cmd::Input(events))
}

#[tauri::command]
pub async fn rdp_resize(rdps: tauri::State<'_, Rdps>, id: u32, width: u32, height: u32, scale: u32) -> CmdResult<()> {
    send(&rdps, id, Cmd::Resize { w: width, h: height, scale })
}

/// Portapapeles de este equipo. En Linux se guarda el objeto para que lo
/// copiado siga disponible; en Windows (1.9) se abre y se suelta en cada uso,
/// con reintentos, para no dejar el portapapeles ocupado (copiar y pegar en
/// Drakode fallaba a ratos con un escritorio remoto abierto).
#[cfg(not(windows))]
static CLIP: Mutex<Option<arboard::Clipboard>> = Mutex::new(None);

#[cfg(not(windows))]
fn get_local_clipboard() -> Option<String> {
    let mut g = lock(&CLIP);
    if g.is_none() {
        *g = arboard::Clipboard::new().ok();
    }
    g.as_mut()?.get_text().ok()
}

#[cfg(windows)]
fn get_local_clipboard() -> Option<String> {
    for i in 0..8u64 {
        match arboard::Clipboard::new().and_then(|mut c| c.get_text()) {
            Ok(t) => return Some(t),
            Err(arboard::Error::ContentNotAvailable) => return None,
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(25 + 25 * i)),
        }
    }
    None
}

fn set_local_clipboard(text: &str) {
    #[cfg(not(windows))]
    {
        let mut g = lock(&CLIP);
        if g.is_none() {
            *g = arboard::Clipboard::new().ok();
        }
        if let Some(c) = g.as_mut() {
            let _ = c.set_text(text.to_string());
        }
    }
    #[cfg(windows)]
    {
        // Con reintentos y fuera del bucle de la sesión (no debe pararla).
        let text = text.to_string();
        std::thread::spawn(move || {
            let _ = crate::clip::write_text(&text);
        });
    }
}

/// Al entrar en la pestaña: si en este equipo se copió texto nuevo, se ofrece
/// al servidor (para pegarlo allí con Ctrl+V).
#[tauri::command]
pub async fn rdp_clipboard(rdps: tauri::State<'_, Rdps>, id: u32, force: Option<bool>) -> CmdResult<()> {
    let text = tauri::async_runtime::spawn_blocking(|| get_local_clipboard().unwrap_or_default()).await.unwrap_or_default();
    send(&rdps, id, Cmd::LocalClipboard(text, force.unwrap_or(false)))
}

#[tauri::command]
pub async fn rdp_redraw(rdps: tauri::State<'_, Rdps>, id: u32) -> CmdResult<()> {
    send(&rdps, id, Cmd::Redraw)
}

/// Cierra la sesión. Con `forget`, olvida también la contraseña en memoria.
#[tauri::command]
pub async fn rdp_close(rdps: tauri::State<'_, Rdps>, id: u32, conn_id: String, forget: bool) -> CmdResult<()> {
    let _ = send(&rdps, id, Cmd::Close);
    if forget {
        lock(&rdps.secrets).remove(&conn_id);
    }
    Ok(())
}

/// Ctrl+Alt+Supr (no se puede pulsar en el teclado: Windows lo captura).
#[tauri::command]
pub async fn rdp_cad(rdps: tauri::State<'_, Rdps>, id: u32) -> CmdResult<()> {
    let k = |code: u16, down: bool| InputEv::Key { code, down };
    send(&rdps, id, Cmd::Input(vec![k(0x1D, true), k(0x38, true), k(0xE053, true), k(0xE053, false), k(0x38, false), k(0x1D, false)]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_with_domain() {
        assert_eq!(split_user("EMPRESA\\dany"), ("dany".to_string(), Some("EMPRESA".to_string())));
        assert_eq!(split_user("dany"), ("dany".to_string(), None));
    }

    #[test]
    fn even_width() {
        assert_eq!(fit(1365, 767), (1364, 767));
        assert_eq!(fit(50, 50), (200, 200));
    }

    #[test]
    fn far_changes_are_sent_apart() {
        let r = |left, top, right, bottom| InclusiveRectangle { left, top, right, bottom };
        let mut d = Dirty::default();
        d.add(&r(0, 0, 63, 63));
        d.add(&r(64, 0, 127, 63));
        assert_eq!(d.0, vec![(0, 0, 127, 63)], "los pegados se unen");
        d.add(&r(1800, 1000, 1863, 1063));
        assert_eq!(d.0.len(), 2);
        for i in 0..40u16 {
            d.add(&r(i * 40, (i % 7) * 150, i * 40 + 3, (i % 7) * 150 + 3));
        }
        assert!(d.0.len() <= Dirty::MAX);
    }

    #[test]
    fn clipboard_line_ends() {
        assert_eq!(crlf("a\nb\r\nc"), "a\r\nb\r\nc");
    }

    #[test]
    fn frame_header() {
        let img = DecodedImage::new(PixelFormat::RgbA32, 4, 2);
        let f = frame(&img, 1, 0, 2, 1);
        assert_eq!(&f[..12], &[1, 0, 0, 0, 2, 0, 2, 0, 4, 0, 2, 0]);
        assert_eq!(f.len(), 12 + 2 * 2 * 4);
    }
}
