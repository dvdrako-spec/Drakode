//! Importar conexiones de Remote Desktop Manager (archivo .rdm o .xml que
//! sale de «Exportar» en RDM). Se respeta el árbol de carpetas (Group) y
//! nunca se importan contraseñas, aunque el archivo las traiga.
//!
//! El formato de RDM tiene muchas variantes según la versión, así que se lee
//! de forma tolerante: se busca cada <Connection> con su <ConnectionType> y
//! los datos (equipo, puerto, usuario) donde suelan estar.

use crate::error::{CmdResult, E};
use crate::sftp::Conn;
use serde::Serialize;

#[derive(Debug, Serialize, Default, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RdmImport {
    pub conns: Vec<Conn>,
    /// Carpetas del árbol que venían en el archivo.
    pub folders: u32,
    /// Entradas que Drakode no sabe abrir: «Nombre (tipo)».
    pub skipped: Vec<String>,
}

fn tag_is(n: &roxmltree::Node, names: &[&str]) -> bool {
    n.is_element() && names.iter().any(|x| n.tag_name().name().eq_ignore_ascii_case(x))
}

fn text_of(n: roxmltree::Node) -> Option<String> {
    let t = n.text()?.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// Texto de un hijo directo.
fn child(n: roxmltree::Node, names: &[&str]) -> Option<String> {
    n.children().find(|c| tag_is(c, names)).and_then(text_of)
}

/// Texto del primer descendiente con ese nombre (sin entrar en otras conexiones).
fn desc(n: roxmltree::Node, names: &[&str]) -> Option<String> {
    let mut stack: Vec<roxmltree::Node> = n.children().collect();
    stack.reverse();
    while let Some(c) = stack.pop() {
        if !c.is_element() || tag_is(&c, &["Connection"]) {
            continue;
        }
        if tag_is(&c, names) {
            if let Some(t) = text_of(c) {
                return Some(t);
            }
        }
        let mut kids: Vec<roxmltree::Node> = c.children().collect();
        kids.reverse();
        stack.extend(kids);
    }
    None
}

/// «equipo:puerto» → (equipo, puerto). Sin puerto (o IPv6 sin corchetes) se deja igual.
fn split_port(s: &str) -> (String, Option<u16>) {
    let s = s.trim().trim_start_matches("ssh://").trim_start_matches("rdp://");
    if s.matches(':').count() == 1 {
        if let Some((h, p)) = s.split_once(':') {
            if let Ok(p) = p.trim_end_matches('/').parse() {
                return (h.to_string(), Some(p));
            }
        }
    }
    (s.trim_end_matches('/').to_string(), None)
}

fn guess_kind(name: &str, group: &str) -> &'static str {
    let t = format!("{name} {group}").to_lowercase();
    if t.contains("mx-one") || t.contains("mxone") || t.contains("mx one") {
        "mxone"
    } else if t.contains("micollab") {
        "micollab"
    } else if t.contains("micc") || t.contains("contact center") {
        "micc"
    } else {
        "generic"
    }
}

pub fn parse(xml: &str) -> Result<RdmImport, String> {
    let doc = roxmltree::Document::parse(xml).map_err(|e| format!("No es un XML válido: {e}"))?;
    let mut out = RdmImport::default();
    for n in doc.descendants().filter(|n| tag_is(n, &["Connection"])) {
        let Some(ty) = child(n, &["ConnectionType"]) else { continue };
        let name = child(n, &["Name"]).unwrap_or_default();
        let group =
            child(n, &["Group"]).unwrap_or_default().replace('\\', "/").split('/').map(|x| x.trim()).filter(|x| !x.is_empty()).collect::<Vec<_>>().join("/");
        let protocol = match ty.as_str() {
            "Group" | "Folder" | "Customer" | "Site" | "Company" | "Device" | "Software" | "Database" | "Domain" | "Identity" | "Workstation" | "Server" => {
                out.folders += 1;
                continue;
            }
            "SSHShell" | "Putty" | "SSHTunnel" | "SSH" => "ssh",
            "RDPConfigured" | "RDPFilename" | "RDP" => "rdp",
            "WebBrowser" | "Web" => "web",
            "Credential" | "Credentials" => "cred",
            other => {
                out.skipped.push(format!("{} ({other})", if name.is_empty() { "sin nombre" } else { &name }));
                continue;
            }
        };
        let url = child(n, &["Url", "URL", "Host"]).unwrap_or_default();
        let user = desc(n, &["Username", "UserName", "User"]).unwrap_or_default();
        let notes = child(n, &["Description"]).unwrap_or_default();
        let mut c = Conn {
            name: name.clone(),
            group: group.clone(),
            user,
            notes,
            protocol: protocol.into(),
            auth: "password".into(),
            kind: guess_kind(&name, &group).into(),
            ..Default::default()
        };
        match protocol {
            "ssh" => {
                let raw = desc(n, &["Host"]).unwrap_or(url);
                let (h, p) = split_port(&raw);
                c.host = h;
                c.port = desc(n, &["HostPort", "Port"]).and_then(|p| p.parse().ok()).or(p).unwrap_or(22);
                if c.kind == "mxone" {
                    // Las MX-ONE antiguas solo tienen algoritmos viejos.
                    c.legacy_algorithms = None;
                } else {
                    c.legacy_algorithms = Some(false);
                }
            }
            "rdp" => {
                let (h, p) = split_port(&url);
                c.host = h;
                c.port = desc(n, &["RDPPort", "Port"]).and_then(|p| p.parse().ok()).or(p).unwrap_or(3389);
            }
            "web" => {
                c.url = url.clone();
                c.host = url;
                c.port = 0;
            }
            _ => {
                c.host = if name.is_empty() { "credencial".into() } else { name.clone() };
                c.port = 0;
            }
        }
        if c.name.is_empty() {
            c.name = if c.host.is_empty() { c.url.clone() } else { c.host.clone() };
        }
        if c.host.is_empty() && c.url.is_empty() {
            out.skipped.push(format!("{} (sin equipo)", c.name));
            continue;
        }
        out.conns.push(c);
    }
    if out.conns.is_empty() && out.skipped.is_empty() && out.folders == 0 {
        return Err("El archivo no tiene conexiones de Remote Desktop Manager".into());
    }
    Ok(out)
}

/// Lee el archivo y devuelve lo que se importaría (la interfaz lo enseña antes).
#[tauri::command]
pub async fn import_rdm(path: String) -> CmdResult<RdmImport> {
    let bytes = std::fs::read(&path).map_err(|e| E::io(&path, e))?;
    let text = crate::encoding::decode(&bytes).text;
    parse(&text).map_err(E::msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<RDMExport>
  <Connections>
    <Connection>
      <ConnectionType>Group</ConnectionType>
      <Group>CLIENTE EJEMPLO</Group>
      <Name>CLIENTE EJEMPLO</Name>
    </Connection>
    <Connection>
      <ConnectionType>SSHShell</ConnectionType>
      <Group>CLIENTE EJEMPLO\MX-ONE</Group>
      <Name>MX-ONE LIM1</Name>
      <Description>Planta 2</Description>
      <Terminal>
        <Host>10.0.0.10</Host>
        <HostPort>2222</HostPort>
        <Username>mxone_admin</Username>
        <SafePassword>cifrado-no-se-importa</SafePassword>
      </Terminal>
    </Connection>
    <Connection>
      <ConnectionType>RDPConfigured</ConnectionType>
      <Group>CLIENTE EJEMPLO\Servidores</Group>
      <Name>MiCollab</Name>
      <Url>10.0.0.20:3390</Url>
      <RDP><UserName>admin</UserName></RDP>
    </Connection>
    <Connection>
      <ConnectionType>WebBrowser</ConnectionType>
      <Group>CLIENTE EJEMPLO</Group>
      <Name>SBC</Name>
      <Url>https://10.0.0.30:8443</Url>
    </Connection>
    <Connection>
      <ConnectionType>Credential</ConnectionType>
      <Name>Admin MX</Name>
      <Credentials><UserName>root</UserName><Password>no</Password></Credentials>
    </Connection>
    <Connection>
      <ConnectionType>VNC</ConnectionType>
      <Name>Consola</Name>
      <Url>10.0.0.40</Url>
    </Connection>
  </Connections>
</RDMExport>"#;

    #[test]
    fn parses_tree_and_types() {
        let r = parse(SAMPLE).unwrap();
        assert_eq!(r.folders, 1);
        assert_eq!(r.skipped, vec!["Consola (VNC)"]);
        assert_eq!(r.conns.len(), 4);
        let mx = &r.conns[0];
        assert_eq!(
            (mx.name.as_str(), mx.group.as_str(), mx.host.as_str(), mx.port, mx.user.as_str()),
            ("MX-ONE LIM1", "CLIENTE EJEMPLO/MX-ONE", "10.0.0.10", 2222, "mxone_admin")
        );
        assert_eq!(mx.kind, "mxone");
        assert_eq!(mx.notes, "Planta 2");
        assert!(mx.legacy());
        let rdp = &r.conns[1];
        assert_eq!((rdp.protocol.as_str(), rdp.host.as_str(), rdp.port, rdp.user.as_str()), ("rdp", "10.0.0.20", 3390, "admin"));
        assert_eq!(r.conns[2].url, "https://10.0.0.30:8443");
        assert_eq!((r.conns[3].protocol.as_str(), r.conns[3].user.as_str()), ("cred", "root"));
        // Ninguna contraseña llega a la conexión.
        let json = serde_json::to_string(&r.conns).unwrap();
        assert!(!json.contains("cifrado") && !json.contains("\"no\""));
    }

    #[test]
    fn bad_files() {
        assert!(parse("no es xml").is_err());
        assert!(parse("<a><b/></a>").is_err());
    }
}
