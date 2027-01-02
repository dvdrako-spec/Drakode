//! Reglas genéricas, para cualquier fabricante. Cada una mira primero si la
//! captura podía ver lo que falta: si no, el hallazgo no es concluyente.

mod cierre;

use super::hechos::{self, last_final, secs, Call, Capture, DeafMap, Heard, Msg, Side, Tx};
use super::rtp::{Stream, JITTER_BAD, JITTER_WARN};
use super::textos;
use super::tipos::*;
use std::collections::{BTreeMap, HashSet};
use std::net::IpAddr;

/// Pérdida (%) que se nota y que rompe la voz.
const LOSS_WARN: f64 = 1.0;
const LOSS_BAD: f64 = 5.0;
/// Con menos paquetes, los porcentajes no dicen nada.
const MIN_PACKETS: u64 = 100;
/// Hablando menos de esto no se juzga el audio.
const MIN_TALK: f64 = 3.0;
const STOP_WARN: f64 = 5.0;
const STOP_BAD: f64 = 10.0;
const MAX_PROOF: usize = 60;

struct New<'a> {
    cap: &'a Capture,
    calls: &'a [Call],
    call: &'a Call,
    deaf: &'a DeafMap,
    index: usize,
    out: Vec<Finding>,
}

fn finding(code: &str, level: Level, title: String, explanation: String, check: &[&str], escalate: bool) -> Finding {
    Finding {
        code: code.into(),
        level,
        conclusive: true,
        title,
        explanation,
        check: check.iter().map(|s| s.to_string()).collect(),
        escalate,
        frames: Vec::new(),
        messages: Vec::new(),
        parent: String::new(),
        probe: None,
        at: None,
        absent: None,
    }
}

impl New<'_> {
    /// `at`: los mensajes que lo prueban; `frames`: más paquetes (de audio).
    fn add(&mut self, mut f: Finding, at: &[usize], frames: &[u32]) {
        let (m, mut p) = self.call.proof(self.cap, at);
        p.extend_from_slice(frames);
        p.sort_unstable();
        p.dedup();
        p.truncate(MAX_PROOF);
        f.messages = m;
        // Lo último que lo prueba es cuando pasa, salvo que la regla diga otra cosa.
        let when = at.last().and_then(|i| self.call.msg(self.cap, *i)).map(|m| m.ts - self.call.start(self.cap));
        f.at = f.at.or(when);
        f.messages.truncate(MAX_PROOF);
        f.frames = p;
        self.out.push(f);
    }
    /// El último hallazgo pasa en ese momento.
    fn moment(&mut self, ts: f64) {
        let start = self.call.start(self.cap);
        if let Some(f) = self.out.last_mut() {
            f.at = Some(ts - start);
        }
    }
    /// Al último hallazgo le falta un mensaje detrás del que está en `after`.
    fn absent(&mut self, after: usize, way: Option<(IpAddr, IpAddr)>, label: &str) {
        if let Some(f) = self.out.last_mut() {
            let (src, dst) = way.map(|w| (w.0.to_string(), w.1.to_string())).unwrap_or_default();
            let label = if f.conclusive { format!("Aquí falta {label}") } else { format!("No se ve {label}") };
            f.absent = Some(Absent { after: after as u32 + 1, src, dst, label });
        }
    }
    /// No hay datos para saberlo: qué falta y dónde capturar.
    fn unsure(&mut self, code: &str, title: &str, explanation: String, check: &[&str], at: &[usize], frames: &[u32]) {
        let mut f = finding(code, Level::Info, title.into(), explanation, check, false);
        f.conclusive = false;
        self.add(f, at, frames);
    }
}

fn pct(p: f64) -> String {
    format!("{p:.1} %").replace('.', ",")
}

pub fn call(cap: &Capture, calls: &[Call], deaf: &DeafMap, i: usize) -> Vec<Finding> {
    let Some(c) = calls.get(i) else { return Vec::new() };
    let mut n = New { cap, calls, call: c, deaf, index: i, out: Vec::new() };
    no_answer(&mut n);
    unheard(&mut n);
    errors(&mut n);
    login(&mut n);
    lost_ack(&mut n);
    if c.is_call && !c.one_sided {
        audio(&mut n);
        quality(&mut n);
        cierre::cancelled(&mut n);
        cierre::rings_forever(&mut n);
        cierre::bad_end(&mut n);
    } else if c.one_sided {
        n.unsure(
            "SOLO_UN_LADO",
            "La captura solo ve un lado",
            "Solo se ven los mensajes de un sentido, aunque la llamada siguió adelante. Lo que falta no se puede juzgar.".into(),
            &["Capturar en un punto por el que pasen los dos sentidos", "Si es un puerto espejo, que copie entrada y salida"],
            &[0],
            &[],
        );
    }
    cierre::unproven(&mut n);
    arrange(n.out)
}

/// Lo principal arriba; lo que puede venir de otro hallazgo, colgando de él.
fn arrange(mut v: Vec<Finding>) -> Vec<Finding> {
    if v.iter().any(|f| f.code == "ACK_PERDIDO" && f.level == Level::Problema) {
        for f in v
            .iter_mut()
            .filter(|f| matches!(f.code.as_str(), "SIN_AUDIO" | "AUDIO_UN_SENTIDO" | "AUDIO_SE_CORTA" | "AUDIO_MUDO" | "LLAMADA_CORTA" | "CORTE_SIN_ACK"))
        {
            f.parent = "ACK_PERDIDO".into();
        }
    }
    // Sin señalización no se ha podido hablar: primero lo que impide la llamada.
    let order = |f: &Finding| match f.code.as_str() {
        "SIN_RESPUESTA" => 0,
        "RESPUESTA_NO_LLEGA" => 1,
        "ACK_PERDIDO" => 1,
        "AUTENTICACION" => 2,
        x if x.starts_with("SIP_") => 3,
        "CORTE_CON_MOTIVO" => 4,
        "SIN_AUDIO" => 5,
        "AUDIO_UN_SENTIDO" => 6,
        "AUDIO_SE_CORTA" => 7,
        "AUDIO_MUDO" => 8,
        _ => 9,
    };
    v.sort_by_key(|f| (!f.parent.is_empty(), !f.conclusive, std::cmp::Reverse(f.level), order(f)));
    v
}

// ---------- 1. sin respuesta ----------

/// Veces que se mandó una petición, sin contar las copias de la captura.
fn tries(c: &Call, t: &Tx) -> usize {
    t.reqs.iter().filter(|i| c.again.contains(i)).count() + 1
}

/// Una causa posible por el tamaño del mensaje, y cómo comprobarla.
#[derive(Default)]
struct Size {
    text: String,
    check: Option<String>,
    bytes: u16,
    split: bool,
}

/// Un mensaje UDP grande puede no llegar: partido, porque algún cortafuegos tira
/// los trozos; sin poder partirse, porque no cabe por una VPN. Nunca se afirma,
/// y ni se cuenta si a ese destino ya le ha llegado bien otro así de grande.
fn size_note(cap: &Capture, calls: &[Call], m: &Msg) -> Size {
    // Por debajo de esto cabe por cualquier VPN habitual.
    const SAFE: u16 = 1280;
    let big = m.whole.filter(|w| *w > SAFE);
    let split = m.frames.len() > 1;
    if m.tcp || (!split && big.is_none()) {
        return Size::default();
    }
    let like = |x: &Msg| if split { x.frames.len() > 1 } else { x.whole >= big };
    let passed = calls.iter().flat_map(|c| c.txs.iter().map(move |t| (c, t))).any(|(c, t)| {
        !t.resps.is_empty() && t.reqs.iter().filter_map(|r| c.msg(cap, *r)).any(|x| !x.tcp && x.dst == m.dst && x.src.ip() == m.src.ip() && like(x))
    });
    if passed {
        return Size::default();
    }
    let (x, y) = (m.src.ip(), m.dst.ip());
    let Some(size) = big.filter(|_| !split) else {
        return Size {
            text: format!(
                "\nEl mensaje ocupa {} bytes y sale partido en {} paquetes UDP: algunos cortafuegos tiran los trozos. Es una causa posible, no demostrada.",
                m.raw.len(),
                m.frames.len()
            ),
            check: Some("Si el cortafuegos deja pasar UDP fragmentado; se puede probar con SIP por TCP o con menos códecs".into()),
            bytes: u16::try_from(m.raw.len()).unwrap_or(u16::MAX),
            split: true,
        };
    };
    let ping = format!(
        "Desde {x}, «ping -M do -s {} {y}» y otro con «-s 1200»: si solo falla el primero, el mensaje no cabe. Se arregla con el MTU de la red o con SIP por TCP",
        size.saturating_sub(28)
    );
    // Cabecera IP y TCP: 40 bytes más que el segmento.
    match cap.mss.get(&y).filter(|v| v.0.saturating_add(40) < size) {
        Some((mss, frame)) => Size {
            text: format!(
                "\nLo más probable, sin estar demostrado: no cabe por la red. Ocupa {size} bytes y va marcado para no partirse, y {y} pide por TCP paquetes de {} como mucho (paquete {frame}).",
                mss.saturating_add(40)
            ),
            check: Some(ping),
            bytes: size.saturating_sub(28),
            split: false,
        },
        // Por debajo de 1.400 cabe por casi todas las VPN: no merece la pena decirlo.
        None if size > 1400 => Size {
            text: format!("\nEl mensaje ocupa {size} bytes y va marcado para no partirse: por una VPN puede no caber. Es una causa posible, no demostrada."),
            check: Some(ping),
            bytes: size.saturating_sub(28),
            split: false,
        },
        None => Size::default(),
    }
}

/// La prueba que confirma o descarta que `m` no llega a su destino.
fn probe(m: &Msg, size: &Size) -> Option<Probe> {
    Some(Probe { from: m.src.ip().to_string(), ip: m.dst.ip().to_string(), port: if m.tcp { 0 } else { m.dst.port() }, bytes: size.bytes, split: size.split })
}

/// ¿Da señales de vida el equipo que no contesta?
fn alive(cap: &Capture, m: &Msg) -> String {
    let y = m.dst.ip();
    match cap.heard.get(&y) {
        Some((ts, frame, port)) => {
            let gap = (m.ts - ts).abs();
            let when = if *ts < m.ts { "antes" } else { "después" };
            format!("\n{y} no está apagado: la captura ve otro paquete suyo {} {when} (el {frame}, desde el puerto {port}).", secs(gap))
        }
        None => format!("\nEn toda la captura no hay ningún paquete de {y}."),
    }
}

fn no_answer(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    if c.one_sided {
        return;
    }
    for t in &c.txs {
        let Some(m) = t.reqs.first().and_then(|i| c.msg(cap, *i)) else { continue };
        if t.method == "ACK" {
            continue;
        }
        if !t.resps.is_empty() {
            // Solo un 100 Trying y nada más en 32 s: más adelante no contesta nadie.
            let only = t.resps.iter().all(|r| c.msg(cap, *r).and_then(|m| m.sip.code()) == Some(100));
            let waited = cap.last - m.ts;
            if t.method == "INVITE" && only && c.cancel.is_none() && waited >= 32.0 {
                let f = finding(
                    "SIN_RESPUESTA",
                    Level::Problema,
                    "La llamada se queda en «100 Trying»".into(),
                    format!("{} recibió el INVITE y dijo que lo estaba tratando, pero en {} no llegó nada más.", m.dst.ip(), secs(waited)),
                    &["Registros del equipo que dijo «100 Trying»: a dónde intentó mandar la llamada", "Red y rutas desde ese equipo hacia el siguiente"],
                    true,
                );
                n.add(f, &[t.reqs.as_slice(), t.resps.as_slice()].concat(), &[]);
                n.absent(t.resps.last().copied().unwrap_or(0), Some((m.dst.ip(), m.src.ip())), "la respuesta definitiva");
            }
            continue;
        }
        // Una respuesta con otro identificador (equipos antiguos) también vale.
        if c.txs.iter().any(|o| o.cseq == t.cseq && o.method == t.method && !o.resps.is_empty()) {
            continue;
        }
        let before = n.out.len();
        let tries = tries(c, t);
        let size = size_note(cap, n.calls, m);
        let last = t.reqs.last().and_then(|i| c.msg(cap, *i)).map_or(m.ts, |m| m.ts);
        // Quien manda el INVITE se rindió: devolvió un error por el tramo de entrada.
        let gave_up = c.prev.and_then(|l| n.calls.get(l.call)).and_then(|a| {
            let (code, at) = a.tx().and_then(|x| last_final(cap, a, x)).filter(|x| x.0 >= 400)?;
            a.msg(cap, at).filter(|e| e.ts > last).map(|e| (code, e.ts - m.ts, a, e))
        });
        let rest = cap.last - t.reqs.last().and_then(|i| c.msg(cap, *i)).map_or(m.ts, |m| m.ts);
        let refused = cap.refused.get(&m.dst).copied();
        if let Some(frame) = refused {
            let f = finding(
                "SIN_RESPUESTA",
                Level::Problema,
                format!("Nadie escucha en {}", m.dst),
                format!("La red devuelve «puerto inalcanzable» cuando {} manda el {} a {}.", m.src.ip(), t.method, m.dst),
                &["Que el servicio SIP del destino esté en marcha", "IP y puerto configurados en el origen"],
                false,
            );
            n.add(f, &t.reqs, &[frame]);
        } else if let Some((code, wait, a, e)) = gave_up.filter(|_| tries == 2) {
            let (x, y) = (m.src.ip(), m.dst.ip());
            let quiet = alive(cap, m);
            let who = a.caller.map(|i| i.to_string()).unwrap_or_default();
            let mut f = finding(
                "SIN_RESPUESTA",
                Level::Problema,
                format!("{y} no contesta al INVITE"),
                format!(
                    "{x} lo mandó 2 veces a {} y no se ve ninguna respuesta. A los {} se rindió y devolvió un {code} a {who}.{quiet}{}",
                    m.dst,
                    secs(wait),
                    size.text
                ),
                &[],
                true,
            );
            f.probe = probe(m, &size);
            f.check = reach(m, size.check);
            n.add(f, &t.reqs, &e.frames);
        } else if let Some(d) = n.deaf.get(&(m.dst.ip(), m.src.ip())).and_then(|d| d.first()).filter(|_| !m.tcp && rest > 4.0) {
            // Con un intento bastaría la duda, pero se ve que tampoco le llega lo demás.
            let (x, y) = (m.src.ip(), m.dst.ip());
            let other = n.calls.get(d.call).and_then(|c| Some((c, c.txs.get(d.tx)?)));
            let frames: Vec<u32> =
                other.iter().flat_map(|(c, t)| t.reqs.iter().filter_map(|r| c.msg(cap, *r))).flat_map(|m| m.frames.iter().copied()).collect();
            let what = other.map(|x| x.1.method.as_str()).unwrap_or_default();
            let f = finding(
                "SIN_RESPUESTA",
                Level::Problema,
                format!("{y} no contesta al {}", t.method),
                format!("{x} se lo manda y no se ve respuesta. {y} tampoco se entera de lo demás: repite su {what} aunque {x} ya se lo ha contestado. Todo apunta a que lo que sale de {x} no le llega."),
                &[],
                true,
            );
            let mut f = f;
            f.check = way_back(x, y);
            f.probe = probe(m, &Size::default());
            n.add(f, &t.reqs, &frames);
        } else if tries >= 3 {
            let mut f = finding(
                "SIN_RESPUESTA",
                Level::Problema,
                format!("{} no contesta al {}", m.dst.ip(), t.method),
                format!("{} mandó el {} {tries} veces a {} y no recibió ninguna respuesta.{}{}", m.src.ip(), t.method, m.dst, alive(cap, m), size.text),
                &[],
                true,
            );
            f.probe = probe(m, &size);
            f.check = reach(m, size.check);
            n.add(f, &t.reqs, &[]);
        } else if rest > 1.0 || c.is_call {
            let why = if m.tcp || rest <= 1.0 {
                "La captura no permite saber si llegó a contestarse."
            } else if tries > 1 {
                "El origen lo repitió una vez y no volvió a insistir. La captura no permite saber si después llegó a contestarse."
            } else {
                "El origen no volvió a insistir, así que la respuesta pudo ir por otro camino."
            };
            n.unsure(
                "SIN_RESPUESTA",
                &format!("No se ve respuesta al {}", t.method),
                format!("Se ve el {} de {} a {}, pero ninguna respuesta. {why}{}", t.method, m.src.ip(), m.dst.ip(), size.text),
                &["Capturar en el equipo de destino", "Dejar la captura en marcha hasta que acabe la llamada"],
                &t.reqs,
                &[],
            );
        }
        if n.out.len() > before {
            n.moment(m.ts);
            n.absent(t.reqs.last().copied().unwrap_or(0), Some((m.dst.ip(), m.src.ip())), "la respuesta");
        }
    }
}

/// Qué mirar cuando un equipo no contesta a otro.
fn reach(m: &Msg, size: Option<String>) -> Vec<String> {
    let (x, y) = (m.src.ip(), m.dst.ip());
    let mut v = vec![
        format!("Que {y} esté encendido y con SIP en el puerto {}", m.dst.port()),
        format!("Red, rutas y cortafuegos entre {x} y {y}, en los dos sentidos"),
        format!("Capturar en {y}: si le llega el {} y a dónde contesta", m.sip.method),
    ];
    if let Some(c) = size {
        v.insert(0, c);
    }
    v
}

/// Qué mirar cuando lo que sale de `x` no llega a `y`, pero lo de `y` sí llega.
fn way_back(x: IpAddr, y: IpAddr) -> Vec<String> {
    vec![
        format!("El camino de {x} hacia {y}: rutas, cortafuegos y VPN de esa sede"),
        "Si les pasa a más equipos de la misma red: entonces no es el teléfono".into(),
        format!("Capturar en {y}, o en su router, para ver si le llega la respuesta"),
    ]
}

/// Repite una petición que ya se le ha contestado.
fn unheard(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    let mine: Vec<_> = n.deaf.iter().flat_map(|(k, v)| v.iter().filter(|d| d.call == n.index).map(move |d| (*k, d))).collect();
    let Some(((who, to), d)) = mine.into_iter().min_by_key(|x| x.1.tx) else { return };
    let Some(t) = c.txs.get(d.tx) else { return };
    let mut f = finding(
        "RESPUESTA_NO_LLEGA",
        Level::Problema,
        format!("A {who} no le llegan las respuestas"),
        format!(
            "{who} repite el {} {} veces aunque la captura ve que {to} ya se lo ha contestado. O la respuesta se pierde después de este punto, o {who} la descarta.",
            t.method, d.times
        ),
        &[],
        true,
    );
    f.check = way_back(to, who);
    // Se prueba al revés: de quien contesta a quien no se entera.
    f.probe =
        t.reqs.first().and_then(|r| c.msg(cap, *r)).map(|m| Probe { from: to.to_string(), ip: who.to_string(), port: m.src.port(), bytes: 0, split: false });
    n.add(f, &[t.reqs.as_slice(), t.resps.as_slice()].concat(), &[]);
}

// ---------- 2 y 3. errores y autenticación ----------

/// Lo que se ve en el tramo siguiente cuando esta llamada acaba en error.
struct Onward {
    text: String,
    /// Se mandó de nuevo y nadie contestó, o la red dijo que ahí no hay nadie.
    silent: bool,
    check: Vec<String>,
    probe: Option<Probe>,
    frames: Vec<u32>,
}

fn onward(n: &New, by: IpAddr, when: f64) -> Option<Onward> {
    let cap = n.cap;
    // Si probó varias rutas, cuenta la última antes de devolver el error.
    let legs = n.call.next.iter().filter_map(|l| Some((l, n.calls.get(l.call)?)));
    let (l, c, t, m) =
        legs.filter_map(|(l, c)| Some((l, c, c.tx()?, c.tx().and_then(|t| t.reqs.first()).and_then(|r| c.msg(cap, *r))?))).rfind(|x| x.3.ts < when)?;
    if m.src.ip() != by || c.one_sided {
        return None;
    }
    let y = m.dst.ip();
    let same = if l.exact { "mismo número" } else { "mismo número salvo el prefijo" };
    let intro =
        format!("\n{by} pasó la llamada a {} (parece la misma llamada: {same} y {} después)", m.dst, secs(l.after.max(0.1)).replace("0,1 s", "menos de 0,2 s"));
    let mut frames = m.frames.clone();
    let (text, silent) = match last_final(cap, c, t) {
        Some((code, at)) if code >= 400 => {
            frames.extend(c.msg(cap, at).map(|e| e.frames.clone()).unwrap_or_default());
            (format!("{intro}, y {y} respondió {code}: {}.", textos::sip_error(code).title.to_lowercase()), false)
        }
        Some(_) => return None,
        None if t.resps.is_empty() => {
            let refused = cap.refused.get(&m.dst);
            frames.extend(refused);
            let times = tries(c, t);
            frames.extend(t.reqs.iter().skip(1).filter_map(|r| c.msg(cap, *r)).flat_map(|m| m.frames.iter().copied()));
            let sent = if times > 1 { format!(", se lo mandó {times} veces") } else { String::new() };
            let size = size_note(cap, n.calls, m);
            let end = if refused.is_some() { "la red dice que ahí no escucha nadie" } else { "no se ve ninguna respuesta" };
            let text = format!("{intro}{sent} y {end}.{}{}", if times > 1 { alive(cap, m) } else { String::new() }, size.text);
            return Some(Onward { text, silent: times > 1 || refused.is_some(), probe: probe(m, &size), check: reach(m, size.check), frames });
        }
        None => (format!("{intro}, y {y} empezó a tratarla, pero no se ve cómo acabó."), false),
    };
    Some(Onward {
        text,
        silent,
        check: vec![format!("Registros de {y}: por qué responde así"), "Abrir el otro tramo para ver sus mensajes".into()],
        probe: None,
        frames,
    })
}

/// Lo que el equipo añade al error, traducido si es una causa Q.850.
fn reason(m: &Msg) -> String {
    let raw = &m.sip.reason;
    match m.sip.cause().and_then(|c| Some((c, textos::cause(c)?))) {
        Some((c, text)) => format!(" Motivo que da: {text} (causa Q.850 {c})."),
        None if raw.is_empty() => String::new(),
        None => format!(" El equipo añade: «{raw}»."),
    }
}

fn errors(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    for (i, t) in c.txs.iter().enumerate() {
        let Some((code, at)) = last_final(cap, c, t) else { continue };
        if code < 300 || matches!(code, 401 | 407) {
            continue;
        }
        // Lo que importa es cómo acabó: un reintento posterior que salió bien lo borra.
        let better = c.txs.iter().skip(i + 1).filter(|o| o.method == t.method && o.inside == t.inside).filter_map(|o| last_final(cap, c, o)).any(|x| x.0 < 300);
        // Un proxy pasa la misma respuesta hacia atrás: se cuenta una vez, donde nace.
        let known = c.txs.iter().take(i).any(|o| o.cseq == t.cseq && o.method == t.method && last_final(cap, c, o).is_some_and(|x| x.0 >= 300));
        if better || known || (t.method == "INVITE" && !t.inside && c.answer.is_some()) {
            continue;
        }
        let same = c.txs.iter().filter(|o| o.cseq == t.cseq && o.method == t.method);
        let born = same.filter_map(|o| o.resps.iter().find(|r| c.msg(cap, **r).and_then(|m| m.sip.code()) == Some(code)).copied()).min().unwrap_or(at);
        let Some(m) = c.msg(cap, born) else { continue };
        let said = reason(m);
        if code < 400 {
            let f = finding(
                "SIP_3XX",
                Level::Info,
                format!("Llamada redirigida ({code})"),
                format!("{} pide llamar a otro destino.{said}", m.src.ip()),
                &[],
                false,
            );
            n.add(f, &[born], &[]);
            continue;
        }
        let x = textos::sip_error(code);
        let mut level = x.level;
        // Un sondeo contestado con un error demuestra que el equipo está vivo.
        if t.method == "OPTIONS" && !matches!(code, 408 | 500..=599) || matches!((t.method.as_str(), code), ("BYE" | "CANCEL", 481)) {
            level = Level::Info;
        }
        let during = if t.inside && t.method == "INVITE" { " Fue un cambio durante la llamada, que pudo seguir como estaba." } else { "" };
        if !during.is_empty() && level == Level::Problema {
            level = Level::Aviso;
        }
        let tried = c.txs.iter().flat_map(|o| &o.reqs).filter_map(|r| c.msg(cap, *r)).any(|m| m.sip.credentials);
        let login = if code == 403 && tried { " Llegó después de mandar usuario y contraseña, que pueden no valer." } else { "" };
        let more = if t.method == "INVITE" && !t.inside { onward(n, m.src.ip(), m.ts) } else { None };
        // Con el tramo siguiente a la vista sobra la explicación general.
        let network = matches!(code, 408 | 480 | 500..=599);
        let silent = network && more.as_ref().is_some_and(|o| o.silent);
        let rang = t.resps.iter().filter_map(|r| c.msg(cap, *r)).find(|r| r.sip.code() == Some(180) && r.src == m.src).map(|r| m.ts - r.ts);
        let rang = rang.filter(|_| matches!(code, 408 | 480 | 486 | 600 | 603) && t.method == "INVITE");
        // Sonó y nadie lo cogió: es un resultado, no una avería, salvo que diga otra cosa.
        let nobody = rang.is_some() && !t.inside && matches!(code, 408 | 480) && m.sip.cause().is_none_or(|x| !hechos::BAD_CAUSES.contains(&x) && x != 27);
        if nobody {
            level = Level::Info;
        }
        let (title, what) = match (silent, rang) {
            (true, _) => ("El siguiente equipo no contesta", String::new()),
            (_, Some(s)) => (
                match code {
                    603 => "Sonó y se rechazó",
                    408 | 480 => "Sonó y nadie contestó",
                    _ => "Sonó y después dio ocupado",
                },
                format!(
                    "Sonó {} antes de responder esto: la llamada llegó bien hasta ahí.{} ",
                    secs(s),
                    if nobody { "" } else { " Suele ser que la rechazan en el terminal." }
                ),
            ),
            _ => (x.title, format!("{} ", x.what)),
        };
        let mut f = finding(
            &format!("SIP_{code}"),
            level,
            format!("{title} ({code})"),
            format!("{what}Lo responde {} al {}.{during}{login}{said}", m.src.ip(), t.method),
            x.check,
            x.escalate && level == Level::Problema,
        );
        let mut frames = Vec::new();
        if nobody {
            f.check.clear();
        } else if rang.is_some() {
            f.check = vec![
                format!("Si alguien rechazó la llamada en el terminal que hay detrás de {}", m.src.ip()),
                "Si nadie la rechazó: desvíos, «no molestar» y cobertura o batería si es inalámbrico".into(),
            ];
        }
        if let Some(o) = more {
            f.explanation += &o.text;
            f.check = o.check;
            f.probe = o.probe;
            frames = o.frames;
        }
        let mut proof: Vec<usize> = t.reqs.first().copied().into_iter().collect();
        proof.push(born);
        n.add(f, &proof, &frames);
    }
}

fn login(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    let mut done: HashSet<&str> = HashSet::new();
    for (i, t) in c.txs.iter().enumerate() {
        let Some((code @ (401 | 407), at)) = last_final(cap, c, t) else { continue };
        if done.contains(t.method.as_str()) {
            continue;
        }
        let (Some(req), Some(ask)) = (t.reqs.first().and_then(|r| c.msg(cap, *r)), c.msg(cap, at)) else { continue };
        let next = c.txs.iter().skip(i + 1).find(|o| o.method == t.method && o.cseq > t.cseq && !o.reqs.is_empty());
        // La misma petición vista en dos tramos: el reintento ya se mira en el primero.
        let sent = req.sip.credentials;
        if sent && !ask.sip.stale && previous_realm(cap, c, i).is_some_and(|r| r == ask.sip.realm) {
            let accepted = c.txs.iter().skip(i + 1).filter(|o| o.method == t.method).filter_map(|o| last_final(cap, c, o)).any(|x| !matches!(x.0, 401 | 407));
            if accepted {
                continue;
            }
            done.insert(&t.method);
            let f = finding(
                "AUTENTICACION",
                Level::Problema,
                format!("Usuario o contraseña no aceptados ({code})"),
                format!("{} mandó sus credenciales y {} las volvió a pedir.", req.src.ip(), ask.src.ip()),
                &["Usuario y contraseña en los dos equipos", "Dominio (realm) que pide el servidor"],
                false,
            );
            n.add(f, &[t.reqs.first().copied().unwrap_or(at), at], &[]);
        } else if next.is_none() {
            done.insert(&t.method);
            if cap.last - ask.ts > 4.0 {
                let f = finding(
                    "AUTENTICACION",
                    Level::Aviso,
                    format!("No contesta a la petición de contraseña ({code})"),
                    format!(
                        "{} pide usuario y contraseña y {} no lo vuelve a intentar en los {} siguientes.",
                        ask.src.ip(),
                        req.src.ip(),
                        secs(cap.last - ask.ts)
                    ),
                    &["Que el origen tenga usuario y contraseña puestos", "Si debería entrar por IP permitida, sin contraseña"],
                    false,
                );
                n.add(f, &[at], &[]);
                n.absent(at, Some((req.src.ip(), ask.src.ip())), &format!("el {} con la contraseña", t.method));
            } else {
                n.unsure(
                    "AUTENTICACION",
                    "Pide contraseña y la captura acaba ahí",
                    format!("{} pide usuario y contraseña. Es un paso normal, pero no se ve cómo sigue.", ask.src.ip()),
                    &["Alargar la captura unos segundos más"],
                    &[at],
                    &[],
                );
            }
        }
    }
}

/// Dominio que se pidió en el intento anterior a `i`.
fn previous_realm<'a>(cap: &'a Capture, c: &Call, i: usize) -> Option<&'a str> {
    let t = c.txs.get(i)?;
    let before = c.txs.iter().take(i).rev().filter(|o| o.method == t.method && o.cseq < t.cseq);
    before.filter_map(|o| last_final(cap, c, o)).filter(|x| matches!(x.0, 401 | 407)).find_map(|x| Some(c.msg(cap, x.1)?.sip.realm.as_str()))
}

// ---------- 4. ACK perdido ----------

fn lost_ack(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    for t in c.txs.iter().filter(|t| t.method == "INVITE") {
        let oks: Vec<usize> = t.resps.iter().filter(|r| c.msg(cap, **r).and_then(|m| m.sip.code()).is_some_and(|x| x / 100 == 2)).copied().collect();
        let (Some(first), again) = (oks.first().copied(), oks.iter().filter(|i| c.again.contains(i)).count()) else { continue };
        let (Some(ok), Some(last)) = (c.msg(cap, first), oks.last().and_then(|i| c.msg(cap, *i))) else { continue };
        if again == 0 {
            continue;
        }
        let acks: Vec<usize> = c.txs.iter().filter(|a| a.method == "ACK" && a.cseq == t.cseq).flat_map(|a| a.reqs.iter().copied()).collect();
        let first_ack = acks.first().and_then(|i| c.msg(cap, *i)).map(|m| m.ts);
        let after = oks.iter().filter(|i| c.again.contains(i)).filter_map(|i| c.msg(cap, *i)).filter(|m| first_ack.is_some_and(|a| m.ts > a + 0.1)).count();
        let proof = [oks.as_slice(), acks.as_slice()].concat();
        let who = ok.src.ip();
        let seen = first_ack.is_some();
        if (seen && after >= 2) || (!seen && again >= 3) {
            let text = if seen {
                format!("{who} repite el 200 OK {again} veces aunque la captura sí ve el ACK: se pierde entre este punto y {who}.")
            } else {
                format!("{who} repite el 200 OK {again} veces durante {} porque no recibe el ACK.", secs(last.ts - ok.ts))
            };
            let f = finding(
                "ACK_PERDIDO",
                Level::Problema,
                "El 200 OK no recibe su ACK".into(),
                text,
                &["Dirección del Contact del 200 OK: el ACK va ahí", "Cortafuegos o NAT entre los dos equipos", "Cabeceras Record-Route y Route"],
                true,
            );
            n.add(f, &proof, &[]);
            n.moment(ok.ts);
            if !seen {
                n.absent(first, Some((ok.dst.ip(), ok.src.ip())), "el ACK");
            }
            // Sin ACK, el protocolo manda rendirse a los 32 s.
            if let Some((end, at, side)) = c.bye {
                if side == Side::Callee && (28.0..=40.0).contains(&(end - ok.ts)) {
                    let f = finding(
                        "CORTE_SIN_ACK",
                        Level::Info,
                        format!("Cuelga el llamado a los {}", secs(end - ok.ts)),
                        "Un equipo que no recibe el ACK deja de esperar a los 32 s y corta la llamada.".into(),
                        &[],
                        false,
                    );
                    n.add(f, &[at], &[]);
                }
            }
        } else {
            let f = finding(
                "ACK_TARDE",
                Level::Info,
                "El 200 OK tuvo que repetirse".into(),
                format!("{who} repitió el 200 OK {again} {} y después dejó de hacerlo.", if again == 1 { "vez" } else { "veces" }),
                &["Pérdida o retraso en la red entre los dos equipos"],
                false,
            );
            n.add(f, &proof, &[]);
        }
    }
}

// ---------- 5, 6 y 7. audio ----------

/// Equipo que debería mandar el audio de `side`, para nombrarlo.
fn media_ip(cap: &Capture, c: &Call, side: Side) -> Option<IpAddr> {
    let real = c.flows(cap, side).map(|s| s.src.ip()).next();
    let towards = c.flows(cap, side.other()).map(|s| s.dst.ip()).next();
    real.or(towards).or(c.ends_of(side).last().map(|e| e.addr.ip()))
}

fn name(cap: &Capture, c: &Call, side: Side) -> String {
    match media_ip(cap, c, side) {
        Some(ip) => format!("el {} ({ip})", side.name()),
        None => format!("el {}", side.name()),
    }
}

/// «de» delante de lo que devuelve `name`.
fn of(who: &str) -> String {
    match who.strip_prefix("el ") {
        Some(w) => format!("del {w}"),
        None => format!("de {who}"),
    }
}

fn proof_of(s: &Stream) -> [u32; 2] {
    [s.first_frame, s.last_frame]
}

fn audio(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    let Some((from, ok)) = c.answer else { return };
    let to = c.end(cap);
    if c.fax {
        return;
    }
    if to - from < MIN_TALK {
        return cierre::short(n, from, to, ok);
    }
    let sides = [Side::Caller, Side::Callee];
    if !c.sdp_seen {
        return n.unsure(
            "SIN_AUDIO",
            "No se sabe por dónde va el audio",
            "La llamada se contestó, pero en la captura no hay ningún SDP que diga a qué IP y puerto va el audio.".into(),
            &["Volver a capturar con los paquetes enteros (tcpdump -s 0)"],
            &[ok],
            &[],
        );
    }
    let due = sides.map(|s| c.allowed(s, from, to) >= MIN_TALK);
    let sent = sides.map(|s| c.packets(cap, s));
    match (due, sent) {
        ([false, false], _) => {}
        (_, [0, 0]) => no_audio(n, from, to, ok),
        ([true, true], [a, 0]) if a >= 25 => one_way(n, Side::Caller, ok),
        ([true, true], [0, b]) if b >= 25 => one_way(n, Side::Callee, ok),
        (_, [a, b]) if a > 0 && b > 0 => stops(n, from, to),
        ([x, y], [a, b]) if (x && a == 0) || (y && b == 0) => n.unsure(
            "SIN_AUDIO",
            "Apenas se ve audio en la llamada",
            format!("Hay {} paquetes de audio en {} de llamada: muy pocos para saber qué pasa.", a + b, secs(to - from)),
            &["Capturar en uno de los equipos que mandan el audio"],
            &[ok],
            &[],
        ),
        _ => {}
    }
    cierre::left_open(n);
    cierre::mute(n);
    cierre::other_codec(n);
    cierre::private_ip(n);
}

fn no_audio(n: &mut New, from: f64, to: f64, ok: usize) {
    let (cap, c) = (n.cap, n.call);
    let ends: Vec<_> = c.ends.iter().flatten().map(|e| e.addr).collect();
    let text = format!("La llamada duró {} contestada y no se ve ningún paquete de audio en ningún sentido.", secs(to - from));
    // Con un SDP a medias no se sabe a dónde iba el audio.
    let partial = c.msgs.iter().filter_map(|i| cap.msgs.get(*i)).any(|m| m.cut && m.sip.method == "INVITE");
    if let Some((addr, frame)) = ends.iter().find_map(|a| Some((a, *cap.refused.get(a)?))) {
        let f = finding(
            "SIN_AUDIO",
            Level::Problema,
            "Sin audio: el puerto está cerrado".into(),
            format!("{text} {addr} rechaza el audio que le llega («puerto inalcanzable»)."),
            &["Que el equipo que rechaza use la IP y el puerto que anuncia en el SDP"],
            true,
        );
        return n.add(f, &[ok], &[frame]);
    }
    let has = |ip: IpAddr| ends.iter().any(|a| a.ip() == ip);
    // Audio de otras llamadas de estos equipos: el punto de captura sí lo ve.
    if let Some(s) = cap.streams.iter().find(|s| !partial && (has(s.src.ip()) || has(s.dst.ip()))) {
        let f = finding(
            "SIN_AUDIO",
            Level::Problema,
            "Sin audio en ningún sentido".into(),
            format!(
                "{text} La captura sí ve audio de otras llamadas de estos equipos (por ejemplo, el paquete {}), así que aquí debería verse.",
                s.first_frame
            ),
            &["IP y puerto de audio que anuncia cada SDP", "Cortafuegos: puertos RTP entre los dos equipos", "Rutas entre las redes de audio"],
            true,
        );
        return n.add(f, &[ok], &[]);
    }
    n.unsure(
        "SIN_AUDIO",
        "No se ve el audio de la llamada",
        if partial {
            format!("{text} La captura solo guardó el principio de alguno de sus mensajes, así que no se sabe bien a dónde iba.")
        } else {
            format!("{text} Tampoco se ve audio de estos equipos en otras llamadas: puede que no pase por donde se capturó.")
        },
        &["Capturar en uno de los equipos que mandan el audio", "Quitar el filtro por puerto 5060 al capturar"],
        &[ok],
        &[],
    );
}

/// Solo se ve el audio que manda `talks`.
fn one_way(n: &mut New, talks: Side, ok: usize) {
    let (cap, c) = (n.cap, n.call);
    let mute = talks.other();
    let (who, other) = (name(cap, c, mute), name(cap, c, talks));
    let (Some(x), Some(y)) = (media_ip(cap, c, mute), media_ip(cap, c, talks)) else { return };
    let frames: Vec<u32> = c.flows(cap, talks).flat_map(proof_of).collect();
    let text = format!("Se ve el audio que manda {other}, pero ninguno {}, y lo negociado pedía los dos sentidos.", of(&who));
    let seen = if cap.pairs.contains(&(x, y)) {
        Some(format!("La captura sí ve otros paquetes de {x} a {y}."))
    } else if cap.dsts.contains(&y) {
        Some(format!("La captura sí ve otros paquetes que llegan a {y}."))
    } else if cap.srcs.contains(&x) {
        Some(format!("La captura sí ve otros paquetes que salen de {x}."))
    } else {
        None
    };
    match seen {
        Some(seen) => {
            let f = finding(
                "AUDIO_UN_SENTIDO",
                Level::Problema,
                format!("Audio en un solo sentido: no llega el del {}", mute.name()),
                format!("{text} {seen} O no lo manda, o se pierde antes de este punto."),
                &[
                    "Capturar en el equipo que no se oye: si lo manda y a qué IP",
                    "Cortafuegos o NAT en ese sentido (puertos RTP)",
                    "IP y puerto de audio del SDP que recibe ese equipo",
                ],
                true,
            );
            n.add(f, &[ok], &frames);
        }
        None => n.unsure(
            "AUDIO_UN_SENTIDO",
            "Solo se ve el audio de un lado",
            format!("{text} La captura no ve nada más en ese sentido, así que puede que solo recoja uno."),
            &["Capturar los dos sentidos: si es un puerto espejo, entrada y salida", "Capturar también en el otro equipo"],
            &[ok],
            &frames,
        ),
    }
}

/// Los dos sentidos empezaron bien, pero alguno se para antes del final.
fn stops(n: &mut New, from: f64, to: f64) {
    let (cap, c) = (n.cap, n.call);
    let last = |side| c.flows(cap, side).max_by(|a, b| a.last.total_cmp(&b.last));
    let (Some(a), Some(b)) = (last(Side::Caller), last(Side::Callee)) else { return };
    // Lo que falta, sin contar la retención. Tras un ruido de confort (tipo 13),
    // el silencio es ahorro de red y no un corte.
    let missing = |side: Side, s: &Stream| if s.last_pt == 13 { 0.0 } else { c.allowed(side, s.last.max(from), to) };
    let (ma, mb) = (missing(Side::Caller, a), missing(Side::Callee, b));
    if ma >= STOP_WARN && mb >= STOP_WARN && (a.last - b.last).abs() < 2.0 && c.bye.is_some() {
        let f = finding(
            "AUDIO_SE_CORTA",
            Level::Aviso,
            format!("El audio se corta en los dos sentidos {} antes de colgar", secs(ma.min(mb))),
            "Los dos sentidos dejan de verse casi a la vez y la llamada sigue abierta. Puede ser un corte de red o que el audio cambiara de camino.".into(),
            &["Si los usuarios notaron el corte a esa hora", "Cortes o cambios de ruta en la red entre los dos equipos"],
            true,
        );
        n.add(f, &c.bye.map(|b| vec![b.1]).unwrap_or_default(), &[a.last_frame, b.last_frame]);
        return n.moment(a.last.max(b.last));
    }
    for (side, s, gone, other) in [(Side::Caller, a, ma, b), (Side::Callee, b, mb, a)] {
        if gone < STOP_WARN || other.last - s.last < STOP_WARN - 1.0 {
            continue;
        }
        let level = if gone >= STOP_BAD { Level::Problema } else { Level::Aviso };
        let f = finding(
            "AUDIO_SE_CORTA",
            level,
            format!("El audio del {} se corta {} antes del final", side.name(), secs(gone)),
            format!("Deja de verse el audio {} mientras el del otro lado sigue. No había retención en ese momento.", of(&name(cap, c, side))),
            &["Capturar en ese equipo: si deja de mandar o si se pierde por el camino", "Cortafuegos o NAT que cierre el puerto al cabo de un tiempo"],
            true,
        );
        n.add(f, &[], &[s.last_frame, other.last_frame]);
        n.moment(s.last);
    }
}

// ---------- 8. pérdida y jitter ----------

fn quality(n: &mut New) {
    let (cap, c) = (n.cap, n.call);
    for side in [Side::Caller, Side::Callee] {
        let flows: Vec<&Stream> = c.flows(cap, side).filter(|s| s.packets >= MIN_PACKETS).collect();
        let who = name(cap, c, side);
        if let Some(s) = flows.iter().max_by(|a, b| a.loss().total_cmp(&b.loss())).filter(|s| s.loss() >= LOSS_WARN) {
            let text = format!(
                "Del audio que manda {who} faltan {} de {} paquetes. Se pierden entre ese equipo y el punto de captura{}.",
                s.lost,
                s.lost + s.packets,
                if s.burst >= 10 { format!("; la mayor pérdida seguida es de {} paquetes", s.burst) } else { String::new() }
            );
            if cap.dropped > 0 {
                // El propio programa de captura perdió paquetes: no se puede culpar a la red.
                n.unsure(
                    "PERDIDA",
                    "Faltan paquetes, pero la captura también perdió",
                    format!("{text} El programa de captura avisa de que él mismo perdió {}.", cap.dropped),
                    &["Repetir la captura con un filtro más estrecho o en un equipo con menos carga"],
                    &[],
                    &[s.burst_frame],
                );
            } else {
                let level = if s.loss() >= LOSS_BAD { Level::Problema } else { Level::Aviso };
                let f = finding(
                    "PERDIDA",
                    level,
                    format!("Pérdida del {} en el audio del {}", pct(s.loss()), side.name()),
                    text,
                    &["Errores y saturación en la red de ese lado", "Prioridad del audio (QoS)", "Wifi o VPN en ese tramo"],
                    level == Level::Problema,
                );
                n.add(f, &[], &[s.burst_frame]);
            }
        }
        // Un pico suelto no se oye: se pide al menos un segundo de paquetes.
        if let Some(s) = flows.iter().max_by(|a, b| a.jitter_max.total_cmp(&b.jitter_max)).filter(|s| s.jitter_warn >= 50) {
            let level = if s.jitter_bad >= 50 { Level::Problema } else { Level::Aviso };
            let f = finding(
                "JITTER",
                level,
                format!("Jitter de hasta {:.0} ms en el audio del {}", s.jitter_max, side.name()),
                format!(
                    "Los paquetes que manda {who} llegan a destiempo: media de {:.0} ms y máximo de {:.0} ms. A partir de {JITTER_WARN:.0} ms puede notarse y con más de {JITTER_BAD:.0} ms la voz suele cortarse.",
                    s.jitter_mean().unwrap_or(0.0),
                    s.jitter_max
                ),
                &["Saturación en la red de ese lado", "Prioridad del audio (QoS)", "Wifi o VPN en ese tramo", "Carga del equipo que lo manda"],
                level == Level::Problema,
            );
            n.add(f, &[], &[s.jitter_frame]);
        }
    }
}

// ---------- qué se ha podido comprobar ----------

pub fn checks(cap: &Capture, c: &Call, f: &[Finding]) -> Vec<Check> {
    let bad = |codes: &[&str]| {
        f.iter().find(|x| codes.contains(&x.code.as_str()) || (codes.contains(&"SIP_") && x.code.starts_with("SIP_") && x.level > Level::Info))
    };
    let state = |x: Option<&Finding>| match x {
        None => Seen::Ok,
        Some(x) if x.conclusive => Seen::Bad,
        Some(_) => Seen::Unknown,
    };
    let signal = bad(&["SIN_RESPUESTA", "AUTENTICACION", "ACK_PERDIDO", "SIP_", "SOLO_UN_LADO", "CANCELADA_SIN_SONAR", "SIN_FINAL", "CORTE_CON_MOTIVO"]);
    let mut out = vec![Check {
        label: "Señalización".into(),
        state: if c.late && signal.is_none() { Seen::Unknown } else { state(signal) },
        detail: if signal.is_some() || !c.late { String::new() } else { "La captura empezó con la llamada en marcha".into() },
    }];
    if !c.is_call || (c.answer.is_none() && c.streams.is_empty()) {
        return out;
    }
    for side in [Side::Caller, Side::Callee] {
        let n = c.packets(cap, side);
        let stopped = f.iter().any(|x| x.code == "AUDIO_SE_CORTA" && (x.title.contains(&format!("del {}", side.name())) || x.title.contains("dos sentidos")));
        let gone = bad(&["SIN_AUDIO", "AUDIO_UN_SENTIDO"]);
        let (state, detail) = match (n, gone) {
            _ if c.fax => (Seen::Unknown, "Es un fax T.38: no se analiza".into()),
            (0, Some(g)) => (state(Some(g)), if g.conclusive { "No llega".into() } else { "No se ve en esta captura".to_string() }),
            (0, None) => (Seen::Unknown, "No se ve en esta captura".into()),
            _ if stopped => (Seen::Bad, "Se corta antes del final".into()),
            _ if c.answer.is_none() => (Seen::Ok, "Se ve".into()),
            _ => match c.hears(cap, side) {
                Heard::Sound => (Seen::Ok, "Llega y suena".into()),
                Heard::Mute(t) if t >= MIN_TALK - 0.5 => (Seen::Bad, "Llega, pero es todo silencio".into()),
                Heard::Mute(_) | Heard::Nothing => (Seen::Unknown, "Llega muy poco para saber si suena".into()),
                Heard::Faint => (Seen::Unknown, "Llega, pero apenas suena".into()),
                Heard::Noise => (Seen::Unknown, "Solo manda ruido de confort".into()),
                Heard::Unknown(why) => (Seen::Unknown, format!("Llega, pero no se sabe si suena: {why}")),
            },
        };
        out.push(Check { label: format!("Audio del {}", side.name()), state, detail });
    }
    let enough = c.streams.iter().filter_map(|s| cap.streams.get(s.0)).any(|s| s.packets >= MIN_PACKETS);
    let q = bad(&["PERDIDA", "JITTER"]);
    out.push(Check {
        label: "Pérdida y jitter".into(),
        state: if enough { state(q) } else { Seen::Unknown },
        detail: if enough { String::new() } else { "Pocos paquetes de audio".into() },
    });
    out
}

// ---------- lo que se repite ----------

/// Qué les pasa a varias llamadas, sin los números de cada una. `who`: el equipo.
fn common(code: &str, title: &str, who: &str) -> String {
    match code {
        "SIN_RESPUESTA" => format!("sin respuesta de {who}"),
        "RESPUESTA_NO_LLEGA" => "a las que no les llega la respuesta".into(),
        "AUTENTICACION" => format!("con un problema de contraseña en {who}"),
        "ACK_PERDIDO" => format!("en las que {who} no recibe el ACK"),
        "CANCELADA_SIN_SONAR" => format!("canceladas sin que {who} las haga sonar"),
        "SIN_FINAL" => "que suenan y se quedan sin final".into(),
        "CORTE_CON_MOTIVO" => format!("{} ({who})", title.replacen("Se cortó", "cortadas", 1)),
        "LLAMADA_CORTA" => "muy cortas y sin audio".into(),
        "SIN_AUDIO" => "sin audio".into(),
        "AUDIO_UN_SENTIDO" => "con audio en un solo sentido".into(),
        "AUDIO_SE_CORTA" => "en las que se corta el audio".into(),
        "AUDIO_MUDO" => "con audio en silencio".into(),
        "CODEC_DISTINTO" => "con un códec que no se acordó".into(),
        "IP_PRIVADA" => "con una IP privada en el SDP".into(),
        "PERDIDA" => "con pérdida de paquetes de audio".into(),
        "JITTER" => "con jitter en el audio".into(),
        x => match x.strip_prefix("SIP_") {
            Some(n) => format!("con {n} desde {who}"),
            None => title.to_lowercase(),
        },
    }
}

/// Las llamadas que fallan por lo mismo y en el mismo equipo, dichas una vez.
pub fn causes(cap: &Capture, calls: &[Call], findings: &[Vec<Finding>]) -> Vec<Cause> {
    let mut by: BTreeMap<String, (Level, Vec<u32>)> = BTreeMap::new();
    for (i, (c, f)) in calls.iter().zip(findings).enumerate().filter(|(_, (c, _))| c.is_call) {
        let Some(f) = f.first().filter(|f| f.conclusive && f.level > Level::Info) else { continue };
        let msg = |n: Option<&u32>| n.and_then(|n| c.msg(cap, (*n as usize).checked_sub(1)?));
        let who = match f.code.as_str() {
            // A quien se le preguntó y no contesta.
            "SIN_RESPUESTA" | "CANCELADA_SIN_SONAR" => msg(f.messages.first()).map(|m| m.dst.ip()),
            "ACK_PERDIDO" => msg(f.messages.first()).map(|m| m.src.ip()),
            _ => msg(f.messages.last()).map(|m| m.src.ip()),
        };
        let text = common(&f.code, &f.title, &who.map(|w| w.to_string()).unwrap_or_default());
        let e = by.entry(text).or_insert((f.level, Vec::new()));
        e.0 = e.0.max(f.level);
        e.1.push(i as u32);
    }
    let mut out: Vec<Cause> = by
        .into_iter()
        .filter(|(_, v)| v.1.len() > 1)
        .map(|(text, (level, calls))| Cause { text: format!("{} llamadas {text}", calls.len()), level, calls })
        .collect();
    out.sort_by_key(|c| (std::cmp::Reverse(c.calls.len()), std::cmp::Reverse(c.level)));
    out.truncate(20);
    out
}

// ---------- avisos de la captura ----------

/// Varios equipos de la misma red a los que no les llega lo que se les contesta.
fn networks(cap: &Capture, calls: &[Call], deaf: &DeafMap) -> Vec<Finding> {
    let mut nets: BTreeMap<([u8; 3], IpAddr), Vec<IpAddr>> = BTreeMap::new();
    for (who, to) in deaf.keys() {
        if let IpAddr::V4(v) = who {
            let [a, b, c, _] = v.octets();
            nets.entry(([a, b, c], *to)).or_default().push(*who);
        }
    }
    let mut out = Vec::new();
    for (([a, b, c], to), mut who) in nets.into_iter().filter(|x| x.1.len() > 1) {
        who.sort_unstable();
        let mut names: Vec<String> = who.iter().take(5).map(|i| i.to_string()).collect();
        if who.len() > names.len() {
            names.push(format!("{} más", who.len() - names.len()));
        }
        let mut f = finding(
            "RED_SIN_VUELTA",
            Level::Problema,
            format!("A la red {a}.{b}.{c}.x no le llegan las respuestas"),
            format!(
                "{} equipos ({}) repiten peticiones que {to} ya les ha contestado. Al pasarles a varios, apunta a la red de esa sede y no a un teléfono.",
                who.len(),
                names.join(", ")
            ),
            &[],
            true,
        );
        f.check = vec![
            format!("El camino de {to} hacia esa red: rutas, cortafuegos y VPN"),
            "Capturar en el router de esa sede, para ver si llegan las respuestas".into(),
        ];
        let proof = who.iter().filter_map(|w| deaf.get(&(*w, to))?.first()).filter_map(|d| {
            let c = calls.get(d.call)?;
            c.msg(cap, *c.txs.get(d.tx)?.reqs.last()?)?.frames.last().copied()
        });
        f.frames = proof.take(MAX_PROOF).collect();
        out.push(f);
    }
    out
}

pub fn capture(cap: &Capture, calls: &[Call], deaf: &DeafMap) -> Vec<Finding> {
    let mut out = networks(cap, calls, deaf);
    let mut warn = |code: &str, level, title: &str, text: String, check: &[&str]| out.push(finding(code, level, title.into(), text, check, false));
    if cap.stats.other_link > 0 {
        warn(
            "ENLACE",
            Level::Aviso,
            "Paquetes de una red que no se sabe leer",
            format!("{} paquetes son de un tipo de enlace no admitido (el {}).", cap.stats.other_link, cap.stats.last_link),
            &["Capturar en Ethernet o con «tcpdump -i any»"],
        );
    }
    if cap.msgs.is_empty() {
        if cap.tls.is_empty() {
            warn(
                "SIN_SIP",
                Level::Aviso,
                "No hay señalización SIP",
                "En la captura no aparece ningún mensaje SIP.".into(),
                &["El filtro y el equipo donde se capturó", "Si el SIP va cifrado o por un túnel"],
            );
        } else {
            warn(
                "SIP_CIFRADO",
                Level::Aviso,
                "El SIP va cifrado (TLS)",
                "Se ve tráfico cifrado en los puertos de SIP: sin la clave no se puede analizar.".into(),
                &["Capturar en un tramo donde vaya sin cifrar"],
            );
        }
    } else if !cap.tls.is_empty() {
        warn(
            "SIP_CIFRADO",
            Level::Info,
            "Parte del SIP va cifrado (TLS)",
            "Hay tramos cifrados que no se pueden analizar: pueden faltar llamadas.".into(),
            &[],
        );
    }
    if cap.cut {
        warn(
            "ARCHIVO_CORTADO",
            Level::Aviso,
            "El archivo está cortado",
            "Termina a mitad de un paquete. Se ha analizado hasta ahí.".into(),
            &["Copiarlo otra vez, con la captura ya parada"],
        );
    }
    if cap.corrupt > 0 {
        warn("CORRUPTOS", Level::Info, "Paquetes que no se entienden", format!("Se han saltado {} que están mal formados.", cap.corrupt), &[]);
    }
    if !cap.unreadable.is_empty() {
        let n = cap.unreadable.len();
        let mut f = finding(
            "INVITE_ILEGIBLE",
            Level::Aviso,
            format!("{n} INVITE que no se {} podido leer", if n == 1 { "ha" } else { "han" }),
            "Están cortados o mal formados, y esas llamadas no salen en la lista.".into(),
            &["Capturar con los paquetes enteros (tcpdump -s 0)", "Verlos en «Avanzado»"],
            false,
        );
        f.frames = cap.unreadable.values().copied().collect();
        f.frames.sort_unstable();
        f.frames.truncate(MAX_PROOF);
        out.push(f);
    }
    let mut warn = |code: &str, level, title: &str, text: String, check: &[&str]| out.push(finding(code, level, title.into(), text, check, false));
    if cap.stats.cut > 0 && cap.stats.cut * 20 > cap.stats.ip {
        warn(
            "RECORTADOS",
            Level::Aviso,
            "Paquetes recortados",
            format!("{} de {} paquetes se guardaron a medias: pueden faltar cabeceras o el SDP.", cap.stats.cut, cap.stats.ip),
            &["Capturar con los paquetes enteros (tcpdump -s 0)"],
        );
    }
    if cap.dropped > 0 {
        warn(
            "CAPTURA_PIERDE",
            Level::Aviso,
            "La captura perdió paquetes",
            format!("El programa de captura no llegó a guardar {}.", cap.dropped),
            &["Usar un filtro más estrecho"],
        );
    }
    if cap.stats.frags > cap.stats.frags_used {
        warn(
            "FRAGMENTOS",
            Level::Info,
            "Fragmentos sin su pareja",
            format!("{} fragmentos no se han podido unir: puede faltar algún mensaje largo.", cap.stats.frags - cap.stats.frags_used),
            &[],
        );
    }
    if cap.limited {
        warn(
            "LIMITE",
            Level::Aviso,
            "Captura demasiado grande",
            "Se llegó al límite de memoria y hay una parte sin analizar.".into(),
            &["Partir la captura o filtrarla por equipo"],
        );
    }
    let half = calls.iter().filter(|c| c.one_sided).count();
    if half > 0 {
        warn(
            "SOLO_UN_LADO",
            Level::Aviso,
            "La captura quizá solo ve un lado",
            format!("En {half} llamadas solo aparecen los mensajes de un sentido."),
            &["Si es un puerto espejo, que copie entrada y salida"],
        );
    }
    if calls.iter().any(|c| c.ends.iter().flatten().any(|e| e.srtp)) {
        warn("SRTP", Level::Info, "Hay audio cifrado (SRTP)", "Se comprueba si llega, la pérdida y el jitter, pero no lo que suena.".into(), &[]);
    }
    out
}
