//! Conexiones SFTP (russh + russh-sftp, Rust puro, sin OpenSSL).
//!
//! - Las conexiones se guardan en connections.json sin secretos.
//! - La contraseña (o la frase de paso de la clave) se pide cada vez y no se
//!   guarda (ver secrets.rs). Una sola sesión SSH por conexión sirve para
//!   archivos (SFTP) y terminales.
//! - Huella del servidor: se pide confirmación la primera vez y se recuerda en
//!   known_hosts.json; si cambia, se avisa.

use crate::encoding::{self, Encoding, Eol};
use crate::error::{lock, CmdResult, E};
use crate::secrets::{self, Secret};
use crate::store;
use russh::client;
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

#[derive(Debug, Clone, Serialize, Deserialize, Default, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Conn {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub user: String,
    /// "password" | "key" | "agent" (agente SSH de Windows o Pageant, 1.5)
    #[serde(default = "default_auth")]
    #[ts(type = "\"password\" | \"key\" | \"agent\"")]
    pub auth: String,
    #[serde(default)]
    pub key_path: String,
    #[serde(default)]
    pub remote_dir: String,
    /// "generic" | "mxone" | "micollab" | "micc"
    #[serde(default = "default_kind")]
    #[ts(type = "\"generic\" | \"mxone\" | \"micollab\" | \"micc\"")]
    pub kind: String,
    /// Grupo o sede para ordenar la lista (opcional).
    #[serde(default)]
    pub group: String,
    /// Proveedor de la contraseña: "ask" (preguntar cada vez).
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub secret_source: String,
    /// Referencia al elemento del gestor de contraseñas (para el futuro).
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub secret_ref: String,
    /// Comandos guardados para la terminal.
    #[serde(default)]
    pub commands: Vec<String>,
    /// "ssh" | "rdp" | "web" | "sql" (2.5) | "cred" (credenciales: solo usuario y nota).
    #[serde(default = "default_protocol")]
    #[ts(type = "\"ssh\" | \"rdp\" | \"web\" | \"sql\" | \"cred\"")]
    pub protocol: String,
    /// Túneles que se abren al conectar y se cierran al desconectar.
    #[serde(default)]
    pub tunnels: Vec<crate::tunnels::Tunnel>,
    /// Bastión: id de otra conexión SSH por la que se salta para llegar a esta.
    #[serde(default)]
    pub jump: String,
    /// RDP: id de la conexión SSH del cliente por la que pasa (túnel automático).
    #[serde(default)]
    pub via: String,
    /// Web: dirección que se abre en el navegador.
    #[serde(default)]
    pub url: String,
    /// Nota libre (sin contraseñas).
    #[serde(default)]
    pub notes: String,
    /// «Servidor antiguo»: permite algoritmos SSH viejos (SHA1, CBC).
    /// None en conexiones guardadas antes de la 1.3: ver `legacy()`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub legacy_algorithms: Option<bool>,
    /// Equipo en producción: la terminal pide confirmación antes de comandos
    /// peligrosos (reboot, rm…).
    #[serde(default)]
    pub production: bool,
    /// Reenviar el agente SSH (ssh -A): el servidor puede usar tus claves
    /// para saltar a otro equipo sin copiarlas allí. Solo en equipos de confianza.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub agent_forward: bool,
    /// Conexión rápida (usuario@ip) que no se ha guardado: vive solo en memoria.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub temporary: bool,
    /// 2.5: la misma conexión con los archivos como administrador (admin.rs). No se guarda.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub elevated: bool,
    /// 1.6: del árbol común del equipo (solo lectura; no se guarda en connections.json).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub shared: bool,
    /// 2.0: creada a mano por el técnico: se conserva siempre, también al
    /// volver a cargar (o sustituir) el árbol desde Bitwarden.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub personal: bool,
    /// 2.1: credenciales de dentro del escritorio remoto (programas, SQL…),
    /// de la guía CONEXIONES («DENTRO DEL RDP:»). Solo nombre e id de la entrada.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<crate::bwparse::AccessEntry>>")]
    pub inner: Vec<crate::bwparse::AccessEntry>,
    /// 2.3: la nota tal como vino de la guía CONEXIONES, para saber al volver a
    /// cargar si el técnico la ha cambiado.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    #[ts(optional, as = "Option<String>")]
    pub guide_notes: String,
    /// 1.7: keepalive propio de esta conexión en segundos (0 = no mandar).
    /// None = el de Ajustes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub keep_alive: Option<u32>,
    /// 2.3: datos corregidos a mano en una conexión de Bitwarden (`host`, `port`,
    /// `user`, `url`) con lo que decía la bóveda al corregirlos. Al volver a
    /// cargar el árbol se respetan mientras la bóveda siga diciendo lo mismo.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    #[ts(optional, as = "Option<std::collections::HashMap<String, String>>")]
    pub edited: std::collections::BTreeMap<String, String>,
    /// 2.5: de qué bóveda es `secret_ref`: "" la tuya, `team` la de la empresa.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    #[ts(optional, as = "Option<String>")]
    pub vault: String,
    /// 2.4: por dónde pasa de verdad (la suya, la aprendida o la del cliente).
    /// Solo la rellena `conn_list` para la interfaz: no se guarda.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    #[ts(optional, as = "Option<String>")]
    pub route: String,
}

impl Conn {
    /// 2.3: apunta en `edited` lo que se ha cambiado a mano respecto a `old`
    /// (solo en conexiones que vienen de Bitwarden y con la misma entrada).
    pub fn track_edits(&mut self, old: &Conn) {
        self.edited = old.edited.clone();
        if self.personal || self.secret_source != "bitwarden" || old.secret_ref != self.secret_ref {
            self.edited.clear();
            return;
        }
        for (field, was, now) in [
            ("host", old.host.clone(), self.host.clone()),
            ("port", old.port.to_string(), self.port.to_string()),
            ("user", old.user.clone(), self.user.clone()),
            ("url", old.url.clone(), self.url.clone()),
        ] {
            let vault = self.edited.get(field).cloned().unwrap_or(was);
            if now == vault {
                self.edited.remove(field);
            } else {
                self.edited.insert(field.into(), vault);
            }
        }
    }

    /// Si se aceptan algoritmos antiguos. Si la conexión no lo dice (guardada
    /// con la 1.2 o antes), solo las MX-ONE, que en versiones viejas no tienen
    /// otra cosa; así ninguna conexión que ya funcionaba deja de hacerlo, y el
    /// resto pasa a usar solo algoritmos seguros.
    pub fn legacy(&self) -> bool {
        self.legacy_algorithms.unwrap_or(self.kind == "mxone")
    }
}

fn default_protocol() -> String {
    "ssh".into()
}

fn default_port() -> u16 {
    22
}
fn default_auth() -> String {
    "password".into()
}
fn default_kind() -> String {
    "generic".into()
}

pub struct Live {
    pub handle: client::Handle<Client>,
    /// Destinos de los túneles remotos (-R): puerto en el servidor → equipo local.
    pub forwards: Forwards,
    /// None si el equipo no ofrece SFTP (algunos switches): solo terminal.
    pub sftp_session: Option<SftpSession>,
    pub conn: Conn,
    /// 2.5: con qué pide permiso `sudo` si la conexión es de administrador.
    pub sudo: crate::admin::Sudo,
    /// 2.4: servidor SSH de Windows: dice que ha llegado al destino antes de saberlo.
    pub windows: bool,
}

impl Live {
    pub fn sftp(&self) -> CmdResult<&SftpSession> {
        self.sftp_session.as_ref().ok_or_else(|| E::code("no_sftp", "Este equipo no ofrece SFTP; solo se puede usar la terminal"))
    }
}

#[derive(Default)]
pub struct Sftp {
    pub live: tokio::sync::Mutex<HashMap<String, Arc<Live>>>,
    /// Contraseñas en memoria mientras Drakode está abierto, solo para volver a
    /// conectar una sesión que se cayó. Nunca se escriben en disco y se
    /// olvidan al desconectar a mano o al cerrar Drakode. Al olvidarlas se
    /// borran con ceros (Zeroizing).
    pub(crate) secrets: Mutex<HashMap<String, Secret>>,
    /// Un turno por conexión mientras se abre.
    connecting: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Conexiones rápidas sin guardar (se pierden al cerrar Drakode).
    temp: Mutex<HashMap<String, Conn>>,
    /// Keepalive de Ajustes más uno (0 = aún no se sabe).
    keepalive: std::sync::atomic::AtomicU64,
    /// 1.6: árbol común del equipo, leído del archivo compartido (solo lectura).
    team: Mutex<Vec<Conn>>,
    /// 2.5: lo que la bóveda de la empresa pone en ese mismo árbol. None: sin leer del disco.
    vault: Mutex<Option<Vec<Conn>>>,
    /// 2.4: con qué usuario o entrada de Bitwarden se entra ahora, si no es lo
    /// guardado en la conexión (se eligió en la pestaña). Solo en memoria.
    logins: Mutex<HashMap<String, Login>>,
    /// 2.5: conexiones abiertas también como administrador, y sus contraseñas de sudo.
    pub(crate) admins: Mutex<std::collections::BTreeSet<String>>,
    pub(crate) sudo: Mutex<HashMap<String, Secret>>,
}

#[derive(Clone, Default)]
struct Login {
    user: String,
    /// Otra entrada de la bóveda ("" = la de siempre).
    item: String,
}

pub type Forwards = Arc<Mutex<HashMap<u32, crate::tunnels::Target>>>;

impl Sftp {
    pub async fn get(&self, id: &str) -> CmdResult<Arc<Live>> {
        let map = self.live.lock().await;
        match map.get(id) {
            Some(l) if !l.handle.is_closed() => Ok(l.clone()),
            _ => Err(E::code("not_connected", "La conexión no está abierta")),
        }
    }

    /// 2.5: no se llega a un equipo a través de `hop`. ¿Es el equipo, o es que
    /// `hop` ya no contesta? Una VPN que corta la red local deja la sesión
    /// abierta pero muda; entonces se suelta para no volver a usarla.
    pub async fn hop_error(&self, hop: &str, live: &Arc<Live>, why: String) -> E {
        let ping = tokio::time::timeout(Duration::from_secs(4), live.handle.send_ping()).await;
        if matches!(ping, Ok(Ok(()))) && !live.handle.is_closed() {
            return E::code("via_dest", why);
        }
        let mut map = self.live.lock().await;
        if map.get(hop).is_some_and(|l| Arc::ptr_eq(l, live)) {
            map.remove(hop);
        }
        E::code("hop_down", format!("{} ha dejado de responder", live.conn.name))
    }
}

// ---------- huellas de servidor ----------

#[derive(Default, Clone)]
struct HostCheck {
    seen: Option<String>,
    known: Option<crate::known::Seen>,
    /// El servidor SSH es el de Windows (`OpenSSH_for_Windows`).
    windows: bool,
}

pub struct Client {
    host_key: String,
    /// 2.5: la huella se recuerda por cliente (known.rs).
    client: String,
    accept: Option<String>,
    check: Arc<Mutex<HostCheck>>,
    forwards: Forwards,
    /// Solo si la conexión lo pide se aceptan canales del agente.
    agent_forward: bool,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn kex_done(&mut self, _secret: Option<&[u8]>, _names: &russh::Names, session: &mut client::Session) -> Result<(), Self::Error> {
        lock(&self.check).windows = String::from_utf8_lossy(session.remote_sshid()).contains("_for_Windows");
        Ok(())
    }

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let pk = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(c) => c.public_key().clone().into(),
        };
        let fp = pk.fingerprint(HashAlg::Sha256).to_string();
        let known = crate::known::check(crate::known::SSH, &self.host_key, &self.client, &fp);
        {
            let mut c = lock(&self.check);
            c.seen = Some(fp.clone());
            c.known = Some(known.clone());
        }
        if known.ok() {
            return Ok(true);
        }
        if self.accept.as_deref() == Some(fp.as_str()) {
            let _ = crate::known::remember(crate::known::SSH, &self.host_key, &self.client, &fp);
            return Ok(true);
        }
        Ok(false)
    }

    /// El servidor pide usar el agente (ssh -A): se une el canal con el agente local.
    async fn server_channel_open_agent_forward(
        &mut self,
        channel: russh::Channel<client::Msg>,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if !self.agent_forward {
            reply.reject(russh::ChannelOpenFailure::AdministrativelyProhibited).await;
            return Ok(());
        }
        reply.accept().await;
        tokio::spawn(async move {
            let _ = crate::sshx::pipe_agent(channel).await;
        });
        Ok(())
    }

    /// Conexión entrante por un túnel remoto (-R): se une con el equipo local.
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let target = lock(&self.forwards).get(&connected_port).cloned();
        let Some(target) = target else {
            let _ = connected_address;
            reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(crate::tunnels::serve_remote(target, channel));
        Ok(())
    }
}

/// Quita repetidos conservando el orden de preferencia.
fn uniq<T: PartialEq>(v: Vec<T>) -> Vec<T> {
    let mut out: Vec<T> = Vec::with_capacity(v.len());
    for x in v {
        if !out.contains(&x) {
            out.push(x);
        }
    }
    out
}

fn ssh_config(keepalive: u64, legacy: bool) -> client::Config {
    use russh::{cipher, kex, mac};
    // Orden seguro primero. Los algoritmos antiguos (SHA1, CBC) solo se
    // ofrecen si la conexión está marcada como «Servidor antiguo» (algunas
    // centralitas y pasarelas viejas no tienen otra cosa).
    let mut kexs: Vec<kex::Name> = russh::Preferred::DEFAULT.kex.to_vec();
    kexs.extend([kex::ECDH_SHA2_NISTP256, kex::ECDH_SHA2_NISTP384, kex::ECDH_SHA2_NISTP521]);
    let mut ciphers: Vec<cipher::Name> = russh::Preferred::DEFAULT.cipher.to_vec();
    ciphers.push(cipher::AES_128_GCM);
    let mut macs: Vec<mac::Name> = russh::Preferred::DEFAULT.mac.to_vec();
    if legacy {
        kexs.extend([kex::DH_G14_SHA1, kex::DH_GEX_SHA1, kex::DH_G1_SHA1]);
        ciphers.extend([cipher::AES_256_CBC, cipher::AES_192_CBC, cipher::AES_128_CBC]);
        macs.extend([mac::HMAC_SHA1_ETM, mac::HMAC_SHA1]);
    }
    let (kexs, ciphers, macs) = (uniq(kexs), uniq(ciphers), uniq(macs));
    client::Config {
        // Keepalive: un mensaje cada N s para que cortafuegos y equipos no corten
        // la sesión por inactividad; tras 4 sin respuesta se da por caída.
        // 1.7: 0 = sin keepalive (antes «No» en Ajustes mandaba igualmente cada 30 s).
        keepalive_interval: (keepalive > 0).then(|| Duration::from_secs(keepalive.clamp(5, 600))),
        keepalive_max: 4,
        inactivity_timeout: None,
        // Sin esperar a juntar paquetes: cada tecla sale al momento.
        nodelay: true,
        preferred: russh::Preferred { kex: Cow::Owned(kexs), cipher: Cow::Owned(ciphers), mac: Cow::Owned(macs), ..russh::Preferred::DEFAULT },
        ..Default::default()
    }
}

/// Opciones de conexión que no van en la conexión guardada.
#[derive(Clone, Default)]
pub struct OpenOpts {
    pub keepalive: u64,
    /// Sesión del bastión ya abierta (salto).
    pub jump: Option<Arc<Live>>,
    /// 2.0: avisa de cada paso de la conexión (para la lista «túnel → equipo → autenticación → listo»).
    pub step: Option<StepFn>,
}

/// (paso, estado, texto): paso = "route" | "host" | "auth" | "ready"; estado = "run" | "ok" | "fail".
pub type StepFn = Arc<dyn Fn(&str, &str, &str) + Send + Sync>;

#[derive(Clone, Serialize)]
pub struct ConnStep {
    pub id: String,
    pub step: String,
    pub state: String,
    pub text: String,
}

/// 2.0: pasos de la conexión como evento «conn-step» para la interfaz.
pub fn step_emitter(app: &tauri::AppHandle, id: &str) -> StepFn {
    use tauri::Emitter;
    let app = app.clone();
    let id = id.to_string();
    Arc::new(move |step: &str, state: &str, text: &str| {
        let _ = app.emit("conn-step", ConnStep { id: id.clone(), step: step.into(), state: state.into(), text: text.into() });
    })
}

/// Abre SSH + subsistema SFTP. `secret` es la contraseña o la frase de paso de la clave.
#[allow(dead_code)]
pub async fn open(conn: &Conn, secret: Option<Secret>, accept: Option<String>, need_sftp: bool) -> CmdResult<Live> {
    open_with(conn, secret, accept, need_sftp, OpenOpts { keepalive: 30, ..Default::default() }).await
}

pub async fn open_with(conn: &Conn, secret: Option<Secret>, accept: Option<String>, need_sftp: bool, opts: OpenOpts) -> CmdResult<Live> {
    let host_key = format!("{}:{}", conn.host, conn.port);
    let check = Arc::new(Mutex::new(HostCheck::default()));
    let forwards: Forwards = Arc::default();
    let handler = Client {
        host_key,
        client: crate::known::client_of(&conn.group),
        accept,
        check: check.clone(),
        forwards: forwards.clone(),
        agent_forward: conn.agent_forward,
    };
    let keepalive = conn.keep_alive.map(u64::from).unwrap_or(opts.keepalive);
    let config = Arc::new(ssh_config(keepalive, conn.legacy()));
    let step = |st: &str, state: &str, text: &str| {
        if let Some(f) = &opts.step {
            f(st, state, text);
        }
    };
    if let Some(j) = &opts.jump {
        step("route", "ok", &format!("Por {}", j.conn.name));
    }
    step("host", "run", &format!("{}:{}", conn.host, conn.port));
    let res = if let Some(j) = &opts.jump {
        // Salto por bastión: un canal direct-tcpip del bastión hasta el equipo final.
        let ch = match crate::tunnels::open_jump(j, &conn.host, conn.port).await {
            Ok(ch) => ch,
            Err(m) => {
                step("host", "fail", &m);
                return Err(E::code("via_dest", m));
            }
        };
        tokio::time::timeout(Duration::from_secs(20), client::connect_stream(config, ch.into_stream(), handler)).await
    } else {
        let addr = (conn.host.as_str(), conn.port);
        tokio::time::timeout(Duration::from_secs(20), client::connect(config, addr, handler)).await
    };
    let res = res.map_err(|_| {
        let m = format!("Sin respuesta de {}:{} en 20 s", conn.host, conn.port);
        step("host", "fail", &m);
        E::code("timeout", m)
    })?;
    let mut handle = match res {
        Ok(h) => h,
        Err(e) => {
            step("host", "fail", &e.to_string());
            let c = lock(&check).clone();
            if let Some(e) = c.seen.and_then(|fp| c.known?.error("hostkey", &fp)) {
                return Err(e);
            }
            if matches!(e, russh::Error::NoCommonAlgo { .. }) && !conn.legacy() {
                return Err(E::code(
                    "legacy_needed",
                    format!(
                        "{}:{} solo ofrece algoritmos SSH antiguos (SHA1/CBC). Si confías en el equipo, edita la conexión y marca «Servidor antiguo».",
                        conn.host, conn.port
                    ),
                ));
            }
            return Err(E::code("connect", format!("No se pudo conectar con {}:{}: {e}", conn.host, conn.port)));
        }
    };

    step("host", "ok", &format!("{}:{}", conn.host, conn.port));
    step(
        "auth",
        "run",
        match conn.auth.as_str() {
            "agent" => "Con el agente SSH",
            "key" => "Con la clave",
            _ => "Con usuario y contraseña",
        },
    );
    let auth = async {
        let ok = if conn.auth == "agent" {
            crate::sshx::auth_with_agent(&mut handle, &conn.user).await?
        } else if conn.auth == "key" {
            let path = conn.key_path.trim();
            if path.is_empty() {
                return Err(E::msg("Falta el archivo de clave"));
            }
            let key = match russh::keys::load_secret_key(path, secret.as_ref().map(|s| s.as_str())) {
                Ok(k) => k,
                Err(russh::keys::Error::KeyIsEncrypted) => return Err(E::code("need_secret", "La clave está protegida: escribe su frase de paso")),
                Err(e) => {
                    if secret.is_some() {
                        return Err(E::code("need_secret", format!("No se pudo abrir la clave (¿frase de paso incorrecta?): {e}")));
                    }
                    return Err(E::msg(format!("No se pudo leer la clave «{path}»: {e}")));
                }
            };
            let hash = handle.best_supported_rsa_hash().await.ok().flatten().flatten();
            let r = handle
                .authenticate_publickey(conn.user.clone(), PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await
                .map_err(|e| E::msg(format!("Error de autenticación: {e}")))?;
            r.success()
        } else {
            let Some(pw) = secret else {
                return Err(E::code("need_secret", "Escribe la contraseña"));
            };
            // russh necesita su propia copia; la nuestra se borra al salir de aquí.
            let r = handle.authenticate_password(conn.user.clone(), pw.as_str()).await.map_err(|e| E::msg(format!("Error de autenticación: {e}")))?;
            match r {
                r if r.success() => true,
                // El servidor no admite «password» (solo teclado interactivo, como
                // algunos equipos de red): se contesta con la misma contraseña. Si
                // admite «password» y la rechazó, no se repite para no gastar dos
                // intentos y bloquear la cuenta.
                client::AuthResult::Failure { remaining_methods: m, .. }
                    if m.contains(&russh::MethodKind::KeyboardInteractive) && !m.contains(&russh::MethodKind::Password) =>
                {
                    keyboard_auth(&mut handle, &conn.user, &pw).await?
                }
                _ => false,
            }
        };
        Ok::<bool, E>(ok)
    };
    let ok = match tokio::time::timeout(AUTH_TIMEOUT, auth).await {
        Ok(r) => r?,
        Err(_) => {
            let m = "El equipo no terminó de comprobar el usuario en 60 s";
            step("auth", "fail", m);
            return Err(E::code("timeout", m));
        }
    };
    if !ok {
        step("auth", "fail", "Usuario, contraseña o clave no aceptados por el servidor");
        return Err(E::code("auth_failed", "Usuario, contraseña o clave no aceptados por el servidor"));
    }
    step("auth", "ok", &conn.user);

    let sftp = if conn.elevated { None } else { open_sftp(&handle).await };
    if sftp.is_none() && need_sftp {
        return Err(E::msg("El servidor no ofrece SFTP"));
    }
    let windows = lock(&check).windows;
    Ok(Live { handle, forwards, sftp_session: sftp, conn: conn.clone(), sudo: None, windows })
}

const AUTH_TIMEOUT: Duration = Duration::from_secs(60);

/// 2.5: tras la contraseña, ¿pide otra nueva? (caducada, sin llegar a la terminal).
fn new_password_wanted(prompt: &str) -> bool {
    let p = prompt.to_lowercase();
    ["new password", "current password", "(current)", "contraseña nueva", "nueva contraseña", "contraseña actual", "old password"].iter().any(|x| p.contains(x))
}

/// Autenticación «keyboard-interactive» con la contraseña de la conexión.
async fn keyboard_auth(handle: &mut client::Handle<Client>, user: &str, pw: &Secret) -> CmdResult<bool> {
    use client::KeyboardInteractiveAuthResponse as R;
    let err = |e: russh::Error| E::msg(format!("Error de autenticación: {e}"));
    let mut r = handle.authenticate_keyboard_interactive_start(user.to_string(), None).await.map_err(err)?;
    let mut sent = false;
    for _ in 0..5 {
        let prompts = match r {
            R::Success => return Ok(true),
            R::Failure { .. } => return Ok(false),
            R::InfoRequest { prompts, .. } => prompts,
        };
        if sent && !prompts.is_empty() {
            if new_password_wanted(&prompts[0].prompt) {
                return Err(E::code(
                    "auth_failed",
                    "La contraseña ha caducado y este equipo la pide antes de dejar entrar: cámbiala con «ssh» desde PowerShell y vuelve a conectar",
                ));
            }
            return Err(E::code("auth_failed", format!("El servidor pide otro dato además de la contraseña: «{}»", prompts[0].prompt.trim())));
        }
        sent |= prompts.iter().any(|p| !p.echo);
        let answers = prompts.iter().map(|p| if p.echo { user.to_string() } else { pw.to_string() }).collect();
        r = handle.authenticate_keyboard_interactive_respond(answers).await.map_err(err)?;
    }
    Ok(matches!(r, R::Success))
}

async fn open_sftp(handle: &client::Handle<Client>) -> Option<SftpSession> {
    let limit = Duration::from_secs(10);
    let mut channel = tokio::time::timeout(limit, handle.channel_open_session()).await.ok()?.ok()?;
    channel.request_subsystem(true, "sftp").await.ok()?;
    // Si el equipo no tiene SFTP lo dice aquí: no hay que esperar los 10 s.
    let accepted = async {
        loop {
            match channel.wait().await {
                Some(russh::ChannelMsg::Success) => return true,
                None | Some(russh::ChannelMsg::Failure | russh::ChannelMsg::Close | russh::ChannelMsg::Eof) => return false,
                _ => {}
            }
        }
    };
    if !tokio::time::timeout(limit, accepted).await.unwrap_or(false) {
        return None;
    }
    let sftp = tokio::time::timeout(Duration::from_secs(10), SftpSession::new(channel.into_stream())).await.ok()?.ok()?;
    sftp.set_timeout(60);
    Some(sftp)
}

// ---------- conexiones guardadas ----------

const CONNS: &str = "connections.json";
/// La versión anterior de connections.json, por si la actual se daña.
const CONNS_BAK: &str = "connections.json.bak";

pub fn load_conns() -> Vec<Conn> {
    read_conns(&store::app_dir()).unwrap_or_default()
}

/// Las conexiones guardadas. Si el archivo está dañado se usa la copia
/// anterior; si tampoco se puede, es un error (no una lista vacía, que al
/// guardar borraría todo).
fn read_conns(dir: &std::path::Path) -> CmdResult<Vec<Conn>> {
    match store::read_json_strict::<Vec<Conn>>(&dir.join(CONNS)) {
        Ok(v) => Ok(v.unwrap_or_default()),
        Err(e) if e.code == "json" => match store::read_json_strict::<Vec<Conn>>(&dir.join(CONNS_BAK)) {
            Ok(Some(v)) => Ok(v),
            _ => Err(e),
        },
        Err(e) => Err(e),
    }
}

/// Las conexiones para cambiarlas: con el candado puesto hasta que se guardan
/// (`save_conns`) y con error si no se pueden leer.
pub(crate) fn conns_for_write() -> CmdResult<(std::sync::MutexGuard<'static, ()>, Vec<Conn>)> {
    let g = store::files_lock();
    let v = read_conns(&store::app_dir())?;
    Ok((g, v))
}

pub(crate) fn save_conns(v: &[Conn]) -> CmdResult<()> {
    let dir = store::app_dir();
    // Solo se guarda como copia si lo que hay está sano.
    if let Ok(Some(_)) = store::read_json_strict::<Vec<Conn>>(&dir.join(CONNS)) {
        let _ = std::fs::copy(dir.join(CONNS), dir.join(CONNS_BAK));
    }
    store::write_json(CONNS, &v)
}

pub(crate) fn new_id() -> String {
    use sha2::{Digest, Sha256};
    // El reloj de Windows avanza a saltos: el contador evita dos ids iguales seguidos.
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let h = Sha256::digest(format!("{:?}{}-{n}", now, std::process::id()).as_bytes());
    hex::encode(&h[..6])
}

/// Una conexión por id desde otros módulos (RDP, web): guardadas y temporales.
pub fn conn_by_id(app: &tauri::AppHandle, id: &str) -> Option<Conn> {
    use tauri::Manager;
    find_conn(&app.state::<Sftp>(), id)
}

/// Una conexión por id: las guardadas y las rápidas sin guardar.
/// La conexión por id (personal, rápida o del árbol común).
pub fn find_conn_pub(state: &Sftp, id: &str) -> Option<Conn> {
    find_conn(state, id)
}

fn find_conn(state: &Sftp, id: &str) -> Option<Conn> {
    if let Some(base) = id.strip_prefix(crate::admin::PREFIX) {
        return find_conn(state, base).map(as_admin);
    }
    let saved = load_conns();
    let get = |id: &str| {
        saved
            .iter()
            .find(|c| c.id == id)
            .cloned()
            .or_else(|| lock(&state.temp).get(id).cloned())
            .or_else(|| lock(&state.team).iter().find(|c| c.id == id).cloned())
            .or_else(|| with_vault_tree(state, |l| l.iter().find(|c| c.id == id).cloned()))
    };
    let mut c = get(id)?;
    let routes = crate::routes::load();
    routes.apply(&mut c, &|x| get(x).is_some());
    if let Some(l) = lock(&state.logins).get(id) {
        c.user = l.user.clone();
        if !l.item.is_empty() {
            c.secret_source = "bitwarden".into();
            c.secret_ref = l.item.clone();
        }
    }
    Some(c)
}

/// La misma conexión con los archivos como administrador: ni terminal propia ni túneles.
fn as_admin(c: Conn) -> Conn {
    let id = format!("{}{}", crate::admin::PREFIX, c.id);
    Conn {
        id,
        name: format!("{} (administrador)", c.name),
        elevated: true,
        temporary: true,
        shared: false,
        tunnels: Vec::new(),
        remote_dir: String::new(),
        ..c
    }
}

/// Con qué contraseña probar `sudo`: la que se escribió para eso o la de la conexión.
pub(crate) async fn sudo_pass(state: &Sftp, conn: &Conn) -> Option<Secret> {
    let base = conn.id.trim_start_matches(crate::admin::PREFIX);
    let known = lock(&state.sudo).get(base).cloned();
    if known.is_some() || conn.auth != "password" {
        return known;
    }
    let typed = lock(&state.secrets).get(base).cloned();
    match typed {
        Some(s) => Some(s),
        None => secrets::lookup_async(conn).await,
    }
}

/// 2.4: entrar en esta conexión con otro usuario u otra entrada de Bitwarden sin
/// cambiar lo guardado. `user` None: como está guardada. Con `keep` no se olvida
/// la contraseña con la que ya se entró (se acaba de guardar en la conexión).
#[tauri::command]
pub async fn conn_login(
    app: tauri::AppHandle,
    state: tauri::State<'_, Sftp>,
    conn_id: String,
    user: Option<String>,
    item: Option<String>,
    keep: Option<bool>,
) -> CmdResult<()> {
    if !keep.unwrap_or(false) {
        lock(&state.secrets).remove(&conn_id);
        crate::rdp::forget(&app, &conn_id);
        crate::web::forget_login(&app, &conn_id);
        crate::sql::forget(&app, &conn_id);
    }
    let mut g = lock(&state.logins);
    match user {
        Some(user) => g.insert(conn_id, Login { user: user.trim().to_string(), item: item.unwrap_or_default() }),
        None => g.remove(&conn_id),
    };
    Ok(())
}

#[tauri::command]
pub async fn conn_list(state: tauri::State<'_, Sftp>) -> CmdResult<Vec<Conn>> {
    let mut all = load_conns();
    let mut temp: Vec<Conn> = lock(&state.temp).values().cloned().collect();
    temp.sort_by(|a, b| a.name.cmp(&b.name));
    all.extend(temp);
    all.extend(lock(&state.team).iter().cloned());
    all.extend(with_vault_tree(&state, <[Conn]>::to_vec));
    let admins: Vec<Conn> = lock(&state.admins)
        .iter()
        .filter_map(|id| all.iter().find(|c| Some(c.id.as_str()) == id.strip_prefix(crate::admin::PREFIX)).cloned())
        .map(as_admin)
        .collect();
    all.extend(admins);
    let routes = crate::routes::load();
    let ids: std::collections::HashSet<String> = all.iter().map(|c| c.id.clone()).collect();
    for c in &mut all {
        if c.elevated {
            let base = Conn { id: c.id.trim_start_matches(crate::admin::PREFIX).into(), ..c.clone() };
            c.route = routes.of(&base, &|id| ids.contains(id));
            continue;
        }
        c.route = routes.of(c, &|id| ids.contains(id));
    }
    Ok(all)
}

/// Prefijo de los ids del árbol común: nunca chocan con los personales.
pub(crate) const TEAM_PREFIX: &str = "equipo-";

fn is_team_id(id: &str) -> bool {
    id.starts_with(TEAM_PREFIX)
}

/// Todas las conexiones apuntadas en este equipo: las tuyas, las de la bóveda
/// de la empresa y la última copia del árbol común.
pub(crate) fn all_saved() -> Vec<Conn> {
    let dir = store::app_dir();
    let mut v = load_conns();
    v.extend(store::read_json::<Vec<Conn>>(VAULT_TREE).unwrap_or_default());
    v.extend(std::fs::read_to_string(dir.join(TEAM_COPY)).ok().and_then(|t| parse_team(&t).ok()).unwrap_or_default());
    v
}

const TEAM_COPY: &str = "arbol-comun-copia.json";

/// Lee el archivo del árbol común: el que exporta Drakode («Exportar
/// conexiones», `{ conexiones: [...] }`) o una lista de conexiones tal cual.
/// Nunca trae contraseñas (las exportaciones no las tienen) y las conexiones
/// rápidas se saltan.
pub fn parse_team(text: &str) -> CmdResult<Vec<Conn>> {
    let v: serde_json::Value =
        serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| E::msg(format!("El archivo del árbol común no es válido: {e}")))?;
    let list = match &v {
        serde_json::Value::Array(a) => a.clone(),
        serde_json::Value::Object(o) => match o.get("conexiones") {
            Some(serde_json::Value::Array(a)) => a.clone(),
            _ => return Err(E::msg("El archivo no tiene «conexiones»")),
        },
        _ => return Err(E::msg("El archivo del árbol común no es una lista de conexiones")),
    };
    let mut out: Vec<Conn> = Vec::new();
    for mut raw in list {
        // Archivos hechos a mano: los campos obligatorios que falten, vacíos.
        if let Some(o) = raw.as_object_mut() {
            for k in ["name", "host", "user"] {
                o.entry(k).or_insert_with(|| serde_json::Value::String(String::new()));
            }
        }
        let Ok(mut c) = serde_json::from_value::<Conn>(raw) else { continue };
        if c.temporary || (c.host.trim().is_empty() && c.url.trim().is_empty()) {
            continue;
        }
        let base = if c.id.trim().is_empty() {
            use sha2::{Digest, Sha256};
            hex::encode(&Sha256::digest(format!("{}|{}|{}|{}", c.group, c.name, c.host, c.port).as_bytes())[..6])
        } else {
            c.id.trim_start_matches(TEAM_PREFIX).to_string()
        };
        c.id = format!("{TEAM_PREFIX}{base}");
        // Bastión y túnel RDP apuntan a otras conexiones del mismo archivo.
        for r in [&mut c.jump, &mut c.via] {
            if !r.trim().is_empty() && !is_team_id(r) {
                *r = format!("{TEAM_PREFIX}{r}");
            }
        }
        if c.name.trim().is_empty() {
            c.name = c.host.clone();
        }
        c.shared = true;
        // Un archivo no puede decir que es de la bóveda de la empresa.
        c.vault.clear();
        // Seguridad: un archivo común no puede abrir puertos de tu PC al servidor
        // (túneles remotos) ni prestar tus claves SSH (reenvío del agente).
        c.tunnels.retain(|t| t.kind != "remote");
        c.agent_forward = false;
        if out.iter().any(|x| x.id == c.id) {
            continue;
        }
        out.push(c);
    }
    Ok(out)
}

/// Las conexiones de la bóveda de la empresa, tal como se cargaron la última
/// vez (sin contraseñas): el árbol sale aunque la bóveda esté bloqueada.
const VAULT_TREE: &str = "equipo-bitwarden.json";

fn with_vault_tree<T>(state: &Sftp, f: impl FnOnce(&[Conn]) -> T) -> T {
    let mut g = lock(&state.vault);
    f(g.get_or_insert_with(|| {
        let l = store::read_json_strict::<Vec<Conn>>(&store::app_dir().join(VAULT_TREE)).ok().flatten().unwrap_or_default();
        l.into_iter().filter(|c| c.vault == crate::bitwarden::TEAM_VAULT && is_team_id(&c.id)).map(|c| Conn { shared: true, ..c }).collect()
    }))
}

pub(crate) fn set_vault_tree(state: &Sftp, list: Vec<Conn>) -> CmdResult<()> {
    let mut g = lock(&state.vault);
    store::write_json(VAULT_TREE, &list)?;
    *g = Some(list);
    Ok(())
}

/// 2.5: borra de golpe varias conexiones personales (las que ya salen en «Equipo»).
#[tauri::command]
pub async fn conn_delete_many(ids: Vec<String>) -> CmdResult<usize> {
    let (_files, mut all) = conns_for_write()?;
    let before = all.len();
    all.retain(|c| !ids.contains(&c.id));
    save_conns(&all)?;
    Ok(before - all.len())
}

/// 1.6: carga (o quita, con ruta vacía) el árbol común del equipo.
#[tauri::command]
pub async fn team_load(state: tauri::State<'_, Sftp>, path: String) -> CmdResult<Vec<Conn>> {
    let path = path.trim().to_string();
    if path.is_empty() {
        lock(&state.team).clear();
        return Ok(Vec::new());
    }
    let p = std::path::PathBuf::from(&path);
    // 1.8: una carpeta de red que no responde (VPN, fuera de la oficina) puede
    // tardar decenas de segundos: a los 4 s se usa la última copia local.
    let read = tokio::time::timeout(std::time::Duration::from_secs(4), tokio::task::spawn_blocking(move || std::fs::read_to_string(&p))).await;
    let fresh = match read {
        Ok(Ok(Ok(text))) => parse_team(&text).map(|l| (l, text)),
        Ok(Ok(Err(e))) => Err(E::io(&path, e)),
        Ok(Err(e)) => Err(E::msg(e.to_string())),
        Err(_) => Err(E::msg("la carpeta compartida no responde (4 s)")),
    };
    let cache = crate::store::app_dir().join(TEAM_COPY);
    match fresh {
        Ok((list, text)) => {
            let _ = std::fs::write(&cache, text.as_bytes());
            *lock(&state.team) = list.clone();
            Ok(list)
        }
        Err(e) => {
            let old = std::fs::read_to_string(&cache).ok().and_then(|t| parse_team(&t).ok());
            let Some(list) = old else { return Err(e) };
            let when = std::fs::metadata(&cache)
                .and_then(|m| m.modified())
                .map(|t| chrono::DateTime::<chrono::Local>::from(t).format("%d/%m %H:%M").to_string())
                .unwrap_or_default();
            let n = list.len();
            *lock(&state.team) = list;
            Err(E::code(
                "team_cached",
                format!(
                    "Sin acceso a la carpeta compartida ({}): se usa la última copia{} ({n} conexiones).",
                    e.message,
                    if when.is_empty() { String::new() } else { format!(" del {when}") }
                ),
            ))
        }
    }
}

/// Interpreta «usuario@equipo:puerto». También vale lo que se pega de un
/// comando: «ssh -p 2222 usuario@equipo» o «ssh usuario@equipo -p 2222».
pub fn parse_quick(spec: &str) -> Option<(String, String, u16)> {
    let words: Vec<&str> = spec.split_whitespace().filter(|w| *w != "ssh").collect();
    let mut port: Option<u16> = None;
    let mut target = None;
    let mut i = 0;
    while i < words.len() {
        let w = words[i];
        if w == "-p" {
            port = words.get(i + 1).and_then(|p| p.parse().ok());
            i += 2;
            continue;
        }
        if let Some(p) = w.strip_prefix("-p").filter(|p| !p.is_empty()) {
            port = p.parse().ok();
        } else if !w.starts_with('-') && target.is_none() {
            target = Some(w);
        }
        i += 1;
    }
    let t = target?.trim_start_matches("ssh://");
    let (user, rest) = match t.rsplit_once('@') {
        Some((u, r)) => (u.to_string(), r),
        None => (String::new(), t),
    };
    // [IPv6]:puerto, equipo:puerto o solo el equipo.
    let (host, p) = if let Some(r) = rest.strip_prefix('[') {
        let (h, after) = r.split_once(']')?;
        (h.to_string(), after.strip_prefix(':').and_then(|p| p.parse().ok()))
    } else if rest.matches(':').count() == 1 {
        let (h, p) = rest.split_once(':')?;
        (h.to_string(), Some(p.parse().ok()?))
    } else {
        (rest.to_string(), None)
    };
    let host = host.trim().to_string();
    if host.is_empty() || host.contains(['/', ' ']) {
        return None;
    }
    Some((user, host, port.or(p).unwrap_or(22)))
}

/// Conexión rápida: crea una conexión SSH en memoria, sin guardarla.
#[tauri::command]
pub async fn conn_quick(state: tauri::State<'_, Sftp>, spec: String) -> CmdResult<Conn> {
    let (user, host, port) = parse_quick(&spec).ok_or_else(|| E::msg("Escribe usuario@equipo (y si hace falta :puerto)"))?;
    let mut temp = lock(&state.temp);
    if let Some(c) = temp.values().find(|c| c.protocol == default_protocol() && c.host == host && c.user == user && c.port == port) {
        return Ok(c.clone());
    }
    let name = if user.is_empty() { host.clone() } else { format!("{user}@{host}") };
    let name = if port == 22 { name } else { format!("{name}:{port}") };
    let conn = Conn {
        id: format!("rapida-{}", new_id()),
        name,
        host,
        port,
        user,
        auth: default_auth(),
        kind: default_kind(),
        protocol: default_protocol(),
        temporary: true,
        ..Default::default()
    };
    temp.insert(conn.id.clone(), conn.clone());
    Ok(conn)
}

/// Conexión temporal de cualquier tipo (la usa la prueba de conexión, 1.5.2):
/// vive solo en memoria, no se escribe en connections.json.
#[tauri::command]
pub async fn conn_temp(state: tauri::State<'_, Sftp>, mut conn: Conn) -> CmdResult<Conn> {
    if conn.id.trim().is_empty() {
        // Repetir una conexión rápida no llena el árbol de filas iguales.
        let same = |c: &&Conn| {
            c.id.starts_with("rapida-") && c.protocol == conn.protocol && c.host == conn.host && c.port == conn.port && c.user == conn.user && c.url == conn.url
        };
        if let Some(c) = lock(&state.temp).values().find(same) {
            return Ok(c.clone());
        }
        conn.id = format!("rapida-{}", new_id());
    }
    if conn.name.trim().is_empty() {
        conn.name = conn.host.clone();
    }
    conn.temporary = true;
    lock(&state.temp).insert(conn.id.clone(), conn.clone());
    Ok(conn)
}

#[tauri::command]
pub async fn conn_save(state: tauri::State<'_, Sftp>, mut conn: Conn) -> CmdResult<Conn> {
    if conn.shared || is_team_id(&conn.id) {
        return Err(E::code("team_readonly", "El árbol común del equipo es de solo lectura. Usa «Copiar a mi árbol» para tener tu propia versión."));
    }
    conn.route.clear();
    // Un espacio pegado al copiar la IP hacía fallar la conexión.
    conn.host = conn.host.trim().to_string();
    if conn.host.is_empty() {
        return Err(E::msg("Falta el servidor"));
    }
    // Guardar una conexión rápida la convierte en normal (con el mismo id, así
    // la sesión abierta sigue sirviendo).
    conn.temporary = false;
    if conn.name.trim().is_empty() {
        conn.name = conn.host.clone();
    }
    let (_files, mut all) = conns_for_write()?;
    if conn.id.is_empty() {
        conn.id = new_id();
        all.push(conn.clone());
    } else if let Some(c) = all.iter_mut().find(|c| c.id == conn.id) {
        conn.track_edits(c);
        *c = conn.clone();
    } else {
        all.push(conn.clone());
    }
    save_conns(&all)?;
    lock(&state.temp).remove(&conn.id);
    Ok(conn)
}

#[tauri::command]
pub async fn conn_delete(state: tauri::State<'_, Sftp>, id: String) -> CmdResult<()> {
    if is_team_id(&id) {
        return Err(E::code("team_readonly", "El árbol común del equipo es de solo lectura"));
    }
    if lock(&state.temp).remove(&id).is_some() {
        return Ok(());
    }
    let (_files, mut all) = conns_for_write()?;
    all.retain(|c| c.id != id);
    save_conns(&all)
}

#[tauri::command]
pub async fn sftp_test(state: tauri::State<'_, Sftp>, conn: Conn, secret: Option<Secret>, accept: Option<String>) -> CmdResult<String> {
    let mut secret = secret.filter(|s| !s.is_empty());
    if secret.is_none() {
        secret = secrets::lookup_async(&conn).await;
    }
    let mut conn = conn;
    let routes = crate::routes::load();
    routes.apply(&mut conn, &|id| find_conn(&state, id).is_some());
    let jump = jump_for(&state, &conn).await?;
    let live = open_with(&conn, secret, accept, false, OpenOpts { keepalive: 30, jump, ..Default::default() }).await?;
    let home = match live.sftp() {
        Ok(s) => {
            let h = s.canonicalize(".").await.unwrap_or_else(|_| "/".into());
            let _ = s.close().await;
            h
        }
        Err(_) => "(sin SFTP: solo terminal)".into(),
    };
    let _ = live.handle.disconnect(russh::Disconnect::ByApplication, "", "es").await;
    Ok(home)
}

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct Connected {
    pub id: String,
    pub home: String,
    /// Estado de los túneles (uno por línea, p. ej. «Local 127.0.0.1:8443 → 10.1.1.5:443»).
    pub tunnels: Vec<crate::tunnels::TunnelState>,
}

/// La sesión del bastión, si la conexión salta por uno. Si no está abierta se
/// devuelve el error «need_jump» con su id para que la interfaz la abra antes.
async fn jump_for(state: &Sftp, conn: &Conn) -> CmdResult<Option<Arc<Live>>> {
    let j = conn.jump.trim();
    if j.is_empty() {
        return Ok(None);
    }
    if j == conn.id {
        return Err(E::msg("Una conexión no puede ser su propio bastión"));
    }
    match state.get(j).await {
        Ok(l) => Ok(Some(l)),
        Err(_) => Err(E::code("need_jump", j.to_string())),
    }
}

#[tauri::command]
pub async fn sftp_connect(app: tauri::AppHandle, id: String, secret: Option<Secret>, accept: Option<String>, keepalive: Option<u64>) -> CmdResult<Connected> {
    connect_id(&app, &id, secret, accept, keepalive).await
}

/// Abre la sesión de una conexión y sus túneles (o devuelve la que ya había).
pub async fn connect_id(app: &tauri::AppHandle, id: &str, secret: Option<Secret>, accept: Option<String>, keepalive: Option<u64>) -> CmdResult<Connected> {
    use tauri::Manager;
    let state = app.state::<Sftp>();
    let id = id.to_string();
    // Sin decirlo (la reabre un túnel), el último que se pidió.
    if let Some(k) = keepalive {
        state.keepalive.store(k + 1, std::sync::atomic::Ordering::Relaxed);
    }
    let keepalive = keepalive.unwrap_or_else(|| match state.keepalive.load(std::sync::atomic::Ordering::Relaxed) {
        0 => 30,
        k => k - 1,
    });
    // Dos paneles que piden la misma conexión a la vez: el segundo espera y usa la del primero.
    let gate = lock(&state.connecting).entry(id.clone()).or_default().clone();
    let _turn = gate.lock().await;
    if let Ok(l) = state.get(&id).await {
        let home = start_dir(&l).await;
        let tunnels = crate::tunnels::states(app, &id);
        return Ok(Connected { id, home, tunnels });
    }
    let conn = find_conn(&state, &id).ok_or_else(|| E::msg("Conexión no encontrada"))?;
    let typed = secret.filter(|s| !s.is_empty());
    let base = id.trim_start_matches(crate::admin::PREFIX).to_string();
    let remembered = lock(&state.secrets).get(&base).cloned();
    let mut secret = typed.clone().or(remembered);
    if secret.is_none() {
        secret = secrets::lookup_async(&conn).await;
    }
    let jump = jump_for(&state, &conn).await?;
    let step = step_emitter(app, &id);
    let hop = jump.clone();
    let live = match open_with(&conn, secret, accept, false, OpenOpts { keepalive, jump, step: Some(step.clone()) }).await {
        Ok(l) => l,
        Err(mut e) => {
            if let Some(h) = hop.filter(|_| e.code == "via_dest" || e.code == "timeout") {
                let real = state.hop_error(conn.jump.trim(), &h, e.message.clone()).await;
                if real.code == "hop_down" {
                    step("route", "fail", &real.message);
                    e = real;
                }
            }
            if e.code == "need_secret" {
                step("auth", "fail", &e.message);
            }
            if e.code == "auth_failed" || e.code == "need_secret" {
                lock(&state.secrets).remove(&base);
            }
            return Err(e);
        }
    };
    if let Some(s) = typed {
        lock(&state.secrets).insert(base.clone(), s);
    }
    let mut live = live;
    if conn.elevated {
        let known = sudo_pass(&state, &conn).await;
        let up = async {
            let pass = crate::admin::unlock(&live.handle, known).await?;
            let s = crate::admin::sftp(&live.handle, &pass).await?;
            Ok::<_, E>((pass, s))
        };
        match up.await {
            Ok((pass, s)) => (live.sudo, live.sftp_session) = (pass, Some(s)),
            Err(e) => {
                if e.code == "sudo_secret" {
                    lock(&state.sudo).remove(&base);
                }
                let _ = live.handle.disconnect(russh::Disconnect::ByApplication, "", "es").await;
                step("auth", "fail", &e.message);
                return Err(e);
            }
        }
    }
    let live = Arc::new(live);
    let home = start_dir(&live).await;
    state.live.lock().await.insert(id.clone(), live.clone());
    let tunnels = crate::tunnels::start_for(app, &live).await;
    step("ready", "ok", "");
    Ok(Connected { id, home, tunnels })
}

async fn start_dir(l: &Live) -> String {
    let Ok(s) = l.sftp() else { return "/".into() };
    if !l.conn.remote_dir.trim().is_empty() {
        if let Ok(p) = s.canonicalize(l.conn.remote_dir.trim()).await {
            return p;
        }
    }
    s.canonicalize(".").await.unwrap_or_else(|_| "/".into())
}

#[tauri::command]
pub async fn sftp_disconnect(app: tauri::AppHandle, state: tauri::State<'_, Sftp>, id: String) -> CmdResult<()> {
    lock(&state.secrets).remove(&id);
    lock(&state.sudo).remove(id.trim_start_matches(crate::admin::PREFIX));
    crate::tunnels::stop_for(&app, &id).await;
    // Fuera del `if let`: el candado se suelta antes de despedirse. Con un
    // equipo caído la despedida tarda y dejaba esperando a las demás sesiones.
    let old = state.live.lock().await.remove(&id);
    if let Some(l) = old {
        let bye = async {
            if let Ok(s) = l.sftp() {
                let _ = s.close().await;
            }
            let _ = l.handle.disconnect(russh::Disconnect::ByApplication, "", "es").await;
        };
        let _ = tokio::time::timeout(Duration::from_secs(3), bye).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_connected(state: tauri::State<'_, Sftp>) -> CmdResult<Vec<String>> {
    let map = state.live.lock().await;
    Ok(map.iter().filter(|(_, l)| !l.handle.is_closed()).map(|(k, _)| k.clone()).collect())
}

/// Los fallos corrientes, en español y con las mismas palabras que en local
/// ([`E::io`]): el servidor los manda en inglés y repetidos («código: texto»).
fn sftp_err(path: &str, e: impl std::fmt::Display) -> E {
    let e = e.to_string();
    E::msg(match e.split_once(": ") {
        Some(("Permission denied", _)) => format!("Sin permiso para «{path}»"),
        Some(("No such file", _)) => format!("No existe «{path}»"),
        Some((a, b)) if a.eq_ignore_ascii_case(b) => format!("«{path}»: {a}"),
        _ => format!("«{path}»: {e}"),
    })
}

/// Carpeta que contiene una ruta del servidor («/a/b/c» → «/a/b»).
pub fn parent(p: &str) -> String {
    let t = p.trim_end_matches('/');
    match t.rfind('/') {
        Some(0) => "/".into(),
        Some(i) => t[..i].to_string(),
        None => String::new(),
    }
}

pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

#[tauri::command]
pub async fn sftp_list(state: tauri::State<'_, Sftp>, id: String, path: String) -> CmdResult<Vec<crate::fsops::Entry>> {
    let l = state.get(&id).await?;
    list(&l, &path).await
}

pub async fn list(l: &Live, path: &str) -> CmdResult<Vec<crate::fsops::Entry>> {
    list_in(l.sftp()?, path).await
}

pub async fn list_in(sftp: &SftpSession, path: &str) -> CmdResult<Vec<crate::fsops::Entry>> {
    let rd = sftp.read_dir(path).await.map_err(|e| sftp_err(path, e))?;
    let rd: Vec<_> = rd.collect();
    // Los enlaces se siguen a la vez (de 32 en 32) para saber si son carpetas:
    // uno a uno, una carpeta con cientos tardaba muchísimo.
    let links: Vec<String> = rd.iter().filter(|e| e.metadata().is_symlink()).map(|e| join(path, &e.file_name())).collect();
    let mut targets = HashMap::new();
    for group in links.chunks(32) {
        let found = futures_util::future::join_all(group.iter().map(|p| sftp.metadata(p.clone()))).await;
        targets.extend(group.iter().cloned().zip(found).filter_map(|(p, m)| Some((p, m.ok()?))));
    }
    let mut out = Vec::new();
    for ent in rd {
        let name = ent.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let own = ent.metadata();
        let link = own.is_symlink();
        // De un enlace interesa lo que hay al otro lado (tipo y tamaño).
        let meta = targets.remove(&join(path, &name)).unwrap_or(own);
        let dir = meta.is_dir();
        out.push(crate::fsops::Entry {
            hidden: name.starts_with('.'),
            path: join(path, &name),
            name,
            dir,
            size: if dir { 0 } else { meta.size.unwrap_or(0) },
            modified: meta.mtime.unwrap_or(0) as i64,
            link,
        });
    }
    crate::fsops::sort_entries(&mut out);
    Ok(out)
}

/// Al recorrer un árbol: ¿se entra en esta carpeta? En las normales siempre;
/// en un enlace solo si no vuelve a una carpeta por la que ya se ha pasado
/// (un enlace a «..» no acababa nunca). `chain` son las carpetas reales desde
/// las que se ha saltado por un enlace; devuelve la cadena para lo de dentro.
pub async fn enter_dir(l: &Live, e: &crate::fsops::Entry, chain: &[String]) -> Option<Vec<String>> {
    enter_in(l.sftp().ok()?, e, chain).await
}

pub async fn enter_in(s: &SftpSession, e: &crate::fsops::Entry, chain: &[String]) -> Option<Vec<String>> {
    if !e.link {
        return Some(chain.to_vec());
    }
    let here: String = s.canonicalize(parent(&e.path)).await.ok()?;
    let target: String = s.canonicalize(e.path.clone()).await.ok()?;
    if chain.len() >= 16 || chain.iter().chain([&here]).any(|d| is_inside(d, &target)) {
        return None;
    }
    let mut c = chain.to_vec();
    c.push(here);
    Some(c)
}

/// ¿`path` es `dir` o está dentro?
fn is_inside(path: &str, dir: &str) -> bool {
    let d = dir.trim_end_matches('/');
    path == dir || path.strip_prefix(d).is_some_and(|r| r.starts_with('/'))
}

#[derive(Serialize)]
pub struct RemoteDoc {
    pub path: String,
    pub text: String,
    pub encoding: Encoding,
    pub eol: Eol,
    pub binary: bool,
    pub size: u64,
    pub modified: i64,
    /// 1.5.3: nadie tiene permiso de escritura (r--r--r--).
    pub readonly: bool,
}

#[tauri::command]
pub async fn sftp_read_text(state: tauri::State<'_, Sftp>, id: String, path: String, encoding: Option<encoding::Encoding>) -> CmdResult<RemoteDoc> {
    let l = state.get(&id).await?;
    let meta = l.sftp()?.metadata(path.clone()).await.map_err(|e| sftp_err(&path, e))?;
    let size = meta.size.unwrap_or(0);
    if path.to_lowercase().ends_with(".gz") {
        return Err(E::code("too_big", "Los .gz del servidor se abren en el visor de registros."));
    }
    if size > crate::fsops::BIG_FILE {
        return Err(E::code("too_big", format!("El archivo pesa {} MB. Ábrelo en el visor de registros.", size / 1024 / 1024)));
    }
    let bytes = read_all(&l, &path).await?;
    let d = match encoding {
        Some(e) => encoding::decode_as(&bytes, e),
        None => encoding::decode(&bytes),
    };
    let eol = remote_eol(&path, &d.text, d.eol);
    let readonly = meta.permissions.is_some_and(|p| p & 0o222 == 0);
    Ok(RemoteDoc { path, text: d.text, encoding: d.encoding, eol, binary: d.binary, size, modified: meta.mtime.unwrap_or(0) as i64, readonly })
}

/// Un archivo del servidor sin saltos de línea (p. ej. recién creado) se
/// escribe con LF: con CRLF un .sh se rompe en Linux. Los scripts de Windows
/// (.ps1, .bat, .cmd) siguen con CRLF.
pub fn remote_eol(path: &str, text: &str, detected: Eol) -> Eol {
    if text.contains('\n') {
        return detected;
    }
    let p = path.to_lowercase();
    if [".ps1", ".psm1", ".psd1", ".bat", ".cmd"].iter().any(|e| p.ends_with(e)) {
        Eol::Crlf
    } else {
        Eol::Lf
    }
}

pub async fn read_all(l: &Live, path: &str) -> CmdResult<Vec<u8>> {
    let mut f = l.sftp()?.open(path).await.map_err(|e| sftp_err(path, e))?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).await.map_err(|e| sftp_err(path, e))?;
    Ok(buf)
}

/// Lee desde `offset` hasta el final (para seguir un registro en vivo).
pub async fn read_from(l: &Live, path: &str, offset: u64, max: u64) -> CmdResult<Vec<u8>> {
    let mut f = l.sftp()?.open(path).await.map_err(|e| sftp_err(path, e))?;
    f.seek(std::io::SeekFrom::Start(offset)).await.map_err(|e| sftp_err(path, e))?;
    let mut buf = Vec::new();
    (&mut f).take(max).read_to_end(&mut buf).await.map_err(|e| sftp_err(path, e))?;
    Ok(buf)
}

/// 1.9: primeros bytes de un archivo (de aquí si `id` está vacío, o del
/// servidor) en base64, para la vista previa del SFTP. Máximo 8 MB.
#[tauri::command]
pub async fn file_peek(state: tauri::State<'_, Sftp>, id: String, path: String, max: u64) -> CmdResult<String> {
    use base64::Engine;
    let max = max.min(8 * 1024 * 1024);
    let bytes = if id.is_empty() {
        let f = std::fs::File::open(&path).map_err(|e| E::io(&path, e))?;
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut std::io::Read::take(f, max), &mut buf).map_err(|e| E::io(&path, e))?;
        buf
    } else {
        let l = state.get(&id).await?;
        read_from(&l, &path, 0, max).await?
    };
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

pub async fn remote_size(l: &Live, path: &str) -> CmdResult<u64> {
    let m = l.sftp()?.metadata(path).await.map_err(|e| sftp_err(path, e))?;
    Ok(m.size.unwrap_or(0))
}

/// Tras leer `got` bytes de un archivo que decía tener `size`: si faltan y el
/// servidor sigue diciendo que hay más, la lectura se cortó. (Un registro que
/// ha rotado mientras se bajaba es más corto de verdad y vale.)
pub async fn check_whole(s: &SftpSession, path: &str, got: u64, size: u64) -> CmdResult<()> {
    if got >= size {
        return Ok(());
    }
    let now = s.metadata(path).await.map_err(|e| sftp_err(path, e))?.size.unwrap_or(0);
    if now > got {
        return Err(E::msg(format!("«{path}» llegó incompleto: {got} bytes de {now}")));
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_write_text(state: tauri::State<'_, Sftp>, id: String, path: String, text: String, encoding: Encoding, eol: Eol) -> CmdResult<i64> {
    let l = state.get(&id).await?;
    let bytes = encoding::encode(&text, encoding, eol);
    crate::safesave::save(l.sftp()?, &id, &path, &bytes).await?;
    let m = l.sftp()?.metadata(path.clone()).await.map_err(|e| sftp_err(&path, e))?;
    Ok(m.mtime.unwrap_or(0) as i64)
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Overwritten {
    #[ts(type = "number")]
    pub modified: i64,
    /// Dónde está la copia de la versión anterior, en este equipo.
    pub backup: String,
}

/// 2.3.1: escribe encima del archivo cuando no hay reemplazo seguro y la
/// persona lo ha elegido. Antes guarda aquí una copia de lo que había.
#[tauri::command]
pub async fn sftp_overwrite_text(
    state: tauri::State<'_, Sftp>,
    id: String,
    path: String,
    text: String,
    encoding: Encoding,
    eol: Eol,
) -> CmdResult<Overwritten> {
    let l = state.get(&id).await?;
    let dir = store::backups_dir().join("servidor").join(crate::term::safe(&l.conn.name));
    let backup = crate::safesave::overwrite(l.sftp()?, &path, &encoding::encode(&text, encoding, eol), &dir).await?;
    let modified = l.sftp()?.metadata(path).await.ok().and_then(|m| m.mtime).unwrap_or(0) as i64;
    Ok(Overwritten { modified, backup: backup.to_string_lossy().to_string() })
}

/// 2.3.1: tras un guardado sin confirmar, ¿lo que hay en el servidor es este
/// texto? Devuelve su fecha, o None si es otra versión.
#[tauri::command]
pub async fn sftp_check_saved(state: tauri::State<'_, Sftp>, id: String, path: String, text: String, encoding: Encoding, eol: Eol) -> CmdResult<Option<i64>> {
    let l = state.get(&id).await?;
    if !crate::safesave::holds(l.sftp()?, &id, &path, &encoding::encode(&text, encoding, eol)).await? {
        return Ok(None);
    }
    let m = l.sftp()?.metadata(path.clone()).await.map_err(|e| sftp_err(&path, e))?;
    Ok(Some(m.mtime.unwrap_or(0) as i64))
}

#[tauri::command]
pub async fn sftp_mkdir(state: tauri::State<'_, Sftp>, id: String, path: String) -> CmdResult<()> {
    let l = state.get(&id).await?;
    l.sftp()?.create_dir(path.clone()).await.map_err(|e| sftp_err(&path, e))
}

#[tauri::command]
pub async fn sftp_create_file(state: tauri::State<'_, Sftp>, id: String, path: String) -> CmdResult<()> {
    let l = state.get(&id).await?;
    crate::safesave::create_empty(l.sftp()?, &path).await
}

#[tauri::command]
pub async fn sftp_rename(state: tauri::State<'_, Sftp>, id: String, from: String, to: String) -> CmdResult<()> {
    let l = state.get(&id).await?;
    l.sftp()?.rename(from.clone(), to).await.map_err(|e| sftp_err(&from, e))
}

#[tauri::command]
pub async fn sftp_remove(state: tauri::State<'_, Sftp>, id: String, path: String, dir: bool) -> CmdResult<()> {
    let l = state.get(&id).await?;
    // De un enlace a carpeta se borra el enlace, nunca lo que hay al otro lado.
    let link = dir && l.sftp()?.symlink_metadata(path.clone()).await.map_err(|e| sftp_err(&path, e))?.is_symlink();
    if dir && !link {
        remove_tree(&l, &path).await
    } else {
        l.sftp()?.remove_file(path.clone()).await.map_err(|e| sftp_err(&path, e))
    }
}

async fn remove_tree(l: &Live, path: &str) -> CmdResult<()> {
    // Recorrido iterativo: primero se vacían las carpetas, luego se borran de dentro afuera.
    let mut dirs = vec![path.to_string()];
    let mut order = Vec::new();
    while let Some(d) = dirs.pop() {
        for e in list(l, &d).await? {
            if e.dir && !e.link {
                dirs.push(e.path.clone());
            } else {
                l.sftp()?.remove_file(e.path.clone()).await.map_err(|er| sftp_err(&e.path, er))?;
            }
        }
        order.push(d);
    }
    for d in order.into_iter().rev() {
        l.sftp()?.remove_dir(d.clone()).await.map_err(|e| sftp_err(&d, e))?;
    }
    Ok(())
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ExecOut {
    pub code: Option<u32>,
    pub output: String,
    /// true si el comando no terminó en `EXEC_TIMEOUT` y se cortó.
    pub timed_out: bool,
}

const EXEC_TIMEOUT: Duration = Duration::from_secs(30);

/// Ejecuta un comando corto en el servidor (p. ej. instalar la clave pública).
#[tauri::command]
pub async fn ssh_exec(state: tauri::State<'_, Sftp>, id: String, command: String) -> CmdResult<ExecOut> {
    let l = state.get(&id).await?;
    exec(&l, &command, EXEC_TIMEOUT).await
}

/// Ejecuta un comando sin terminal y recoge la salida (con límite de tiempo).
pub async fn exec(l: &Live, command: &str, limit: Duration) -> CmdResult<ExecOut> {
    if l.conn.elevated {
        return crate::admin::exec(&l.handle, &l.sudo, command, limit).await;
    }
    let mut ch = l.handle.channel_open_session().await.map_err(|e| E::msg(format!("No se pudo abrir un canal: {e}")))?;
    ch.exec(true, command.as_bytes()).await.map_err(|e| E::msg(format!("El servidor no aceptó el comando: {e}")))?;
    collect(&mut ch, limit).await
}

/// Recoge la salida de un comando hasta que acaba (o hasta `limit`).
pub(crate) async fn collect(ch: &mut russh::Channel<client::Msg>, limit: Duration) -> CmdResult<ExecOut> {
    let mut out = Vec::new();
    let mut code = None;
    let fut = async {
        while let Some(m) = ch.wait().await {
            match m {
                russh::ChannelMsg::Data { data } | russh::ChannelMsg::ExtendedData { data, .. } => out.extend_from_slice(&data),
                russh::ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                russh::ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    let timed_out = tokio::time::timeout(limit, fut).await.is_err();
    if timed_out {
        // Que el comando no siga corriendo en el servidor.
        let _ = ch.close().await;
    }
    Ok(ExecOut { code, output: String::from_utf8_lossy(&out).into_owned(), timed_out })
}

#[derive(Serialize)]
pub struct RStat {
    pub exists: bool,
    pub dir: bool,
    pub size: u64,
    pub modified: i64,
}

#[tauri::command]
pub async fn sftp_stat(state: tauri::State<'_, Sftp>, id: String, path: String) -> CmdResult<RStat> {
    let l = state.get(&id).await?;
    Ok(match l.sftp()?.metadata(path.clone()).await {
        // Un corte o la falta de permiso no son «no existe».
        Err(e) if !crate::safesave::is_missing(&e) => return Err(sftp_err(&path, e)),
        Ok(m) => RStat { exists: true, dir: m.is_dir(), size: m.size.unwrap_or(0), modified: m.mtime.unwrap_or(0) as i64 },
        Err(_) => RStat { exists: false, dir: false, size: 0, modified: 0 },
    })
}

#[tauri::command]
pub async fn sftp_realpath(state: tauri::State<'_, Sftp>, id: String, path: String) -> CmdResult<String> {
    let l = state.get(&id).await?;
    l.sftp()?.canonicalize(path.clone()).await.map_err(|e| sftp_err(&path, e))
}

#[cfg(test)]
mod legacy_tests {
    use super::*;

    #[test]
    fn ids_do_not_repeat() {
        let v: std::collections::HashSet<String> = (0..2000).map(|_| new_id()).collect();
        assert_eq!(v.len(), 2000);
    }

    #[test]
    fn inside() {
        assert!(is_inside("/a/b", "/a"));
        assert!(is_inside("/a", "/a"));
        assert!(is_inside("/a", "/"));
        assert!(!is_inside("/ab", "/a"));
        assert!(!is_inside("/a", "/a/b"));
    }

    #[test]
    fn damaged_connections_use_the_copy_or_fail() {
        let t = tempfile::tempdir().unwrap();
        assert!(read_conns(t.path()).unwrap().is_empty());
        std::fs::write(t.path().join(CONNS), "[{\"name\":\"a\"").unwrap();
        assert!(read_conns(t.path()).is_err(), "dañado no es lo mismo que vacío");
        std::fs::write(t.path().join(CONNS_BAK), r#"[{"name":"a","host":"h","user":"u"}]"#).unwrap();
        assert_eq!(read_conns(t.path()).unwrap().len(), 1);
    }

    #[test]
    fn empty_remote_files_use_lf() {
        assert_eq!(remote_eol("/home/u/nuevo.sh", "", Eol::Crlf), Eol::Lf);
        assert_eq!(remote_eol("/home/u/a.txt", "una línea", Eol::Crlf), Eol::Lf);
        assert_eq!(remote_eol("/c/script.PS1", "", Eol::Lf), Eol::Crlf);
        assert_eq!(remote_eol("/x", "a\r\nb", Eol::Crlf), Eol::Crlf);
    }

    #[test]
    fn quick_connect_spec() {
        let q = |s: &str| parse_quick(s);
        assert_eq!(q("root@10.0.0.1"), Some(("root".into(), "10.0.0.1".into(), 22)));
        assert_eq!(q(" admin@mx1.cliente.local:2222 "), Some(("admin".into(), "mx1.cliente.local".into(), 2222)));
        assert_eq!(q("10.0.0.9"), Some(("".into(), "10.0.0.9".into(), 22)));
        assert_eq!(q("ssh -p 2200 u@h"), Some(("u".into(), "h".into(), 2200)));
        assert_eq!(q("ssh u@h -p2201"), Some(("u".into(), "h".into(), 2201)));
        assert_eq!(q("u@[fe80::1]:23"), Some(("u".into(), "fe80::1".into(), 23)));
        assert_eq!(q("u@fe80::1"), Some(("u".into(), "fe80::1".into(), 22)));
        assert_eq!(q("dom\\user@h"), Some(("dom\\user".into(), "h".into(), 22)));
        assert_eq!(q(""), None);
        assert_eq!(q("u@"), None);
        assert_eq!(q("u@h:abc"), None);
    }

    #[test]
    fn legacy_only_when_asked() {
        let names = |c: &client::Config| -> Vec<String> {
            let p = &c.preferred;
            p.kex
                .iter()
                .map(|k| k.as_ref().to_string())
                .chain(p.cipher.iter().map(|k| k.as_ref().to_string()))
                .chain(p.mac.iter().map(|k| k.as_ref().to_string()))
                .collect()
        };
        let safe = names(&ssh_config(30, false));
        assert!(!safe.iter().any(|n| n.contains("sha1") || n.contains("cbc")), "{safe:?}");
        let old = names(&ssh_config(30, true));
        assert!(old.iter().any(|n| n == "diffie-hellman-group14-sha1"));
        assert!(old.iter().any(|n| n == "aes128-cbc"));
        assert!(old.iter().any(|n| n == "hmac-sha1"));
        // Lo seguro sigue primero.
        assert_eq!(safe[0], old[0]);
    }

    #[test]
    fn default_for_saved_connections() {
        // Guardadas con la 1.2 (sin el campo): solo las MX-ONE siguen con lo antiguo.
        let mx: Conn = serde_json::from_str(r#"{"name":"a","host":"h","user":"u","kind":"mxone"}"#).unwrap();
        let gen: Conn = serde_json::from_str(r#"{"name":"a","host":"h","user":"u"}"#).unwrap();
        assert!(mx.legacy());
        assert!(!gen.legacy());
        // Lo marcado a mano manda.
        let off: Conn = serde_json::from_str(r#"{"name":"a","host":"h","user":"u","kind":"mxone","legacyAlgorithms":false}"#).unwrap();
        assert!(!off.legacy());
        let on: Conn = serde_json::from_str(r#"{"name":"a","host":"h","user":"u","legacyAlgorithms":true}"#).unwrap();
        assert!(on.legacy());
    }
}

/// Prueba contra un servidor SSH real. Se ejecuta con:
/// DRAKODE_TEST_HOST=127.0.0.1 DRAKODE_TEST_PORT=2222 DRAKODE_TEST_USER=u DRAKODE_TEST_PASS=p
/// DRAKODE_TEST_KEY=/ruta/clave DRAKODE_TEST_KEYPASS=frase cargo test -- --ignored sftp_real
#[cfg(test)]
pub mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn team_file_is_read_only_and_prefixed() {
        let doc = r#"{"app":"Drakode","tipo":"conexiones","conexiones":[
            {"id":"a1","name":"MX-ONE","host":"10.1.1.1","port":22,"user":"mxone_admin","group":"CLIENTE/SEDE","secretSource":"bitwarden","secretRef":"xyz"},
            {"id":"a2","name":"Windows","host":"10.1.1.2","port":3389,"protocol":"rdp","via":"a1","agentForward":true,
             "tunnels":[{"kind":"remote","bindPort":8080,"host":"127.0.0.1","port":445,"label":""},{"kind":"local","bindPort":8443,"host":"10.1.1.5","port":443,"label":"web"}]},
            {"id":"t1","name":"rápida","host":"1.2.3.4","temporary":true},
            {"name":"","host":"10.9.9.9"},
            {"name":"sin equipo","host":""},
            {"id":"a1","name":"repetida","host":"10.1.1.1"}
        ]}"#;
        let v = parse_team(doc).unwrap();
        assert_eq!(v.len(), 3);
        assert!(v.iter().all(|c| c.shared && c.id.starts_with(TEAM_PREFIX)));
        assert_eq!(v[0].id, "equipo-a1");
        assert_eq!(v[0].secret_ref, "xyz");
        assert_eq!(v[1].via, "equipo-a1");
        assert!(!v[1].agent_forward);
        assert_eq!(v[1].tunnels.len(), 1);
        assert_eq!(v[1].tunnels[0].kind, "local");
        assert_eq!(v[2].name, "10.9.9.9");
        // Una lista tal cual también vale; basura no.
        assert_eq!(parse_team(r#"[{"id":"x","name":"a","host":"h"}]"#).unwrap()[0].id, "equipo-x");
        assert!(parse_team("hola").is_err());
        assert!(parse_team("{}").is_err());
    }

    /// Escribe directamente, para preparar las pruebas.
    async fn write_all(l: &Live, path: &str, bytes: &[u8]) -> CmdResult<()> {
        use russh_sftp::protocol::OpenFlags;
        let mut f = l.sftp()?.open_with_flags(path, OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE).await.map_err(|e| sftp_err(path, e))?;
        f.write_all(bytes).await.map_err(|e| sftp_err(path, e))?;
        f.flush().await.map_err(|e| sftp_err(path, e))?;
        f.shutdown().await.map_err(|e| sftp_err(path, e))?;
        Ok(())
    }

    fn env(k: &str) -> String {
        std::env::var(k).unwrap_or_default()
    }

    async fn connect_with(conn: &Conn, secret: &str) -> Live {
        // Primera vez: la huella es desconocida y se acepta.
        match open(conn, Some(Secret::new(secret.to_string())), None, true).await {
            Ok(l) => l,
            Err(e) if e.code == "hostkey_unknown" => {
                open(conn, Some(Secret::new(secret.to_string())), Some(e.message.clone()), true).await.expect("conectar aceptando huella")
            }
            Err(e) => panic!("{e}"),
        }
    }

    pub fn test_conn() -> Conn {
        Conn {
            id: "prueba".into(),
            name: "prueba".into(),
            host: env("DRAKODE_TEST_HOST"),
            port: env("DRAKODE_TEST_PORT").parse().unwrap_or(22),
            user: env("DRAKODE_TEST_USER"),
            auth: "password".into(),
            ..Default::default()
        }
    }

    /// Transferencias con pausa y reanudar, sincronización y copia de
    /// configuración contra el mismo servidor de prueba.
    /// Enlaces simbólicos, copias a medias y servidores sin «password» (revisión de la 2.3).
    #[tokio::test]
    #[ignore = "necesita un servidor SSH real (ver el comentario del módulo)"]
    async fn review_real() {
        use crate::transfers::{run_transfer, Hooks, JobReq};
        let l = connect_with(&test_conn(), &env("DRAKODE_TEST_PASS")).await;
        let s = l.sftp().unwrap();
        let home = s.canonicalize(".").await.unwrap();
        let root = join(&home, "drakode-enlaces");
        let _ = remove_tree(&l, &root).await;
        let (keep, tree) = (join(&root, "importante"), join(&root, "borrar"));
        for d in [&root, &keep, &tree] {
            s.create_dir(d.clone()).await.unwrap();
        }
        write_all(&l, &join(&keep, "datos.txt"), b"no me borres").await.unwrap();
        write_all(&l, &join(&tree, "a.txt"), b"a").await.unwrap();
        // El orden de los argumentos de «symlink» cambia según el servidor: con ln no hay duda.
        let ln = format!("ln -s '{keep}' '{tree}/enlace' && ln -s .. '{tree}/bucle' && ln -s /no/existe '{tree}/roto'");
        assert_eq!(exec(&l, &ln, EXEC_TIMEOUT).await.unwrap().code, Some(0));
        let e = list(&l, &tree).await.unwrap();
        let get = |n: &str| e.iter().find(|x| x.name == n).unwrap();
        assert!(get("enlace").dir && get("enlace").link && !get("a.txt").link && !get("roto").dir);

        // Bajar una carpeta con un enlace a «..» termina.
        let dst = tempfile::tempdir().unwrap();
        let mut p: crate::transfers::Progress = crate::transfers::Progress::for_test();
        let hooks = Hooks { emit: &|_| {}, ctl: &|| None };
        s.remove_file(join(&tree, "roto")).await.unwrap();
        let down = JobReq { direction: "down".into(), local: dst.path().to_string_lossy().to_string(), remote: tree.clone(), ..Default::default() };
        tokio::time::timeout(Duration::from_secs(20), run_transfer(&l, &down, &mut p, &hooks)).await.expect("no acaba nunca").unwrap();
        assert_eq!(std::fs::read(dst.path().join("borrar/enlace/datos.txt")).unwrap(), b"no me borres");
        assert!(!dst.path().join("borrar/bucle").exists());

        // Borrar la carpeta no toca lo que hay al otro lado del enlace.
        remove_tree(&l, &tree).await.unwrap();
        assert_eq!(read_all(&l, &join(&keep, "datos.txt")).await.unwrap(), b"no me borres");

        // Reanudar no da por buena una versión vieja del mismo tamaño ni le pega el final.
        let src = tempfile::tempdir().unwrap();
        let f = src.path().join("conf.txt");
        std::fs::write(&f, "version nueva!").unwrap();
        for old in ["version vieja!", "vieja"] {
            write_all(&l, &join(&root, "conf.txt"), old.as_bytes()).await.unwrap();
            let up = JobReq { direction: "up".into(), local: f.to_string_lossy().to_string(), remote: root.clone(), resume: true, ..Default::default() };
            run_transfer(&l, &up, &mut p, &hooks).await.unwrap();
            assert_eq!(read_all(&l, &join(&root, "conf.txt")).await.unwrap(), b"version nueva!");
        }

        // Carpeta sin permiso de escritura: no se toca hasta que se elige escribir encima, con copia.
        assert_eq!(exec(&l, &format!("chmod 555 '{root}'"), EXEC_TIMEOUT).await.unwrap().code, Some(0));
        let conf = join(&root, "conf.txt");
        assert_eq!(crate::safesave::save(s, "prueba", &conf, b"otra").await.unwrap_err().code, "unsafe_replace");
        assert_eq!(read_all(&l, &conf).await.unwrap(), b"version nueva!");
        let copy = crate::safesave::overwrite(s, &conf, b"otra", src.path()).await.unwrap();
        assert_eq!(std::fs::read(copy).unwrap(), b"version nueva!");
        // Subir ahí tampoco lo toca; si se pide, escribe encima.
        std::fs::write(&f, "subida").unwrap();
        let mut up = JobReq { direction: "up".into(), local: f.to_string_lossy().to_string(), remote: root.clone(), ..Default::default() };
        assert_eq!(run_transfer(&l, &up, &mut p, &hooks).await.unwrap_err().code, "unsafe_replace");
        assert_eq!(read_all(&l, &conf).await.unwrap(), b"otra");
        up.overwrite = true;
        run_transfer(&l, &up, &mut p, &hooks).await.unwrap();
        assert_eq!(read_all(&l, &conf).await.unwrap(), b"subida");
        exec(&l, &format!("chmod 755 '{root}'"), EXEC_TIMEOUT).await.unwrap();
        // A través de un enlace: cambia el archivo y el enlace sigue ahí. Y uno nuevo.
        exec(&l, &format!("ln -s conf.txt '{root}/enlace.txt'"), EXEC_TIMEOUT).await.unwrap();
        crate::safesave::save(s, "prueba", &join(&root, "enlace.txt"), b"por el enlace").await.unwrap();
        assert_eq!(read_all(&l, &conf).await.unwrap(), b"por el enlace");
        assert!(s.symlink_metadata(join(&root, "enlace.txt")).await.unwrap().is_symlink());
        crate::safesave::save(s, "prueba", &join(&root, "nuevo.txt"), b"n").await.unwrap();
        assert!(crate::safesave::create_empty(s, &join(&root, "nuevo.txt")).await.is_err());
        assert_eq!(read_all(&l, &join(&root, "nuevo.txt")).await.unwrap(), b"n");
        assert!(list(&l, &root).await.unwrap().iter().all(|e| !e.name.contains("drakode-tmp")));
        remove_tree(&l, &root).await.unwrap();

        // Solo teclado interactivo: entra con la misma contraseña.
        let ki = Conn { port: env("DRAKODE_TEST_PORT_KI").parse().unwrap(), ..test_conn() };
        let l = connect_with(&ki, &env("DRAKODE_TEST_PASS")).await;
        assert!(l.sftp().is_ok());
        let bad = open(&ki, Some(Secret::new("mala".into())), None, false).await;
        assert_eq!(bad.err().map(|e| e.code), Some("auth_failed".to_string()));
    }

    /// Un equipo que devuelve lo que recibe. Devuelve su puerto.
    async fn echo() -> u16 {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                tokio::spawn(async move {
                    let (mut r, mut w) = s.split();
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                });
            }
        });
        port
    }

    #[cfg(target_os = "linux")]
    async fn says_back(addr: &str) -> std::io::Result<()> {
        let mut s = tokio::net::TcpStream::connect(addr).await?;
        s.write_all(b"hola").await?;
        let mut b = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(25), s.read_exact(&mut b)).await.map_err(|_| std::io::ErrorKind::TimedOut)??;
        assert_eq!(&b, b"hola");
        Ok(())
    }

    /// 2.4: un salto que deja pasar conexiones y nada más.
    #[tokio::test]
    #[ignore = "necesita un salto SSH (DRAKODE_TEST_HOP_*)"]
    async fn hop_real() {
        let conn = Conn {
            id: "mv".into(),
            name: "Salto".into(),
            host: "127.0.0.1".into(),
            port: env("DRAKODE_TEST_HOP_PORT").parse().unwrap(),
            user: "drakode".into(),
            auth: "password".into(),
            ..Default::default()
        };
        let pw = || Some(Secret::new(env("DRAKODE_TEST_HOP_PASS")));
        let fp = match open(&conn, pw(), None, false).await {
            Err(e) if e.code == "hostkey_unknown" => Some(e.message),
            Err(e) => panic!("{e}"),
            Ok(_) => None,
        };
        let mv = open(&conn, pw(), fp.clone(), false).await.unwrap();
        // Solo deja pasar: ni archivos ni órdenes.
        assert!(mv.sftp().is_err());
        let out = exec(&mv, "whoami", Duration::from_secs(10)).await.map(|o| o.output).unwrap_or_default();
        assert!(out.trim().is_empty(), "el salto ha ejecutado una orden: {out}");
        // Llega a otro equipo.
        let port = echo().await;
        let mut ch = crate::tunnels::open_direct(&mv, "127.0.0.1", port, 0).await.unwrap().into_stream();
        ch.write_all(b"hola").await.unwrap();
        let mut b = [0u8; 4];
        ch.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"hola");
        // Y si no llega, dice quién no llega y adónde.
        assert!(crate::tunnels::reaches(&mv, "127.0.0.1", port).await.is_ok());
        let e = crate::tunnels::reaches(&mv, "127.0.0.1", 1).await.unwrap_err();
        assert!(e.contains("Salto no llega a 127.0.0.1:1"), "{e}");
        // Un equipo SSH al que se llega pasando por él.
        let sshd = env("DRAKODE_TEST_PORT");
        if !sshd.is_empty() {
            let inner = test_conn();
            connect_with(&inner, &env("DRAKODE_TEST_PASS")).await;
            let opts = OpenOpts { keepalive: 30, jump: Some(Arc::new(mv)), step: None };
            let l = open_with(&inner, Some(Secret::new(env("DRAKODE_TEST_PASS"))), None, true, opts).await.unwrap();
            assert!(!list(&l, "/").await.unwrap().is_empty());
        }
        let bad = open(&conn, Some(Secret::new("mala".into())), fp, false).await;
        assert_eq!(bad.err().map(|e| e.code), Some("auth_failed".to_string()));
    }

    /// 2.4: los túneles de punta a punta, con la sesión cayéndose por el camino.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "necesita un servidor SSH real y una pantalla (xvfb-run)"]
    async fn tunnels_real() {
        use crate::tunnels::{self, Tunnel};
        use tauri::Manager;
        let ctx: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let app = tauri::Builder::default().any_thread().manage(Sftp::default()).manage(tunnels::Tunnels::default()).build(ctx).unwrap();
        let h = app.handle().clone();
        let state = h.state::<Sftp>();
        connect_with(&test_conn(), &env("DRAKODE_TEST_PASS")).await;

        let good = echo().await;
        let busy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let busy_port = busy.local_addr().unwrap().port();
        let tun = |kind: &str, bind_port: u16, port: u16| Tunnel { kind: kind.into(), bind_port, host: "127.0.0.1".into(), port, label: String::new() };
        let mine = tunnels::tunnel_free_port(h.clone()).await.unwrap();
        let mut c = test_conn();
        c.tunnels = vec![tun("local", mine, good), tun("local", 0, 1), tun("local", busy_port, good)];
        lock(&state.temp).insert(c.id.clone(), c.clone());
        let pw = || Some(Secret::new(env("DRAKODE_TEST_PASS")));
        connect_id(&h, &c.id, pw(), None, Some(30)).await.unwrap();
        tokio::time::sleep(Duration::from_secs(2)).await;
        let st = tunnels::states(&h, &c.id);
        assert_eq!((st[0].health.as_str(), st[0].port), ("ok", mine), "{:?}", st[0].error);
        assert_eq!(st[1].health, "dest", "un destino que no contesta no puede salir como abierto");
        assert!(st[1].error.contains("no llega a 127.0.0.1:1"), "{}", st[1].error);
        assert!(st[2].moved && st[2].port != busy_port && st[2].health == "ok");
        let here = format!("127.0.0.1:{mine}");
        says_back(&here).await.unwrap();
        says_back(&format!("127.0.0.1:{}", st[2].port)).await.unwrap();
        if tokio::net::TcpListener::bind("[::1]:0").await.is_ok() {
            says_back(&format!("[::1]:{mine}")).await.unwrap();
        }

        // Uno remoto: el servidor escucha y llega aquí.
        let back = tunnels::tunnel_free_port(h.clone()).await.unwrap();
        let r = tunnels::tunnel_start(h.clone(), c.id.clone(), tun("remote", back, good)).await.unwrap();
        assert!(r.ok && r.health == "ok", "{}", r.error);
        says_back(&format!("127.0.0.1:{back}")).await.unwrap();

        // Se corta la sesión: la siguiente conexión la reabre sola.
        let cut = || async { state.get(&c.id).await.unwrap().handle.disconnect(russh::Disconnect::ByApplication, "", "es").await.unwrap() };
        let gone = || async {
            for _ in 0..50 {
                if state.get(&c.id).await.is_err() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("la sesión no se ha cortado");
        };
        cut().await;
        gone().await;
        says_back(&here).await.unwrap();

        // Uno apagado a mano no vuelve al reconectar.
        tunnels::tunnel_stop(h.clone(), c.id.clone(), st[2].key.clone()).await.unwrap();
        cut().await;
        gone().await;
        // Sin que nadie lo use, el vigilante también la recupera (y el remoto con ella).
        let t0 = std::time::Instant::now();
        while state.get(&c.id).await.is_err() {
            assert!(t0.elapsed() < Duration::from_secs(20), "no ha reconectado");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        says_back(&here).await.unwrap();
        says_back(&format!("127.0.0.1:{back}")).await.unwrap();
        assert!(tunnels::states(&h, &c.id).iter().all(|s| s.key != st[2].key));

        // Pasando por otro equipo: si se caen los dos, se reabren en orden.
        let mut far = test_conn();
        far.id = "lejos".into();
        far.jump = c.id.clone();
        far.tunnels = vec![tun("local", 0, good)];
        lock(&state.temp).insert(far.id.clone(), far.clone());
        connect_id(&h, &far.id, pw(), None, None).await.unwrap();
        let p = tunnels::states(&h, &far.id)[0].port;
        says_back(&format!("127.0.0.1:{p}")).await.unwrap();
        cut().await;
        gone().await;
        says_back(&format!("127.0.0.1:{p}")).await.unwrap();

        // Al desconectar a mano, todo cerrado.
        for id in [&far.id, &c.id] {
            sftp_disconnect(h.clone(), h.state::<Sftp>(), id.clone()).await.unwrap();
        }
        assert!(says_back(&here).await.is_err() && tunnels::states(&h, &c.id).is_empty());
    }

    #[tokio::test]
    #[ignore]
    async fn transfers_real() {
        use crate::transfers::{run_transfer, Ctl, Hooks, JobReq, Progress};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let l = connect_with(&test_conn(), &env("DRAKODE_TEST_PASS")).await;
        let home = l.sftp().unwrap().canonicalize(".").await.unwrap();
        let rdir = join(&home, "drakode-transfer");
        let _ = remove_tree(&l, &rdir).await;
        l.sftp().unwrap().create_dir(rdir.clone()).await.unwrap();

        let src = tempfile::tempdir().unwrap();
        let pack = src.path().join("paquete");
        std::fs::create_dir_all(pack.join("sub")).unwrap();
        std::fs::write(pack.join("a.txt"), "hola").unwrap();
        let big: Vec<u8> = (0..1_500_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(pack.join("sub/big.bin"), &big).unwrap();

        // Se pausa a mitad del archivo grande; al reanudar sigue donde se quedó.
        let calls = AtomicUsize::new(0);
        let pause_at = AtomicUsize::new(7); // con más de 1 MB ya copiado
        let pause_once = || if calls.fetch_add(1, Ordering::SeqCst) == pause_at.load(Ordering::SeqCst) { Some(Ctl::Pause) } else { None };
        let quiet = |_: &Progress| {};
        let mut req =
            JobReq { conn_id: "prueba".into(), direction: "up".into(), local: pack.to_string_lossy().to_string(), remote: rdir.clone(), ..Default::default() };
        let mut p = Progress {
            id: 1,
            name: String::new(),
            direction: "up".into(),
            dest: String::new(),
            state: String::new(),
            done: 0,
            total: 0,
            files_done: 0,
            files_total: 0,
            speed: 0,
            message: String::new(),
            can_overwrite: false,
        };
        let e = run_transfer(&l, &req, &mut p, &Hooks { emit: &quiet, ctl: &pause_once }).await.unwrap_err();
        assert_eq!(e.code, "paused");
        // A medias se llama de otra forma: con su nombre aún no hay nada.
        let half = join(&rdir, "paquete/sub/big.bin");
        assert!(!l.sftp().unwrap().try_exists(half.clone()).await.unwrap());
        assert!(l.sftp().unwrap().try_exists(format!("{half}.drakode-part")).await.unwrap());
        req.resume = true;
        run_transfer(&l, &req, &mut p, &Hooks { emit: &quiet, ctl: &|| None }).await.unwrap();
        assert_eq!(p.files_done, 2);
        assert_eq!(p.done, p.total);
        let rbig = join(&rdir, "paquete/sub/big.bin");
        assert_eq!(read_all(&l, &rbig).await.unwrap(), big);

        // Bajada con pausa y reanudar (deja un .drakode-part entre medias).
        let dst = tempfile::tempdir().unwrap();
        let calls = AtomicUsize::new(0);
        let pause_at = AtomicUsize::new(5); // con más de 1 MB ya copiado
        let pause_once = || if calls.fetch_add(1, Ordering::SeqCst) == pause_at.load(Ordering::SeqCst) { Some(Ctl::Pause) } else { None };
        let mut down = JobReq {
            conn_id: "prueba".into(),
            direction: "down".into(),
            local: dst.path().to_string_lossy().to_string(),
            remote: rbig.clone(),
            ..Default::default()
        };
        assert_eq!(run_transfer(&l, &down, &mut p, &Hooks { emit: &quiet, ctl: &pause_once }).await.unwrap_err().code, "paused");
        let part = crate::transfers::part_path(&dst.path().join("big.bin"));
        assert!(part.exists());
        down.resume = true;
        run_transfer(&l, &down, &mut p, &Hooks { emit: &quiet, ctl: &|| None }).await.unwrap();
        assert_eq!(std::fs::read(dst.path().join("big.bin")).unwrap(), big);
        assert!(!part.exists());

        // Sincronizar: solo lo nuevo o cambiado; luego no queda nada.
        let rpack = join(&rdir, "paquete");
        std::fs::write(pack.join("nuevo.cfg"), "x=1").unwrap();
        std::fs::write(pack.join("a.txt"), "hola, otra vez").unwrap();
        let lt = crate::sync::local_tree(&pack, &[]).unwrap();
        let rt = crate::sync::remote_tree(&l, &rpack, &[]).await.unwrap();
        let (acts, same) = crate::sync::plan(&lt, &rt, true, false);
        let mut rels: Vec<&str> = acts.iter().map(|a| a.rel.as_str()).collect();
        rels.sort();
        assert_eq!(rels, vec!["a.txt", "nuevo.cfg"]);
        assert_eq!(same, 1);
        for a in &acts {
            let r = JobReq {
                conn_id: "prueba".into(),
                direction: "up".into(),
                local: pack.join(&a.rel).to_string_lossy().to_string(),
                remote: join(&rpack, &a.rel),
                exact: true,
                resume: false,
                ..Default::default()
            };
            run_transfer(&l, &r, &mut p, &Hooks { emit: &quiet, ctl: &|| None }).await.unwrap();
        }
        let rt = crate::sync::remote_tree(&l, &rpack, &[]).await.unwrap();
        assert!(crate::sync::plan(&lt, &rt, true, false).0.is_empty());
        // Subida exacta a una carpeta que no existe: se crea.
        let deep = join(&rdir, "x/y/z.txt");
        let r = JobReq {
            conn_id: "prueba".into(),
            direction: "up".into(),
            local: pack.join("a.txt").to_string_lossy().to_string(),
            remote: deep.clone(),
            exact: true,
            resume: false,
            ..Default::default()
        };
        run_transfer(&l, &r, &mut p, &Hooks { emit: &quiet, ctl: &|| None }).await.unwrap();
        assert_eq!(read_all(&l, &deep).await.unwrap(), b"hola, otra vez");

        // Copia de configuración: archivos, carpetas, rutas que faltan y comandos.
        let out = tempfile::tempdir().unwrap();
        let breq = crate::backup::BackupReq {
            conn_id: "prueba".into(),
            base_dir: String::new(),
            client: "CLIENTE EJEMPLO".into(),
            host: "mx1".into(),
            paths: vec![join(&rpack, "a.txt"), join(&rpack, "sub"), "/no/existe".into()],
            commands: vec!["echo hola-copia".into()],
        };
        let rep = crate::backup::run(&l, &breq, out.path()).await.unwrap();
        assert_eq!(rep.files, 2, "{rep:?}");
        assert!(rep.complete, "que falte una ruta de la lista no la deja a medias");
        assert_eq!(rep.missing, vec!["/no/existe"]);
        assert_eq!(rep.commands, 1);
        let copied = crate::backup::local_for(out.path(), &join(&rpack, "sub/big.bin"));
        assert_eq!(std::fs::read(&copied).unwrap(), big);
        // Lo copiado se puede devolver al servidor tal cual estaba.
        l.sftp().unwrap().remove_file(join(&rpack, "sub/big.bin")).await.unwrap();
        crate::safesave::save(l.sftp().unwrap(), "prueba", &join(&rpack, "sub/big.bin"), &std::fs::read(&copied).unwrap()).await.unwrap();
        assert_eq!(read_all(&l, &rbig).await.unwrap(), big);
        let cmd = std::fs::read_to_string(out.path().join("comandos").join("01_echo_hola-copia.txt")).unwrap();
        assert!(cmd.contains("hola-copia"));
        assert!(std::fs::read_to_string(out.path().join("resumen.txt")).unwrap().contains("(no existe) /no/existe"));

        remove_tree(&l, &rdir).await.unwrap();
    }

    /// 2.3.1: al sincronizar solo se borra cuando todo ha llegado bien.
    #[tokio::test]
    #[ignore = "necesita un servidor SSH real (ver el comentario del módulo)"]
    async fn sync_real() {
        use crate::sync::{finish, review, SyncProgress};
        use crate::transfers::{run_transfer, End, Hooks, JobReq, Progress};
        let l = connect_with(&test_conn(), &env("DRAKODE_TEST_PASS")).await;
        let s = l.sftp().unwrap();
        let root = join(&s.canonicalize(".").await.unwrap().to_string(), "drakode-sync");
        let _ = remove_tree(&l, &root).await;
        let names = |v: Vec<crate::fsops::Entry>| v.into_iter().map(|e| e.name).collect::<Vec<_>>().join(" ");
        let ends =
            |n: usize, state: &str| (1..=n as u64).map(|id| End { id, state: state.into(), name: "x".into(), message: String::new() }).collect::<Vec<_>>();
        for up in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let here = d.path().to_string_lossy().to_string();
            s.create_dir(root.clone()).await.unwrap();
            // Origen: nuevo.txt. Destino: sobra.txt.
            let (lf, rf) = if up { ("nuevo.txt", "sobra.txt") } else { ("sobra.txt", "nuevo.txt") };
            std::fs::write(d.path().join(lf), lf).unwrap();
            write_all(&l, &join(&root, rf), rf.as_bytes()).await.unwrap();
            let (r, _) = review(&l, "prueba", &here, &root, up, true, &[]).await.unwrap();
            let sel = r.actions.clone();
            assert_eq!(sel.len(), 2);
            // Copia fallida, cancelada, que falta o conexión caída: cero borrados.
            for e in [ends(1, "error"), ends(1, "cancelled"), vec![], ends(1, "done")] {
                let p = finish(Ok(&l), &r, &sel, &e, SyncProgress::default(), |_| {}).await;
                assert_eq!((p.state.as_str(), p.deleted, p.kept), ("stopped", 0, 1), "{e:?}");
            }
            let p = finish(Err(E::msg("sin conexión")), &r, &sel, &ends(1, "done"), SyncProgress::default(), |_| {}).await;
            assert_eq!((p.state.as_str(), p.deleted), ("stopped", 0));
            // Con la copia hecha de verdad, se borra lo que sobra y nada más.
            let req = JobReq {
                direction: if up { "up" } else { "down" }.into(),
                local: d.path().join("nuevo.txt").to_string_lossy().to_string(),
                remote: join(&root, "nuevo.txt"),
                exact: true,
                ..Default::default()
            };
            run_transfer(&l, &req, &mut Progress::for_test(), &Hooks { emit: &|_| {}, ctl: &|| None }).await.unwrap();
            let p = finish(Ok(&l), &r, &sel, &ends(1, "done"), SyncProgress::default(), |_| {}).await;
            assert_eq!((p.state.as_str(), p.deleted, p.kept), ("done", 1, 0), "{p:?}");
            assert_eq!(names(list(&l, &root).await.unwrap()), "nuevo.txt");
            assert_eq!(names(crate::fsops::list_dir(here.clone()).await.unwrap()), "nuevo.txt");
            // Un plan que solo borra también vale; si lo que sobra cambia, no.
            let extra = if up { join(&root, "otro.txt") } else { String::new() };
            let put = |t: &'static str| {
                let (l, extra, f) = (&l, extra.clone(), d.path().join("otro.txt"));
                async move {
                    if extra.is_empty() {
                        std::fs::write(f, t).unwrap();
                    } else {
                        write_all(l, &extra, t.as_bytes()).await.unwrap();
                    }
                }
            };
            put("uno").await;
            let (r, _) = review(&l, "prueba", &here, &root, up, true, &[]).await.unwrap();
            put("cambiado").await;
            let p = finish(Ok(&l), &r, &r.actions, &[], SyncProgress::default(), |_| {}).await;
            assert_eq!((r.actions.len(), p.state.as_str(), p.deleted), (1, "stopped", 0));
            let (r, _) = review(&l, "prueba", &here, &root, up, true, &[]).await.unwrap();
            let p = finish(Ok(&l), &r, &r.actions, &[], SyncProgress::default(), |_| {}).await;
            assert_eq!((p.state.as_str(), p.deleted), ("done", 1), "{p:?}");
            remove_tree(&l, &root).await.unwrap();
        }
    }

    #[tokio::test]
    #[ignore]
    async fn sftp_real() {
        let mut conn = Conn {
            id: "prueba".into(),
            name: "prueba".into(),
            host: env("DRAKODE_TEST_HOST"),
            port: env("DRAKODE_TEST_PORT").parse().unwrap_or(22),
            user: env("DRAKODE_TEST_USER"),
            auth: "password".into(),
            ..Default::default()
        };
        // contraseña incorrecta
        let bad = open(&conn, Some(Secret::new("mala".into())), None, true).await;
        let bad = match bad {
            Err(e) if e.code == "hostkey_unknown" => open(&conn, Some(Secret::new("mala".into())), Some(e.message), true).await,
            other => other,
        };
        assert_eq!(bad.err().map(|e| e.code), Some("auth_failed".to_string()));

        let l = connect_with(&conn, &env("DRAKODE_TEST_PASS")).await;
        let home = l.sftp().unwrap().canonicalize(".").await.unwrap();
        let dir = join(&home, "drakode-prueba");
        let _ = remove_tree(&l, &dir).await;
        l.sftp().unwrap().create_dir(dir.clone()).await.unwrap();
        // UTF-16 LE + CRLF de ida y vuelta
        let p = join(&dir, "script.ps1");
        let bytes = encoding::encode("param(\n  $Ruta = \"C:\\Logs\"\n)\nWrite-Host \"ñ\"", Encoding::Utf16Le, Eol::Crlf);
        write_all(&l, &p, &bytes).await.unwrap();
        let back = read_all(&l, &p).await.unwrap();
        assert_eq!(back, bytes);
        let d = encoding::decode(&back);
        assert_eq!(d.encoding, Encoding::Utf16Le);
        assert_eq!(d.eol, Eol::Crlf);
        // sobrescribir más corto trunca
        write_all(&l, &p, b"corto").await.unwrap();
        assert_eq!(read_all(&l, &p).await.unwrap(), b"corto");
        // 1.5.3: guardado seguro (temporal + renombrado) conserva permisos y no deja temporales
        let mut attrs = russh_sftp::client::fs::Metadata::empty();
        attrs.permissions = Some(0o640);
        l.sftp().unwrap().set_metadata(p.clone(), attrs).await.unwrap();
        crate::safesave::save(l.sftp().unwrap(), "prueba", &p, b"version segura").await.unwrap();
        assert_eq!(read_all(&l, &p).await.unwrap(), b"version segura");
        let perms = l.sftp().unwrap().metadata(p.clone()).await.unwrap().permissions.unwrap_or(0) & 0o777;
        assert_eq!(perms, 0o640);
        assert!(list(&l, &dir).await.unwrap().iter().all(|e| !e.name.contains("drakode-tmp")));
        write_all(&l, &p, b"corto").await.unwrap();
        // lectura desde un desplazamiento (seguir el final)
        let lp = join(&dir, "messages");
        write_all(&l, &lp, b"linea 1\nlinea 2\n").await.unwrap();
        assert_eq!(read_from(&l, &lp, 8, 100).await.unwrap(), b"linea 2\n");
        assert_eq!(remote_size(&l, &lp).await.unwrap(), 16);
        // listado, renombrar, borrar
        let names: Vec<String> = list(&l, &dir).await.unwrap().into_iter().map(|e| e.name).collect();
        assert_eq!(names, vec!["messages", "script.ps1"]);
        l.sftp().unwrap().rename(lp.clone(), join(&dir, "messages.1")).await.unwrap();
        l.sftp().unwrap().create_dir(join(&dir, "sub")).await.unwrap();
        write_all(&l, &join(&dir, "sub/a.txt"), b"x").await.unwrap();
        remove_tree(&l, &dir).await.unwrap();
        assert!(!l.sftp().unwrap().try_exists(dir.clone()).await.unwrap());

        // clave ed25519 con frase de paso
        if !env("DRAKODE_TEST_KEY").is_empty() {
            conn.auth = "key".into();
            conn.key_path = env("DRAKODE_TEST_KEY");
            let need = open(&conn, None, None, true).await.err().unwrap();
            assert!(need.code == "need_secret" || need.code == "hostkey_unknown", "{}", need.code);
            let lk = connect_with(&conn, &env("DRAKODE_TEST_KEYPASS")).await;
            assert!(!lk.sftp().unwrap().canonicalize(".").await.unwrap().is_empty());
        }
    }
}
