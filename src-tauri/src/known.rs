//! 2.5: huellas de los equipos, por cliente y no solo por IP.
//!
//! Dos clientes pueden usar la misma IP (192.168.1.10): con la huella guardada
//! solo por «equipo:puerto», entrar en el segundo decía que el servidor había
//! cambiado. Ahora cada cliente tiene la suya («equipo:puerto|cliente»).
//!
//! La clave sin cliente (la de antes de la 2.5) se sigue escribiendo, para que
//! volver a una versión anterior no pregunte de nuevo por todo. Aquí solo
//! cuenta si no es la de ningún cliente apuntado.

use crate::error::{CmdResult, E};
use crate::sftp::Conn;
use std::collections::HashMap;

pub type Map = HashMap<String, String>;

pub const SSH: &str = "known_hosts.json";
pub const RDP: &str = "known_rdp.json";
pub const WEB: &str = "known_web.json";

#[derive(Debug, PartialEq, Clone)]
pub enum Seen {
    Same,
    /// Coincide con la de antes de la 2.5, o el cliente ha cambiado de nombre: se apunta a su nombre.
    Adopt,
    /// Primera vez. `other`: esa misma huella es de este otro cliente.
    New {
        other: String,
    },
    Changed {
        old: String,
        other: String,
    },
}

impl Seen {
    pub fn ok(&self) -> bool {
        matches!(self, Seen::Same | Seen::Adopt)
    }
    /// (la de antes, otro cliente que la tiene)
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn parts(&self) -> (String, String) {
        match self {
            Seen::New { other } => (String::new(), other.clone()),
            Seen::Changed { old, other } => (old.clone(), other.clone()),
            _ => Default::default(),
        }
    }
    /// El error para la interfaz: código `<qué>_unknown` o `<qué>_changed` y
    /// «huella|la de antes|otro cliente que la tiene» (lo que haya).
    pub fn error(&self, what: &str, fp: &str) -> Option<E> {
        let (code, old, other) = match self {
            Seen::Same | Seen::Adopt => return None,
            Seen::New { other } => ("unknown", "", other),
            Seen::Changed { old, other } => ("changed", old.as_str(), other),
        };
        let text = format!("{fp}|{old}|{other}");
        Some(E::code(&format!("{what}_{code}"), text.trim_end_matches('|').to_string()))
    }
}

/// El cliente de una conexión: la primera parte de su grupo.
pub fn client_of(group: &str) -> String {
    group.split('/').next().unwrap_or_default().trim().to_lowercase()
}

fn key(addr: &str, client: &str) -> String {
    if client.is_empty() {
        addr.to_string()
    } else {
        format!("{addr}|{client}")
    }
}

/// `lives`: ¿sigue ese cliente teniendo una conexión a esta dirección?
pub fn judge(m: &Map, addr: &str, client: &str, fp: &str, lives: impl Fn(&str) -> bool) -> Seen {
    let prefix = format!("{addr}|");
    let others: Vec<(&str, &str)> = m.iter().filter_map(|(k, v)| Some((k.strip_prefix(&prefix)?, v.as_str()))).filter(|(c, _)| *c != client).collect();
    let general = m.get(addr).map(String::as_str);
    if client.is_empty() {
        // Conexión rápida o sin cliente: vale cualquiera de las conocidas.
        if general == Some(fp) || others.iter().any(|(_, v)| *v == fp) {
            return Seen::Same;
        }
        return match general.or_else(|| others.first().map(|(_, v)| *v)) {
            Some(old) => Seen::Changed { old: old.into(), other: String::new() },
            None => Seen::New { other: String::new() },
        };
    }
    let mine = m.get(&key(addr, client)).map(String::as_str);
    if mine == Some(fp) {
        return Seen::Same;
    }
    let twin = others.iter().find(|(_, v)| *v == fp).map(|(c, _)| c.to_string());
    if let Some(old) = mine {
        return Seen::Changed { old: old.into(), other: twin.unwrap_or_default() };
    }
    if let Some(other) = twin {
        return if lives(&other) { Seen::New { other } } else { Seen::Adopt };
    }
    match general {
        Some(g) if g == fp => Seen::Adopt,
        // La general es de otro cliente con la misma IP: para este es la primera vez.
        Some(g) if !others.iter().any(|(_, v)| *v == g) => Seen::Changed { old: g.into(), other: String::new() },
        _ => Seen::New { other: String::new() },
    }
}

pub fn put(m: &mut Map, addr: &str, client: &str, fp: &str) {
    let prefix = format!("{addr}|");
    let before = m.insert(key(addr, client), fp.to_string());
    let owned = |g: &str| m.iter().any(|(k, v)| v == g && k.strip_prefix(&prefix).is_some_and(|c| c != client));
    if m.get(addr).is_none_or(|g| Some(g) == before.as_ref() || !owned(g)) {
        m.insert(addr.to_string(), fp.to_string());
    }
}

/// Olvida la de un cliente (o la general, sin cliente).
pub fn drop_one(m: &mut Map, addr: &str, client: &str) {
    let gone = m.remove(&key(addr, client));
    let prefix = format!("{addr}|");
    if gone.is_some() && m.get(addr) == gone.as_ref() && !m.iter().any(|(k, v)| k.starts_with(&prefix) && Some(v) == gone.as_ref()) {
        m.remove(addr);
    }
}

fn address_of(c: &Conn) -> (String, u16) {
    if c.protocol == "web" {
        if let Ok(u) = tauri::Url::parse(&c.url) {
            return (u.host_str().unwrap_or_default().to_string(), u.port_or_known_default().unwrap_or(443));
        }
    }
    (c.host.clone(), c.port)
}

/// Comprueba la huella y, si es la de siempre, la deja apuntada a su cliente.
pub fn check(file: &str, addr: &str, client: &str, fp: &str) -> Seen {
    let m: Map = crate::store::read_json(file).unwrap_or_default();
    let lives = |other: &str| {
        crate::sftp::all_saved().iter().any(|c| {
            let (h, p) = address_of(c);
            client_of(&c.group) == other && format!("{h}:{p}") == addr
        })
    };
    let r = judge(&m, addr, client, fp, lives);
    if r == Seen::Adopt {
        let _ = remember(file, addr, client, fp);
    }
    r
}

pub fn remember(file: &str, addr: &str, client: &str, fp: &str) -> CmdResult<()> {
    crate::store::update_json(file, |m: &mut Map| put(m, addr, client, fp))
}

#[cfg(test)]
mod tests {
    use super::*;
    const A: &str = "192.168.1.10:22";
    fn new(o: &str) -> Seen {
        Seen::New { other: o.into() }
    }

    #[test]
    fn each_client_has_its_own() {
        let mut m = Map::new();
        put(&mut m, A, "norte", "F1");
        assert_eq!(judge(&m, A, "norte", "F1", |_| true), Seen::Same);
        // Otro cliente con la misma IP: primera vez, no «ha cambiado».
        assert_eq!(judge(&m, A, "sur", "F2", |_| true), new(""));
        put(&mut m, A, "sur", "F2");
        assert_eq!(judge(&m, A, "norte", "F1", |_| true), Seen::Same);
        assert_eq!(judge(&m, A, "sur", "F2", |_| true), Seen::Same);
        assert_eq!(m[A], "F1", "la general sigue siendo la de antes");
        // Se entra en «sur» con la VPN de «norte».
        assert_eq!(judge(&m, A, "sur", "F1", |_| true), Seen::Changed { old: "F2".into(), other: "norte".into() });
        assert_eq!(judge(&m, A, "este", "F1", |_| true), new("norte"));
        // Cliente renombrado: el nombre viejo ya no existe.
        assert_eq!(judge(&m, A, "norte sl", "F1", |c| c != "norte"), Seen::Adopt);
        assert_eq!(judge(&m, A, "norte", "F9", |_| true), Seen::Changed { old: "F1".into(), other: String::new() });
    }

    #[test]
    fn from_before_2_5() {
        let mut m = Map::from([(A.to_string(), "F1".to_string())]);
        assert_eq!(judge(&m, A, "norte", "F1", |_| true), Seen::Adopt);
        // Sin saber de quién era, se sigue avisando: puede ser un ataque.
        assert_eq!(judge(&m, A, "sur", "F2", |_| true), Seen::Changed { old: "F1".into(), other: String::new() });
        put(&mut m, A, "norte", "F1");
        assert_eq!(judge(&m, A, "sur", "F2", |_| true), new(""));
        // Reinstalado: también cambia la general, que lee la versión anterior.
        put(&mut m, A, "norte", "F3");
        assert_eq!(m[A], "F3");
        drop_one(&mut m, A, "norte");
        assert!(m.is_empty());
    }

    #[test]
    fn without_client() {
        let mut m = Map::new();
        assert_eq!(judge(&m, A, "", "F1", |_| true), new(""));
        put(&mut m, A, "norte", "F1");
        assert_eq!(judge(&m, A, "", "F1", |_| true), Seen::Same);
        assert_eq!(judge(&m, A, "", "F2", |_| true), Seen::Changed { old: "F1".into(), other: String::new() });
        assert_eq!(client_of(" Hospital Norte /CPD"), "hospital norte");
    }
}
