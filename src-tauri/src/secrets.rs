//! De dónde salen las contraseñas de las conexiones.
//!
//! En Nodo 1.1 la contraseña (o la frase de paso de la clave) se pide cada vez
//! que se abre la conexión y no se guarda en ningún sitio: solo vive en memoria
//! mientras dura la sesión SSH.
//!
//! Preparado para el futuro: un gestor de contraseñas externo se enchufa
//! implementando `SecretProvider` y añadiéndolo a `providers()`. Cada conexión
//! guarda en `secret_source` qué proveedor usar ("ask" = preguntar) y en
//! `secret_ref` la referencia al elemento del gestor (nunca la contraseña).

use crate::sftp::Conn;

pub trait SecretProvider: Send + Sync {
    /// Identificador que se guarda en `Conn::secret_source`.
    fn id(&self) -> &'static str;
    /// La contraseña para esta conexión, o None si hay que pedirla.
    fn get(&self, conn: &Conn) -> Option<String>;
}

/// Proveedor por defecto: no sabe nada, así que la interfaz pregunta.
pub struct AskEveryTime;

impl SecretProvider for AskEveryTime {
    fn id(&self) -> &'static str {
        "ask"
    }
    fn get(&self, _conn: &Conn) -> Option<String> {
        None
    }
}

fn providers() -> Vec<Box<dyn SecretProvider>> {
    vec![Box::new(AskEveryTime)]
}

/// Busca la contraseña en el proveedor que tenga asignado la conexión.
pub fn lookup(conn: &Conn) -> Option<String> {
    let want = if conn.secret_source.is_empty() { "ask" } else { conn.secret_source.as_str() };
    providers().into_iter().find(|p| p.id() == want).and_then(|p| p.get(conn))
}
