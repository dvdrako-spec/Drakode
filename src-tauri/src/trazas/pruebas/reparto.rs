//! Cada INVITE inicial tiene su fila, y las cuentas cuadran.

use super::*;

/// Una llamada rechazada con lo que se quiera en el Call-ID, el CSeq y el tag.
fn refused(c: &mut Cap, t: f64, cseq: u32, tag: &'static str, code: &str) {
    let inv = M { from_tag: tag, body: sdp(PHONE, PORT_A, &[8], "", false), ..req("x", "INVITE", cseq, "") };
    c.udp(t, (PHONE, 5060), (PBX, 5060), &inv.bytes());
    c.udp(t + 0.01, (PBX, 5060), (PHONE, 5060), &resp(&inv, "100 Trying", "").bytes());
    c.udp(t + 0.2, (PBX, 5060), (PHONE, 5060), &resp(&inv, code, "b1").bytes());
    let ack = M { from_tag: tag, branch: inv.branch.clone(), ..req("x", "ACK", cseq, "b1") };
    c.udp(t + 0.21, (PHONE, 5060), (PBX, 5060), &ack.bytes());
}

/// Las filas de «x»: estado y mensajes.
fn rows(t: &Trace) -> Vec<(String, usize)> {
    t.summary.calls.iter().filter(|c| c.call_id == "x").map(|c| (c.state.clone(), t.call(c.index).unwrap().messages.len())).collect()
}

fn counts(t: &Trace) -> (u32, u32, u32, u32, u32) {
    let i = t.summary.invites;
    (i.initial, i.calls, i.unreadable, i.retries, i.late)
}

fn want(t: &Trace, r: &[(&str, usize)]) {
    assert_eq!(rows(t), r.iter().map(|(s, n)| (s.to_string(), *n)).collect::<Vec<_>>());
}

#[test]
fn two_tries_with_the_same_id() {
    // Ocupado y otra vez a los diez segundos: dos llamadas.
    let t = run(|c| {
        refused(c, T0, 1, "a1", "486 Busy Here");
        refused(c, T0 + 10.0, 2, "a1", "503 Service Unavailable");
    });
    want(&t, &[("Ocupada", 4), ("Error 503", 4)]);
    assert_eq!(counts(&t), (2, 2, 0, 0, 0));
    // Lo mismo con otro identificador y el mismo número.
    let t = run(|c| {
        refused(c, T0, 1, "a1", "486 Busy Here");
        refused(c, T0 + 10.0, 1, "a2", "404 Not Found");
    });
    want(&t, &[("Ocupada", 4), ("Error 404", 4)]);
    // El segundo intento se contesta: el BYE y el audio son suyos.
    let t = run(|c| {
        refused(c, T0, 1, "a0", "486 Busy Here");
        call(c, T0 + 10.0, &talk("x"));
    });
    want(&t, &[("Ocupada", 4), ("Contestada", 7)]);
    assert_eq!(t.summary.calls[1].verdict, Verdict::Ok);
}

#[test]
fn the_same_call_again() {
    // Con contraseña, aunque el teléfono cambie de identificador al mandarla.
    for (code, tag, login) in [
        ("401 Unauthorized", "a1", true),
        ("407 Proxy Authentication Required", "a1", true),
        ("407 Proxy Authentication Required", "a9", true),
        ("488 Not Acceptable Here", "a1", false),
    ] {
        let t = run(|c| {
            refused(c, T0, 1, "a1", code);
            let extra = if login { "Proxy-Authorization: Digest username=\"101\"\r\n".to_string() } else { String::new() };
            let inv = M { from_tag: tag, extra, ..req("x", "INVITE", 2, "") };
            c.udp(T0 + 0.3, (PHONE, 5060), (PBX, 5060), &inv.bytes());
            c.udp(T0 + 0.5, (PBX, 5060), (PHONE, 5060), &resp(&inv, "486 Busy Here", "b2").bytes());
        });
        want(&t, &[("Ocupada", 6)]);
        assert_eq!(counts(&t), (1, 1, 0, 1, 0), "{code}");
    }
    // Un cambio durante la llamada y un INVITE repetido son de la misma.
    let t = run(|c| call(c, T0, &Talk { hold: Some(4.0), ..talk("x") }));
    want(&t, &[("Contestada", 10)]);
    assert_eq!(counts(&t), (1, 1, 0, 0, 0));
    assert_eq!(counts(&run(|c| unanswered(c, T0, "x", 5))), (1, 1, 0, 0, 0));
    // El mismo INVITE reenviado por un equipo intermedio: otro branch, mismo número.
    let t = run(|c| {
        refused(c, T0, 1, "a1", "486 Busy Here");
        let inv = M { branch: "z9hG4bKsalto".into(), ..req("x", "INVITE", 1, "") };
        c.udp(T0 + 0.05, (PBX, 5060), (GW, 5060), &inv.bytes());
        c.udp(T0 + 0.15, (GW, 5060), (PBX, 5060), &resp(&inv, "486 Busy Here", "b1").bytes());
    });
    want(&t, &[("Ocupada", 6)]);
}

#[test]
fn invites_that_cannot_be_read() {
    let t = run(|c| {
        call(c, T0, &talk("x"));
        // Sin Call-ID, y repetido: cuenta una vez.
        for dt in [1.0, 1.5] {
            c.udp(T0 + dt, (PHONE, 5060), (PBX, 5060), b"INVITE sip:202@10.20.0.2 SIP/2.0\r\nVia: SIP/2.0/UDP 10.20");
        }
        c.udp(T0 + 2.0, (PHONE, 5060), (PBX, 5060), b"INVITE sip:203@10.20.0.2 SIP/2.0\r\n\r\n");
    });
    assert_eq!(counts(&t), (3, 1, 2, 0, 0));
    let w = t.summary.warnings.iter().find(|w| w.code == "INVITE_ILEGIBLE").unwrap();
    assert_eq!((w.title.as_str(), w.frames.len()), ("2 INVITE que no se han podido leer", 2));
    assert!(!warned(&run(|c| call(c, T0, &talk("x"))), "INVITE_ILEGIBLE"));
}

/// Al capturar solo el puerto 5060 falta el segundo trozo de los INVITE grandes.
#[test]
fn half_an_invite_still_counts() {
    let t = run(|c| {
        call(c, T0, &Talk { split: true, ..talk("x") });
        c.frames.remove(1);
    });
    want(&t, &[("Contestada", 7)]);
    assert_eq!(counts(&t), (1, 1, 0, 0, 0));
    assert_eq!(t.call(0).unwrap().messages[0].label, "INVITE");
    // Por TCP, un mensaje que no termina de llegar.
    let t = run(|c| {
        let b = M { body: sdp(PHONE, PORT_A, &[8], "", false), ..req("x", "INVITE", 1, "") }.bytes();
        c.tcp(T0, (PHONE, 40000), (PBX, 5060), 1, &b[..b.len() - 40]);
    });
    assert_eq!(counts(&t), (1, 1, 0, 0, 0));
}

#[test]
fn already_going() {
    let t = run(|c| {
        call(c, T0, &talk("x"));
        c.frames.retain(|f| f.0 > T0 + 1.03);
    });
    want(&t, &[("A medias", 2)]);
    assert_eq!(counts(&t), (0, 0, 0, 0, 1));
    assert_eq!(codes(&t, "x"), ["FALTA_POR_VER?"]);
}

#[test]
fn what_is_not_a_call() {
    let t = run(|c| {
        register(c, T0, "reg", "200 OK");
        // El mismo Call-ID para todos los sondeos: una fila con sus cuentas.
        for (n, code) in [(1u32, Some("200 OK")), (2, Some("404 Not Found")), (3, None), (4, Some("503 Service Unavailable"))] {
            let r = req("opt", "OPTIONS", n, "");
            let t = T0 + 10.0 * f64::from(n);
            c.udp(t, (PBX, 5060), (GW, 5060), &r.bytes());
            if let Some(code) = code {
                c.udp(t + 0.01, (GW, 5060), (PBX, 5060), &resp(&r, code, "b1").bytes());
            }
        }
        for (id, m) in [("sub", "SUBSCRIBE"), ("not", "NOTIFY"), ("msg", "MESSAGE")] {
            let r = req(id, m, 1, "");
            c.udp(T0 + 50.0, (PHONE, 5060), (PBX, 5060), &r.bytes());
            c.udp(T0 + 50.1, (PBX, 5060), (PHONE, 5060), &resp(&r, "200 OK", "b1").bytes());
        }
    });
    let of = |id: &str| (row(&t, id).kind, row(&t, id).times, row(&t, id).failed);
    assert_eq!(of("reg"), (Kind::Register, 1, 0));
    assert_eq!(of("opt"), (Kind::Options, 4, 2));
    assert_eq!((of("sub"), of("not")), ((Kind::Suscripcion, 1, 0), (Kind::Suscripcion, 1, 0)));
    assert_eq!(of("msg"), (Kind::Otros, 1, 0));
    assert_eq!(counts(&t), (0, 0, 0, 0, 0));
}

/// Con los 21 escenarios, las cuentas salen exactas.
#[test]
fn everything_adds_up() {
    let t = read(all(Link::Eth).pcap()).unwrap();
    assert_eq!(counts(&t), (19, 19, 0, 0, 0));
    assert_eq!(t.summary.calls.iter().filter(|c| c.kind == Kind::Llamada).count(), 19);
}
