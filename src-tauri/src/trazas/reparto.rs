//! Qué mensajes son de cada llamada. Casi siempre basta el Call-ID, pero hay
//! equipos que lo repiten en otro intento: cada INVITE inicial tiene su fila.

use super::hechos::{Capture, Msg};
use super::sip::Sip;
use super::tipos::Invites;
use std::collections::{HashMap, HashSet};

/// Un INVITE que abre una llamada: aún no lleva el identificador del otro lado.
fn opens(s: &Sip) -> bool {
    s.is_request() && s.method == "INVITE" && s.to.tag.is_empty()
}

/// Tras estas respuestas se repite la misma llamada con algo cambiado: la
/// contraseña, los códecs, los plazos o el destino.
fn repaired(code: u16) -> bool {
    matches!(code, 300..=399 | 401 | 407 | 412..=417 | 420..=429 | 488 | 491 | 493 | 494)
}

#[derive(Default)]
struct Attempt<'a> {
    tag: &'a str,
    /// Números de sus INVITE iniciales; vacío si no se ha visto ninguno.
    cseqs: Vec<u32>,
    others: Vec<&'a str>,
    closed: Option<u16>,
    msgs: Vec<usize>,
}

impl<'a> Attempt<'a> {
    fn opened_by(&self, m: &'a Msg) -> bool {
        let s = &m.sip;
        if self.tag == s.from.tag {
            // Sin INVITE a la vista: la captura pudo desordenar el principio.
            return self.cseqs.is_empty() || self.cseqs.contains(&s.cseq) || self.closed.is_some_and(repaired);
        }
        // Hay teléfonos que cambian de identificador al mandar la contraseña.
        matches!(self.closed, Some(401 | 407)) && s.credentials
    }
    fn mine(&self, s: &Sip) -> bool {
        !self.tag.is_empty() && (self.tag == s.from.tag || self.tag == s.to.tag)
    }
    fn take(&mut self, i: usize, s: &'a Sip) {
        self.msgs.push(i);
        if s.method != "INVITE" || !self.cseqs.contains(&s.cseq) {
            return;
        }
        if !s.to.tag.is_empty() && !self.others.contains(&s.to.tag.as_str()) && self.others.len() < 64 {
            self.others.push(&s.to.tag);
        }
        // Contestada es contestada, aunque llegue después otra respuesta.
        if let Some(code) = s.code().filter(|c| *c >= 200 && !self.closed.is_some_and(|x| x < 300)) {
            self.closed = Some(code);
        }
    }
}

fn attempts<'a>(cap: &'a Capture, msgs: Vec<usize>) -> Vec<Vec<usize>> {
    let mut all: Vec<Attempt<'a>> = Vec::new();
    for i in msgs {
        let Some(m) = cap.msgs.get(i) else { continue };
        let s = &m.sip;
        let at = if opens(s) {
            all.iter().rposition(|a| a.opened_by(m))
        } else {
            let by_number = all.iter().rposition(|a| a.mine(s) && matches!(s.method.as_str(), "INVITE" | "ACK" | "CANCEL") && a.cseqs.contains(&s.cseq));
            let by_tag = || all.iter().rposition(|a| a.mine(s) && a.others.iter().any(|t| *t == s.from.tag || *t == s.to.tag));
            by_number.or_else(by_tag).or_else(|| all.iter().rposition(|a| a.mine(s))).or(all.len().checked_sub(1))
        };
        let at = at.unwrap_or_else(|| {
            all.push(Attempt { tag: &s.from.tag, ..Default::default() });
            all.len() - 1
        });
        let Some(a) = all.get_mut(at) else { continue };
        if opens(s) && !a.cseqs.contains(&s.cseq) {
            (a.tag, a.closed) = (&s.from.tag, None);
            a.cseqs.push(s.cseq);
        }
        a.take(i, s);
    }
    all.into_iter().map(|a| a.msgs).collect()
}

/// Los mensajes de cada llamada, por orden de llegada.
pub fn split(cap: &Capture) -> Vec<Vec<usize>> {
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut seen: HashMap<&str, usize> = HashMap::new();
    for (i, m) in cap.msgs.iter().enumerate() {
        let at = *seen.entry(&m.sip.call_id).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        if let Some(v) = groups.get_mut(at) {
            v.push(i);
        }
    }
    let mut out = Vec::with_capacity(groups.len());
    for g in groups {
        let mut keys = g.iter().filter_map(|i| cap.msgs.get(*i)).filter(|m| opens(&m.sip)).map(|m| (m.sip.from.tag.as_str(), m.sip.cseq));
        let first = keys.next();
        if keys.any(|k| Some(k) != first) {
            out.extend(attempts(cap, g));
        } else {
            out.push(g);
        }
    }
    out.sort_by_key(|g| g.first().copied());
    out
}

/// El cuadre: los INVITE que hay en la captura frente a las llamadas que salen.
/// Se cuentan por separado, para que se note si alguno se pierde por el camino.
pub fn count<'a>(cap: &Capture, calls: impl Iterator<Item = (bool, &'a [usize])>) -> Invites {
    let key = |m: &'_ Msg| (m.sip.call_id.clone(), m.sip.from.tag.clone(), m.sip.cseq);
    let all: HashSet<_> = cap.msgs.iter().filter(|m| opens(&m.sip)).map(key).collect();
    let mut r = Invites { initial: 0, calls: 0, unreadable: cap.unreadable.len() as u32, retries: 0, late: 0 };
    for (is_call, msgs) in calls {
        let own: HashSet<_> = msgs.iter().filter_map(|i| cap.msgs.get(*i)).filter(|m| opens(&m.sip)).map(|m| (m.sip.from.tag.as_str(), m.sip.cseq)).collect();
        match own.len() as u32 {
            0 => r.late += u32::from(is_call),
            n => {
                r.calls += 1;
                r.retries += n - 1;
            }
        }
    }
    r.initial = (all.len() as u32 + r.unreadable).saturating_sub(r.retries);
    r
}
