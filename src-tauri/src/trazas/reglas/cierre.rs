//! Cómo acaba la llamada y si se puede dar por buena: cancelaciones, finales
//! con motivo, llamadas muy cortas, silencio, códec, IP privada y, si no hay
//! ningún fallo, qué falta por ver.

use super::*;
use crate::trazas::hechos::{aside, codec, elsewhere, BAD_CAUSES, RING_MAX};

/// Esperando esto sin que suene, quien llama ya lo nota.
const SLOW_RING: f64 = 6.0;
/// Con silencio en los dos lados durante esto, la llamada no ha servido.
const LONG_MUTE: f64 = 10.0;
/// Paquetes de un tipo para que cuente como códec de la llamada.
const MIN_CODEC: u64 = 50;
/// Paquetes para decir que el audio llega.
const MIN_FLOW: u64 = 25;

const SIDES: [Side; 2] = [Side::Caller, Side::Callee];

/// Las peticiones que abren la llamada.
fn openers(c: &Call) -> impl Iterator<Item = &Tx> {
    c.txs.iter().filter(|t| t.method == "INVITE" && !t.inside)
}

// ---------- sin contestar ----------

/// Se cancela después de esperar mucho sin que llegue a sonar.
pub fn cancelled(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    let Some((at, m)) = c.cancel.and_then(|i| Some((i, c.msg(cap, i)?))).filter(|_| c.answer.is_none() && c.rang(cap).is_none() && !c.late) else { return };
    let Some(first) = openers(c).filter(|t| t.cseq == m.sip.cseq).filter_map(|t| t.reqs.first()).min().copied() else { return };
    let Some(inv) = c.msg(cap, first) else { return };
    let wait = m.ts - inv.ts;
    // Si nadie contestó nada, de eso ya habla «sin respuesta».
    let trying: Vec<usize> = openers(c).filter(|t| t.cseq == m.sip.cseq).flat_map(|t| &t.resps).copied().filter(|r| *r < at).collect();
    if wait < SLOW_RING || trying.is_empty() || elsewhere(cap, c) {
        return;
    }
    let y = inv.dst.ip();
    let mut f = finding(
        "CANCELADA_SIN_SONAR",
        Level::Aviso,
        format!("Se canceló tras {} sin llegar a sonar", secs(wait)),
        format!(
            "{y} dijo que estaba tratando la llamada, pero en {} no avisó de que sonara en ningún sitio. Lo normal es que suene en unos pocos segundos.",
            secs(wait)
        ),
        &[],
        false,
    );
    f.check = vec![format!("Registros de {y}: a dónde intentó mandar la llamada"), "Ruta y estado del siguiente equipo".into()];
    let mut frames = Vec::new();
    if let Some(o) = onward(n, y, m.ts) {
        f.explanation += &o.text;
        f.check = o.check;
        f.probe = o.probe;
        frames = o.frames;
    }
    let proof = [&[first][..], &trying, &[at]].concat();
    n.add(f, &proof, &frames);
    n.absent(trying.last().copied().unwrap_or(first), Some((y, inv.src.ip())), "el aviso de que suena (180)");
}

/// Empezó a sonar y no se ve que nadie conteste, cancele ni rechace.
pub fn rings_forever(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    let Some(start) = c.rang(cap).filter(|_| c.answer.is_none() && c.cancel.is_none() && !c.one_sided && !c.late) else { return };
    let wait = cap.last - start;
    if wait < RING_MAX || openers(c).any(|t| last_final(cap, c, t).is_some_and(|x| !matches!(x.0, 401 | 407))) {
        return;
    }
    let proof: Vec<usize> = openers(c).flat_map(|t| t.reqs.iter().take(1).chain(&t.resps)).copied().collect();
    let f = finding(
        "SIN_FINAL",
        Level::Aviso,
        "Empezó a sonar y no se ve cómo acabó".into(),
        format!("La captura sigue {} más y no aparece que nadie conteste, cancele ni rechace la llamada. Una llamada no puede quedarse así: o se quedó colgada en un equipo, o el final no pasó por aquí.", secs(wait)),
        &["Si la llamada seguía viva en la centralita", "Registros del equipo que avisó de que sonaba", "Capturar en ese equipo"],
        false,
    );
    n.add(f, &proof, &[]);
    n.absent(proof.iter().max().copied().unwrap_or(0), None, "el final: contestar, cancelar o rechazar");
}

// ---------- el final ----------

/// El BYE dice que se cuelga por un fallo.
pub fn bad_end(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    let Some((_, at, side)) = c.bye else { return };
    let Some(m) = c.msg(cap, at) else { return };
    let q850 = m.sip.cause().filter(|x| BAD_CAUSES.contains(x));
    let sip = m.sip.sip_cause().filter(|x| *x >= 400);
    let why = match (q850.and_then(textos::cause), sip) {
        (Some(t), _) => t.to_string(),
        (None, Some(x)) => format!("error {x}"),
        _ => return,
    };
    // El 127 no dice nada en concreto, y los códigos SIP los pone cada equipo a su manera.
    let level = if q850.is_some_and(|x| x != 127) { Level::Problema } else { Level::Aviso };
    let mut f = finding(
        "CORTE_CON_MOTIVO",
        level,
        format!("Se cortó por un fallo: {why}"),
        format!("No colgó una persona: {} manda el BYE por el lado del {} y dice por qué.{}", m.src.ip(), side.name(), reason(m)),
        &[],
        level == Level::Problema,
    );
    f.check = vec![format!("Registros de {} a esa hora", m.src.ip()), "Estado de la troncal o del enlace por el que salía la llamada".into()];
    n.add(f, &[at], &[]);
}

/// Contestada y colgada enseguida, sin nada de audio.
pub fn short(n: &mut New, from: f64, to: f64, ok: usize) {
    let (cap, c) = (n.cap, n.call);
    let Some((_, bye, _)) = c.bye.filter(|_| SIDES.iter().all(|s| c.packets(cap, *s) == 0)) else { return };
    let text = format!("Se contestó, se colgó a los {} y no se ve audio en ningún sentido. Puede ser normal, si alguien colgó enseguida.", secs(to - from));
    let (title, check) =
        ("Llamada muy corta y sin audio", ["Si se repite con el mismo número o a la misma hora", "Preguntar a quien llamaba si llegó a oír algo"]);
    let has = |ip: IpAddr| c.ends.iter().flatten().any(|e| e.addr.ip() == ip);
    if cap.streams.iter().any(|s| has(s.src.ip()) || has(s.dst.ip())) {
        let f =
            finding("LLAMADA_CORTA", Level::Aviso, title.into(), format!("{text} La captura sí ve audio de otras llamadas de estos equipos."), &check, false);
        return n.add(f, &[ok, bye], &[]);
    }
    n.unsure("LLAMADA_CORTA", title, format!("{text} Tampoco se ve audio de otras llamadas: puede que no pase por donde se capturó."), &check, &[ok, bye], &[]);
}

/// El audio se para en los dos lados y la llamada no se cierra.
pub fn left_open(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    let last = |side| c.flows(cap, side).max_by(|a, b| a.last.total_cmp(&b.last));
    let (Some(a), Some(b), None) = (last(Side::Caller), last(Side::Callee), c.bye) else { return };
    let end = a.last.max(b.last);
    let quiet = cap.last - end;
    // En espera o con ruido de confort, callar es lo normal.
    let paused = [a, b].iter().any(|s| s.last_pt == 13) || SIDES.iter().any(|s| c.allowed(*s, end, cap.last) < STOP_BAD);
    if quiet < STOP_BAD || (a.last - b.last).abs() >= 2.0 || paused {
        return;
    }
    let (title, frames) = ("El audio se para en los dos lados y no se ve que nadie cuelgue", [a.last_frame, b.last_frame]);
    let text = format!("Los dos sentidos dejan de verse a la vez y la captura sigue {} más sin que aparezca el final de la llamada.", secs(quiet));
    let check = ["Si los usuarios notaron un corte a esa hora", "Cortes de red entre los dos equipos", "Si la llamada se quedó abierta en la centralita"];
    let ok = c.answer.map(|a| a.1).into_iter().collect::<Vec<_>>();
    if c.acked(cap) {
        n.add(finding("AUDIO_SE_CORTA", Level::Aviso, title.into(), text, &check, true), &ok, &frames);
    } else {
        // Tampoco se vio el ACK: estos mensajes pueden ir por otro camino.
        n.unsure("AUDIO_SE_CORTA", title, format!("{text} Tampoco se ve el ACK, así que el final pudo ir por otro camino."), &check, &ok, &frames);
    }
    n.moment(end);
    n.absent(c.msgs.len().saturating_sub(1), None, "el final de la llamada (BYE)");
}

// ---------- el audio ----------

/// Llegan paquetes, pero dentro solo hay silencio.
pub fn mute(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    let quiet: Vec<(Side, f64)> = SIDES
        .into_iter()
        .filter_map(|s| match c.hears(cap, s) {
            Heard::Mute(t) if t >= MIN_TALK - 0.5 => Some((s, t)),
            _ => None,
        })
        .collect();
    let frames: Vec<u32> = quiet.iter().flat_map(|(s, _)| c.flows(cap, *s)).flat_map(proof_of).collect();
    let (title, text, level) = match quiet.as_slice() {
        [] => return,
        [(side, t)] => (
            format!("El audio del {} es todo silencio", side.name()),
            format!("Llegan los paquetes que manda {}, pero en {} no suena nada.", name(cap, c, *side), secs(*t)),
            Level::Aviso,
        ),
        [(_, a), (_, b), ..] => (
            "Hay audio en los dos sentidos, pero es todo silencio".into(),
            format!("Los paquetes llegan bien, pero en {} no suena nada en ninguno de los dos lados.", secs(a.min(*b))),
            if a.min(*b) >= LONG_MUTE { Level::Problema } else { Level::Aviso },
        ),
    };
    let f = finding(
        "AUDIO_MUDO",
        level,
        title,
        format!("{text} La red lo entrega: el silencio viene ya de quien lo manda."),
        &[
            "Micrófono, auricular o botón de silencio del terminal",
            "Si hay una pasarela o una grabadora en medio, que reciba el audio de su otro lado",
            "Escuchar la llamada aquí mismo para confirmarlo",
        ],
        level == Level::Problema,
    );
    n.add(f, &[], &frames);
    if let Some((from, _)) = c.answer {
        n.moment(from);
    }
}

/// Llega un códec que quien lo recibe no ha anunciado.
pub fn other_codec(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    for side in SIDES {
        let mut offered: Vec<(u8, &str)> = Vec::new();
        let mut said = None;
        let mut whole = true;
        for i in 0..c.msgs.len() {
            let Some((m, s)) = c.msg(cap, i).and_then(|m| Some((m, m.sip.sdp.as_ref()?))) else { continue };
            if c.side(cap, i) != side.other() {
                continue;
            }
            whole &= !m.cut;
            said = said.or(Some(i));
            offered.extend(s.audio.iter().flat_map(|a| &a.codecs).map(|x| (x.0, x.1.as_str())));
        }
        // Con el SDP a medias no se sabe qué anunció.
        let Some(said) = said.filter(|_| whole && !offered.is_empty()) else { continue };
        let strange = c.flows(cap, side).flat_map(|s| s.types.iter().map(move |t| (s, t))).find_map(|(s, (pt, count))| {
            let name = codec(cap, c, *pt);
            let known = offered.iter().any(|o| o.0 == *pt || (*pt >= 96 && o.1.eq_ignore_ascii_case(&name)));
            (*count >= MIN_CODEC && !known && !aside(&name)).then_some((s, name))
        });
        let Some((s, name)) = strange else { continue };
        let mut names: Vec<&str> = Vec::new();
        for o in &offered {
            if !o.1.is_empty() && !aside(o.1) && !names.contains(&o.1) && names.len() < 6 {
                names.push(o.1);
            }
        }
        let f = finding(
            "CODEC_DISTINTO",
            Level::Aviso,
            format!("El {} manda un códec que no se acordó: {name}", side.name()),
            format!(
                "Su audio va en {name}, pero el {} solo anunció {}. Hay equipos que lo reproducen igual y otros que no: puede no oírse.",
                side.other().name(),
                if names.is_empty() { "otros códecs".into() } else { names.join(", ") }
            ),
            &["Lista de códecs de los dos equipos", "Si se oyó bien la llamada en ese sentido"],
            false,
        );
        n.add(f, &[said], &proof_of(s));
    }
}

fn private(ip: IpAddr) -> bool {
    // También la 100.64/10, que es de los operadores y no se ve desde fuera.
    matches!(ip, IpAddr::V4(v) if v.is_private() || (v.octets()[0] == 100 && v.octets()[1] & 0xc0 == 64))
}

fn public(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V4(v) if !private(ip) && !v.is_loopback() && !v.is_link_local() && !v.is_unspecified() && !v.is_multicast() && !v.is_broadcast())
}

/// El SDP pide el audio en una IP privada y el otro extremo está en una pública.
pub fn private_ip(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    let Some(_) = c.answer.filter(|_| !c.fax) else { return };
    let sent = SIDES.map(|s| c.packets(cap, s));
    // Si se oye en los dos sentidos, alguien lo ha arreglado por el camino.
    if sent.iter().all(|p| *p >= MIN_FLOW) {
        return;
    }
    let found = (0..c.msgs.len()).find_map(|i| {
        let m = c.msg(cap, i)?;
        let ip = m.sip.sdp.as_ref()?.main().filter(|a| a.port != 0)?.ip.filter(|ip| private(*ip))?;
        (public(m.dst.ip()) || public(m.src.ip())).then_some((i, ip, m))
    });
    let Some((i, ip, m)) = found else { return };
    let title = format!("Pide el audio en una IP privada: {ip}");
    let text = format!(
        "{} le dice a {} que mande el audio a {ip}, que no se puede alcanzar desde una red pública. Si nadie la cambia por el camino, ese audio no llega.",
        m.src.ip(),
        m.dst.ip()
    );
    let check = ["NAT o SBC que debería poner la IP pública en el SDP", "IP externa o STUN en el equipo que la anuncia"];
    let seen = sent.iter().any(|p| *p > 0) || n.out.iter().any(|f| f.code == "SIN_AUDIO" && f.conclusive);
    if seen {
        n.add(finding("IP_PRIVADA", Level::Aviso, title, text, &check, false), &[i], &[]);
    } else {
        n.unsure("IP_PRIVADA", &title, format!("{text} En esta captura no se ve el audio, así que no se sabe si llegó."), &check, &[i], &[]);
    }
}

// ---------- el verde hay que ganárselo ----------

/// Sin ningún fallo a la vista, dice qué falta para dar la llamada por buena.
pub fn unproven(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    if !c.is_call || n.out.iter().any(|f| !f.conclusive || f.level > Level::Info) {
        return;
    }
    let mut lacks: Vec<String> = Vec::new();
    let mut check: Vec<&str> = Vec::new();
    let mut at = Vec::new();
    if c.late {
        lacks.push("el principio: la captura empezó con la llamada en marcha".into());
        check.push("Empezar la captura antes de llamar");
    }
    if let Some((_, ok)) = c.answer {
        at.push(ok);
        if !c.acked(cap) {
            lacks.push("el ACK que confirma la llamada".into());
        }
        if c.fax {
            lacks.push("si el fax llegó bien: Drakode no analiza el T.38".into());
        } else {
            for side in SIDES {
                let of = format!("el audio del {}", side.name());
                lacks.push(match c.hears(cap, side) {
                    Heard::Sound => continue,
                    Heard::Nothing => of,
                    Heard::Faint => format!("si se oye al {}: apenas hay sonido", side.name()),
                    Heard::Noise => format!("si se oye al {}: solo manda ruido de confort", side.name()),
                    Heard::Mute(_) => format!("si se oye al {}: en lo poco que hay no suena nada", side.name()),
                    Heard::Unknown(why) => format!("si suena {of}, que {why}"),
                });
            }
        }
        match c.bye.and_then(|b| Some((b.1, c.msg(cap, b.1)?))) {
            None => {
                lacks.push("el final de la llamada".into());
                check.push("Dejar la captura en marcha hasta que acabe la llamada");
            }
            Some((i, m)) => {
                if let Some(x) = m.sip.cause().filter(|x| !matches!(x, 16 | 31)) {
                    lacks.push(format!("por qué se colgó: el BYE trae la causa Q.850 {x}{}", textos::cause(x).map(|t| format!(", {t}")).unwrap_or_default()));
                    at.push(i);
                }
                let wrong = c.txs.iter().filter(|t| t.method == "BYE").filter_map(|t| last_final(cap, c, t)).next_back().filter(|x| x.0 >= 300);
                if let Some((code, r)) = wrong {
                    lacks.push(format!("si se cerró bien: al BYE le contestan {code}"));
                    at.push(r);
                }
            }
        }
    } else if hechos::outcome(cap, c).0 == CallOutcome::AMedias && !c.late {
        lacks.push("cómo acabó: la captura termina antes".into());
        check.push("Dejar la captura en marcha hasta que acabe la llamada");
        at.push(0);
    }
    let Some(first) = lacks.first() else { return };
    if lacks.iter().any(|l| l.starts_with("el audio")) {
        check.push("Capturar también el audio, no solo el puerto 5060");
    }
    let title = if lacks.len() == 1 { format!("Falta por ver {first}") } else { "Faltan cosas por ver para darla por buena".into() };
    let list: Vec<String> = lacks.iter().map(|l| format!("\n· {l}")).collect();
    let text = format!("No se ve ningún fallo, pero la captura no demuestra que fuera bien. Falta por ver:{}", list.concat());
    n.unsure("FALTA_POR_VER", &title, text, &check, &at, &[]);
    let end = c.msgs.len().saturating_sub(1);
    match c.answer.and_then(|a| Some((a.1, c.msg(cap, a.1)?))) {
        Some((ok, m)) if !c.acked(cap) => n.absent(ok, Some((m.dst.ip(), m.src.ip())), "el ACK"),
        Some(_) if c.bye.is_none() => n.absent(end, None, "el final de la llamada (BYE)"),
        None if !c.late => n.absent(end, None, "cómo acabó"),
        _ => {}
    }
}
