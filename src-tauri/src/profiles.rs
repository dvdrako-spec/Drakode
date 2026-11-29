//! Perfiles de logs (MX-ONE, MiCollab, MiContact Center, genérico) y la
//! búsqueda de fallos agrupados.
//!
//! Cada grupo indica su origen: «Manual» (texto tomado de la documentación de
//! Mitel) o «Supuesto» (por confirmar con un log real).

use crate::error::{CmdResult, E};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub name: String,
    /// Alternativas; basta con que coincida una.
    pub patterns: Vec<String>,
    /// true: las alternativas son expresiones regulares; false: texto literal (sin distinguir mayúsculas).
    #[serde(default)]
    pub regex: bool,
    /// "Crítica" | "Mayor" | "Menor" | "Aviso"
    pub severity: String,
    #[serde(default)]
    pub next_step: String,
    /// "Manual" | "Supuesto"
    pub origin: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rules {
    /// Rutas (o finales de ruta) que activan el perfil. Admite * como comodín.
    #[serde(default)]
    pub paths: Vec<String>,
    /// Tipos de conexión: mxone | micollab | micc | generic. Vacío = cualquiera.
    #[serde(default)]
    pub conn_kinds: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub rules: Rules,
    pub groups: Vec<Group>,
}

fn g(name: &str, pats: &[&str], regex: bool, sev: &str, next: &str, origin: &str) -> Group {
    Group {
        name: name.into(),
        patterns: pats.iter().map(|s| s.to_string()).collect(),
        regex,
        severity: sev.into(),
        next_step: next.into(),
        origin: origin.into(),
    }
}

fn mxone_groups() -> Vec<Group> {
    vec![
        g(
            "LIM fuera de servicio",
            &[r"(?:^|[^0-9:])0:34(?:[^0-9]|$)", r"LIM OUT OF ORDER"],
            true,
            "Crítica",
            "status -system y revisar también localmessages",
            "Manual",
        ),
        g("Placas", &["DEVICE BOARD FAULTY OR MISSING", "NO CONNECTION WITH DEVICE BOARDS"], false, "Crítica", "board_list", "Manual"),
        g("Copias de seguridad", &["BACKUP OF EXCHANGE DATA HAS FAILED", "NOT HAVE AN ACCESSIBLE BACKUP"], false, "Mayor", "data_backup", "Manual"),
        g("Licencias", &["HARDWARE ID DOES NOT MATCH", "LICENSE SERVER OUT OF ORDER", "TRIAL PERIOD LEFT"], false, "Mayor", "license_status", "Manual"),
        g("Reinicios", &["LIM RESTARTED", "PROGRAM UNIT RESTARTED"], false, "Mayor", "status -system", "Supuesto"),
        g("Errores genéricos", &[r"(?i)\b(error|failed|timeout|refused)\b"], true, "Aviso", "", "Supuesto"),
    ]
}

pub fn defaults() -> Vec<Profile> {
    vec![
        Profile {
            id: "mxone-messages".into(),
            name: "MX-ONE · messages".into(),
            description: "Se usa al abrir el registro del sistema de una MX-ONE. Un clic en Buscar fallos agrupa lo que encuentra.".into(),
            rules: Rules {
                paths: vec!["/var/log/messages*".into(), "/var/log/localmessages*".into(), "/var/log/mxone/*".into()],
                conn_kinds: vec!["mxone".into()],
            },
            groups: mxone_groups(),
        },
        Profile {
            id: "mxone-alarm".into(),
            name: "MX-ONE · salida de alarm".into(),
            description: "Para un .txt con la salida del comando alarm guardada desde la consola.".into(),
            rules: Rules { paths: vec!["*alarm*.txt".into(), "*alarmas*.txt".into()], conn_kinds: vec![] },
            groups: mxone_groups().into_iter().filter(|g| g.origin == "Manual").collect(),
        },
        Profile {
            id: "micollab-messages".into(),
            name: "MiCollab · messages".into(),
            description: "MiCollab escribe casi todo en /var/log/messages. Patrones por confirmar con logs reales.".into(),
            rules: Rules { paths: vec!["/var/log/messages*".into()], conn_kinds: vec!["micollab".into()] },
            groups: vec![
                g("Servicios parados", &[r"(?i)\b(stopped|exited|dead|failed to start)\b"], true, "Mayor", "", "Supuesto"),
                g("Autenticación", &[r"(?i)(authentication failure|failed password|invalid user)"], true, "Menor", "", "Supuesto"),
                g("Disco", &[r"(?i)(no space left|disk full|read-only file system)"], true, "Crítica", "df -h", "Supuesto"),
                g("Certificados y TLS", &[r"(?i)(certificate.*expire|ssl.*error|handshake fail)"], true, "Mayor", "", "Supuesto"),
            ],
        },
        Profile {
            id: "micc".into(),
            name: "MiContact Center".into(),
            description: "Por completar con un log real (los logs de MiCC están en el servidor Windows).".into(),
            rules: Rules { paths: vec![], conn_kinds: vec!["micc".into()] },
            groups: vec![],
        },
        Profile {
            id: "generic".into(),
            name: "Genérico Linux".into(),
            description: "Para cualquier otro log.".into(),
            rules: Rules { paths: vec!["*.log".into(), "*/syslog*".into()], conn_kinds: vec![] },
            groups: vec![
                g("Errores", &[r"(?i)\b(error|err|fatal|crit(ical)?)\b"], true, "Mayor", "", "Supuesto"),
                g("Fallos y tiempos agotados", &[r"(?i)\b(failed|failure|timeout|timed out|refused)\b"], true, "Menor", "", "Supuesto"),
                g("Avisos", &[r"(?i)\b(warn|warning)\b"], true, "Aviso", "", "Supuesto"),
                g("Memoria y disco", &[r"(?i)(out of memory|oom-killer|no space left|segfault)"], true, "Crítica", "", "Supuesto"),
            ],
        },
    ]
}

#[tauri::command]
pub async fn profiles_load() -> CmdResult<Vec<Profile>> {
    Ok(crate::store::read_json("profiles.json").unwrap_or_else(defaults))
}

#[tauri::command]
pub async fn profiles_save(profiles: Vec<Profile>) -> CmdResult<()> {
    for p in &profiles {
        compile_group_list(&p.groups)?;
    }
    crate::store::write_json("profiles.json", &profiles)
}

#[tauri::command]
pub async fn profiles_defaults() -> CmdResult<Vec<Profile>> {
    Ok(defaults())
}

/// Une las alternativas de un grupo en una sola expresión.
pub fn group_regex(gr: &Group) -> CmdResult<regex::bytes::Regex> {
    let alts: Vec<String> = gr
        .patterns
        .iter()
        .filter(|p| !p.trim().is_empty())
        .map(|p| if gr.regex { format!("(?:{p})") } else { format!("(?i:{})", regex::escape(p.trim())) })
        .collect();
    if alts.is_empty() {
        return Err(E::msg(format!("El grupo «{}» no tiene patrones", gr.name)));
    }
    regex::bytes::RegexBuilder::new(&alts.join("|"))
        .size_limit(50 * 1024 * 1024)
        .build()
        .map_err(|e| E::code("regex", format!("Patrón no válido en «{}»: {e}", gr.name)))
}

pub fn compile_group_list(groups: &[Group]) -> CmdResult<Vec<regex::bytes::Regex>> {
    groups.iter().map(group_regex).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_compile() {
        for p in defaults() {
            compile_group_list(&p.groups).unwrap();
        }
    }

    #[test]
    fn lim_code_not_confused_with_time() {
        let r = group_regex(&mxone_groups()[0]).unwrap();
        assert!(r.is_match(b"Nov 24 21:40:10 mxone-norte alarma 0:34 UNIT 2"));
        assert!(r.is_match(b"x LIM OUT OF ORDER"));
        assert!(!r.is_match(b"Nov 24 21:40:34 mxone-norte nada"));
        let lit = group_regex(&mxone_groups()[1]).unwrap();
        assert!(lit.is_match(b"device board faulty or missing"));
    }
}
