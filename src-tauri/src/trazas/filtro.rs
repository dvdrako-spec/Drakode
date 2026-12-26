//! El filtro de la vista avanzada: `sip && ip == 10.0.0.1`, `puerto == 5060`,
//! `contiene "texto"`. Admite también lo más usado de Wireshark.

use super::bytes::prefix;
use std::net::IpAddr;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Op {
    Eq,
    Ne,
    Gt,
    Lt,
    Ge,
    Le,
}

impl Op {
    pub fn test(self, a: u32, b: u32) -> bool {
        match self {
            Op::Eq => a == b,
            Op::Ne => a != b,
            Op::Gt => a > b,
            Op::Lt => a < b,
            Op::Ge => a >= b,
            Op::Le => a <= b,
        }
    }
}

/// Qué lado de la trama se mira.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Way {
    Any,
    Src,
    Dst,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Num {
    Frame,
    Bytes,
    Status,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Expr {
    And(Box<Expr>, Box<Expr>),
    Or(Box<Expr>, Box<Expr>),
    Not(Box<Expr>),
    /// Nombre de protocolo, en minúsculas.
    Proto(&'static str),
    Ip(Way, IpAddr, u8),
    Port(Way, Op, u32),
    Num(Num, Op, u32),
    CallId(String),
    Method(String),
    /// En minúsculas.
    Contains(String),
}

const PROTOS: [&str; 20] =
    ["sip", "sdp", "rtp", "rtcp", "udp", "tcp", "ip", "ipv6", "icmp", "dns", "http", "tls", "arp", "stun", "dhcp", "ntp", "snmp", "syslog", "tftp", "t38"];
const MAX_TOKENS: usize = 4000;
const MAX_DEPTH: usize = 60;

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Word(String),
    Text(String),
    Op(Op),
    And,
    Or,
    Not,
    Open,
    Close,
}

fn tokens(s: &str) -> Result<Vec<Tok>, String> {
    let mut out = Vec::new();
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        let mut then = |x: char| it.next_if_eq(&x).is_some();
        let t = match c {
            c if c.is_whitespace() => continue,
            '(' => Tok::Open,
            ')' => Tok::Close,
            '=' => {
                then('=');
                Tok::Op(Op::Eq)
            }
            '!' if then('=') => Tok::Op(Op::Ne),
            '!' => Tok::Not,
            '>' => Tok::Op(if then('=') { Op::Ge } else { Op::Gt }),
            '<' => Tok::Op(if then('=') { Op::Le } else { Op::Lt }),
            '&' => {
                then('&');
                Tok::And
            }
            '|' => {
                then('|');
                Tok::Or
            }
            '"' => {
                let mut t = String::new();
                loop {
                    match it.next() {
                        None => return Err("Falta cerrar las comillas".into()),
                        Some('"') => break,
                        Some('\\') => t.extend(it.next()),
                        Some(c) => t.push(c),
                    }
                }
                Tok::Text(t)
            }
            c => {
                let mut w = String::from(c);
                while let Some(c) = it.next_if(|c| !c.is_whitespace() && !"()=!<>&|\"".contains(*c)) {
                    w.push(c);
                }
                match w.to_lowercase().as_str() {
                    "y" | "and" => Tok::And,
                    "o" | "or" => Tok::Or,
                    "no" | "not" => Tok::Not,
                    "eq" => Tok::Op(Op::Eq),
                    "ne" => Tok::Op(Op::Ne),
                    _ => Tok::Word(w),
                }
            }
        };
        out.push(t);
        if out.len() > MAX_TOKENS {
            return Err("El filtro es demasiado largo".into());
        }
    }
    Ok(out)
}

struct Parser {
    toks: std::iter::Peekable<std::vec::IntoIter<Tok>>,
    depth: usize,
}

/// `None` si no hay nada que filtrar.
pub fn parse(s: &str) -> Result<Option<Expr>, String> {
    let toks = tokens(s)?;
    if toks.is_empty() {
        return Ok(None);
    }
    let mut p = Parser { toks: toks.into_iter().peekable(), depth: 0 };
    let e = p.or()?;
    match p.toks.next() {
        None => Ok(Some(e)),
        Some(Tok::Close) => Err("Sobra un paréntesis".into()),
        Some(_) => Err("Falta «&&» u «||» entre dos condiciones".into()),
    }
}

impl Parser {
    fn or(&mut self) -> Result<Expr, String> {
        // En árbol equilibrado: «frame.number == 1 || …» puede traer cientos.
        let mut all = vec![self.and()?];
        while self.toks.next_if_eq(&Tok::Or).is_some() {
            all.push(self.and()?);
        }
        Ok(fold(all, Expr::Or))
    }

    fn and(&mut self) -> Result<Expr, String> {
        let mut all = vec![self.unit()?];
        while self.toks.next_if_eq(&Tok::And).is_some() {
            all.push(self.unit()?);
        }
        Ok(fold(all, Expr::And))
    }

    fn unit(&mut self) -> Result<Expr, String> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err("Demasiados paréntesis".into());
        }
        let r = match self.toks.next() {
            Some(Tok::Not) => Expr::Not(Box::new(self.unit()?)),
            Some(Tok::Open) => {
                let e = self.or()?;
                if self.toks.next() != Some(Tok::Close) {
                    return Err("Falta cerrar un paréntesis".into());
                }
                e
            }
            Some(Tok::Text(t)) => Expr::Contains(t.to_lowercase()),
            Some(Tok::Word(w)) => self.word(w)?,
            Some(_) | None => return Err("El filtro está a medias".into()),
        };
        self.depth -= 1;
        Ok(r)
    }

    fn word(&mut self, w: String) -> Result<Expr, String> {
        let name = w.to_lowercase();
        let holds = |t: &Tok| matches!(t, Tok::Word(x) if x.eq_ignore_ascii_case("contains") || x.eq_ignore_ascii_case("contiene"));
        if name == "contiene" || self.toks.next_if(holds).is_some() {
            return match self.toks.next() {
                Some(Tok::Text(t) | Tok::Word(t)) => Ok(Expr::Contains(t.to_lowercase())),
                _ => Err("Falta el texto después de «contiene»".into()),
            };
        }
        let op = match self.toks.peek() {
            Some(Tok::Op(o)) => *o,
            _ => {
                if let Some(p) = PROTOS.iter().find(|p| **p == name) {
                    return Ok(Expr::Proto(p));
                }
                if let Some((ip, len)) = network(&w) {
                    return Ok(Expr::Ip(Way::Any, ip, len));
                }
                return Err(format!("No entiendo «{w}». Prueba con sip, rtp, ip == 10.0.0.1, puerto == 5060 o contiene \"texto\""));
            }
        };
        self.toks.next();
        let v = match self.toks.next() {
            Some(Tok::Text(v) | Tok::Word(v)) => v,
            _ => return Err(format!("Falta el valor de «{w}»")),
        };
        let num = || v.parse::<u32>().map_err(|_| format!("«{v}» no es un número"));
        let same = |e: Expr| match op {
            Op::Eq => Ok(e),
            Op::Ne => Ok(Expr::Not(Box::new(e))),
            _ => Err(format!("Con «{w}» solo valen == y !=")),
        };
        let ip = |way| network(&v).map(|(ip, len)| Expr::Ip(way, ip, len)).ok_or_else(|| format!("«{v}» no es una IP"));
        // «Distinto» quita la trama si cualquiera de los dos lados coincide.
        let port = |way| if op == Op::Ne { Ok::<_, String>(Expr::Not(Box::new(Expr::Port(way, Op::Eq, num()?)))) } else { Ok(Expr::Port(way, op, num()?)) };
        match name.as_str() {
            "ip" | "ip.addr" | "ipv6.addr" => same(ip(Way::Any)?),
            "ip.src" | "ipv6.src" | "origen" => same(ip(Way::Src)?),
            "ip.dst" | "ipv6.dst" | "destino" => same(ip(Way::Dst)?),
            "puerto" | "port" | "udp.port" | "tcp.port" => port(Way::Any),
            "puerto.origen" | "udp.srcport" | "tcp.srcport" => port(Way::Src),
            "puerto.destino" | "udp.dstport" | "tcp.dstport" => port(Way::Dst),
            "trama" | "frame" | "frame.number" => Ok(Expr::Num(Num::Frame, op, num()?)),
            "bytes" | "frame.len" => Ok(Expr::Num(Num::Bytes, op, num()?)),
            "sip.status-code" | "sip.codigo" => Ok(Expr::Num(Num::Status, op, num()?)),
            "sip.call-id" => same(Expr::CallId(v)),
            "sip.method" | "sip.metodo" => same(Expr::Method(v)),
            _ => Err(format!("No conozco «{w}». Valen ip, origen, destino, puerto, trama, bytes, sip.Method, sip.Status-Code y sip.Call-ID")),
        }
    }
}

fn fold(mut all: Vec<Expr>, join: fn(Box<Expr>, Box<Expr>) -> Expr) -> Expr {
    while all.len() > 1 {
        let mut it = all.into_iter();
        let mut next = Vec::new();
        while let Some(a) = it.next() {
            next.push(match it.next() {
                Some(b) => join(Box::new(a), Box::new(b)),
                None => a,
            });
        }
        all = next;
    }
    all.pop().unwrap_or(Expr::Proto("ip"))
}

fn network(s: &str) -> Option<(IpAddr, u8)> {
    let (ip, len) = s.split_once('/').map_or((s, None), |(a, b)| (a, Some(b)));
    let ip: IpAddr = ip.parse().ok()?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    let len = len.map_or(Some(max), |l| l.parse().ok()).filter(|l| *l <= max)?;
    Some((ip, len))
}

pub fn inside(ip: IpAddr, net: IpAddr, len: u8) -> bool {
    match (ip, net) {
        (IpAddr::V4(a), IpAddr::V4(b)) => prefix(&a.octets(), &b.octets(), len),
        (IpAddr::V6(a), IpAddr::V6(b)) => prefix(&a.octets(), &b.octets(), len),
        _ => false,
    }
}
