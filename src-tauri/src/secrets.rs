//! De dónde salen las contraseñas de las conexiones.
//!
//! En la 1.1 la contraseña (o la frase de paso de la clave) se pide cada vez
//! que se abre la conexión y no se guarda en ningún sitio: solo vive en memoria
//! mientras dura la sesión SSH.
//!
//! Preparado para el futuro: un gestor de contraseñas externo se enchufa
//! implementando `SecretProvider` y añadiéndolo a `providers()`. Cada conexión
//! guarda en `secret_source` qué proveedor usar ("ask" = preguntar) y en
//! `secret_ref` la referencia al elemento del gestor (nunca la contraseña).

use crate::sftp::Conn;

/// Una contraseña en memoria: al soltarla se sobrescribe con ceros, para que
/// no quede en la RAM (ni en un volcado de memoria) después de usarla.
pub type Secret = zeroize::Zeroizing<String>;

pub trait SecretProvider: Send + Sync {
    /// Identificador que se guarda en `Conn::secret_source`.
    fn id(&self) -> &'static str;
    /// La contraseña para esta conexión, o None si hay que pedirla.
    fn get(&self, conn: &Conn) -> Option<Secret>;
}

/// Proveedor por defecto: no sabe nada, así que la interfaz pregunta.
pub struct AskEveryTime;

impl SecretProvider for AskEveryTime {
    fn id(&self) -> &'static str {
        "ask"
    }
    fn get(&self, _conn: &Conn) -> Option<Secret> {
        None
    }
}

/// Bitwarden (1.5.5): si la bóveda está desbloqueada en Drakode, la contraseña
/// de la entrada enlazada (`secret_ref`). Si no, None y la interfaz la pide.
pub struct Bitwarden;

impl SecretProvider for Bitwarden {
    fn id(&self) -> &'static str {
        "bitwarden"
    }
    fn get(&self, conn: &Conn) -> Option<Secret> {
        crate::bitwarden::password_for(conn)
    }
}

/// 1Password CLI (`op read op://Vault/Item/password`) como proveedor adicional.
pub struct OnePassword;

impl SecretProvider for OnePassword {
    fn id(&self) -> &'static str {
        "1password"
    }
    fn get(&self, conn: &Conn) -> Option<Secret> {
        crate::gitops::onepassword_read(&conn.secret_ref)
    }
}

fn providers() -> Vec<Box<dyn SecretProvider>> {
    vec![Box::new(AskEveryTime), Box::new(Bitwarden), Box::new(OnePassword)]
}

/// Busca la contraseña en el proveedor que tenga asignado la conexión.
pub fn lookup(conn: &Conn) -> Option<Secret> {
    let want = if conn.secret_source.is_empty() { "ask" } else { conn.secret_source.as_str() };
    providers().into_iter().find(|p| p.id() == want).and_then(|p| p.get(conn))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_arrives_from_the_interface() {
        // La interfaz manda la contraseña como texto JSON normal.
        let s: Option<Secret> = serde_json::from_str("\"clave-ñ\"").unwrap();
        assert_eq!(s.as_deref().map(|s| s.as_str()), Some("clave-ñ"));
        let none: Option<Secret> = serde_json::from_str("null").unwrap();
        assert!(none.is_none());
    }
}
