//! 2.4: por dónde se llega a cada equipo sin tener que decirlo en cada conexión.
//!
//! - Por cliente: todo lo de un cliente pasa por una de sus conexiones SSH.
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
    /// 2.5: ya se ha quitado lo de la máquina virtual de la 2.4.
    pub retired: bool,
}

/// Lo que la 2.4 apuntaba en el mismo archivo de la máquina virtual con la VPN
/// («Mi MV»). La 2.5 ya no pasa por ella: solo se lee para retirarla.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Old {
    bridges: Vec<String>,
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
        // La conexión por la que pasa un cliente no pasa por sí misma.
        if self.clients.values().any(|v| *v == c.id) || c.protocol == "cred" {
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

/// ¿Es la conexión de la máquina virtual que creaba la 2.4? En otro equipo llega
/// con la configuración, sin la marca: se reconoce por el nombre y el usuario.
fn is_machine(c: &Conn, old: &[String]) -> bool {
    old.contains(&c.id) || ((c.protocol == "ssh" || c.protocol.is_empty()) && c.name == "Mi MV" && c.user == "drakode")
}

/// Quita del árbol la máquina virtual y deja en directo lo que pasaba por ella.
fn retire_conns(all: &mut Vec<Conn>, ids: &[String]) {
    all.retain(|c| !ids.contains(&c.id));
    for c in all {
        for way in [&mut c.jump, &mut c.via] {
            if ids.contains(way) {
                way.clear();
            }
        }
    }
}

impl Routes {
    fn retire(&mut self, ids: &[String]) {
        self.clients.retain(|_, v| !ids.contains(v));
        self.learned.retain(|id, v| !ids.contains(id) && !ids.contains(v));
        self.retired = true;
    }
}

/// 2.5: conexiones a la máquina virtual de la 2.4 que hay que retirar. None: ya está hecho.
#[tauri::command]
pub async fn routes_old() -> CmdResult<Option<Vec<String>>> {
    if load().retired {
        return Ok(None);
    }
    let old: Old = crate::store::read_json(FILE).unwrap_or_default();
    Ok(Some(crate::sftp::load_conns().iter().filter(|c| is_machine(c, &old.bridges)).map(|c| c.id.clone()).chain(old.bridges.iter().cloned()).collect()))
}

/// Las retira (la interfaz ya las ha guardado en la papelera). Sus clientes y
/// equipos vuelven a «Automático».
#[tauri::command]
pub async fn routes_retire(ids: Vec<String>) -> CmdResult<()> {
    if !ids.is_empty() {
        let (_files, mut all) = crate::sftp::conns_for_write()?;
        retire_conns(&mut all, &ids);
        crate::sftp::save_conns(&all)?;
    }
    crate::store::update_json(FILE, |r: &mut Routes| r.retire(&ids))
}

/// ¿Se llega a `host:port` desde esa sesión SSH ya abierta? Devuelve los milisegundos.
#[tauri::command]
pub async fn route_check(state: tauri::State<'_, crate::sftp::Sftp>, hop: String, host: String, port: u16) -> CmdResult<u64> {
    let live = state.get(&hop).await?;
    let t0 = std::time::Instant::now();
    let why = match tokio::time::timeout(std::time::Duration::from_secs(7), crate::tunnels::reaches(&live, &host, port)).await {
        Ok(Ok(_)) => None,
        Ok(Err(e)) => Some(e),
        Err(_) => Some(format!("{} no llega a {host}:{port}", live.conn.name)),
    };
    if let Some(why) = why {
        return Err(state.hop_error(&hop, &live, why).await);
    }
    Ok(t0.elapsed().as_millis() as u64)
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
        // Por la que se pasa no pasa por sí misma aunque esté en la carpeta del cliente.
        assert_eq!(r.of(&conn("mv", "ssh", "Hospital Norte"), &yes), "");
        // Lo aprendido gana al cliente, y lo de la conexión a los dos.
        r.learned.insert("micc".into(), "mxone".into());
        assert_eq!(r.of(&rdp, &yes), "mxone");
        assert_eq!(r.of(&Conn { via: "otro".into(), ..rdp.clone() }, &yes), "otro");
        // Si lo aprendido ya no existe, lo del cliente; y si tampoco, directo.
        assert_eq!(r.of(&rdp, &|id| id == "mv"), "mv");
        assert_eq!(r.of(&rdp, &|_| false), "");
        // «Directo» aprendido no se salta la vía del cliente.
        r.learned.insert("micc".into(), String::new());
        assert_eq!(r.of(&rdp, &yes), "mv");
    }

    #[test]
    fn the_machine_is_retired() {
        // Un routes.json de la 2.4 (o de la 2.5 de prueba) se sigue leyendo.
        let json = r#"{"clients":{"a":"mv","b":"mxone"},"learned":{"x":"mv","y":"mxone","z":""},"bridges":["mv"],"vpn":{"a":"corta"},"here":false}"#;
        let mut r: Routes = serde_json::from_str(json).unwrap();
        let old: Old = serde_json::from_str(json).unwrap();
        assert!(!r.retired);
        assert_eq!(old.bridges, ["mv"]);
        r.retire(&old.bridges);
        assert!(r.retired);
        assert_eq!(r.clients.into_iter().collect::<Vec<_>>(), [("b".to_string(), "mxone".to_string())]);
        assert_eq!(r.learned.keys().collect::<Vec<_>>(), ["y", "z"]);
        // Las conexiones que pasaban por ella se quedan, en directo.
        let mut all = vec![
            conn("mv", "ssh", ""),
            Conn { jump: "mv".into(), ..conn("x", "ssh", "A") },
            Conn { via: "mv".into(), ..conn("w", "rdp", "A") },
            Conn { via: "mxone".into(), ..conn("y", "web", "B") },
        ];
        retire_conns(&mut all, &old.bridges);
        assert_eq!(
            all.iter().map(|c| (c.id.as_str(), c.jump.as_str(), c.via.as_str())).collect::<Vec<_>>(),
            [("x", "", ""), ("w", "", ""), ("y", "", "mxone")]
        );
        // Sin la marca, solo la que creaba Drakode; no otra con ese usuario.
        let made = Conn { name: "Mi MV".into(), user: "drakode".into(), ..conn("k", "ssh", "") };
        assert!(is_machine(&made, &[]));
        assert!(!is_machine(&Conn { name: "Servidor".into(), ..made }, &[]));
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
}
