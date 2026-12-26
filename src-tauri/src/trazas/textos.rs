//! Qué quiere decir cada respuesta de error SIP y qué mirar.

use super::tipos::Level::{self, *};

pub struct Text {
    pub level: Level,
    pub title: &'static str,
    pub what: &'static str,
    pub check: &'static [&'static str],
    pub escalate: bool,
}

const fn t(level: Level, title: &'static str, what: &'static str, check: &'static [&'static str], escalate: bool) -> Text {
    Text { level, title, what, check, escalate }
}

/// Causa de telefonía (Q.850) que algunos equipos añaden al error SIP.
pub fn cause(code: u16) -> Option<&'static str> {
    Some(match code {
        1 => "número no asignado",
        2 | 3 => "no hay ruta hasta el destino",
        16 => "fin normal de la llamada",
        17 => "destino ocupado",
        18 => "el destino no responde",
        19 => "suena, pero nadie contesta",
        20 => "usuario ausente",
        21 => "llamada rechazada",
        22 => "el número ha cambiado",
        27 => "destino fuera de servicio",
        28 => "número incompleto o con formato no válido",
        29 => "servicio rechazado",
        31 => "fin normal, sin más detalle",
        34 => "no hay canales libres",
        38 => "red fuera de servicio",
        41 => "fallo temporal",
        42 => "equipo saturado",
        44 => "el canal pedido no está libre",
        47 => "sin recursos",
        50 | 57 => "servicio no autorizado",
        58 | 63 => "servicio no disponible ahora",
        65 | 79 => "servicio no admitido",
        88 => "destino incompatible",
        102 => "se agotó el tiempo de espera",
        111 => "error de protocolo",
        127 => "error entre redes, sin más detalle",
        _ => return None,
    })
}

pub fn sip_error(code: u16) -> Text {
    match code {
        400 => t(
            Problema,
            "Petición mal formada",
            "Quien responde no entiende el mensaje.",
            &["Cabeceras o SDP mal formados", "Un equipo intermedio que cambie el mensaje"],
            true,
        ),
        403 => t(
            Problema,
            "Prohibido",
            "Quien responde no permite esta llamada o este registro.",
            &["IP permitidas en el destino", "Permisos del número o del usuario", "Restricciones de llamadas salientes"],
            false,
        ),
        404 => t(
            Problema,
            "Número o usuario no encontrado",
            "Quien responde no conoce el número marcado.",
            &["Número marcado y plan de numeración", "Prefijos que se añaden o se quitan", "Que la extensión exista en el destino"],
            false,
        ),
        405 | 501 => {
            t(Aviso, "Petición no admitida", "Quien responde no admite este tipo de petición.", &["Si el equipo debe admitirla según su versión"], false)
        }
        408 => t(
            Problema,
            "Tiempo agotado",
            "Nadie contestó a tiempo más adelante.",
            &["Red y cortafuegos hacia el siguiente equipo", "Que el destino esté encendido y registrado"],
            true,
        ),
        410 => t(Problema, "El número ya no existe", "Quien responde dice que el destino se ha dado de baja.", &["Número marcado y su enrutado"], false),
        415 | 488 | 606 => t(
            Problema,
            "Audio no aceptado",
            "Quien responde no acepta el audio que se le ofrece en el SDP.",
            &["Códecs ofrecidos y códecs admitidos", "Que los dos usen cifrado SRTP o ninguno"],
            true,
        ),
        480 => t(
            Problema,
            "Destino no disponible",
            "El destino existe, pero ahora no se le puede llamar.",
            &["Que el teléfono de destino esté registrado", "No molestar y desvíos"],
            false,
        ),
        481 => t(
            Problema,
            "Llamada desconocida",
            "Quien responde no reconoce la llamada a la que se refiere el mensaje.",
            &["Reinicio de un equipo durante la llamada", "Un equipo intermedio que pierda el estado"],
            true,
        ),
        482 | 483 => t(
            Problema,
            "Bucle en el enrutado",
            "La llamada pasa demasiadas veces por los mismos equipos.",
            &["Rutas circulares entre centralita, SBC y operador", "Desvíos cruzados"],
            true,
        ),
        484 => t(Problema, "Número incompleto", "Al número marcado le faltan cifras.", &["Longitud del número y tiempo de marcación"], false),
        486 | 600 => t(
            Aviso,
            "Destino ocupado",
            "El destino está ocupado. Es normal si estaba en otra llamada.",
            &["Si es raro: llamadas colgadas o límite de líneas"],
            false,
        ),
        487 => t(Info, "Llamada cancelada", "Se colgó antes de contestar.", &[], false),
        491 => t(Info, "Dos cambios a la vez", "Los dos lados pidieron un cambio al mismo tiempo. Lo normal es que se repita solo.", &[], false),
        500 => t(Problema, "Error interno", "El equipo que responde falló al tratar la llamada.", &["Registros del equipo que responde", "Su versión"], true),
        502 => t(
            Problema,
            "No se pudo pasar la llamada al siguiente equipo",
            "Un equipo intermedio la mandó al siguiente y no obtuvo una respuesta válida, o no obtuvo ninguna.",
            &["Estado del siguiente equipo en la ruta"],
            true,
        ),
        503 => t(
            Problema,
            "Servicio no disponible",
            "Quien responde no puede atender la llamada ahora.",
            &["Canales y licencias libres", "Estado de la troncal y del operador", "Carga del equipo que responde"],
            true,
        ),
        504 => t(
            Problema,
            "El siguiente equipo no contesta",
            "Un equipo intermedio esperó una respuesta que no llegó.",
            &["Red y cortafuegos hacia el siguiente equipo"],
            true,
        ),
        603 => t(Aviso, "Llamada rechazada", "El usuario o el sistema rechazó la llamada.", &["Si es raro: no molestar, listas de rechazo y permisos"], false),
        604 => t(Problema, "El número no existe", "Nadie en la red conoce ese número.", &["Número marcado y su enrutado"], false),
        501..=599 => t(Problema, "Error del servidor", "El equipo que responde no pudo tratar la petición.", &["Registros del equipo que responde"], true),
        _ => t(Problema, "Petición rechazada", "Quien responde rechaza la petición.", &["Registros del equipo que responde"], false),
    }
}
