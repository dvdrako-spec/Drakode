//! Comprobar un hallazgo de «Trazas» desde el servidor, por la conexión SSH que
//! ya tiene Drakode: un ping y un sondeo SIP (OPTIONS), pequeños y del tamaño
//! del mensaje que no llegó. No instala nada ni cambia nada.

use crate::error::{CmdResult, E};
use crate::sftp::Sftp;
use serde::Serialize;
use std::net::IpAddr;
use std::time::Duration;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Outcome {
    Confirmado,
    Descartado,
    Duda,
}

#[derive(Serialize, Debug, Clone)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ProbeStep {
    pub label: String,
    /// `None`: no se ha podido probar.
    pub ok: Option<bool>,
    pub detail: String,
}

#[derive(Serialize, Debug, Clone)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ProbeResult {
    pub outcome: Outcome,
    pub title: String,
    pub text: String,
    pub steps: Vec<ProbeStep>,
}

/// Todo lo que entra es una IP y números ya comprobados: no hay nada que escapar.
/// Va por `bash`, que sabe mandar UDP sin más programas.
fn script(ip: IpAddr, port: u16, bytes: u16, split: bool) -> String {
    let frag = if split { "dont" } else { "do" };
    let host = if ip.is_ipv6() { format!("[{ip}]") } else { ip.to_string() };
    let mut s = format!("T={ip}; H='{host}'; P={port}; ");
    s += r#"p(){ k=$1; shift; command -v ping >/dev/null 2>&1 || return; if ping -n -c 3 -i 0.3 -W 2 "$@" $T >/dev/null 2>&1; then echo "$k ok"; else echo "$k no"; fi; }; "#;
    // «dd» junta el mensaje en un solo datagrama; bash lo mandaría por líneas.
    s += r#"s(){ command -v timeout >/dev/null 2>&1 || return; me=$(ip route get $T 2>/dev/null | sed -n 's/.* src \([^ ]*\).*/\1/p' | head -1); me=${me:-127.0.0.1}; id=$RANDOM$RANDOM; n=$(printf '\r\n'x); n=${n%x}; a="OPTIONS sip:$H:$P SIP/2.0${n}Via: SIP/2.0/UDP $me:9;rport;branch=z9hG4bK$id${n}Max-Forwards: 70${n}From: <sip:drakode@$me>;tag=$id${n}To: <sip:$H:$P>${n}Call-ID: $id@drakode${n}CSeq: 1 OPTIONS${n}Contact: <sip:drakode@$me>${n}"; z="Content-Length: 0${n}${n}"; l=$(( $2 - ${#a} - ${#z} - 13 )); if [ $l -gt 0 ]; then a="${a}X-Relleno: $(printf "%${l}s" '' | tr ' ' p)${n}"; fi; exec 3<>/dev/udp/$T/$P || return; printf %s "$a$z" | dd bs=8192 count=1 iflag=fullblock 2>/dev/null >&3; r=$(timeout 3 dd bs=8192 count=1 <&3 2>/dev/null | head -1 | tr -cd 'A-Za-z0-9/. ' | cut -c1-60); exec 3>&-; case $r in SIP/2.0*) echo "$1 ok $r";; *) echo "$1 no";; esac; }; "#;
    s += "p ping -s 56; ";
    if bytes > 0 {
        s += &format!("p pingbig -M {frag} -s {bytes}; ");
    }
    if port > 0 {
        s += "s sip 0; ";
        if bytes > 0 {
            s += &format!("s sipbig {bytes}; ");
        }
    }
    format!("LC_ALL=C bash -c {} 2>/dev/null", crate::admin::quote(&s))
}

/// Qué demuestran las respuestas. `bytes` a cero: solo se preguntaba si llega.
fn read(out: &str, ip: IpAddr, port: u16, bytes: u16) -> ProbeResult {
    let find = |k: &str| out.lines().filter_map(|l| l.split_once(' ')).find(|x| x.0 == k).map(|x| x.1.trim());
    let ok = |k: &str| find(k).map(|v| v.starts_with("ok"));
    let mut steps = Vec::new();
    let mut step = |key: &str, label: String| {
        let detail = find(key).and_then(|v| v.strip_prefix("ok ")).unwrap_or_default();
        steps.push(ProbeStep { label, ok: ok(key), detail: detail.into() });
    };
    step("ping", "Ping pequeño".into());
    if bytes > 0 {
        step("pingbig", format!("Ping de {} bytes", u32::from(bytes) + 28));
    }
    if port > 0 {
        step("sip", "SIP pequeño (OPTIONS)".into());
        if bytes > 0 {
            step("sipbig", format!("SIP de {} bytes (OPTIONS)", u32::from(bytes) + 28));
        }
    }
    let (ping, big, sip, sip_big) = (ok("ping"), ok("pingbig"), ok("sip"), ok("sipbig"));
    let (yes, no) = (Some(true), Some(false));
    let (outcome, title, text) = if ping != yes && sip != yes && big != yes && sip_big != yes {
        (
            Outcome::Duda,
            "No contesta a nada".to_string(),
            format!("{ip} no contesta desde este servidor. Puede estar apagado, sin red, o con el ping y los sondeos bloqueados."),
        )
    } else if bytes == 0 && sip == yes {
        (
            Outcome::Descartado,
            "Ahora sí contesta".into(),
            format!("{ip} contesta a SIP desde este servidor: ida y vuelta funcionan en este momento. Si sigue fallando, es a ratos o depende del mensaje."),
        )
    } else if bytes == 0 {
        (Outcome::Duda, "Está encendido, pero no contesta a SIP".into(), format!("La red llega hasta {ip} y vuelve. A SIP no contesta, aunque hay teléfonos que no responden a los sondeos: mira si pasa lo mismo con uno que funcione."))
    } else if sip_big == yes {
        (Outcome::Descartado, "El tamaño no es la causa".into(), format!("{ip} contesta a un SIP igual de grande que el que falló."))
    } else if ping == yes && big == no && !(sip == yes && sip_big == no) {
        // Solo lo dice el ping, y hay cortafuegos que tiran los pings grandes.
        (Outcome::Confirmado, "Muy probable: los mensajes grandes no llegan".into(), format!("{ip} contesta al ping pequeño y no al de {} bytes. Lo normal es que sea el MTU de esa red, aunque algún cortafuegos tira solo los pings grandes. Para salir de dudas, pasa el equipo a SIP por TCP y repite la llamada.", u32::from(bytes) + 28))
    } else if sip == yes && sip_big == no {
        (
            Outcome::Confirmado,
            "Confirmado: los mensajes grandes no llegan".into(),
            format!(
                "{ip} contesta a un SIP pequeño y no a uno de {} bytes. Hay que ajustar el MTU de esa red o pasar el equipo a SIP por TCP.",
                u32::from(bytes) + 28
            ),
        )
    } else if big == yes {
        (Outcome::Descartado, "El tamaño no parece la causa".into(), format!("Un ping de ese tamaño llega a {ip} y vuelve."))
    } else {
        (Outcome::Duda, "No basta para saberlo".into(), "Faltan pruebas que este servidor no ha podido hacer.".into())
    };
    ProbeResult { outcome, title, text, steps }
}

/// Lo que se va a ejecutar, para poder verlo antes.
#[tauri::command]
pub async fn trace_probe_script(ip: IpAddr, port: u16, bytes: u16, split: bool) -> CmdResult<String> {
    Ok(script(ip, port, bytes.min(8000), split))
}

/// `id`: la conexión SSH desde la que se prueba.
#[tauri::command]
pub async fn trace_probe(state: tauri::State<'_, Sftp>, id: String, ip: IpAddr, port: u16, bytes: u16, split: bool) -> CmdResult<ProbeResult> {
    let l = state.get(&id).await?;
    if l.windows {
        return Err(E::msg("Esta prueba necesita un servidor Linux"));
    }
    let bytes = bytes.min(8000);
    let r = crate::sftp::exec(&l, &script(ip, port, bytes, split), Duration::from_secs(40)).await?;
    if !r.output.lines().any(|l| l.contains(" ok") || l.contains(" no")) {
        return Err(E::msg("El servidor no tiene lo necesario para hacer la prueba (bash y ping)"));
    }
    Ok(read(&r.output, ip, port, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(out: &str, bytes: u16) -> Outcome {
        read(out, "10.20.9.9".parse().unwrap(), 5060, bytes).outcome
    }

    #[test]
    fn what_each_answer_proves() {
        assert_eq!(at("ping ok\npingbig no\nsip ok SIP/2.0 200 OK\nsipbig no\n", 1461), Outcome::Confirmado);
        // Con solo el ping no se da por confirmado.
        assert!(read("ping ok\npingbig no\nsip no\nsipbig no\n", "10.20.9.9".parse().unwrap(), 5060, 1461).title.starts_with("Muy probable"));
        // Bloquean el ping, pero el SIP lo dice.
        assert_eq!(at("ping no\npingbig no\nsip ok SIP/2.0 200 OK\nsipbig no\n", 1461), Outcome::Confirmado);
        // El ping grande está bloqueado, pero un SIP igual sí llega.
        assert_eq!(at("ping ok\npingbig no\nsip ok SIP/2.0 200 OK\nsipbig ok SIP/2.0 200 OK\n", 1461), Outcome::Descartado);
        assert_eq!(at("ping ok\npingbig ok\nsip no\nsipbig no\n", 1461), Outcome::Descartado);
        assert_eq!(at("ping no\npingbig no\nsip no\nsipbig no\n", 1461), Outcome::Duda);
        assert_eq!(at("ping ok\nsip no\n", 0), Outcome::Duda);
        assert_eq!(at("ping ok\nsip ok SIP/2.0 404 Not Found\n", 0), Outcome::Descartado);
    }

    /// Contra un equipo de mentira que solo contesta a los mensajes pequeños.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_script_sends_one_whole_message() {
        let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        s.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
        let port = s.local_addr().unwrap().port();
        let run = std::thread::spawn(move || {
            std::process::Command::new("sh").arg("-c").arg(script("127.0.0.1".parse().unwrap(), port, 1461, false)).output().unwrap()
        });
        let mut b = [0u8; 4096];
        let mut sizes = Vec::new();
        for _ in 0..2 {
            let (n, from) = s.recv_from(&mut b).unwrap();
            assert!(b[..n].starts_with(b"OPTIONS sip:127.0.0.1") && b[..n].ends_with(b"\r\n\r\n"), "{}", String::from_utf8_lossy(&b[..n]));
            sizes.push(n);
            if n < 1000 {
                s.send_to(b"SIP/2.0 200 OK\r\nContent-Length: 0\r\n\r\n", from).unwrap();
            }
        }
        assert_eq!(sizes[1], 1461);
        let out = String::from_utf8(run.join().unwrap().stdout).unwrap();
        assert!(out.contains("sip ok SIP/2.0 200 OK") && out.contains("sipbig no"), "{out}");
    }
}
