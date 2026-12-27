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
//! - Portapapeles en los dos sentidos: texto, imágenes y archivos (rdpclip.rs).
//! - Sonido del equipo remoto (rdpsound.rs).

use crate::error::{lock, CmdResult, E};
use crate::rdpclip::{ClipBackend, ClipEvent, Clips, Copied};
use crate::secrets::Secret;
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
    /// Lo copiado en este equipo: se ofrece al servidor.
    LocalClipboard(Copied, bool),
    ClipEv(ClipEvent),
    /// Traer los archivos copiados en el servidor a esta carpeta (None: parar).
    Fetch(Option<std::path::PathBuf>),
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
    /// Por cuál cambio del portapapeles va cada sesión (no se lee dos veces).
    seen: Mutex<HashMap<u32, u32>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RdpEvent {
    id: u32,
    /// "connected" | "size" | "closed" | "clipboard" | "cursor" | "files" | "fetch"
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

type Tell<'a> = &'a (dyn Fn(RdpEvent) + Send + Sync);

fn note(id: u32, kind: &'static str, text: String) -> RdpEvent {
    RdpEvent { id, kind, width: 0, height: 0, text, dropped: false }
}

// ---------- certificados ----------

pub fn cert_fingerprint(der: &[u8]) -> String {
    let h = Sha256::digest(der);
    h.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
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
    /// 2.5: oír el equipo remoto aquí.
    #[serde(default)]
    pub sound: bool,
}

fn split_user(user: &str) -> (String, Option<String>) {
    if let Some((d, u)) = user.split_once('\\') {
        return (u.to_string(), Some(d.to_string()));
    }
    (user.to_string(), None)
}

fn config(user: &str, password: &str, size: DesktopSize, look: Look) -> ironrdp_connector::Config {
    use ironrdp_pdu::gcc::KeyboardType;
    use ironrdp_pdu::rdp::capability_sets::MajorPlatformType;
    use ironrdp_pdu::rdp::client_info::{PerformanceFlags, TimezoneInfo};
    let (username, domain) = split_user(user);
    let Look { scale, low, sound } = look;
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
        // Como mstsc: en un equipo sin NLA, o con xrdp, entra con lo que ya se ha dado
        // en vez de volver a pedir la contraseña en su pantalla de entrada.
        autologon: true,
        enable_audio_playback: sound,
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
    sound: bool,
}

/// Por dónde salen las cosas de una sesión: órdenes y sonido.
#[derive(Clone)]
struct Wires {
    tx: UnboundedSender<Cmd>,
    sound: Arc<dyn Fn(Vec<u8>) + Send + Sync>,
}

impl Wires {
    fn clips(&self) -> crate::rdpclip::Tell {
        let tx = self.tx.clone();
        Arc::new(move |e| drop(tx.send(Cmd::ClipEv(e))))
    }
}

/// TCP (directo o por el túnel SSH del cliente) y negociación X.224. Devuelve
/// el conector listo para el TLS.
async fn begin(
    app: Option<&AppHandle>,
    conn: &crate::sftp::Conn,
    secret: &Secret,
    size: DesktopSize,
    look: Look,
    wires: Option<Wires>,
) -> CmdResult<(tokio::net::TcpStream, ClientConnector, ironrdp_tokio::ShouldUpgrade)> {
    let port = rdp_port(conn);
    let (addr_host, addr_port) = if conn.via.trim().is_empty() {
        (conn.host.clone(), port)
    } else {
        let app = app.ok_or_else(|| E::msg("Sin la aplicación no hay túnel"))?;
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

    let mut connector = ClientConnector::new(config(&conn.user, secret.as_str(), size, look), client_addr);
    if let Some(w) = wires {
        let drdynvc = ironrdp_dvc::DrdynvcClient::new().with_dynamic_channel(ironrdp_displaycontrol::client::DisplayControlClient::new(|_| Ok(Vec::new())));
        let cliprdr = CliprdrClient::new(Box::new(ClipBackend(w.clips())));
        connector = connector.with_static_channel(drdynvc).with_static_channel(cliprdr);
        if look.sound {
            // Windows no abre el canal de sonido si no está también el de dispositivos.
            let rdpdr = ironrdp_rdpdr::Rdpdr::new(Box::new(ironrdp_rdpdr::NoopRdpdrBackend), "Drakode".into());
            let sound = ironrdp_rdpsnd::client::Rdpsnd::new(Box::new(crate::rdpsound::Sound { play: w.sound }));
            connector = connector.with_static_channel(rdpdr).with_static_channel(sound);
        }
    }

    let mut framed = ironrdp_tokio::TokioFramed::new(tcp);
    let should_upgrade = ironrdp_tokio::connect_begin(&mut framed, &mut connector).await.map_err(|e| connector_err(&e))?;
    Ok((framed.into_inner_no_leftover(), connector, should_upgrade))
}

/// El certificado con el TLS de Windows: se acepta solo si su huella es la
/// recordada o la que el usuario acaba de aceptar (como con rustls cuando el
/// certificado no es de confianza, lo normal en estos equipos).
fn check_fp(fp: &str, seen: &crate::known::Seen, accept: &Option<String>) -> CmdResult<()> {
    match seen.error("cert", fp) {
        Some(e) if accept.as_deref() != Some(fp) => Err(e),
        _ => Ok(()),
    }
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
    app: Option<&AppHandle>,
    conn: &crate::sftp::Conn,
    secret: &Secret,
    accept: Option<String>,
    size: DesktopSize,
    look: Look,
    wires: Option<Wires>,
) -> CmdResult<(ironrdp_tokio::TokioFramed<Tls>, ironrdp_connector::ConnectionResult)> {
    #[cfg(not(windows))]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let port = rdp_port(conn);
    let host_key = format!("{}:{port}", conn.host);
    // 2.5: la huella se recuerda por cliente (known.rs).
    let client = crate::known::client_of(&conn.group);
    let known = {
        let (k, c) = (host_key.clone(), client.clone());
        move |fp: &str| crate::known::check(crate::known::RDP, &k, &c, fp)
    };
    let remember = |fp: &str| drop(crate::known::remember(crate::known::RDP, &host_key, &client, fp));

    // 1) rustls (salvo que este equipo ya necesitara el TLS de Windows).
    let mut first_err: Option<String> = None;
    let mut done: Option<(Tls, Vec<u8>, ClientConnector, ironrdp_tokio::ShouldUpgrade)> = None;
    if !is_legacy(&host_key) {
        let (tcp, connector, should_upgrade) = begin(app, conn, secret, size, look, wires.clone()).await?;
        // Certificado: se acepta si es válido o si su huella es la recordada.
        let seen: Arc<Mutex<Option<String>>> = Arc::default();
        let cb_seen = seen.clone();
        let cb_known = known.clone();
        let cb_accept = accept.clone();
        let callback: ironrdp_tls::CertificateValidationCallback = Arc::new(move |der: &[u8], _endpoint: &str, _err: &str| {
            let fp = cert_fingerprint(der);
            *lock(&cb_seen) = Some(fp.clone());
            cb_known(&fp).ok() || cb_accept.as_deref() == Some(fp.as_str())
        });
        match ironrdp_tls::upgrade_with_certificate_validation_callback(tcp, &conn.host, callback).await {
            Ok((tls, cert)) => {
                use x509_cert::der::Encode as _;
                let der = cert.to_der().map_err(|e| E::msg(e.to_string()))?;
                if let Some(fp) = lock(&seen).clone() {
                    if accept.as_deref() == Some(fp.as_str()) {
                        remember(&fp);
                    }
                }
                done = Some((Tls::Rustls(Box::new(tls)), der, connector, should_upgrade));
            }
            Err(e) => {
                if let Some(fp) = lock(&seen).clone() {
                    // Certificado no aceptado: se pregunta al usuario.
                    check_fp(&fp, &known(&fp), &accept)?;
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
                let (tcp, connector, should_upgrade) = begin(app, conn, secret, size, look, wires.clone()).await?;
                match native_tls(tcp, &conn.host).await {
                    Ok((tls, der)) => {
                        let fp = cert_fingerprint(&der);
                        check_fp(&fp, &known(&fp), &accept)?;
                        if accept.as_deref() == Some(fp.as_str()) {
                            remember(&fp);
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
                let _ = &wires;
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
    app: Option<&AppHandle>,
    conn: &crate::sftp::Conn,
    secret: &Secret,
    accept: Option<String>,
    size: DesktopSize,
    look: Look,
    wires: Option<Wires>,
) -> CmdResult<(ironrdp_tokio::TokioFramed<Tls>, ironrdp_connector::ConnectionResult)> {
    tokio::time::timeout(std::time::Duration::from_secs(60), establish_inner(app, conn, secret, accept, size, look, wires))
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
    sound: Channel<InvokeResponseBody>,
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
    let wires = Wires { tx: tx.clone(), sound: Arc::new(move |d| drop(sound.send(InvokeResponseBody::Raw(d)))) };
    let clips = Clips::new(wires.clips());
    // Con poco ancho de banda el sonido se comería la conexión.
    let look = Look { scale: opts.scale, low: opts.low_bandwidth, sound: opts.sound && !opts.low_bandwidth };
    let (framed, result) = establish(Some(&app), &conn, &secret, accept, DesktopSize { width: w, height: h }, look, Some(wires)).await.inspect_err(|e| {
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
        let res = session(&|e| emit(&app2, e), id, framed, result, rx, clips, &frames).await;
        let dropped = res.is_err();
        if let Err(e) = &res {
            emit(&app2, RdpEvent { id, kind: "closed", width: 0, height: 0, text: e.clone(), dropped });
        } else {
            emit(&app2, RdpEvent { id, kind: "closed", width: 0, height: 0, text: String::new(), dropped });
        }
        lock(&app2.state::<Rdps>().map).remove(&id);
        lock(&app2.state::<Rdps>().seen).remove(&id);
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
    let (framed, result) =
        establish(Some(&app), &conn, &secret, accept, DesktopSize { width: 1024, height: 768 }, Look { scale: 100, low: false, sound: false }, None).await?;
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
    // 2.5: el motivo de Windows viene en la causa (NTSTATUS), no en el mensaje.
    let why = format!("{e:?}").to_lowercase();
    if ["password_expired", "password_must_change", "passwordexpired", "passwordmustchange", "0xc0000071", "0xc0000224", "3221225585", "3221226020"]
        .iter()
        .any(|x| why.contains(x))
    {
        return E::code("auth_failed", "La contraseña de este usuario ha caducado: hay que cambiarla en Windows (o con mstsc, si el equipo lo deja)");
    }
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
    tell: Tell<'_>,
    id: u32,
    framed: ironrdp_tokio::TokioFramed<Tls>,
    result: ironrdp_connector::ConnectionResult,
    mut rx: UnboundedReceiver<Cmd>,
    mut clips: Clips,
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
    let say = |kind: &'static str, text: String| tell(note(id, kind, text));
    let mut tidy = tokio::time::interval(std::time::Duration::from_secs(10));
    tidy.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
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
                    Cmd::LocalClipboard(what, force) => clips.local(&mut stage, what, force),
                    Cmd::ClipEv(ev) => clips.event(&mut stage, ev, &say),
                    Cmd::Fetch(Some(dir)) => clips.fetch(&mut stage, dir, &say),
                    Cmd::Fetch(None) => clips.stop(&say, None),
                }
            }
            _ = tidy.tick() => clips.tidy(&mut stage),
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
                ActiveStageOutput::PointerDefault => tell(RdpEvent { id, kind: "cursor", width: 0, height: 0, text: "default".into(), dropped: false }),
                ActiveStageOutput::PointerHidden => tell(RdpEvent { id, kind: "cursor", width: 0, height: 0, text: "none".into(), dropped: false }),
                ActiveStageOutput::PointerBitmap(p) => {
                    // Cursor del servidor (lo pinta la interfaz con CSS).
                    if let Some(url) = cursor_url(&p) {
                        tell(RdpEvent { id, kind: "cursor", width: p.hotspot_x, height: p.hotspot_y, text: url, dropped: false });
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
                            tell(RdpEvent { id, kind: "size", width: desktop_size.width, height: desktop_size.height, text: String::new(), dropped: false });
                            break;
                        }
                    }
                }
                _ => {}
            }
        }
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

/// Al entrar en la pestaña: si en este equipo se copió algo nuevo, se ofrece
/// al servidor (para pegarlo allí con Ctrl+V).
#[tauri::command]
pub async fn rdp_clipboard(rdps: tauri::State<'_, Rdps>, id: u32, force: Option<bool>) -> CmdResult<()> {
    let force = force.unwrap_or(false);
    let n = crate::clip::clip_seq();
    if !force && n != 0 && lock(&rdps.seen).get(&id) == Some(&n) {
        return Ok(());
    }
    let what = tauri::async_runtime::spawn_blocking(crate::rdpclip::read_local).await.unwrap_or_default();
    lock(&rdps.seen).insert(id, n);
    send(&rdps, id, Cmd::LocalClipboard(what, force))
}

/// 2.5: trae los archivos copiados en el servidor (o para de traerlos).
#[tauri::command]
pub async fn rdp_fetch(app: AppHandle, rdps: tauri::State<'_, Rdps>, id: u32, conn_id: String, downloads: String, stop: bool) -> CmdResult<()> {
    if stop {
        return send(&rdps, id, Cmd::Fetch(None));
    }
    let conn = crate::sftp::conn_by_id(&app, &conn_id).ok_or_else(|| E::msg("La conexión ya no existe"))?;
    let dir = crate::web::downloads_for(&app, &downloads, &conn)?;
    std::fs::create_dir_all(&dir).map_err(|e| E::msg(format!("No se pudo crear {}: {e}", dir.display())))?;
    send(&rdps, id, Cmd::Fetch(Some(dir)))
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
    fn frame_header() {
        let img = DecodedImage::new(PixelFormat::RgbA32, 4, 2);
        let f = frame(&img, 1, 0, 2, 1);
        assert_eq!(&f[..12], &[1, 0, 0, 0, 2, 0, 2, 0, 4, 0, 2, 0]);
        assert_eq!(f.len(), 12 + 2 * 2 * 4);
    }

    /// Con un xrdp de verdad (y xclip en su sesión): entra y copia y pega texto,
    /// una imagen y archivos en los dos sentidos.
    /// DRAKODE_TEST_RDP=usuario:contraseña:pantalla (p. ej. drakode:prueba:10).
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn rdp_manual() {
        let v = std::env::var("DRAKODE_TEST_RDP").unwrap();
        let [user, pass, display] = v.split(':').collect::<Vec<_>>()[..] else { panic!("usuario:contraseña:pantalla") };
        let conn: crate::sftp::Conn =
            serde_json::from_value(serde_json::json!({ "id": "r", "name": "Prueba", "host": "127.0.0.1", "port": 3389, "user": user, "protocol": "rdp" }))
                .unwrap();
        let secret = Secret::new(pass.to_string());
        let size = DesktopSize { width: 1024, height: 768 };
        let look = Look { scale: 100, low: false, sound: true };
        let (tx, rx) = unbounded_channel::<Cmd>();
        let heard = Arc::new(AtomicU32::new(0));
        let h2 = heard.clone();
        let wires = Wires {
            tx: tx.clone(),
            sound: Arc::new(move |d| {
                h2.fetch_add(d.len() as u32, Ordering::Relaxed);
            }),
        };
        let clips = Clips::new(wires.clips());
        let mut r = establish(None, &conn, &secret, None, size, look, Some(wires.clone())).await;
        if let Err(e) = &r {
            assert_eq!(e.code, "cert_unknown", "{}", e.message);
            let fp = e.message.split('|').next().unwrap().to_string();
            r = establish(None, &conn, &secret, Some(fp), size, look, Some(wires)).await;
        }
        let Ok((framed, result)) = r else { panic!("no entra") };
        let (etx, mut events) = unbounded_channel::<RdpEvent>();
        let frames: Channel<InvokeResponseBody> = Channel::new(|_| Ok(()));
        let run = tokio::spawn(async move { session(&move |e| drop(etx.send(e)), 1, framed, result, rx, clips, &frames).await });
        // Lo de dentro de la sesión se mira y se copia con xclip.
        let inside = |script: String| {
            let r = std::process::Command::new("su").args(["-", user, "-c", &format!("export DISPLAY=:{display}; {script}")]).output().unwrap();
            String::from_utf8_lossy(&r.stdout).to_string()
        };
        let inside = &inside;
        let until = |script: &str, want: &str| {
            for _ in 0..40 {
                if inside(script.to_string()).contains(want) {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(500));
            }
            panic!("«{script}» no da «{want}»: {}", inside(format!("{script} 2>&1")));
        };
        let offer = |c: Copied| tx.send(Cmd::LocalClipboard(c, false)).unwrap();
        let text = "timeout 3 xclip -selection clipboard -o";
        std::thread::sleep(std::time::Duration::from_secs(6));

        offer(Copied::text("de aquí a allí".into()));
        until(text, "de aquí a allí");
        let px = vec![200u8; 8 * 4 * 4];
        offer(Copied::image(8, 4, &px));
        until("timeout 3 xclip -selection clipboard -t image/bmp -o | head -c 2", "BM");
        let t = tempfile::tempdir().unwrap();
        let big: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::create_dir(t.path().join("copia")).unwrap();
        std::fs::write(t.path().join("copia/grande.bin"), &big).unwrap();
        offer(Copied::files(&[t.path().join("copia/grande.bin")]));
        until(&format!("{text} -t text/uri-list"), "grande.bin");
        let sum = sha2_hex(&big);
        until(&format!("f=$({text} -t text/uri-list | tr -d '\\r' | sed 's,^file://,,' | head -1); sha256sum \"$f\""), &sum);

        let mut wait = |kind: &str, has: &str| {
            for _ in 0..200 {
                while let Ok(e) = events.try_recv() {
                    if e.kind == kind && e.text.contains(has) {
                        return e.text;
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            panic!("no llega «{kind}» con «{has}»");
        };
        inside("printf 'de allí a aquí' | xclip -selection clipboard -i >/dev/null 2>&1".into());
        wait("clipboard", "text");
        inside("rm -rf /tmp/deallí; mkdir /tmp/deallí; head -c 2500000 /dev/urandom > /tmp/deallí/registro.log; printf 'copy\\nfile:///tmp/deall%%C3%%AD/registro.log' | xclip -selection clipboard -t x-special/gnome-copied-files -i >/dev/null 2>&1".into());
        let e = wait("files", "registro.log");
        assert!(e.contains("2500000"), "{e}");
        let out = tempfile::tempdir().unwrap();
        tx.send(Cmd::Fetch(Some(out.path().into()))).unwrap();
        wait("fetch", "\"end\":true");
        assert_eq!(std::fs::read(out.path().join("registro.log")).unwrap(), std::fs::read("/tmp/deallí/registro.log").unwrap());
        eprintln!("sonido recibido: {} bytes", heard.load(Ordering::Relaxed));
        tx.send(Cmd::Close).unwrap();
        run.await.unwrap().unwrap();
    }

    fn sha2_hex(d: &[u8]) -> String {
        hex::encode(Sha256::digest(d))
    }
}
