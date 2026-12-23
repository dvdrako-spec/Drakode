//! 2.4: por dónde se llega a cada equipo sin tener que decirlo en cada conexión.
//!
//! - Por cliente: todo lo de un cliente pasa por una conexión SSH, p. ej. la
//!   máquina virtual donde está puesta la VPN («Mi MV»).
//! - Aprendida: la vía que funcionó la última vez cuando en directo no llegaba.
//!
//! Va en `routes.json`, aparte de las conexiones: volver a cargar el árbol
//! desde Bitwarden no la pierde, y también vale para el árbol común. Manda lo
//! que diga la propia conexión, luego lo aprendido y luego lo del cliente.

use crate::error::CmdResult;
use crate::sftp::Conn;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const FILE: &str = "routes.json";

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(default)]
#[ts(export)]
pub struct Routes {
    /// Cliente (primera carpeta, en minúsculas) → id de la conexión SSH por la que pasa.
    pub clients: BTreeMap<String, String>,
    /// Id de conexión → id de la conexión SSH por la que se llegó ("" = directo).
    pub learned: BTreeMap<String, String>,
    /// Conexiones que son un puente (la máquina virtual con la VPN): van siempre directas.
    pub bridges: Vec<String>,
}

/// El cliente de una conexión: la primera carpeta, sin contar mayúsculas.
pub fn client_key(group: &str) -> String {
    group.split('/').next().unwrap_or("").trim().to_lowercase()
}

pub fn load() -> Routes {
    crate::store::read_json(FILE).unwrap_or_default()
}

impl Routes {
    /// La vía de una conexión: id de otra SSH, o vacío si va directa. `exists`
    /// dice si esa otra conexión sigue estando.
    pub fn of(&self, c: &Conn, exists: &dyn Fn(&str) -> bool) -> String {
        let own = if c.protocol == "ssh" || c.protocol.is_empty() { &c.jump } else { &c.via };
        if !own.trim().is_empty() {
            return own.trim().to_string();
        }
        // El propio puente no pasa por sí mismo ni por otro puente.
        if self.bridges.contains(&c.id) || self.clients.values().any(|v| *v == c.id) || c.protocol == "cred" {
            return String::new();
        }
        let client = client_key(&c.group);
        let by_client = || self.clients.get(&client).filter(|_| !client.is_empty());
        match self.learned.get(&c.id) {
            Some(l) if !l.is_empty() && *l != c.id && exists(l) => return l.clone(),
            _ => {}
        }
        by_client().filter(|v| **v != c.id && exists(v)).cloned().unwrap_or_default()
    }

    /// Pone la vía en la conexión, como si se hubiera elegido a mano.
    pub fn apply(&self, c: &mut Conn, exists: &dyn Fn(&str) -> bool) {
        let r = self.of(c, exists);
        if c.protocol == "ssh" || c.protocol.is_empty() {
            c.jump = r;
        } else {
            c.via = r;
        }
    }
}

#[tauri::command]
pub async fn routes_get() -> CmdResult<Routes> {
    Ok(load())
}

/// Todo lo de un cliente pasa por `via` (vacío: directo). Lo aprendido de sus
/// equipos (`conns`) se olvida: era para llegar de otra manera.
#[tauri::command]
pub async fn route_client(client: String, via: String, conns: Vec<String>) -> CmdResult<()> {
    crate::store::update_json(FILE, |r: &mut Routes| {
        let k = client_key(&client);
        if via.is_empty() {
            r.clients.remove(&k);
        } else if !k.is_empty() {
            r.clients.insert(k, via);
        }
        r.learned.retain(|id, _| !conns.contains(id));
    })
}

/// Apunta por dónde se llegó a una conexión ("" = directo; None = olvidarlo).
#[tauri::command]
pub async fn route_learn(id: String, via: Option<String>) -> CmdResult<()> {
    if load().learned.get(&id) == via.as_ref() {
        return Ok(());
    }
    crate::store::update_json(FILE, |r: &mut Routes| {
        match via {
            Some(v) => r.learned.insert(id, v),
            None => r.learned.remove(&id),
        };
    })
}

/// Marca (o desmarca) una conexión como puente.
#[tauri::command]
pub async fn route_bridge(id: String, on: bool) -> CmdResult<()> {
    crate::store::update_json(FILE, |r: &mut Routes| {
        r.bridges.retain(|x| *x != id);
        if on {
            r.bridges.push(id);
        } else {
            r.clients.retain(|_, v| *v != id);
            r.learned.retain(|_, v| *v != id);
        }
    })
}

/// ¿Se llega a `host:port` desde esa sesión SSH ya abierta? Devuelve los milisegundos.
#[tauri::command]
pub async fn route_check(state: tauri::State<'_, crate::sftp::Sftp>, hop: String, host: String, port: u16) -> CmdResult<u64> {
    let live = state.get(&hop).await?;
    let t0 = std::time::Instant::now();
    let ch = tokio::time::timeout(std::time::Duration::from_secs(7), crate::tunnels::open_direct(&live, &host, port, 0))
        .await
        .map_err(|_| crate::error::E::code("via_dest", format!("{} no llega a {host}:{port}", live.conn.name)))?
        .map_err(|e| crate::error::E::code("via_dest", e))?;
    let _ = ch.close().await;
    Ok(t0.elapsed().as_millis() as u64)
}

/// Lo que se pega en la máquina virtual (PowerShell como administrador).
const SETUP: &str = include_str!("../recursos/puente-windows.ps1");

#[tauri::command]
pub async fn bridge_script() -> CmdResult<String> {
    Ok(SETUP.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn(id: &str, protocol: &str, group: &str) -> Conn {
        Conn { id: id.into(), protocol: protocol.into(), group: group.into(), ..Default::default() }
    }

    #[test]
    fn who_wins() {
        let mut r = Routes::default();
        r.clients.insert("hospital norte".into(), "mv".into());
        let yes = |_: &str| true;
        let rdp = conn("micc", "rdp", "Hospital Norte/Torre");
        assert_eq!(r.of(&rdp, &yes), "mv");
        // Otro cliente, o sin carpeta: directo.
        assert_eq!(r.of(&conn("x", "ssh", "Otro"), &yes), "");
        assert_eq!(r.of(&conn("x", "ssh", ""), &yes), "");
        // El puente no pasa por sí mismo aunque esté en la carpeta del cliente.
        assert_eq!(r.of(&conn("mv", "ssh", "Hospital Norte"), &yes), "");
        // Lo aprendido gana al cliente, y lo de la conexión a los dos.
        r.learned.insert("micc".into(), "mxone".into());
        assert_eq!(r.of(&rdp, &yes), "mxone");
        assert_eq!(r.of(&Conn { via: "otro".into(), ..rdp.clone() }, &yes), "otro");
        // Si lo aprendido ya no existe, lo del cliente; y si tampoco, directo.
        assert_eq!(r.of(&rdp, &|id| id == "mv"), "mv");
        assert_eq!(r.of(&rdp, &|_| false), "");
        // «Directo» aprendido no se salta el puente del cliente.
        r.learned.insert("micc".into(), String::new());
        assert_eq!(r.of(&rdp, &yes), "mv");
    }

    #[test]
    fn apply_uses_the_right_field() {
        let mut r = Routes::default();
        r.clients.insert("c".into(), "mv".into());
        let (mut a, mut b) = (conn("a", "ssh", "C"), conn("b", "web", "C"));
        r.apply(&mut a, &|_| true);
        r.apply(&mut b, &|_| true);
        assert_eq!((a.jump.as_str(), a.via.as_str()), ("mv", ""));
        assert_eq!((b.jump.as_str(), b.via.as_str()), ("", "mv"));
    }

    #[test]
    fn the_script_can_be_pasted() {
        // Pegado en PowerShell 5, lo que no es ASCII puede llegar roto.
        assert!(SETUP.is_ascii());
    }
}
