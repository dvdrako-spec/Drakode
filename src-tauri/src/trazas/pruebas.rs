use super::generador::*;
use super::tipos::*;
use super::{analyze_reader, captura::Reader, Fallo, Query, Trace};
use std::io::Write;
use std::sync::atomic::AtomicBool;

mod reparto;
mod resultado;

fn read(b: Vec<u8>) -> Result<Trace, Fallo> {
    let size = b.len() as u64;
    analyze_reader(Reader::new(Box::new(std::io::Cursor::new(b)), size)?, &AtomicBool::new(false), |_| {})
}

fn run(f: impl FnOnce(&mut Cap)) -> Trace {
    let mut c = Cap::new(Link::Eth);
    f(&mut c);
    read(c.pcap()).unwrap()
}

fn row<'a>(t: &'a Trace, id: &str) -> &'a CallRow {
    t.summary.calls.iter().find(|c| c.call_id == id).unwrap_or_else(|| panic!("falta la llamada {id}"))
}

fn detail(t: &Trace, id: &str) -> CallDetail {
    t.call(row(t, id).index).unwrap()
}

/// Códigos de una llamada; con «?» los que no son concluyentes.
fn codes(t: &Trace, id: &str) -> Vec<String> {
    detail(t, id).findings.iter().map(|f| format!("{}{}", f.code, if f.conclusive { "" } else { "?" })).collect()
}

fn warned(t: &Trace, code: &str) -> bool {
    t.summary.warnings.iter().any(|w| w.code == code)
}

// ---------- los 21 escenarios del motor previo ----------

fn check_all(t: &Trace, how: &str) {
    use Verdict::*;
    let want: [(&str, &[&str], Verdict, &str); 21] = [
        ("ok-1", &[], Ok, "Contestada"),
        ("oneway-1", &["AUDIO_UN_SENTIDO"], Problema, "Contestada"),
        // Un lado entero en silencio se demuestra, pero puede ser un micrófono apagado.
        ("silence-1", &["AUDIO_MUDO"], Aviso, "Contestada"),
        ("busy-1", &["SIP_486"], Aviso, "Ocupada"),
        ("503-1", &["SIP_503"], Problema, "Error 503"),
        ("404-1", &["SIP_404"], Problema, "Error 404"),
        ("noresp-1", &["SIN_RESPUESTA"], Problema, "Sin respuesta"),
        ("noack-1", &["ACK_PERDIDO", "SIN_AUDIO"], Problema, "Contestada"),
        // Anuncia una IP privada, pero el audio llega y suena en los dos sentidos.
        ("nat-1", &[], Ok, "Contestada"),
        ("loss-1", &["PERDIDA"], Problema, "Contestada"),
        ("jitter-1", &["JITTER"], Aviso, "Contestada"),
        ("jitter-2", &["JITTER"], Problema, "Contestada"),
        ("burst-1", &["PERDIDA"], Aviso, "Contestada"),
        // Se demuestra que llega otro códec, no que deje de oírse.
        ("codec-1", &["CODEC_DISTINTO"], Aviso, "Contestada"),
        ("stop-1", &["AUDIO_SE_CORTA"], Problema, "Contestada"),
        ("hold-1", &[], Ok, "Contestada"),
        ("frag-1", &[], Ok, "Contestada"),
        ("reg-ok", &[], Ok, "Correcta"),
        ("reg-403", &["SIP_403"], Problema, "Rechazada"),
        ("tcp-1", &[], Ok, "Contestada"),
        // Cifrada: el audio llega, pero no se puede saber si suena.
        ("srtp-1", &["FALTA_POR_VER?"], NoConcluyente, "Contestada"),
    ];
    assert_eq!(t.summary.calls.len(), want.len(), "{how}");
    for (id, found, verdict, state) in want {
        let r = row(t, id);
        assert_eq!(codes(t, id), found, "{how}: {id}");
        assert_eq!((r.verdict, r.state.as_str()), (verdict, state), "{how}: {id}");
    }
    assert!(warned(t, "SRTP"));
}

#[test]
fn scenarios() {
    for (link, name) in [(Link::Eth, "ethernet"), (Link::Vlan, "vlan"), (Link::Sll, "cooked v1"), (Link::Sll2, "cooked v2"), (Link::Raw, "ip")] {
        let t = read(all(link).pcap()).unwrap();
        check_all(&t, name);
        assert_eq!(t.summary.format, "pcap");
        assert_eq!(t.summary.warnings.len(), 1, "{name}: {:?}", t.summary.warnings);
    }
    let ng = all(Link::Eth).pcapng(0);
    let t = read(ng.clone()).unwrap();
    check_all(&t, "pcapng");
    assert!((t.summary.start - T0).abs() < 1e-3);
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&ng).unwrap();
    let t = read(gz.finish().unwrap()).unwrap();
    check_all(&t, "pcapng.gz");
    assert_eq!(t.summary.format, "pcapng.gz");
}

// ---------- cada regla: el caso que salta y el parecido que no ----------

#[test]
fn no_answer() {
    let t = run(|c| unanswered(c, T0, "x", 4));
    assert_eq!(codes(&t, "x"), ["SIN_RESPUESTA"]);
    let f = &detail(&t, "x").findings[0];
    assert_eq!((f.frames.as_slice(), f.escalate), ([1, 2, 3, 4].as_slice(), true));
    // Un solo INVITE: la respuesta pudo ir por otro lado.
    let t = run(|c| {
        unanswered(c, T0, "x", 1);
        failed(c, T0 + 20.0, "y", "486 Busy Here");
    });
    assert_eq!(codes(&t, "x"), ["SIN_RESPUESTA?"]);
    assert_eq!(row(&t, "x").verdict, Verdict::NoConcluyente);
    // El destino dice que ahí no escucha nadie: basta con uno.
    let t = run(|c| {
        unanswered(c, T0, "x", 1);
        c.refuse(T0 + 0.01, (PBX, 5060), (PHONE, 5060));
    });
    assert_eq!(codes(&t, "x"), ["SIN_RESPUESTA"]);
    assert_eq!(detail(&t, "x").findings[0].frames, [1, 2]);
}

#[test]
fn stuck_in_trying() {
    let trying = |wait: f64, ring: bool| {
        run(|c| {
            let inv = req("x", "INVITE", 1, "");
            c.udp(T0, (PHONE, 5060), (PBX, 5060), &inv.bytes());
            c.udp(T0 + 0.01, (PBX, 5060), (PHONE, 5060), &resp(&inv, "100 Trying", "").bytes());
            if ring {
                c.udp(T0 + 0.3, (PBX, 5060), (PHONE, 5060), &resp(&inv, "180 Ringing", "b1").bytes());
            }
            c.udp(T0 + wait, (PHONE, 9), (PBX, 9), b"otra cosa");
        })
    };
    assert_eq!(codes(&trying(40.0, false), "x"), ["SIN_RESPUESTA"]);
    assert_eq!(codes(&trying(5.0, false), "x"), ["FALTA_POR_VER?"]);
    // Sonando 40 s: nadie lo coge, que no es un fallo, pero no se ve cómo acaba.
    assert_eq!(codes(&trying(40.0, true), "x"), ["FALTA_POR_VER?"]);
}

#[test]
fn duplicated_by_the_capture() {
    // Con «any» o un puerto espejo, cada paquete sale dos veces.
    let t = run(|c| {
        call(c, T0, &talk("x"));
        let copy: Vec<_> = c.frames.iter().map(|(t, f)| (t + 0.0002, f.clone())).collect();
        c.frames.extend(copy);
    });
    assert!(codes(&t, "x").is_empty(), "{:?}", codes(&t, "x"));
    let s = &detail(&t, "x").streams;
    assert_eq!((s.len(), s[0].packets, s[0].loss), (2, 400, 0.0));
}

#[test]
fn errors() {
    let one = |code: &str| codes(&run(|c| failed(c, T0, "x", code)), "x");
    assert_eq!(one("488 Not Acceptable Here"), ["SIP_488"]);
    assert_eq!(one("555 Raro"), ["SIP_555"]);
    // Rechazada primero y aceptada al repetir: no es un fallo.
    let t = run(|c| {
        failed(c, T0, "x", "488 Not Acceptable Here");
        let mut inv = req("x", "INVITE", 2, "");
        inv.body = sdp(PHONE, PORT_A, &[8], "", false);
        c.udp(T0 + 1.0, (PHONE, 5060), (PBX, 5060), &inv.bytes());
        c.udp(T0 + 1.1, (PBX, 5060), (PHONE, 5060), &resp(&inv, "200 OK", "b1").bytes());
        c.udp(T0 + 1.2, (PHONE, 5060), (PBX, 5060), &req("x", "ACK", 2, "b1").bytes());
        bye(c, T0 + 2.0, "x", PHONE);
    });
    assert_eq!(codes(&t, "x"), ["LLAMADA_CORTA?"]);
    // El registro pide más plazo y se repite bien.
    let t = run(|c| {
        for (n, code) in [(1, "423 Interval Too Brief"), (2, "200 OK")] {
            let r = req("x", "REGISTER", n, "");
            c.udp(T0 + f64::from(n), (PHONE, 5060), (PBX, 5060), &r.bytes());
            c.udp(T0 + f64::from(n) + 0.1, (PBX, 5060), (PHONE, 5060), &resp(&r, code, "b1").bytes());
        }
    });
    assert!(codes(&t, "x").is_empty(), "{:?}", codes(&t, "x"));
    // Colgar antes de que contesten.
    let t = run(|c| {
        failed(c, T0, "x", "487 Request Terminated");
        let k = req("x", "CANCEL", 1, "");
        c.udp(T0 + 0.1, (PHONE, 5060), (PBX, 5060), &k.bytes());
        c.udp(T0 + 0.11, (PBX, 5060), (PHONE, 5060), &resp(&k, "200 OK", "b1").bytes());
    });
    assert_eq!((row(&t, "x").verdict, row(&t, "x").state.as_str()), (Verdict::Neutro, "Cancelada"));
}

#[test]
fn reason_goes_with_the_error() {
    let with = |reason: &str| {
        let t = run(|c| {
            let inv = req("x", "INVITE", 1, "");
            c.udp(T0, (PHONE, 5060), (PBX, 5060), &inv.bytes());
            let mut r = resp(&inv, "503 Service Unavailable", "b1");
            r.extra = format!("Reason: {reason}\r\n");
            c.udp(T0 + 0.1, (PBX, 5060), (PHONE, 5060), &r.bytes());
        });
        detail(&t, "x").findings[0].explanation.clone()
    };
    // La causa conocida se traduce; lo demás va tal cual.
    assert!(with("Q.850;cause=34;text=\"No circuit\"").contains("no hay canales libres (causa Q.850 34)"));
    assert!(with("Q.850;cause=199;text=\"<b>raro</b>\"").contains("cause=199;text=\"<b>raro</b>\""));
}

#[test]
fn login() {
    let t = run(|c| register(c, T0, "x", "401 Unauthorized"));
    assert_eq!(codes(&t, "x"), ["AUTENTICACION"]);
    assert_eq!(row(&t, "x").verdict, Verdict::Problema);
    let t = run(|c| register(c, T0, "x", "200 OK"));
    assert!(codes(&t, "x").is_empty());
    // Pide contraseña y nadie insiste: solo se afirma si se ha esperado.
    let asked = |wait: f64| {
        run(|c| {
            let r = req("x", "REGISTER", 1, "");
            c.udp(T0, (PHONE, 5060), (PBX, 5060), &r.bytes());
            c.udp(T0 + 0.1, (PBX, 5060), (PHONE, 5060), &resp(&r, "401 Unauthorized", "b1").bytes());
            c.udp(T0 + wait, (PHONE, 9), (PBX, 9), b"otra cosa");
        })
    };
    assert_eq!(codes(&asked(10.0), "x"), ["AUTENTICACION"]);
    assert_eq!(codes(&asked(0.5), "x"), ["AUTENTICACION?"]);
}

#[test]
fn stale_nonce_is_not_a_bad_password() {
    let with = |last: usize| {
        run(|c| {
            for (n, code, stale) in [(1u32, "401 Unauthorized", "false"), (2, "401 Unauthorized", "true"), (3, "200 OK", "")].into_iter().take(last) {
                let mut r = req("x", "REGISTER", n, "");
                if n > 1 {
                    r.extra = "Authorization: Digest username=\"101\"\r\n".into();
                }
                let t = T0 + f64::from(n);
                c.udp(t, (PHONE, 5060), (PBX, 5060), &r.bytes());
                let mut a = resp(&r, code, "b1");
                a.extra = format!("WWW-Authenticate: Digest realm=\"ejemplo\", stale={stale}\r\n");
                c.udp(t + 0.1, (PBX, 5060), (PHONE, 5060), &a.bytes());
            }
        })
    };
    assert!(codes(&with(3), "x").is_empty());
    assert_eq!(codes(&with(2), "x"), ["AUTENTICACION?"]);
}

#[test]
fn lost_ack_explains_the_rest() {
    let t = run(|c| {
        call(c, T0, &talk("buena"));
        no_ack(c, T0 + 60.0, "x", 7, None, Some(33.0));
    });
    let d = detail(&t, "x");
    // Una causa arriba y lo demás colgando de ella.
    assert_eq!(d.findings[0].code, "ACK_PERDIDO");
    assert!(d.findings[1..].iter().all(|f| f.parent == "ACK_PERDIDO"), "{:?}", codes(&t, "x"));
    assert!(codes(&t, "x").contains(&"CORTE_SIN_ACK".to_string()));
    assert_eq!(row(&t, "x").headline, d.findings[0].title);
    // El ACK se ve pasar, pero el 200 OK sigue repitiéndose.
    let t = run(|c| no_ack(c, T0, "x", 6, Some(1.02), None));
    assert_eq!(codes(&t, "x")[0], "ACK_PERDIDO");
    // Se repite una vez y para: el ACK llegó tarde.
    let t = run(|c| no_ack(c, T0, "x", 2, Some(1.6), Some(3.5)));
    assert_eq!(codes(&t, "x"), ["ACK_TARDE", "LLAMADA_CORTA?"]);
    // Lo mismo, sin que la captura llegue a ver ese ACK.
    let t = run(|c| no_ack(c, T0, "x", 2, None, Some(3.5)));
    assert_eq!(codes(&t, "x"), ["ACK_TARDE", "LLAMADA_CORTA?"]);
    // No se ve el ACK, pero tampoco se repite nada: fue por otro camino.
    let t = run(|c| no_ack(c, T0, "x", 1, None, Some(3.5)));
    assert_eq!(codes(&t, "x"), ["LLAMADA_CORTA?"]);
}

#[test]
fn no_audio() {
    let mute = Talk { up: None, down: None, ..talk("x") };
    // Sin nada de audio en la captura no se puede culpar a nadie.
    let t = run(|c| call(c, T0, &mute));
    assert_eq!(codes(&t, "x"), ["SIN_AUDIO?"]);
    assert_eq!(row(&t, "x").verdict, Verdict::NoConcluyente);
    // El audio de otros equipos tampoco dice nada de estos.
    let t = run(|c| {
        call(c, T0, &mute);
        voice(c, T0, 5.0, ("10.20.7.1", 4000), ("10.20.7.2", 4002), VOICE);
    });
    assert_eq!(codes(&t, "x"), ["SIN_AUDIO?"]);
    // Si se ve el de otra llamada de los mismos equipos, sí.
    let t = run(|c| {
        call(c, T0, &talk("otra"));
        call(c, T0 + 20.0, &mute);
    });
    assert_eq!(codes(&t, "x"), ["SIN_AUDIO"]);
    // O si el equipo rechaza el audio.
    let t = run(|c| {
        call(c, T0, &mute);
        c.refuse(T0 + 2.0, (GW, PORT_B), (PHONE, PORT_A));
    });
    assert_eq!(codes(&t, "x"), ["SIN_AUDIO"]);
    // Colgada al momento: no da tiempo, y eso es lo que se dice.
    let t = run(|c| call(c, T0, &Talk { secs: 1.0, ..mute.clone() }));
    assert_eq!(codes(&t, "x"), ["LLAMADA_CORTA?"]);
}

#[test]
fn one_way() {
    // La captura ve la señalización que llega al teléfono: vería su audio.
    let t = run(|c| call(c, T0, &Talk { down: None, ..talk("x") }));
    assert_eq!(codes(&t, "x"), ["AUDIO_UN_SENTIDO"]);
    let f = &detail(&t, "x").findings[0];
    assert!(f.title.contains("llamado"), "{}", f.title);
    let c = detail(&t, "x").checks;
    assert_eq!(c.iter().map(|x| x.state).collect::<Vec<_>>(), [Seen::Ok, Seen::Ok, Seen::Bad, Seen::Ok]);
    // El audio va a otra IP de la que no se ve nada más: puede ser la captura.
    let t = run(|c| {
        call(c, T0, &Talk { says: "10.20.9.9", up: None, down: None, ..talk("x") });
        voice(c, T0 + 1.05, 8.0, (GW, PORT_B), ("10.20.9.9", PORT_A), VOICE);
    });
    assert_eq!(codes(&t, "x"), ["AUDIO_UN_SENTIDO?"]);
    // Retenida desde el principio: un solo sentido es lo pactado.
    let t = run(|c| call(c, T0, &Talk { down: None, hold: Some(0.5), ..talk("x") }));
    assert_eq!(codes(&t, "x"), ["FALTA_POR_VER?"]);
}

#[test]
fn audio_stops() {
    let cut = |stop: f64| Talk { secs: 20.0, down: Some(Voice { stop, ..VOICE }), ..talk("x") };
    let t = run(|c| call(c, T0, &cut(8.0)));
    assert_eq!(codes(&t, "x"), ["AUDIO_SE_CORTA"]);
    assert_eq!(row(&t, "x").verdict, Verdict::Problema);
    // Dos segundos antes de colgar es normal.
    assert!(codes(&run(|c| call(c, T0, &cut(18.0))), "x").is_empty());
    // Retenida y recuperada sin que vuelva el audio: ahí sí hay fallo. El motor
    // previo dejaba de mirar toda la llamada en cuanto veía una retención.
    let t = run(|c| {
        call(c, T0, &Talk { hold: Some(4.0), ..cut(4.0) });
        hold(c, T0 + 7.0, "x", 3, "sendrecv", "sendrecv");
    });
    assert_eq!(codes(&t, "x"), ["AUDIO_SE_CORTA"]);
    let h = detail(&t, "x").holds;
    assert_eq!(h.len(), 1);
    assert!((h[0].1 - h[0].0 - 1.95).abs() < 0.01, "{h:?}");
    // Los dos a la vez: aviso, sin señalar a ninguno.
    let t = run(|c| call(c, T0, &Talk { up: Some(Voice { stop: 8.0, ..VOICE }), ..cut(8.0) }));
    assert_eq!((codes(&t, "x"), row(&t, "x").verdict), (vec!["AUDIO_SE_CORTA".to_string()], Verdict::Aviso));
    // Supresión de silencio: lo último es ruido de confort.
    let t = run(|c| {
        call(c, T0, &Talk { down: None, ..cut(8.0) });
        for i in 0..400u16 {
            let pt = if i == 399 { 13 } else { 8 };
            c.udp(T0 + 1.05 + f64::from(i) * 0.02, (GW, PORT_B), (PHONE, PORT_A), &rtp(i, u32::from(i) * 160, 7, pt, &[1; 160]));
        }
    });
    assert!(codes(&t, "x").is_empty(), "{:?}", codes(&t, "x"));
}

#[test]
fn loss_and_jitter() {
    let with = |v: Voice| codes(&run(|c| call(c, T0, &Talk { secs: 20.0, up: Some(v), ..talk("x") })), "x");
    assert_eq!(with(Voice { loss: 3.0, ..VOICE }), ["PERDIDA"]);
    assert!(with(Voice { loss: 0.3, ..VOICE }).is_empty());
    assert_eq!(with(Voice { jitter: 0.12, ..VOICE }), ["JITTER"]);
    assert!(with(Voice { jitter: 0.03, ..VOICE }).is_empty());
    // La numeración da la vuelta: no falta nada.
    assert!(with(Voice { seq: 65_300, ..VOICE }).is_empty());
    // Si la captura misma perdió paquetes, no se puede culpar a la red.
    let mut c = Cap::new(Link::Eth);
    call(&mut c, T0, &Talk { up: Some(Voice { loss: 8.0, ..VOICE }), ..talk("x") });
    let t = read(c.pcapng(500)).unwrap();
    assert_eq!(codes(&t, "x"), ["PERDIDA?"]);
    assert!(warned(&t, "CAPTURA_PIERDE"));
}

#[test]
fn one_sided_capture() {
    let t = run(|c| {
        call(c, T0, &talk("x"));
        // Solo lo que sale del teléfono.
        c.frames.retain(|(_, f)| f[26..30] == [10, 20, 0, 11]);
    });
    assert_eq!(codes(&t, "x"), ["SOLO_UN_LADO?"]);
    assert_eq!(row(&t, "x").verdict, Verdict::NoConcluyente);
    assert!(warned(&t, "SOLO_UN_LADO"));
}

#[test]
fn both_legs_share_direct_audio() {
    // La central anuncia a cada lado la dirección del otro: un flujo, dos llamadas.
    let t = run(|c| {
        call(c, T0, &talk("a"));
        call(c, T0 + 0.1, &Talk { up: None, down: None, ..talk("b") });
    });
    assert!(codes(&t, "a").is_empty() && codes(&t, "b").is_empty(), "{:?}", codes(&t, "b"));
    assert_eq!(detail(&t, "b").streams.len(), 2);
}

#[test]
fn same_port_in_the_next_call() {
    // Sin BYE a la vista, el audio de la siguiente no es de la anterior.
    let t = run(|c| {
        call(c, T0, &Talk { bye: false, ..talk("a") });
        call(c, T0 + 30.0, &talk("b"));
    });
    assert_eq!((detail(&t, "a").streams.len(), detail(&t, "b").streams.len()), (2, 2));
    // Se vio el ACK y no el final: el audio se para y la captura sigue.
    assert_eq!(codes(&t, "a"), ["AUDIO_SE_CORTA"]);
    assert!(codes(&t, "b").is_empty(), "{:?}", codes(&t, "b"));
}

#[test]
fn detail_on_demand() {
    let t = run(|c| call(c, T0, &talk("x")));
    let d = detail(&t, "x");
    assert_eq!(d.messages.iter().map(|m| m.label.as_str()).collect::<Vec<_>>(), ["INVITE", "100 Trying", "180 Ringing", "200 OK", "ACK", "BYE", "200 OK"]);
    assert_eq!(d.messages[0].sdp, format!("{PHONE}:{PORT_A} PCMA"));
    assert_eq!(d.parties.iter().map(|p| p.role.as_str()).collect::<Vec<_>>(), ["Origen", "Destino"]);
    assert_eq!((d.streams.len(), d.streams[0].codec.as_str()), (2, "PCMA"));
    assert!(t.message(0, 1).unwrap().starts_with("INVITE sip:202@"));
    assert!(t.message(0, 0).is_none() && t.message(0, 99).is_none() && t.message(9, 1).is_none() && t.call(9).is_none());
}

#[test]
fn ipv6() {
    let v6 = |src: u8, dst: u8, u: &[u8]| {
        let mut b = vec![0x60, 0, 0, 0];
        b.extend((u.len() as u16).to_be_bytes());
        b.extend([17, 64]);
        for x in [src, dst] {
            b.extend([0x20, 1, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, x]);
        }
        b.extend(u);
        b
    };
    let t = run(|c| {
        let inv = M { body: sdp("2001:db8::1", PORT_A, &[8], "", false).replace("IP4", "IP6"), ..req("x", "INVITE", 1, "") };
        c.ip(T0, v6(1, 2, &udp(5060, 5060, &inv.bytes())));
        let ok = M { body: sdp("2001:db8::2", PORT_B, &[8], "", false).replace("IP4", "IP6"), ..resp(&inv, "200 OK", "b1") };
        c.ip(T0 + 1.0, v6(2, 1, &udp(5060, 5060, &ok.bytes())));
        for i in 0..300u16 {
            let r = rtp(i, u32::from(i) * 160, 1, 8, &[1; 160]);
            c.ip(T0 + 1.1 + f64::from(i) * 0.02, v6(1, 2, &udp(PORT_A, PORT_B, &r)));
            c.ip(T0 + 1.1 + f64::from(i) * 0.02, v6(2, 1, &udp(PORT_B, PORT_A, &r)));
        }
        c.ip(T0 + 7.2, v6(1, 2, &udp(5060, 5060, &req("x", "BYE", 2, "b1").bytes())));
    });
    assert_eq!(codes(&t, "x"), ["SIN_RESPUESTA?"], "el BYE queda sin respuesta");
    assert_eq!(detail(&t, "x").streams.len(), 2);
    assert_eq!(row(&t, "x").ips, ["2001:db8::1", "2001:db8::2"]);
}

// ---------- archivos rotos ----------

#[test]
fn not_a_capture() {
    for b in [vec![], vec![0; 10], b"esto es un texto normal, no una captura de red".to_vec(), vec![0x1f, 0x8b, 8, 0, 0]] {
        assert!(matches!(read(b), Err(Fallo::NoEsCaptura)));
    }
}

#[test]
fn cut_file() {
    for full in [all(Link::Eth).pcap(), all(Link::Eth).pcapng(0)] {
        // El primer escenario cabe de sobra en 300 KB.
        for at in [300_000, 300_001, 300_007, 300_013] {
            let t = read(full[..at].to_vec()).unwrap();
            assert!(warned(&t, "ARCHIVO_CORTADO"), "{at}");
            assert_eq!(row(&t, "ok-1").verdict, Verdict::Ok);
        }
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&full).unwrap();
        let gz = gz.finish().unwrap();
        let t = read(gz[..gz.len() / 2].to_vec()).unwrap();
        assert!(warned(&t, "ARCHIVO_CORTADO"));
        assert_eq!(row(&t, "ok-1").verdict, Verdict::Ok);
    }
}

#[test]
fn jumps_over_a_broken_record() {
    let mut c = Cap::new(Link::Eth);
    call(&mut c, T0, &talk("x"));
    let good = c.pcap();
    let first = 24 + 16 + c.frames[0].1.len();
    // Largo imposible en el segundo registro: se busca el siguiente bueno.
    let mut bad = good.clone();
    bad[first + 8..first + 12].copy_from_slice(&[0xff; 4]);
    let t = read(bad).unwrap();
    assert!(warned(&t, "CORRUPTOS") && !warned(&t, "ARCHIVO_CORTADO"));
    assert_eq!(t.summary.packets as usize, c.frames.len() - 1);
    // Lo mismo en pcapng: el segundo paquete no dice bien su largo.
    let mut bad = c.pcapng(0);
    let head = 28 + 32;
    let second = head + 32 + c.frames[0].1.len().div_ceil(4) * 4;
    bad[second + 4..second + 8].copy_from_slice(&[0xff; 4]);
    let t = read(bad).unwrap();
    assert!(warned(&t, "CORRUPTOS") && !warned(&t, "ARCHIVO_CORTADO"));
    assert_eq!(t.summary.packets as usize, c.frames.len() - 1);
}

#[test]
fn short_packets() {
    let mut c = Cap::new(Link::Eth);
    call(&mut c, T0, &talk("x"));
    // Se guarde lo que se guarde de cada paquete, no se inventa un problema.
    for keep in (60..600).step_by(9) {
        let mut b = c.pcap()[..24].to_vec();
        for (ts, f) in &c.frames {
            let us = (ts * 1e6).round() as u64;
            let cap = f.len().min(keep);
            for v in [(us / 1_000_000) as u32, (us % 1_000_000) as u32, cap as u32, f.len() as u32] {
                b.extend(v.to_le_bytes());
            }
            b.extend(&f[..cap]);
        }
        let t = read(b).unwrap();
        assert!(keep > 96 || warned(&t, "RECORTADOS"));
        for r in &t.summary.calls {
            assert_ne!(r.verdict, Verdict::Problema, "con {keep} bytes: {:?}", t.call(r.index).unwrap().findings);
        }
    }
}

/// Nada de lo que venga en el archivo puede tumbar el programa.
#[test]
fn random_damage() {
    let mut c = Cap::new(Link::Eth);
    call(&mut c, T0, &Talk { secs: 1.5, split: true, hold: Some(0.5), ..talk("a") });
    over_tcp(&mut c, T0 + 5.0, "b");
    register(&mut c, T0 + 9.0, "c", "401 Unauthorized");
    c.refuse(T0 + 9.5, (GW, PORT_B), (PHONE, PORT_A));
    let files = [c.pcap(), c.pcapng(3)];
    let mut rng = Rng(7);
    for round in 0..400 {
        let mut b = files[round % 2].clone();
        // Unas veces pocos golpes; otras, un archivo casi irreconocible.
        for _ in 0..[4, 60, 2000][round % 3] {
            let at = rng.below(b.len());
            b[at] = rng.next() as u8;
        }
        if round % 5 == 0 {
            b.truncate(rng.below(b.len()));
        }
        if let Ok(t) = read(b) {
            for i in 0..t.summary.calls.len() as u32 {
                let d = t.call(i).unwrap();
                d.messages.iter().for_each(|m| assert!(t.message(i, m.n).is_some()));
            }
            serde_json::to_string(&t.summary).unwrap();
        }
    }
    // Y SIP roto a propósito, que el azar tarda en dar.
    for text in ["INVITE sip:", "SIP/2.0 ", "SIP/2.0 999999999999 x\r\n\r\n", "INVITE sip:x SIP/2.0\r\nCall-ID: a\r\nCSeq: 99999999999999\r\nContent-Length: 18446744073709551615\r\n\r\nv=0\r\nm=audio 99999 X 999 -1\r\nc=IN IP4 zz\r\na=rtpmap:\r\n", "ACK sip:x SIP/2.0\r\ni: a\r\nf: <<>;tag=\r\nt: \"\u{fffd}\"<sip:@@>\r\nv: ;branch\r\n\r\n"] {
        let t = run(|c| {
            c.udp(T0, (PHONE, 5060), (PBX, 5060), text.as_bytes());
            c.tcp(T0 + 1.0, (PHONE, 5060), (PBX, 5060), u32::MAX - 3, text.as_bytes());
        });
        (0..t.summary.calls.len() as u32).for_each(|i| assert!(t.call(i).is_some()));
    }
}

#[test]
fn cancel() {
    let b = all(Link::Eth).pcap();
    let r = analyze_reader(Reader::new(Box::new(std::io::Cursor::new(b)), 0).unwrap(), &AtomicBool::new(true), |_| {});
    assert!(matches!(r, Err(Fallo::Cancelado)));
}

/// La central recibe la llamada y la saca con otro Call-ID. `tries`: veces que
/// manda el INVITE; `code`: lo que le contestan ahí; `big`: INVITE partido.
fn two_legs(c: &mut Cap, t: f64, number: &str, tries: usize, code: Option<&str>, big: bool) {
    let inv = req("entra", "INVITE", 1, "");
    c.udp(t, (PHONE, 5060), (PBX, 5060), &inv.bytes());
    c.udp(t + 0.01, (PBX, 5060), (PHONE, 5060), &resp(&inv, "100 Trying", "").bytes());
    let mut out = M { first: format!("INVITE sip:{number}@{FAR} SIP/2.0"), from: "900", from_tag: "s1", ..req("sale", "INVITE", 7, "") };
    if big {
        out.extra = format!("X-Relleno: {}\r\n", "p".repeat(1500));
    }
    for dt in [0.03, 0.53, 1.53].iter().take(tries) {
        if big {
            c.split(t + dt, (PBX, 5060), (FAR, 5060), &out.bytes());
        } else {
            c.udp(t + dt, (PBX, 5060), (FAR, 5060), &out.bytes());
        }
    }
    if let Some(code) = code {
        c.udp(t + 0.2, (FAR, 5060), (PBX, 5060), &resp(&out, code, "f1").bytes());
    }
    let mut end = resp(&inv, "502 Bad Gateway", "b1");
    end.extra = "Reason: Q.850;cause=27;text=\"Destination out of order\"\r\n".into();
    c.udp(t + 1.03, (PBX, 5060), (PHONE, 5060), &end.bytes());
}

#[test]
fn next_leg_explains_the_error() {
    let t = run(|c| two_legs(c, T0, "202", 2, None, true));
    let d = detail(&t, "entra");
    let f = &d.findings[0];
    assert_eq!((f.code.as_str(), f.title.as_str()), ("SIP_502", "El siguiente equipo no contesta (502)"));
    for text in ["destino fuera de servicio (causa Q.850 27)", "10.20.9.9:5060", "2 veces", "partido en 2 paquetes", "no demostrada"] {
        assert!(f.explanation.contains(text), "falta «{text}»: {}", f.explanation);
    }
    assert_eq!((d.legs.len(), d.legs[0].index, d.legs[0].next), (1, row(&t, "sale").index, true));
    let out = detail(&t, "sale");
    assert_eq!(codes(&t, "sale"), ["SIN_RESPUESTA"]);
    assert!(out.findings[0].explanation.contains("devolvió un 502"));
    assert!(!out.legs[0].next);
    // Sin partir, no se habla de trozos.
    let t = run(|c| two_legs(c, T0, "202", 2, None, false));
    assert!(!detail(&t, "entra").findings[0].explanation.contains("partido"));
    // Un solo INVITE: la respuesta pudo no pasar por aquí, así que no se afirma.
    let t = run(|c| two_legs(c, T0, "202", 1, None, false));
    assert!(!detail(&t, "entra").findings[0].title.contains("no contesta"));
    assert_eq!(codes(&t, "sale"), ["SIN_RESPUESTA?"]);
    // El siguiente sí contesta: el error es suyo.
    let t = run(|c| two_legs(c, T0, "202", 1, Some("404 Not Found"), false));
    assert!(detail(&t, "entra").findings[0].explanation.contains("10.20.9.9 respondió 404"));
}

#[test]
fn unrelated_calls_are_not_joined() {
    // Otro número.
    let t = run(|c| two_legs(c, T0, "305", 2, None, false));
    assert!(detail(&t, "entra").legs.is_empty());
    // Dos llamadas al mismo número a la vez: no se sabe cuál de las dos sigue.
    let t = run(|c| {
        let other = M { from: "103", ..req("otra", "INVITE", 1, "") };
        c.udp(T0 - 0.1, ("10.20.0.12", 5060), (PBX, 5060), &other.bytes());
        two_legs(c, T0, "202", 2, None, false);
    });
    assert!(detail(&t, "entra").legs.is_empty() && detail(&t, "otra").legs.is_empty());
}

const FAR: &str = "10.20.9.9";

/// INVITE de unos `size` bytes de la centralita a un teléfono lejano, que se
/// repite `tries` veces; con `code`, contesta.
fn far_call(c: &mut Cap, t: f64, id: &str, size: usize, tries: usize, code: Option<&str>) {
    let mut m = req(id, "INVITE", 1, "");
    let base = m.bytes().len() + 28 + "X-Relleno: \r\n".len();
    m.extra = format!("X-Relleno: {}\r\n", "p".repeat(size - base));
    for dt in [0.0, 0.5, 1.5, 3.5].iter().take(tries) {
        c.whole(t + dt, (PBX, 5060), (FAR, 5060), &m.bytes());
    }
    if let Some(code) = code {
        c.udp(t + 0.1, (FAR, 5060), (PBX, 5060), &resp(&m, code, "f1").bytes());
    }
}

#[test]
fn too_big_for_the_path() {
    let main = |t: &Trace| detail(t, "grande").findings[0].clone();
    // El teléfono está vivo y no admite más de 1.400 bytes.
    let phone = |c: &mut Cap, mss| c.syn(T0 - 5.0, (FAR, 80), (PBX, 40000), mss);
    let t = run(|c| {
        phone(c, 1360);
        far_call(c, T0, "grande", 1489, 4, None);
    });
    let f = main(&t);
    assert_eq!((f.code.as_str(), f.conclusive), ("SIN_RESPUESTA", true));
    for text in ["4 veces", "no está apagado", "desde el puerto 80", "Lo más probable, sin estar demostrado", "Ocupa 1489 bytes", "paquetes de 1400"] {
        assert!(f.explanation.contains(text), "falta «{text}»: {}", f.explanation);
    }
    assert!(f.check[0].contains("ping -M do -s 1461 10.20.9.9"));
    // Sin saber cuánto admite, solo es posible.
    let f = main(&run(|c| far_call(c, T0, "grande", 1489, 4, None)));
    assert!(f.explanation.contains("causa posible, no demostrada") && f.explanation.contains("ningún paquete de 10.20.9.9"));
    // Cabe de sobra, o a ese teléfono ya le ha llegado otro igual: no es el tamaño.
    let small = run(|c| {
        phone(c, 1360);
        far_call(c, T0, "grande", 900, 4, None);
    });
    let passed = run(|c| {
        phone(c, 1360);
        far_call(c, T0 - 3.0, "otra", 1489, 1, Some("486 Busy Here"));
        far_call(c, T0, "grande", 1489, 4, None);
    });
    for t in [small, passed] {
        assert!(!main(&t).explanation.contains("partirse"), "{}", main(&t).explanation);
        assert!(!main(&t).check.iter().any(|x| x.contains("ping")));
    }
}

/// Un teléfono que se registra y repite `again` veces tras la respuesta.
fn repeats(c: &mut Cap, t: f64, id: &str, phone: &str, again: usize) {
    let r = req(id, "REGISTER", 1, "");
    c.udp(t, (phone, 5060), (PBX, 5060), &r.bytes());
    c.udp(t + 0.04, (PBX, 5060), (phone, 5060), &resp(&r, "200 OK", "p1").bytes());
    for dt in [0.5, 1.5, 3.5].iter().take(again) {
        c.udp(t + dt, (phone, 5060), (PBX, 5060), &r.bytes());
        c.udp(t + dt + 0.001, (PBX, 5060), (phone, 5060), &resp(&r, "200 OK", "p1").bytes());
    }
}

#[test]
fn answers_do_not_arrive() {
    let t = run(|c| {
        repeats(c, T0, "reg1", FAR, 2);
        repeats(c, T0 + 0.2, "reg2", "10.20.9.10", 2);
        far_call(c, T0 + 1.0, "llamada", 700, 1, None);
        c.udp(T0 + 9.0, (PHONE, 9), (PBX, 9), b"fin");
    });
    assert_eq!(codes(&t, "reg1"), ["RESPUESTA_NO_LLEGA"]);
    assert_eq!(row(&t, "reg1").verdict, Verdict::Problema);
    let net = t.summary.warnings.iter().find(|w| w.code == "RED_SIN_VUELTA").unwrap();
    assert!(net.title.contains("10.20.9.x") && net.explanation.contains("2 equipos") && !net.frames.is_empty());
    // La llamada a ese teléfono se explica con lo mismo.
    let f = &detail(&t, "llamada").findings[0];
    assert!(f.conclusive && f.explanation.contains("repite su REGISTER"), "{}", f.explanation);
    // Una repetición suelta es un paquete perdido, y uno solo no es la red.
    let t = run(|c| repeats(c, T0, "reg1", FAR, 1));
    assert!(codes(&t, "reg1").is_empty());
    let t = run(|c| {
        repeats(c, T0, "reg1", FAR, 2);
        repeats(c, T0, "reg2", "10.20.8.10", 2);
    });
    assert!(!warned(&t, "RED_SIN_VUELTA"));
}

#[test]
fn slow_answer_is_not_a_lost_one() {
    // Repite antes de que le contesten: la respuesta tardó, pero le llega.
    let t = run(|c| {
        let r = req("lento", "REGISTER", 1, "");
        for dt in [0.0, 0.5, 1.5] {
            c.udp(T0 + dt, (FAR, 5060), (PBX, 5060), &r.bytes());
        }
        c.udp(T0 + 1.6, (PBX, 5060), (FAR, 5060), &resp(&r, "200 OK", "p1").bytes());
    });
    assert!(codes(&t, "lento").is_empty());
}

#[test]
fn rang_before_busy() {
    let busy = |ring: bool| {
        run(|c| {
            let inv = req("ocupado", "INVITE", 1, "");
            c.udp(T0, (PHONE, 5060), (PBX, 5060), &inv.bytes());
            if ring {
                c.udp(T0 + 0.1, (PBX, 5060), (PHONE, 5060), &resp(&inv, "180 Ringing", "b1").bytes());
            }
            c.udp(T0 + 3.8, (PBX, 5060), (PHONE, 5060), &resp(&inv, "486 Busy Here", "b1").bytes());
        })
    };
    let f = detail(&busy(true), "ocupado").findings[0].clone();
    assert_eq!((f.title.as_str(), f.level), ("Sonó y después dio ocupado (486)", Level::Aviso));
    assert!(f.explanation.contains("Sonó 3,7 s"));
    assert_eq!(detail(&busy(false), "ocupado").findings[0].title, "Destino ocupado (486)");
}

/// Tiempo y memoria con unos 80 MB. A mano, en release:
/// `cargo test --release trazas::pruebas::medir_80mb -- --ignored --nocapture`
#[test]
#[ignore]
fn medir_80mb() {
    // Se mide en otro proceso: en este queda la memoria de generarla.
    const FILE: &str = "DRAKODE_TEST_TRAZA";
    if let Ok(path) = std::env::var(FILE) {
        let t0 = std::time::Instant::now();
        let t = super::analyze(std::path::Path::new(&path), &AtomicBool::new(false), |_| {}).unwrap();
        let took = t0.elapsed();
        let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
        let peak = status.lines().find(|l| l.starts_with("VmHWM")).unwrap_or("memoria: solo se mide en Linux");
        println!("{} paquetes, {} llamadas: {took:?}; {peak}", t.summary.packets, t.summary.calls.len());
        assert_eq!(t.summary.calls.len(), 160);
        assert!(t.summary.calls.iter().all(|c| c.verdict == Verdict::Ok));
        return;
    }
    let path = std::env::temp_dir().join(format!("drakode-80mb-{}.pcap", std::process::id()));
    let mut c = Cap::new(Link::Eth);
    let ids: Vec<String> = (0..160).map(|i| format!("llamada-{i}")).collect();
    for (i, id) in ids.iter().enumerate() {
        call(&mut c, T0 + i as f64 * 25.0, &Talk { secs: 23.0, ..talk(id) });
    }
    let b = c.pcap();
    println!("{} MB", b.len() / 1_000_000);
    std::fs::write(&path, b).unwrap();
    let me = std::env::current_exe().unwrap();
    let r = std::process::Command::new(me).args(["medir_80mb", "--ignored", "--nocapture"]).env(FILE, &path).status();
    let _ = std::fs::remove_file(&path);
    assert!(r.unwrap().success());
}

/// Rehace los datos con los que `tests/ui/trazas.mjs` prueba la pestaña:
/// `cargo test trazas::pruebas::datos_de_la_interfaz -- --ignored`
#[test]
#[ignore]
fn datos_de_la_interfaz() {
    let mut c = all(Link::Eth);
    no_ack(&mut c, T0 + 4000.0, "ack-perdido@ejemplo", 7, None, Some(32.0));
    two_legs(&mut c, T0 + 4100.0, "202", 2, None, true);
    // Otras dos con la misma avería, sondeos repetidos y un INVITE ilegible.
    failed(&mut c, T0 + 4200.0, "503-2", "503 Service Unavailable");
    failed(&mut c, T0 + 4210.0, "503-3", "503 Service Unavailable");
    c.udp(T0 + 4215.0, (PHONE, 5060), (PBX, 5060), b"INVITE sip:200@10.20.0.2 SIP/2.0\r\nVia: SIP/2.0/UDP");
    for n in 0..12 {
        let (id, at) = (format!("sondeo-{n}"), T0 + 4220.0 + 10.0 * f64::from(n));
        let r = req(&id, "OPTIONS", 1, "");
        c.udp(at, (PBX, 5060), (GW, 5060), &r.bytes());
        if n % 5 != 4 {
            c.udp(at + 0.01, (GW, 5060), (PBX, 5060), &resp(&r, "200 OK", "b1").bytes());
        }
    }
    let mut late = Cap::new(Link::Eth);
    resultado::ringing(&mut late, "cancelada@ejemplo", &[(0.05, "100 Trying")]);
    resultado::cancels(&mut late, "cancelada@ejemplo", 12.0, "");
    c.frames.extend(late.frames.into_iter().map(|(t, f)| (t + 4400.0, f)));
    let mut late = Cap::new(Link::Eth);
    resultado::ringing(&mut late, "suena@ejemplo", &[(0.05, "100 Trying"), (1.0, "180 Ringing")]);
    resultado::cancels(&mut late, "suena@ejemplo", 31.0, "");
    c.frames.extend(late.frames.into_iter().map(|(t, f)| (t + 4450.0, f)));
    let t = on_disk("interfaz", c.pcap());
    let mut calls = Vec::new();
    for r in &t.summary.calls {
        let d = t.call(r.index).unwrap();
        let texts: Vec<_> = d.messages.iter().map(|m| t.message(r.index, m.n).unwrap()).collect();
        calls.push(serde_json::json!({ "detail": d, "texts": texts }));
    }
    // La vista avanzada de tres llamadas: la de dos tramos y una con pérdida.
    let lossy = t.summary.calls.iter().find(|c| c.headline.starts_with("Pérdida")).unwrap().index;
    let mut frames = serde_json::Map::new();
    for i in [row(&t, "entra").index, row(&t, "sale").index, lossy] {
        let rows: Vec<_> = seen(&t, Some(i), "").into_iter().take(160).collect();
        let open: serde_json::Map<_, _> = rows.iter().take(40).map(|r| (r.n.to_string(), serde_json::json!(t.frame(r.n).unwrap()))).collect();
        let flow = rows.iter().find(|r| r.proto == "RTP" && r.warn).and_then(|r| t.flow(r.n));
        frames.insert(i.to_string(), serde_json::json!({ "rows": rows, "open": open, "flow": flow }));
    }
    let all = serde_json::json!({ "summary": t.summary, "calls": calls, "frames": frames });
    std::fs::write("../tests/ui/trazas.json", all.to_string() + "\n").unwrap();
}

fn sound(f: impl FnOnce(&mut Cap), id: &str) -> (SoundInfo, Vec<[i16; 2]>) {
    let mut c = Cap::new(Link::Eth);
    f(&mut c);
    let b = c.pcap();
    let t = read(b.clone()).unwrap();
    let rd = Reader::new(Box::new(std::io::Cursor::new(b)), 0).unwrap();
    let (info, wav) = t.sound_from(rd, row(&t, id).index, &AtomicBool::new(false)).unwrap().unwrap();
    assert_eq!((&wav[..4], &wav[36..40], wav.len()), (&b"RIFF"[..], &b"data"[..], 44 + u32::from_le_bytes(wav[40..44].try_into().unwrap()) as usize));
    let two = |b: &[u8]| i16::from_le_bytes([b[0], b[1]]);
    (info, wav[44..].chunks_exact(4).map(|b| [two(b), two(&b[2..])]).collect())
}

#[test]
fn listen() {
    // El llamado calla y al llamante le faltan 50 paquetes seguidos.
    let up = Voice { burst: (100, 150), ..VOICE };
    let (info, pcm) = sound(|c| call(c, T0, &Talk { up: Some(up), down: Some(Voice { silence: true, ..VOICE }), ..talk("oir") }), "oir");
    assert!((pcm.len() as f64 / 8000.0 - 8.0).abs() < 0.1, "{}", pcm.len());
    assert!((info.start - 1.05).abs() < 0.01 && info.missing.is_empty());
    let loud = |v: &[[i16; 2]], side: usize| v.iter().map(|s| i32::from(s[side]).abs()).max().unwrap_or(0);
    assert!(loud(&pcm[..8000], 0) > 20_000 && loud(&pcm, 1) <= 8);
    let [g] = info.gaps.as_slice() else { panic!("{:?}", info.gaps) };
    assert!(g.caller && g.packets == 50 && (g.from - 2.0).abs() < 0.01 && (g.to - 3.0).abs() < 0.01);
    assert_eq!(loud(&pcm[16_100..23_900], 0), 0);
    // Lo que no se sabe tocar se dice, y lo cifrado no se toca.
    let g729 = Voice { pt: 18, ..VOICE };
    let (info, pcm) = sound(|c| call(c, T0, &Talk { pts: &[18], up: Some(g729), down: Some(g729), ..talk("oir") }), "oir");
    assert_eq!((info.missing, pcm.len()), (vec!["G729".to_string()], 0));
    let (info, pcm) = sound(|c| call(c, T0, &Talk { srtp: true, ..talk("oir") }), "oir");
    assert!(info.missing[0].contains("cifrado") && pcm.is_empty());
}

// ---------- trama a trama ----------

/// Una captura en un archivo de verdad: la vista avanzada la vuelve a leer.
struct OnDisk(Trace, std::path::PathBuf);
impl Drop for OnDisk {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.1);
    }
}
impl std::ops::Deref for OnDisk {
    type Target = Trace;
    fn deref(&self) -> &Trace {
        &self.0
    }
}

fn on_disk(name: &str, b: Vec<u8>) -> OnDisk {
    let p = std::env::temp_dir().join(format!("drakode-{name}-{}.pcap", std::process::id()));
    std::fs::write(&p, b).unwrap();
    OnDisk(super::analyze(&p, &AtomicBool::new(false), |_| {}).unwrap(), p)
}

fn seen(t: &Trace, call: Option<u32>, filter: &str) -> Vec<TraceRow> {
    let q = Query { call, sip: true, rtp: true, other: true, filter: filter.into() };
    let v = t.frames(&q, &AtomicBool::new(false)).unwrap_or_else(|e| panic!("{filter}: {e:?}"));
    let r = t.rows(v.view, 0, 1000);
    assert_eq!(r.len(), v.shown.min(1000) as usize);
    r
}

#[test]
fn frame_by_frame() {
    let mut c = Cap::new(Link::Eth);
    two_legs(&mut c, T0, "202", 2, None, true);
    c.syn(T0 + 0.02, (FAR, 80), (PBX, 41822), 1360);
    c.refuse(T0 + 0.6, (FAR, 5060), (PBX, 5060));
    // Otra llamada y otros equipos, que no son de esta.
    call(&mut c, T0 + 100.0, &talk("otra"));
    let t = on_disk("tramas", c.pcap());
    let all = seen(&t, None, "");
    assert_eq!(all.len() as u32, t.summary.packets);
    assert!(all.windows(2).all(|w| w[0].n + 1 == w[1].n));
    // La llamada trae su otro tramo y lo demás que se dicen esos equipos.
    let mine = seen(&t, Some(row(&t, "entra").index), "");
    assert_eq!(mine.iter().map(|r| r.proto.as_str()).collect::<Vec<_>>(), ["SIP", "SIP", "TCP", "SIP", "SIP", "SIP", "SIP", "ICMP", "SIP"]);
    assert!(mine[2].info.contains("[SYN, ACK]  MSS=1360"), "{}", mine[2].info);
    assert!(mine[3].info.starts_with("Trozo de «INVITE», que se completa en la trama 5"), "{}", mine[3].info);
    assert!(mine[6].info.starts_with("INVITE sip:202@") && mine[6].info.ends_with("repetido"), "{}", mine[6].info);
    assert!(mine[7].info.contains("no escucha nadie"));
    assert!((mine[1].gap - 10.0).abs() < 0.01 && mine[8].warn);
    // Filtros, los propios y los de Wireshark.
    let n = |f: &str| seen(&t, None, f).len();
    assert_eq!(n("sip.Call-ID == \"entra\""), 3);
    assert_eq!(n("sip.Method == INVITE && ip.dst == 10.20.9.9"), 4);
    assert_eq!(n("sip.Status-Code >= 500 or icmp"), 2);
    assert_eq!(n("10.20.9.0/24 y no sip"), 2);
    assert_eq!(n("frame.number == 1 || frame.number == 3"), 2);
    assert_eq!(n("contiene \"Q.850;CAUSE=27\""), 1);
    assert_eq!(n("puerto == 41822"), 1);
    assert_eq!(n("!(rtp || sip)"), 2);
    assert_eq!(n("rtp") + n("!rtp"), all.len());
    for bad in ["sip &&", "(sip", "sip)", "patata", "patata == 1", "ip == hola", "puerto == x", "\"a", "sip rtp", "ip > 10.0.0.1"] {
        let q = Query { filter: bad.into(), ..Default::default() };
        assert!(matches!(t.frames(&q, &AtomicBool::new(false)), Err(Fallo::Filtro(_))), "{bad}");
    }
    assert!(super::filtro::parse(&"(".repeat(3000)).is_err() && super::filtro::parse(&"!".repeat(3000)).is_err());
    // Lo que se guarda se vuelve a leer igual.
    seen(&t, Some(row(&t, "entra").index), "");
    let out = t.1.with_extension("pcapng");
    assert_eq!(t.save(&out, &AtomicBool::new(false)).unwrap(), 9);
    let again = read(std::fs::read(&out).unwrap()).unwrap();
    std::fs::remove_file(&out).unwrap();
    assert_eq!((again.summary.packets, codes(&again, "entra")), (9, codes(&t, "entra")));
    // Nunca encima de la captura abierta.
    assert!(t.save(&t.1, &AtomicBool::new(false)).is_err() && std::fs::metadata(&t.1).unwrap().len() > 1000);
}

#[test]
fn inside_a_frame() {
    let mut c = Cap::new(Link::Vlan);
    far_call(&mut c, T0, "grande", 1461, 1, None);
    c.syn(T0 - 0.5, (FAR, 80), (PBX, 41822), 1360);
    two_legs(&mut c, T0 + 50.0, "202", 1, None, true);
    call(&mut c, T0 + 100.0, &talk("voz"));
    let t = on_disk("dentro", c.pcap());
    let open = |r: &TraceRow| t.frame(r.n).unwrap().unwrap();
    let find = |f: &TraceFrame, s: &str| f.nodes.iter().find(|n| n.text.starts_with(s)).unwrap_or_else(|| panic!("falta {s}: {:?}", f.nodes)).clone();
    let f = open(&seen(&t, None, "sip.Call-ID == grande")[0]);
    // Cada campo señala sus bytes.
    let bytes = |n: &Node| f.bytes[n.from as usize..n.to as usize].to_vec();
    assert_eq!(bytes(&find(&f, "VLAN: 100")), [0, 100]);
    assert_eq!(bytes(&find(&f, "Destino: 10.20.9.9")), [10, 20, 9, 9]);
    let df = find(&f, "No partir (DF): sí");
    assert!(df.warn && df.note.contains("1400") && bytes(&df) == [0x40, 0]);
    assert_eq!(bytes(&find(&f, "Puerto de destino: 5060")), 5060u16.to_be_bytes());
    assert_eq!(bytes(&find(&f, "Call-ID:")), b"Call-ID: grande\r\n");
    let offer = open(&seen(&t, None, "sdp && sip.Call-ID == voz")[0]);
    assert_eq!(find(&offer, "m=audio").depth, 2);
    // Partido: el mensaje sale entero y dice de qué tramas viene.
    let parts = seen(&t, None, "sip.Call-ID == sale");
    let f = open(&parts[1]);
    assert!(find(&f, "SIP · INVITE").note.contains(&format!("{}, {}", parts[0].n, parts[1].n)));
    assert!(find(&f, "Trozo de un paquete partido").warn);
    // Audio.
    let voice = seen(&t, None, "rtp");
    assert!(voice[0].info.starts_with("PCMA  Sec="), "{}", voice[0].info);
    let f = open(&voice[0]);
    assert!(f.audio && find(&f, "RTP · PCMA").depth == 0);
    assert!(t.frame(0).unwrap().is_none() && t.frame(9_999_999).unwrap().is_none());
}

#[test]
fn audio_point_by_point() {
    let up = Voice { burst: (100, 103), ..VOICE };
    let mut c = Cap::new(Link::Eth);
    call(&mut c, T0, &Talk { up: Some(up), ..talk("voz") });
    let t = on_disk("puntos", c.pcap());
    let i = row(&t, "voz").index;
    let rows = seen(&t, Some(i), &format!("rtp && ip.src == {PHONE}"));
    let bad: Vec<_> = rows.iter().filter(|r| r.warn).collect();
    assert!(bad.len() == 1 && bad[0].info.contains("faltan 3 tramas") && (bad[0].gap - 80.0).abs() < 1.0, "{bad:?}");
    let f = t.flow(bad[0].n).unwrap();
    assert_eq!((f.call, f.points.len(), f.points.iter().map(|p| p.lost).sum::<u32>()), (Some(i), rows.len(), 3));
    assert!((f.start - 1.05).abs() < 0.01 && f.stream.unwrap().sender == "llamante");
    assert!(t.flow(1).is_none());
}

/// Bytes al azar y tramas dañadas: se enseña lo que se pueda, sin caerse.
#[test]
fn broken_frames_open() {
    let mut c = all(Link::Eth);
    let mut rng = Rng(7);
    c.frames.truncate(600);
    for (i, (_, f)) in c.frames.iter_mut().enumerate() {
        if i % 3 == 0 {
            for _ in 0..4 {
                let at = rng.below(f.len());
                f[at] = rng.next() as u8;
            }
        }
        if i % 7 == 0 {
            f.truncate(rng.below(f.len()));
        }
    }
    let t = on_disk("rotas", c.pcap());
    for r in seen(&t, None, "") {
        let f = t.frame(r.n).unwrap().unwrap();
        assert!(f.nodes.iter().all(|n| n.from <= n.to && n.to as usize <= f.bytes.len()));
        t.flow(r.n);
    }
}
