//! SSH (1.5): agente SSH y su reenvío, permisos (chmod) y gestor de huellas
//! (known_hosts).

use crate::error::{CmdResult, E};
use crate::sftp::{Client, Sftp};
use russh::client;
use serde::Serialize;

// ---------- agente SSH ----------

#[cfg(windows)]
const OPENSSH_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";

/// Prueba las claves del agente una a una. Windows: el agente de OpenSSH
/// (servicio «ssh-agent») y si no, Pageant (PuTTY, KeePassXC…). Linux/macOS:
/// SSH_AUTH_SOCK.
pub async fn auth_with_agent(handle: &mut client::Handle<Client>, user: &str) -> CmdResult<bool> {
    #[cfg(windows)]
    {
        if let Ok(a) = russh::keys::agent::client::AgentClient::connect_named_pipe(OPENSSH_PIPE).await {
            // Servicio de Windows en marcha pero sin claves: puede que estén en Pageant.
            match try_agent(handle, user, a).await {
                Err(e) if e.code == "no_agent" => {}
                r => return r,
            }
        }
        if let Ok(a) = russh::keys::agent::client::AgentClient::connect_pageant().await {
            return try_agent(handle, user, a).await;
        }
        Err(E::code(
            "no_agent",
            "No hay ningún agente SSH en marcha. Activa el servicio «Agente de autenticación de OpenSSH» de Windows (y añade tu clave con ssh-add) o abre Pageant.",
        ))
    }
    #[cfg(not(windows))]
    {
        let a = russh::keys::agent::client::AgentClient::connect_env()
            .await
            .map_err(|_| E::code("no_agent", "No hay ningún agente SSH (SSH_AUTH_SOCK) en marcha"))?;
        try_agent(handle, user, a).await
    }
}

async fn try_agent<S>(handle: &mut client::Handle<Client>, user: &str, mut agent: russh::keys::agent::client::AgentClient<S>) -> CmdResult<bool>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    use russh::keys::agent::AgentIdentity;
    let ids = agent.request_identities().await.map_err(|e| E::msg(format!("El agente SSH no respondió: {e}")))?;
    if ids.is_empty() {
        return Err(E::code("no_agent", "El agente SSH no tiene ninguna clave cargada (ssh-add)"));
    }
    let hash = handle.best_supported_rsa_hash().await.ok().flatten().flatten();
    for id in ids {
        let AgentIdentity::PublicKey { key, .. } = id else { continue };
        match handle.authenticate_publickey_with(user.to_string(), key, hash, &mut agent).await {
            Ok(r) if r.success() => return Ok(true),
            _ => continue,
        }
    }
    Ok(false)
}

/// Une un canal de reenvío del agente (abierto por el servidor) con el agente local.
pub async fn pipe_agent(channel: russh::Channel<client::Msg>) -> std::io::Result<()> {
    let mut st = channel.into_stream();
    #[cfg(windows)]
    {
        if let Ok(mut pipe) = tokio::net::windows::named_pipe::ClientOptions::new().open(OPENSSH_PIPE) {
            tokio::io::copy_bidirectional(&mut pipe, &mut st).await?;
            return Ok(());
        }
        // Pageant: se usa su propio flujo.
        let mut pg = pageant::PageantStream::new().await.map_err(std::io::Error::other)?;
        tokio::io::copy_bidirectional(&mut pg, &mut st).await?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let path = std::env::var("SSH_AUTH_SOCK").map_err(std::io::Error::other)?;
        let mut sock = tokio::net::UnixStream::connect(path).await?;
        tokio::io::copy_bidirectional(&mut sock, &mut st).await?;
        Ok(())
    }
}

/// ¿Hay un agente con claves? Para el diálogo de la conexión.
#[tauri::command]
pub async fn ssh_agent_keys() -> CmdResult<Vec<String>> {
    async fn list<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static>(
        mut a: russh::keys::agent::client::AgentClient<S>,
    ) -> CmdResult<Vec<String>> {
        use russh::keys::agent::AgentIdentity;
        let ids = a.request_identities().await.map_err(|e| E::msg(e.to_string()))?;
        Ok(ids
            .into_iter()
            .filter_map(|i| match i {
                AgentIdentity::PublicKey { key, comment } => Some(format!(
                    "{} {}",
                    key.fingerprint(russh::keys::HashAlg::Sha256),
                    if comment.is_empty() { key.algorithm().to_string() } else { comment }
                )),
                _ => None,
            })
            .collect())
    }
    #[cfg(windows)]
    {
        if let Ok(a) = russh::keys::agent::client::AgentClient::connect_named_pipe(OPENSSH_PIPE).await {
            let keys = list(a).await?;
            if !keys.is_empty() {
                return Ok(keys);
            }
        }
        if let Ok(a) = russh::keys::agent::client::AgentClient::connect_pageant().await {
            return list(a).await;
        }
        Err(E::code("no_agent", "No hay ningún agente SSH en marcha"))
    }
    #[cfg(not(windows))]
    {
        let a = russh::keys::agent::client::AgentClient::connect_env().await.map_err(|_| E::code("no_agent", "No hay ningún agente SSH en marcha"))?;
        list(a).await
    }
}

// ---------- permisos ----------

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Perms {
    /// Permisos en octal (p. ej. 0o755 = 493).
    pub mode: u32,
    pub owner: String,
    pub group: String,
}

#[tauri::command]
pub async fn sftp_perms(state: tauri::State<'_, Sftp>, id: String, path: String) -> CmdResult<Perms> {
    let l = state.get(&id).await?;
    let m = l.sftp()?.metadata(path.clone()).await.map_err(|e| E::msg(format!("«{path}»: {e}")))?;
    Ok(Perms {
        mode: m.permissions.unwrap_or(0) & 0o7777,
        owner: m.user.clone().or(m.uid.map(|u| u.to_string())).unwrap_or_default(),
        group: m.group.clone().or(m.gid.map(|g| g.to_string())).unwrap_or_default(),
    })
}

/// Cambia los permisos (como chmod). Con `recursive`, también dentro de la
/// carpeta; `dirs_x`: en las subcarpetas se deja el permiso de entrar (x)
/// donde haya lectura, como «chmod -R u=rwX».
#[tauri::command]
pub async fn sftp_chmod(state: tauri::State<'_, Sftp>, id: String, paths: Vec<String>, mode: u32, recursive: bool) -> CmdResult<u32> {
    let l = state.get(&id).await?;
    let s = l.sftp()?;
    let set = |p: String, m: u32| async move {
        let mut a = russh_sftp::protocol::FileAttributes::empty();
        a.permissions = Some(m & 0o7777);
        s.set_metadata(p.clone(), a).await.map_err(|e| E::msg(format!("«{p}»: {e}")))
    };
    let mut n = 0u32;
    for path in paths {
        let meta = s.metadata(path.clone()).await.map_err(|e| E::msg(format!("«{path}»: {e}")))?;
        if recursive && meta.is_dir() {
            let mut stack = vec![path.clone()];
            while let Some(d) = stack.pop() {
                set(d.clone(), dir_mode(mode)).await?;
                n += 1;
                for e in crate::sftp::list(&l, &d).await? {
                    // Como chmod -R: los enlaces no se siguen (cambiarían archivos de fuera).
                    if e.link {
                        continue;
                    }
                    if e.dir {
                        stack.push(e.path);
                    } else {
                        set(e.path, mode).await?;
                        n += 1;
                    }
                }
            }
        } else {
            set(path, if meta.is_dir() { dir_mode(mode) } else { mode }).await?;
            n += 1;
        }
    }
    Ok(n)
}

/// En carpetas, quien puede leer también puede entrar (r → rx).
pub fn dir_mode(mode: u32) -> u32 {
    let mut m = mode;
    for shift in [6, 3, 0] {
        if m & (0o4 << shift) != 0 {
            m |= 0o1 << shift;
        }
    }
    m
}

// ---------- huellas conocidas ----------

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct KnownHost {
    /// «equipo:puerto»
    pub host: String,
    /// Cliente al que pertenece (en minúsculas; vacío si no se sabe).
    pub client: String,
    pub fingerprint: String,
    /// Conexiones guardadas que usan este equipo.
    pub conns: Vec<String>,
}

/// Las huellas SSH, una por equipo y cliente. La general (de antes de la 2.5)
/// solo sale si no es la de ningún cliente apuntado.
#[tauri::command]
pub async fn known_hosts_list() -> CmdResult<Vec<KnownHost>> {
    let m: crate::known::Map = crate::store::read_json(crate::known::SSH).unwrap_or_default();
    let conns = crate::sftp::load_conns();
    let mut v = Vec::new();
    for (k, fp) in &m {
        let (host, client) = k.split_once('|').unwrap_or((k, ""));
        let prefix = format!("{host}|");
        if client.is_empty() && m.iter().any(|(k2, f2)| k2.starts_with(&prefix) && f2 == fp) {
            continue;
        }
        let mine = conns.iter().filter(|c| format!("{}:{}", c.host, c.port) == host && (client.is_empty() || crate::known::client_of(&c.group) == client));
        v.push(KnownHost { conns: mine.map(|c| c.name.clone()).collect(), host: host.into(), client: client.into(), fingerprint: fp.clone() });
    }
    v.sort_by(|a, b| (&a.host, &a.client).cmp(&(&b.host, &b.client)));
    Ok(v)
}

/// Olvida la huella de un equipo: la próxima vez se vuelve a preguntar.
#[tauri::command]
pub async fn known_hosts_remove(host: String, client: String) -> CmdResult<()> {
    crate::store::update_json(crate::known::SSH, |m: &mut crate::known::Map| crate::known::drop_one(m, &host, &client))
}

#[cfg(test)]
mod tests {
    #[test]
    fn dir_mode_adds_x() {
        assert_eq!(super::dir_mode(0o644), 0o755);
        assert_eq!(super::dir_mode(0o600), 0o700);
        assert_eq!(super::dir_mode(0o640), 0o750);
    }
}
