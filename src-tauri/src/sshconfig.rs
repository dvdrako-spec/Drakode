//! Lectura de ~/.ssh/config para importar servidores.

use serde::Serialize;

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct SshHost {
    pub alias: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub identity_file: Option<String>,
}

/// Interpreta un ssh config. Ignora patrones con comodines (Host *) salvo para
/// aplicar sus valores por defecto (User, Port, IdentityFile).
pub fn parse(text: &str, home: &str) -> Vec<SshHost> {
    struct Block {
        patterns: Vec<String>,
        opts: Vec<(String, String)>,
    }
    let mut blocks: Vec<Block> = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (key, value) = match line.split_once(|c: char| c.is_whitespace() || c == '=') {
            Some((k, v)) => (k.trim().to_lowercase(), v.trim().trim_start_matches('=').trim().trim_matches('"').to_string()),
            None => continue,
        };
        if key == "host" {
            blocks.push(Block { patterns: value.split_whitespace().map(String::from).collect(), opts: vec![] });
        } else if key == "match" {
            // Bloques Match no se soportan: se ignoran sus opciones.
            blocks.push(Block { patterns: vec![], opts: vec![] });
        } else if let Some(b) = blocks.last_mut() {
            b.opts.push((key, value));
        }
    }

    let wildcard = |p: &str| p.contains('*') || p.contains('?') || p.starts_with('!');
    let glob_match = |pat: &str, name: &str| -> bool {
        // comodines simples * y ?
        fn m(p: &[u8], n: &[u8]) -> bool {
            match (p.first(), n.first()) {
                (None, None) => true,
                (Some(b'*'), _) => m(&p[1..], n) || (!n.is_empty() && m(p, &n[1..])),
                (Some(b'?'), Some(_)) => m(&p[1..], &n[1..]),
                (Some(a), Some(b)) if a.eq_ignore_ascii_case(b) => m(&p[1..], &n[1..]),
                _ => false,
            }
        }
        m(pat.as_bytes(), name.as_bytes())
    };

    let mut out = Vec::new();
    for b in &blocks {
        for alias in b.patterns.iter().filter(|p| !wildcard(p)) {
            // OpenSSH: el primer valor encontrado gana, recorriendo bloques en orden.
            let mut host = None;
            let mut port = None;
            let mut user = None;
            let mut ident = None;
            for b2 in &blocks {
                let applies = b2.patterns.iter().any(|p| !p.starts_with('!') && glob_match(p, alias))
                    && !b2.patterns.iter().any(|p| p.starts_with('!') && glob_match(&p[1..], alias));
                if !applies {
                    continue;
                }
                for (k, v) in &b2.opts {
                    match k.as_str() {
                        "hostname" if host.is_none() => host = Some(v.clone()),
                        "port" if port.is_none() => port = v.parse::<u16>().ok(),
                        "user" if user.is_none() => user = Some(v.clone()),
                        "identityfile" if ident.is_none() => ident = Some(expand_home(v, home)),
                        _ => {}
                    }
                }
            }
            out.push(SshHost {
                alias: alias.clone(),
                host: host.unwrap_or_else(|| alias.clone()),
                port: port.unwrap_or(22),
                user: user.unwrap_or_default(),
                identity_file: ident,
            });
        }
    }
    out
}

fn expand_home(p: &str, home: &str) -> String {
    let p = p.replace("%d", home);
    let expanded = if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        format!("{home}{}{rest}", std::path::MAIN_SEPARATOR)
    } else {
        p
    };
    if cfg!(windows) { expanded.replace('/', "\\") } else { expanded }
}

#[tauri::command]
pub async fn import_ssh_config() -> crate::error::CmdResult<Vec<SshHost>> {
    let home = dirs::home_dir().unwrap_or_default();
    let path = home.join(".ssh").join("config");
    let text = std::fs::read_to_string(&path)
        .map_err(|e| crate::error::E::io(&path.to_string_lossy(), e))?;
    Ok(parse(&text, &home.to_string_lossy()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hosts_and_defaults() {
        let cfg = "# trabajo\nHost web-prod\n    HostName 10.0.0.12\n    User deploy\n    Port 22\n    IdentityFile ~/.ssh/id_ed25519\n\nHost base-datos mx\n  HostName=10.0.0.30\n\nHost *\n  User admin\n  Port 2222\n";
        let v = parse(cfg, "/home/u");
        assert_eq!(v.len(), 3);
        assert_eq!(v[0].alias, "web-prod");
        assert_eq!(v[0].host, "10.0.0.12");
        assert_eq!(v[0].user, "deploy");
        assert_eq!(v[0].port, 22);
        assert!(v[0].identity_file.as_ref().unwrap().ends_with("id_ed25519"));
        assert_eq!(v[1].host, "10.0.0.30");
        assert_eq!(v[1].user, "admin");
        assert_eq!(v[1].port, 2222);
        assert_eq!(v[2].alias, "mx");
        assert_eq!(v[2].host, "10.0.0.30");
    }
}
