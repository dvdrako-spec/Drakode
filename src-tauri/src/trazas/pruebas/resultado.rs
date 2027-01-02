//! Qué pasó en cada llamada y cuándo se puede dar por buena.

use super::*;

/// Una llamada con sus primeros mensajes; `steps`: segundo y respuesta al INVITE.
pub(super) fn ringing(c: &mut Cap, id: &str, steps: &[(f64, &str)]) {
    let mut inv = req(id, "INVITE", 1, "");
    inv.body = sdp(PHONE, PORT_A, &[8, 101], "", false);
    c.udp(T0, (PHONE, 5060), (PBX, 5060), &inv.bytes());
    for (dt, code) in steps {
        let tag = if code.starts_with("100") { "" } else { "b1" };
        c.udp(T0 + dt, (PBX, 5060), (PHONE, 5060), &resp(&inv, code, tag).bytes());
    }
}

/// El llamante cancela en el segundo `dt`, con su motivo si lo hay.
pub(super) fn cancels(c: &mut Cap, id: &str, dt: f64, reason: &str) {
    let mut k = req(id, "CANCEL", 1, "");
    if !reason.is_empty() {
        k.extra = format!("Reason: {reason}\r\n");
    }
    c.udp(T0 + dt, (PHONE, 5060), (PBX, 5060), &k.bytes());
    c.udp(T0 + dt + 0.01, (PBX, 5060), (PHONE, 5060), &resp(&k, "200 OK", "b1").bytes());
    c.udp(T0 + dt + 0.02, (PBX, 5060), (PHONE, 5060), &resp(&req(id, "INVITE", 1, ""), "487 Request Terminated", "b1").bytes());
}

/// Otro tráfico, para que la captura siga en marcha hasta ese segundo.
fn until(c: &mut Cap, dt: f64) {
    c.udp(T0 + dt, (PHONE, 9), (PBX, 9), b"otra cosa");
}

/// Una llamada de 8 s cuyo BYE lleva `reason`.
fn hung_up(reason: &str) -> Trace {
    run(|c| {
        call(c, T0, &Talk { bye: false, ..talk("x") });
        let mut r = req("x", "BYE", 9, "b1");
        r.extra = format!("Reason: {reason}\r\n");
        c.udp(T0 + 9.1, (PHONE, 5060), (PBX, 5060), &r.bytes());
        c.udp(T0 + 9.11, (PBX, 5060), (PHONE, 5060), &resp(&r, "200 OK", "b1").bytes());
    })
}

const MUTE: Voice = Voice { silence: true, ..VOICE };

/// Los nueve casos que la 2.9.0 daba por buenos.
#[test]
fn nine_calls_that_are_not_fine() {
    let cases: Vec<(&str, Trace)> = vec![
        ("todo es silencio", run(|c| call(c, T0, &Talk { up: Some(MUTE), down: Some(MUTE), ..talk("x") }))),
        ("dos segundos y sin audio", run(|c| call(c, T0, &Talk { secs: 2.0, up: None, down: None, ..talk("x") }))),
        ("el BYE dice red fuera de servicio", hung_up("Q.850;cause=38;text=\"Network out of order\"")),
        (
            "cancelada tras 12 s sin sonar",
            run(|c| {
                ringing(c, "x", &[(0.01, "100 Trying")]);
                cancels(c, "x", 12.0, "");
            }),
        ),
        (
            "suena 30 s y se cancela",
            run(|c| {
                ringing(c, "x", &[(0.01, "100 Trying"), (0.3, "180 Ringing")]);
                cancels(c, "x", 30.3, "");
            }),
        ),
        (
            "suena y después nada en tres minutos",
            run(|c| {
                ringing(c, "x", &[(0.01, "100 Trying"), (0.3, "180 Ringing")]);
                until(c, 181.0);
            }),
        ),
        (
            "el audio se para en los dos lados y nadie cuelga",
            run(|c| {
                call(c, T0, &Talk { bye: false, ..talk("x") });
                until(c, 60.0);
            }),
        ),
        ("llega otro códec", run(|c| call(c, T0, &Talk { down: Some(Voice { pt: 0, ..VOICE }), ..talk("x") }))),
        ("IP privada hacia una red pública", run(|c| call(c, T0, &Talk { phone: "203.0.113.20", says: "192.168.1.50", down: None, up: None, ..talk("x") }))),
    ];
    let green: Vec<_> = cases.iter().filter(|(_, t)| row(t, "x").verdict == Verdict::Ok).map(|x| x.0).collect();
    assert!(green.is_empty(), "salen «sin fallos»: {green:#?}");
}

/// Estado, veredicto y códigos de la llamada «x».
fn says(t: &Trace) -> (String, Verdict, Vec<String>) {
    let r = row(t, "x");
    (r.state.clone(), r.verdict, codes(t, "x"))
}

fn is(t: &Trace, state: &str, verdict: Verdict, want: &[&str]) {
    assert_eq!(says(t), (state.to_string(), verdict, want.iter().map(|s| s.to_string()).collect()), "{:#?}", detail(t, "x").findings);
}

use Verdict::*;

#[test]
fn green_is_earned() {
    is(&run(|c| call(c, T0, &talk("x"))), "Contestada", Ok, &[]);
    assert!(row(&run(|c| call(c, T0, &talk("x"))), "x").headline.contains("sonido en los dos sentidos"));
    let lacks = |t: &Trace| {
        is(t, "Contestada", NoConcluyente, &["FALTA_POR_VER?"]);
        detail(t, "x").findings[0].explanation.clone()
    };
    // La misma llamada sin su ACK, sin su final o sin poder oírla.
    let t = run(|c| {
        call(c, T0, &talk("x"));
        c.frames.retain(|(_, f)| !f.windows(4).any(|w| w == b"ACK "));
    });
    assert!(lacks(&t).contains("el ACK"));
    assert!(lacks(&run(|c| call(c, T0, &Talk { bye: false, ..talk("x") }))).contains("el final de la llamada"));
    let g729 = Some(Voice { pt: 18, ..VOICE });
    let why = lacks(&run(|c| call(c, T0, &Talk { pts: &[18], up: g729, down: g729, ..talk("x") })));
    assert!(why.contains("si suena el audio del llamante, que va en G729") && why.contains("del llamado"), "{why}");
    assert!(lacks(&run(|c| call(c, T0, &Talk { srtp: true, ..talk("x") }))).contains("cifrado"));
    // Un error al colgar.
    let t = run(|c| {
        call(c, T0, &Talk { bye: false, ..talk("x") });
        let r = req("x", "BYE", 9, "b1");
        c.udp(T0 + 9.1, (PHONE, 5060), (PBX, 5060), &r.bytes());
        c.udp(T0 + 9.11, (PBX, 5060), (PHONE, 5060), &resp(&r, "481 Call Does Not Exist", "b1").bytes());
    });
    assert_eq!((row(&t, "x").verdict, codes(&t, "x")), (NoConcluyente, vec!["SIP_481".to_string(), "FALTA_POR_VER?".into()]));
}

/// Lo que suena antes de contestar no cuenta: es el tono de llamada.
#[test]
fn ringback_is_not_the_conversation() {
    let t = run(|c| {
        voice(c, T0 + 0.5, 0.45, (GW, PORT_B), (PHONE, PORT_A), VOICE);
        call(c, T0, &Talk { down: Some(MUTE), ..talk("x") });
    });
    is(&t, "Contestada", Aviso, &["AUDIO_MUDO"]);
}

#[test]
fn silence() {
    let with = |secs: f64, up: Voice, down: Voice| run(|c| call(c, T0, &Talk { secs, up: Some(up), down: Some(down), ..talk("x") }));
    is(&with(12.0, MUTE, MUTE), "Contestada", Problema, &["AUDIO_MUDO"]);
    is(&with(8.0, MUTE, MUTE), "Contestada", Aviso, &["AUDIO_MUDO"]);
    let t = with(8.0, VOICE, MUTE);
    is(&t, "Contestada", Aviso, &["AUDIO_MUDO"]);
    assert!(detail(&t, "x").findings[0].title.contains("llamado"));
    assert!(detail(&t, "x").checks.iter().any(|c| c.label == "Audio del llamado" && c.state == Seen::Bad));
    // Callado un rato, pero habla: no salta. Y con ruido de confort, callar es normal.
    let some = |f: &dyn Fn(u16) -> (u8, u8)| {
        run(|c| {
            call(c, T0, &Talk { down: None, ..talk("x") });
            for i in 0..400u16 {
                let (pt, byte) = f(i);
                c.udp(T0 + 1.05 + f64::from(i) * 0.02, (GW, PORT_B), (PHONE, PORT_A), &rtp(i, u32::from(i) * 160, 7, pt, &[byte; 160]));
            }
        })
    };
    is(&some(&|i| (8, if (200..250).contains(&i) { 0x25 } else { 0xd5 })), "Contestada", Ok, &[]);
    is(&some(&|i| if i < 20 { (8, 0xd5) } else { (13, 40) }), "Contestada", NoConcluyente, &["FALTA_POR_VER?"]);
    // Ruido de fondo: ni voz ni silencio.
    is(&some(&|_| (8, 0xdd)), "Contestada", NoConcluyente, &["FALTA_POR_VER?"]);
    // En G.729 o cifrado no se puede saber, así que no se dice que calle.
    let g729 = Voice { pt: 18, ..MUTE };
    let t = run(|c| call(c, T0, &Talk { pts: &[18], up: Some(g729), down: Some(g729), ..talk("x") }));
    is(&t, "Contestada", NoConcluyente, &["FALTA_POR_VER?"]);
}

#[test]
fn very_short() {
    let brief = Talk { secs: 2.0, up: None, down: None, ..talk("x") };
    // La captura ve audio de estos equipos en otra llamada: aquí no lo hubo.
    let t = run(|c| {
        call(c, T0, &brief);
        call(c, T0 + 20.0, &talk("otra"));
    });
    is(&t, "Contestada", Aviso, &["LLAMADA_CORTA"]);
    is(&run(|c| call(c, T0, &brief)), "Contestada", NoConcluyente, &["LLAMADA_CORTA?"]);
    // Igual de corta, pero con sonido: está bien.
    is(&run(|c| call(c, T0, &Talk { secs: 2.0, ..talk("x") })), "Contestada", Ok, &[]);
}

#[test]
fn reason_in_the_bye() {
    for cause in [38, 41, 42, 47, 102] {
        is(&hung_up(&format!("Q.850;cause={cause}")), "Cortada", Problema, &["CORTE_CON_MOTIVO"]);
    }
    is(&hung_up("Q.850;cause=127"), "Cortada", Aviso, &["CORTE_CON_MOTIVO"]);
    is(&hung_up("SIP;cause=503;text=\"x\""), "Cortada", Aviso, &["CORTE_CON_MOTIVO"]);
    let t = hung_up("Q.850;cause=38;text=\"Network out of order\"");
    assert!(row(&t, "x").headline.contains("red fuera de servicio"));
    // Los finales normales no dicen nada, y otra causa deja la duda.
    is(&hung_up("Q.850;cause=16"), "Contestada", Ok, &[]);
    is(&hung_up("SIP;cause=200\r\nReason: Q.850;cause=31"), "Contestada", Ok, &[]);
    is(&hung_up("SIP;cause=200\r\nReason: Q.850;cause=38"), "Cortada", Problema, &["CORTE_CON_MOTIVO"]);
    is(&hung_up("Q.850;cause=21"), "Contestada", NoConcluyente, &["FALTA_POR_VER?"]);
}

#[test]
fn cancelled_calls() {
    let with = |ring: bool, dt: f64, reason: &str| {
        run(|c| {
            let steps: &[_] = if ring { &[(0.01, "100 Trying"), (0.3, "180 Ringing")] } else { &[(0.01, "100 Trying")] };
            ringing(c, "x", steps);
            cancels(c, "x", dt, reason);
        })
    };
    is(&with(false, 12.0, ""), "Cancelada", Aviso, &["CANCELADA_SIN_SONAR", "SIP_487"]);
    // Cancelar pronto, o después de que suene, no es una avería: ni rojo ni verde.
    is(&with(false, 3.0, ""), "Cancelada", Neutro, &["SIP_487"]);
    let t = with(true, 30.3, "");
    is(&t, "Cancelada", Neutro, &["SIP_487"]);
    assert_eq!(row(&t, "x").headline, "Sonó 30 s y se colgó antes de contestar");
    // La cogió otro teléfono del grupo.
    let t = with(false, 12.0, "SIP;cause=200;text=\"Call completed elsewhere\"");
    is(&t, "Cancelada", Neutro, &["SIP_487"]);
    assert_eq!(row(&t, "x").headline, "La cogió otro teléfono");
}

#[test]
fn nobody_answers() {
    let with = |last: Option<&'static str>, wait: f64| {
        run(|c| {
            let mut steps = vec![(0.01, "100 Trying"), (0.3, "180 Ringing")];
            steps.extend(last.map(|l| (30.3, l)));
            ringing(c, "x", &steps);
            until(c, wait);
        })
    };
    // Sonó y el equipo se rindió: es un resultado, no una avería.
    for code in ["480 Temporarily Unavailable", "408 Request Timeout"] {
        let t = with(Some(code), 31.0);
        is(&t, "No contestada", Neutro, &[&format!("SIP_{}", &code[..3])]);
        assert_eq!(row(&t, "x").headline, "Sonó 30 s y nadie contestó");
    }
    is(&with(None, 181.0), "No contestada", Aviso, &["SIN_FINAL"]);
    is(&with(None, 60.0), "A medias", NoConcluyente, &["FALTA_POR_VER?"]);
    // Sin llegar a sonar, el 480 sigue siendo un problema.
    is(&run(|c| failed(c, T0, "x", "480 Temporarily Unavailable")), "Error 480", Problema, &["SIP_480"]);
}

#[test]
fn nobody_hangs_up() {
    let open = |secs: f64, hold: Option<f64>, ack: bool| {
        run(|c| {
            call(c, T0, &Talk { bye: false, hold, ..talk("x") });
            until(c, 9.05 + secs);
            c.frames.retain(|(_, f)| ack || !f.windows(4).any(|w| w == b"ACK "));
        })
    };
    is(&open(50.0, None, true), "Contestada", Aviso, &["AUDIO_SE_CORTA"]);
    // Sin el ACK a la vista, el final pudo ir por otro camino.
    is(&open(50.0, None, false), "Contestada", NoConcluyente, &["AUDIO_SE_CORTA?"]);
    // La captura acaba enseguida, o la llamada queda en espera.
    is(&open(4.0, None, true), "Contestada", NoConcluyente, &["FALTA_POR_VER?"]);
    is(&open(50.0, Some(7.5), true), "Contestada", NoConcluyente, &["FALTA_POR_VER?"]);
}

#[test]
fn codec_nobody_asked_for() {
    let down = |pt: u8, pts: &'static [u8]| run(|c| call(c, T0, &Talk { pts, down: Some(Voice { pt, ..VOICE }), ..talk("x") }));
    let t = down(0, &[8, 101]);
    is(&t, "Contestada", Aviso, &["CODEC_DISTINTO"]);
    let f = &detail(&t, "x").findings[0];
    assert!(f.title.contains("llamado") && f.title.contains("PCMU") && f.explanation.contains("solo anunció PCMA"), "{f:?}");
    // Estaba en la lista, aunque no fuera el primero.
    is(&down(0, &[8, 0, 101]), "Contestada", Ok, &[]);
}

#[test]
fn private_address() {
    let far = |up: Option<Voice>, down: Option<Voice>, phone: &'static str| run(|c| call(c, T0, &Talk { phone, says: "192.168.1.50", up, down, ..talk("x") }));
    let public = "203.0.113.20";
    let t = far(Some(VOICE), None, public);
    is(&t, "Contestada", Problema, &["AUDIO_UN_SENTIDO", "IP_PRIVADA"]);
    assert_eq!(detail(&t, "x").findings[1].level, Level::Aviso);
    // No se ve el audio: no se sabe si llegó.
    assert!(codes(&far(None, None, public), "x").contains(&"IP_PRIVADA?".to_string()));
    // Llega en los dos sentidos, o los dos están en redes privadas.
    is(&far(Some(VOICE), Some(VOICE), public), "Contestada", Ok, &[]);
    assert!(!codes(&far(Some(VOICE), None, PHONE), "x").iter().any(|c| c.starts_with("IP_PRIVADA")));
}

/// Un SDP recortado por la captura no demuestra qué códecs se anunciaron.
#[test]
fn cut_sdp_proves_nothing() {
    let mut c = Cap::new(Link::Eth);
    call(&mut c, T0, &Talk { down: Some(Voice { pt: 0, ..VOICE }), ..talk("x") });
    let mut b = c.pcap()[..24].to_vec();
    for (ts, f) in &c.frames {
        let us = (ts * 1e6).round() as u64;
        let keep = if f.windows(7).any(|w| w == b"INVITE ") { f.len() - 30 } else { f.len() };
        for v in [(us / 1_000_000) as u32, (us % 1_000_000) as u32, keep as u32, f.len() as u32] {
            b.extend(v.to_le_bytes());
        }
        b.extend(&f[..keep]);
    }
    assert!(!codes(&read(b).unwrap(), "x").contains(&"CODEC_DISTINTO".to_string()));
}

#[test]
fn fax_is_not_a_failure() {
    let t = run(|c| {
        call(c, T0, &Talk { secs: 20.0, up: Some(Voice { stop: 4.0, ..VOICE }), down: Some(Voice { stop: 4.0, ..VOICE }), ..talk("x") });
        let mut r = req("x", "INVITE", 2, "b1");
        r.body = format!("v=0\r\nc=IN IP4 {PHONE}\r\nm=image 6000 udptl t38\r\n");
        c.udp(T0 + 5.0, (PHONE, 5060), (PBX, 5060), &r.bytes());
        let mut ok = resp(&r, "200 OK", "b1");
        ok.body = format!("v=0\r\nc=IN IP4 {GW}\r\nm=image 6002 udptl t38\r\n");
        c.udp(T0 + 5.1, (PBX, 5060), (PHONE, 5060), &ok.bytes());
        c.udp(T0 + 5.2, (PHONE, 5060), (PBX, 5060), &req("x", "ACK", 2, "b1").bytes());
    });
    is(&t, "Contestada", NoConcluyente, &["FALTA_POR_VER?"]);
    assert!(detail(&t, "x").findings[0].explanation.contains("T.38"));
}

// ---------- lo que se enseña ----------

fn absent(t: &Trace, id: &str) -> (u32, String, String) {
    let a = detail(t, id).findings[0].absent.clone().unwrap();
    (a.after, a.src, a.label)
}

#[test]
fn what_should_be_there() {
    let t = run(|c| no_ack(c, T0, "x", 7, None, None));
    assert_eq!(absent(&t, "x"), (3, PHONE.into(), "Aquí falta el ACK".into()));
    assert!((detail(&t, "x").findings[0].at.unwrap() - 1.0).abs() < 0.01);
    // El ACK se ve: no se dibuja como si faltara.
    let t = run(|c| no_ack(c, T0, "x", 6, Some(1.02), None));
    assert!(detail(&t, "x").findings[0].absent.is_none());
    let t = run(|c| unanswered(c, T0, "x", 5));
    assert_eq!(absent(&t, "x"), (5, PBX.into(), "Aquí falta la respuesta".into()));
    assert_eq!(detail(&t, "x").findings[0].at, Some(0.0));
    let t = run(|c| call(c, T0, &Talk { bye: false, ..talk("x") }));
    assert_eq!(absent(&t, "x"), (5, String::new(), "No se ve el final de la llamada (BYE)".into()));
}

fn bands(t: &Trace) -> [Vec<(BandKind, f64, f64)>; 2] {
    let b = detail(t, "x").bands.unwrap();
    [b.caller, b.callee].map(|v| v.iter().map(|b| (b.kind, (b.from * 2.0).round() / 2.0, (b.to * 2.0).round() / 2.0)).collect())
}

#[test]
fn audio_bands() {
    use BandKind::*;
    let t = run(|c| call(c, T0, &Talk { secs: 20.0, up: Some(Voice { burst: (250, 400), ..VOICE }), down: Some(MUTE), ..talk("x") }));
    let [a, b] = bands(&t);
    assert_eq!(a, [(Sonido, 1.0, 6.0), (Corte, 6.0, 9.0), (Sonido, 9.0, 21.0)]);
    assert_eq!(b, [(Silencio, 1.0, 21.0)]);
    // En espera no es un corte; que no llegue nada, sí.
    let t = run(|c| {
        call(c, T0, &Talk { secs: 16.0, hold: Some(4.0), down: Some(Voice { stop: 4.0, ..VOICE }), ..talk("x") });
        hold(c, T0 + 11.0, "x", 3, "sendrecv", "sendrecv");
    });
    let [a, b] = bands(&t);
    assert_eq!(a, [(Sonido, 1.0, 17.0)]);
    assert_eq!(b, [(Sonido, 1.0, 5.0), (Espera, 5.0, 11.0), (Corte, 11.0, 17.0)]);
    let t = run(|c| call(c, T0, &Talk { srtp: true, down: None, ..talk("x") }));
    let [a, b] = bands(&t);
    assert_eq!((a[0].0, b), (SinOir, vec![(Corte, 1.0, 9.0)]));
    // Sin contestar o sin audio en la captura no hay nada que enseñar.
    assert!(detail(&run(|c| failed(c, T0, "x", "486 Busy Here")), "x").bands.is_none());
    assert!(detail(&run(|c| call(c, T0, &Talk { up: None, down: None, ..talk("x") })), "x").bands.is_none());
}

#[test]
fn the_same_failure_is_said_once() {
    let t = run(|c| {
        for (i, id) in ["a", "b", "d"].into_iter().enumerate() {
            failed(c, T0 + i as f64, id, "503 Service Unavailable");
        }
        failed(c, T0 + 10.0, "e", "404 Not Found");
        register(c, T0 + 11.0, "f", "403 Forbidden");
        register(c, T0 + 12.0, "g", "403 Forbidden");
    });
    let c: Vec<_> = t.summary.causes.iter().map(|c| (c.text.as_str(), c.calls.as_slice())).collect();
    assert_eq!(c, [("3 llamadas con 503 desde 10.20.0.2", [0, 1, 2].as_slice())]);
}

#[test]
fn copies_are_not_repetitions() {
    let t = run(|c| {
        failed(c, T0, "x", "486 Busy Here");
        let copy: Vec<_> = c.frames.iter().map(|(t, f)| (t + 0.0002, f.clone())).collect();
        c.frames.extend(copy);
    });
    let m = detail(&t, "x").messages;
    assert_eq!((m.iter().filter(|m| m.copy).count(), m.iter().filter(|m| m.repeated).count()), (4, 0));
}
