//! Capturas inventadas para las pruebas. Todo es ficticio: redes de
//! documentación (`10.20.0.0/16` dentro y `203.0.113.0/24` fuera).
//! Los escenarios vienen del motor previo (sipcheck 0.1).

use std::net::Ipv4Addr;

pub const PHONE: &str = "10.20.0.11";
pub const PBX: &str = "10.20.0.2";
pub const GW: &str = "10.20.0.7";
pub const T0: f64 = 1_763_500_000.0;

/// Azar repetible.
pub struct Rng(pub u64);

impl Rng {
    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    pub fn unit(&mut self) -> f64 {
        (self.next() % 1_000_000) as f64 / 1e6
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Link {
    Eth,
    Vlan,
    Sll,
    Sll2,
    Raw,
}

pub struct Cap {
    pub frames: Vec<(f64, Vec<u8>)>,
    pub link: Link,
    pub rng: Rng,
    id: u16,
}

fn ip4(s: &str) -> [u8; 4] {
    s.parse::<Ipv4Addr>().unwrap().octets()
}

pub fn udp(sp: u16, dp: u16, data: &[u8]) -> Vec<u8> {
    let mut u = [sp.to_be_bytes(), dp.to_be_bytes(), (8 + data.len() as u16).to_be_bytes(), [0, 0]].concat();
    u.extend_from_slice(data);
    u
}

pub fn ipv4(src: &str, dst: &str, proto: u8, id: u16, flags: u16, data: &[u8]) -> Vec<u8> {
    let mut b = vec![0x45, 0];
    b.extend((20 + data.len() as u16).to_be_bytes());
    b.extend(id.to_be_bytes());
    b.extend(flags.to_be_bytes());
    b.extend([64, proto, 0, 0]);
    b.extend(ip4(src));
    b.extend(ip4(dst));
    b.extend_from_slice(data);
    b
}

impl Cap {
    pub fn new(link: Link) -> Self {
        Cap { frames: Vec::new(), link, rng: Rng(42), id: 0 }
    }
    pub fn ip(&mut self, ts: f64, ip: Vec<u8>) {
        let kind: [u8; 2] = if ip[0] >> 4 == 6 { [0x86, 0xdd] } else { [8, 0] };
        let mut f = match self.link {
            Link::Eth => [&[2, 0, 0, 0, 0, 2, 2, 0, 0, 0, 0, 1][..], &kind].concat(),
            Link::Vlan => [&[2, 0, 0, 0, 0, 2, 2, 0, 0, 0, 0, 1, 0x81, 0, 0, 100][..], &kind].concat(),
            Link::Sll => [&[0, 0, 0, 1, 0, 6, 2, 0, 0, 0, 0, 1, 0, 0][..], &kind].concat(),
            Link::Sll2 => [&kind[..], &[0; 18]].concat(),
            Link::Raw => Vec::new(),
        };
        f.extend(ip);
        self.frames.push((ts, f));
    }
    pub fn udp(&mut self, ts: f64, src: (&str, u16), dst: (&str, u16), data: &[u8]) {
        self.id = self.id.wrapping_add(1);
        let u = udp(src.1, dst.1, data);
        self.ip(ts, ipv4(src.0, dst.0, 17, self.id, 0, &u));
    }
    /// Marcado para que nadie lo parta.
    pub fn whole(&mut self, ts: f64, src: (&str, u16), dst: (&str, u16), data: &[u8]) {
        self.id = self.id.wrapping_add(1);
        let u = udp(src.1, dst.1, data);
        self.ip(ts, ipv4(src.0, dst.0, 17, self.id, 0x4000, &u));
    }
    /// Principio de una conexión TCP, con el tamaño máximo que admite `src`.
    pub fn syn(&mut self, ts: f64, src: (&str, u16), dst: (&str, u16), mss: u16) {
        let mut t = [src.1.to_be_bytes(), dst.1.to_be_bytes()].concat();
        t.extend([0, 0, 0, 1, 0, 0, 0, 1, 0x70, 0x12, 0xff, 0xff, 0, 0, 0, 0, 1, 3, 3, 7, 2, 4]);
        t.extend(mss.to_be_bytes());
        self.ip(ts, ipv4(src.0, dst.0, 6, 0, 0x4000, &t));
    }
    /// Partido en dos por la red.
    pub fn split(&mut self, ts: f64, src: (&str, u16), dst: (&str, u16), data: &[u8]) {
        self.id = self.id.wrapping_add(1);
        let u = udp(src.1, dst.1, data);
        let at = 1480.min(u.len() / 16 * 8);
        self.ip(ts, ipv4(src.0, dst.0, 17, self.id, 0x2000, &u[..at]));
        self.ip(ts + 0.0001, ipv4(src.0, dst.0, 17, self.id, at as u16 / 8, &u[at..]));
    }
    pub fn tcp(&mut self, ts: f64, src: (&str, u16), dst: (&str, u16), seq: u32, data: &[u8]) {
        let mut t = [src.1.to_be_bytes(), dst.1.to_be_bytes()].concat();
        t.extend(seq.to_be_bytes());
        t.extend([0, 0, 0, 1, 0x50, 0x18, 0xff, 0xff, 0, 0, 0, 0]);
        t.extend_from_slice(data);
        self.ip(ts, ipv4(src.0, dst.0, 6, 0, 0, &t));
    }
    /// «Puerto inalcanzable» que manda `who` a `to` por un paquete a `port`.
    pub fn refuse(&mut self, ts: f64, who: (&str, u16), to: (&str, u16)) {
        let orig = ipv4(to.0, who.0, 17, 0, 0, &udp(to.1, who.1, &[0; 12]));
        self.ip(ts, ipv4(who.0, to.0, 1, 0, 0, &[&[3, 3, 0, 0, 0, 0, 0, 0][..], &orig].concat()));
    }
    fn dlt(&self) -> u32 {
        match self.link {
            Link::Eth | Link::Vlan => 1,
            Link::Sll => 113,
            Link::Sll2 => 276,
            Link::Raw => 101,
        }
    }
    pub fn sort(&mut self) {
        self.frames.sort_by(|a, b| a.0.total_cmp(&b.0));
    }
    pub fn pcap(&mut self) -> Vec<u8> {
        self.sort();
        let mut o = [0xa1b2_c3d4u32, 0x0004_0002, 0, 0, 262_144, self.dlt()].iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>();
        for (ts, f) in &self.frames {
            let us = (ts * 1e6).round() as u64;
            for v in [(us / 1_000_000) as u32, (us % 1_000_000) as u32, f.len() as u32, f.len() as u32] {
                o.extend(v.to_le_bytes());
            }
            o.extend(f);
        }
        o
    }
    pub fn pcapng(&mut self, dropped: u64) -> Vec<u8> {
        self.sort();
        let mut o = block(0x0a0d_0d0a, &[&0x1a2b_3c4du32.to_be_bytes()[..], &[0, 1, 0, 0], &[0xff; 8]].concat());
        // Nanosegundos, para probar la resolución.
        o.extend(block(1, &[&(self.dlt() as u16).to_be_bytes()[..], &[0, 0, 0, 4, 0, 0], &[0, 9, 0, 1, 9, 0, 0, 0, 0, 0, 0, 0]].concat()));
        for (ts, f) in &self.frames {
            let ns = (ts * 1e6).round() as u64 * 1000;
            let mut b: Vec<u8> = [0, (ns >> 32) as u32, ns as u32, f.len() as u32, f.len() as u32].iter().flat_map(|v| v.to_be_bytes()).collect();
            b.extend(f);
            b.resize(b.len().div_ceil(4) * 4, 0);
            o.extend(block(6, &b));
        }
        if dropped > 0 {
            o.extend(block(5, &[&[0; 12][..], &[0, 5, 0, 8], &dropped.to_be_bytes(), &[0; 4]].concat()));
        }
        o
    }
}

pub fn block(kind: u32, body: &[u8]) -> Vec<u8> {
    let len = (12 + body.len() as u32).to_be_bytes();
    [&kind.to_be_bytes()[..], &len, body, &len].concat()
}

// ---------- SIP ----------

pub fn sdp(ip: &str, port: u16, pts: &[u8], dir: &str, srtp: bool) -> String {
    let list: Vec<String> = pts.iter().map(|p| p.to_string()).collect();
    let mut s = format!(
        "v=0\r\no=- 1 1 IN IP4 {ip}\r\ns=-\r\nc=IN IP4 {ip}\r\nt=0 0\r\nm=audio {port} RTP/{} {}\r\n",
        if srtp { "SAVP" } else { "AVP" },
        list.join(" ")
    );
    for p in pts {
        s += &format!(
            "a=rtpmap:{p} {}\r\n",
            match p {
                0 => "PCMU/8000",
                18 => "G729/8000",
                101 => "telephone-event/8000",
                _ => "PCMA/8000",
            }
        );
    }
    if !dir.is_empty() {
        s += &format!("a={dir}\r\n");
    }
    s
}

/// Un mensaje de la llamada `id`. `tag`: el del To; `extra`: más cabeceras.
#[derive(Clone)]
pub struct M<'a> {
    pub id: &'a str,
    pub first: String,
    pub cseq: (u32, &'a str),
    pub branch: String,
    pub from: &'a str,
    pub to: &'a str,
    pub from_tag: &'a str,
    pub tag: &'a str,
    pub extra: String,
    pub body: String,
}

impl M<'_> {
    pub fn bytes(&self) -> Vec<u8> {
        let tag = if self.tag.is_empty() { String::new() } else { format!(";tag={}", self.tag) };
        let kind = if self.body.is_empty() { "" } else { "Content-Type: application/sdp\r\n" };
        format!(
            "{}\r\nVia: SIP/2.0/UDP {PHONE}:5060;branch={}\r\nFrom: <sip:{}@{PBX}>;tag={}\r\nTo: <sip:{}@{PBX}>{tag}\r\nCall-ID: {}\r\nCSeq: {} {}\r\n{}{kind}Content-Length: {}\r\n\r\n{}",
            self.first, self.branch, self.from, self.from_tag, self.to, self.id, self.cseq.0, self.cseq.1, self.extra, self.body.len(), self.body
        )
        .into_bytes()
    }
}

/// Petición del llamante.
pub fn req<'a>(id: &'a str, method: &'a str, cseq: u32, tag: &'a str) -> M<'a> {
    M {
        id,
        first: format!("{method} sip:202@{PBX} SIP/2.0"),
        cseq: (cseq, method),
        branch: format!("z9hG4bK{id}{method}{cseq}"),
        from: "101",
        to: "202",
        from_tag: "a1",
        tag,
        extra: String::new(),
        body: String::new(),
    }
}

/// Respuesta a `r`.
pub fn resp<'a>(r: &M<'a>, code: &str, tag: &'a str) -> M<'a> {
    M { first: format!("SIP/2.0 {code}"), tag, extra: String::new(), body: String::new(), ..r.clone() }
}

pub fn rtp(seq: u16, ts: u32, ssrc: u32, pt: u8, data: &[u8]) -> Vec<u8> {
    let mut b = vec![0x80, pt];
    b.extend(seq.to_be_bytes());
    b.extend(ts.to_be_bytes());
    b.extend(ssrc.to_be_bytes());
    b.extend_from_slice(data);
    b
}

/// Audio que manda un lado.
#[derive(Clone, Copy)]
pub struct Voice {
    pub pt: u8,
    /// Tanto por ciento que se pierde.
    pub loss: f64,
    /// Retraso al azar de cada paquete, en segundos.
    pub jitter: f64,
    pub stop: f64,
    /// Paquetes seguidos que faltan.
    pub burst: (usize, usize),
    pub silence: bool,
    pub seq: u16,
}

pub const VOICE: Voice = Voice { pt: 8, loss: 0.0, jitter: 0.0, stop: f64::INFINITY, burst: (0, 0), silence: false, seq: 1000 };

pub fn voice(cap: &mut Cap, t0: f64, dur: f64, src: (&str, u16), dst: (&str, u16), v: Voice) {
    let ssrc = cap.rng.next() as u32;
    for i in 0..(dur / 0.02) as usize {
        let at = i as f64 * 0.02;
        if at >= v.stop {
            break;
        }
        if (v.burst.0..v.burst.1).contains(&i) || cap.rng.unit() * 100.0 < v.loss {
            continue;
        }
        let mut data = [0xd5u8; 160];
        if !v.silence {
            data.iter_mut().for_each(|b| *b = cap.rng.next() as u8);
        }
        let late = cap.rng.unit() * v.jitter;
        cap.udp(t0 + at + late, src, dst, &rtp(v.seq.wrapping_add(i as u16), 160 * i as u32, ssrc, v.pt, &data));
    }
}

/// Una llamada contestada, con lo que se quiera cambiar.
#[derive(Clone)]
pub struct Talk<'a> {
    pub id: &'a str,
    pub secs: f64,
    pub phone: &'a str,
    /// IP que anuncia el teléfono en su SDP.
    pub says: &'a str,
    pub pts: &'a [u8],
    pub srtp: bool,
    pub split: bool,
    pub up: Option<Voice>,
    pub down: Option<Voice>,
    /// Segundos hablados hasta que el llamante retiene.
    pub hold: Option<f64>,
    pub rtcp: bool,
    pub bye: bool,
}

pub fn talk(id: &str) -> Talk<'_> {
    Talk {
        id,
        secs: 8.0,
        phone: PHONE,
        says: PHONE,
        pts: &[8, 101],
        srtp: false,
        split: false,
        up: Some(VOICE),
        down: Some(Voice { seq: 5000, ..VOICE }),
        hold: None,
        rtcp: false,
        bye: true,
    }
}

pub const PORT_A: u16 = 16384;
pub const PORT_B: u16 = 20000;

pub fn call(cap: &mut Cap, t: f64, c: &Talk) {
    let (a, b) = ((c.phone, 5060), (PBX, 5060));
    let mut inv = req(c.id, "INVITE", 1, "");
    inv.body = sdp(c.says, PORT_A, c.pts, "", c.srtp);
    if c.split {
        inv.extra = format!("X-Relleno: {}\r\n", "p".repeat(1500));
        cap.split(t, a, b, &inv.bytes());
    } else {
        cap.udp(t, a, b, &inv.bytes());
    }
    cap.udp(t + 0.01, b, a, &resp(&inv, "100 Trying", "").bytes());
    cap.udp(t + 0.5, b, a, &resp(&inv, "180 Ringing", "b1").bytes());
    let mut ok = resp(&inv, "200 OK", "b1");
    ok.body = sdp(GW, PORT_B, c.pts, "", c.srtp);
    cap.udp(t + 1.0, b, a, &ok.bytes());
    cap.udp(t + 1.02, a, b, &req(c.id, "ACK", 1, "b1").bytes());
    let m = t + 1.05;
    if let Some(v) = c.up {
        voice(cap, m, c.secs, (c.phone, PORT_A), (GW, PORT_B), v);
    }
    if let Some(v) = c.down {
        voice(cap, m + 0.003, c.secs, (GW, PORT_B), (c.phone, PORT_A), v);
    }
    if c.rtcp {
        let rr = [&[0x81, 201, 0, 7][..], &[0; 28]].concat();
        cap.udp(m + 3.0, (c.phone, PORT_A + 1), (GW, PORT_B + 1), &rr);
        cap.udp(m + 3.1, (GW, PORT_B + 1), (c.phone, PORT_A + 1), &rr);
    }
    if let Some(h) = c.hold {
        hold(cap, m + h, c.id, 2, "sendonly", "recvonly");
    }
    if c.bye {
        bye(cap, m + c.secs + 0.05, c.id, c.phone);
    }
}

/// Re-INVITE del llamante que cambia el sentido del audio.
pub fn hold(cap: &mut Cap, t: f64, id: &str, cseq: u32, mine: &str, theirs: &str) {
    let mut r = req(id, "INVITE", cseq, "b1");
    r.body = sdp(PHONE, PORT_A, &[8, 101], mine, false);
    cap.udp(t, (PHONE, 5060), (PBX, 5060), &r.bytes());
    let mut ok = resp(&r, "200 OK", "b1");
    ok.body = sdp(GW, PORT_B, &[8, 101], theirs, false);
    cap.udp(t + 0.02, (PBX, 5060), (PHONE, 5060), &ok.bytes());
    cap.udp(t + 0.04, (PHONE, 5060), (PBX, 5060), &req(id, "ACK", cseq, "b1").bytes());
}

pub fn bye(cap: &mut Cap, t: f64, id: &str, phone: &str) {
    let r = req(id, "BYE", 9, "b1");
    cap.udp(t, (phone, 5060), (PBX, 5060), &r.bytes());
    cap.udp(t + 0.01, (PBX, 5060), (phone, 5060), &resp(&r, "200 OK", "b1").bytes());
}

pub fn failed(cap: &mut Cap, t: f64, id: &str, code: &str) {
    let mut inv = req(id, "INVITE", 1, "");
    inv.body = sdp(PHONE, PORT_A, &[8, 101], "", false);
    cap.udp(t, (PHONE, 5060), (PBX, 5060), &inv.bytes());
    cap.udp(t + 0.01, (PBX, 5060), (PHONE, 5060), &resp(&inv, "100 Trying", "").bytes());
    cap.udp(t + 0.2, (PBX, 5060), (PHONE, 5060), &resp(&inv, code, "b1").bytes());
    let ack = M { branch: inv.branch.clone(), ..req(id, "ACK", 1, "b1") };
    cap.udp(t + 0.21, (PHONE, 5060), (PBX, 5060), &ack.bytes());
}

/// INVITE repetido como manda el protocolo, sin respuesta.
pub fn unanswered(cap: &mut Cap, t: f64, id: &str, tries: usize) {
    let mut inv = req(id, "INVITE", 1, "");
    inv.body = sdp(PHONE, PORT_A, &[8, 101], "", false);
    for dt in [0.0, 0.5, 1.5, 3.5, 7.5, 15.5, 31.5].iter().take(tries) {
        cap.udp(t + dt, (PHONE, 5060), (PBX, 5060), &inv.bytes());
    }
}

/// 200 OK repetido. `acks`: cuándo se ve un ACK; `ends`: cuándo cuelga la central.
pub fn no_ack(cap: &mut Cap, t: f64, id: &str, tries: usize, acks: Option<f64>, ends: Option<f64>) {
    let mut inv = req(id, "INVITE", 1, "");
    inv.body = sdp(PHONE, PORT_A, &[8, 101], "", false);
    cap.udp(t, (PHONE, 5060), (PBX, 5060), &inv.bytes());
    cap.udp(t + 0.05, (PBX, 5060), (PHONE, 5060), &resp(&inv, "100 Trying", "").bytes());
    let mut ok = resp(&inv, "200 OK", "b1");
    ok.body = sdp(GW, PORT_B, &[8, 101], "", false);
    for dt in [1.0, 1.5, 2.5, 4.5, 8.5, 16.5, 32.0].iter().take(tries) {
        cap.udp(t + dt, (PBX, 5060), (PHONE, 5060), &ok.bytes());
    }
    if let Some(dt) = acks {
        cap.udp(t + dt, (PHONE, 5060), (PBX, 5060), &req(id, "ACK", 1, "b1").bytes());
    }
    if let Some(dt) = ends {
        let r = M { from_tag: "b1", tag: "a1", ..req(id, "BYE", 1, "") };
        cap.udp(t + dt, (PBX, 5060), (PHONE, 5060), &r.bytes());
        cap.udp(t + dt + 0.01, (PHONE, 5060), (PBX, 5060), &resp(&r, "200 OK", "a1").bytes());
    }
}

pub fn register(cap: &mut Cap, t: f64, id: &str, last: &str) {
    let (a, b) = ((PHONE, 5070), (PBX, 5070));
    let one = req(id, "REGISTER", 1, "");
    cap.udp(t, a, b, &one.bytes());
    let mut ask = resp(&one, "401 Unauthorized", "b1");
    ask.extra = "WWW-Authenticate: Digest realm=\"ejemplo\", nonce=\"n1\"\r\n".into();
    cap.udp(t + 0.02, b, a, &ask.bytes());
    let mut two = req(id, "REGISTER", 2, "");
    two.extra = "Authorization: Digest username=\"101\", realm=\"ejemplo\"\r\n".into();
    cap.udp(t + 0.5, a, b, &two.bytes());
    let mut end = resp(&two, last, "b1");
    if last.starts_with("401") {
        end.extra = ask.extra;
    }
    cap.udp(t + 0.52, b, a, &end.bytes());
}

/// Los 21 escenarios del motor previo, uno detrás de otro.
pub fn all(link: Link) -> Cap {
    let mut cap = Cap::new(link);
    let c = &mut cap;
    let mut t = T0;
    let mut next = |s: f64| {
        t += s;
        t
    };
    let down = Voice { seq: 5000, ..VOICE };
    call(c, next(0.0), &Talk { rtcp: true, ..talk("ok-1") });
    call(c, next(30.0), &Talk { down: None, ..talk("oneway-1") });
    call(c, next(30.0), &Talk { down: Some(Voice { silence: true, ..down }), rtcp: true, ..talk("silence-1") });
    failed(c, next(30.0), "busy-1", "486 Busy Here");
    failed(c, next(5.0), "503-1", "503 Service Unavailable");
    failed(c, next(5.0), "404-1", "404 Not Found");
    unanswered(c, next(10.0), "noresp-1", 7);
    no_ack(c, next(60.0), "noack-1", 7, None, None);
    call(c, next(60.0), &Talk { phone: "203.0.113.20", says: "192.168.1.50", ..talk("nat-1") });
    let g = |d: Voice| Talk { pts: &[0, 101], secs: 10.0, up: Some(Voice { pt: 0, ..VOICE }), down: Some(Voice { pt: 0, ..d }), ..talk("") };
    call(c, next(30.0), &Talk { id: "loss-1", ..g(Voice { loss: 8.0, ..down }) });
    call(c, next(30.0), &Talk { id: "jitter-1", ..g(Voice { jitter: 0.09, ..down }) });
    call(c, next(30.0), &Talk { id: "jitter-2", ..g(Voice { jitter: 0.15, ..down }) });
    call(c, next(30.0), &Talk { id: "burst-1", ..g(Voice { burst: (100, 120), ..down }) });
    call(c, next(30.0), &Talk { down: Some(Voice { pt: 0, ..down }), ..talk("codec-1") });
    call(c, next(30.0), &Talk { secs: 16.0, down: Some(Voice { stop: 6.0, ..down }), ..talk("stop-1") });
    call(c, next(40.0), &Talk { secs: 10.0, hold: Some(4.0), down: Some(Voice { stop: 4.2, ..down }), ..talk("hold-1") });
    call(c, next(30.0), &Talk { split: true, ..talk("frag-1") });
    register(c, next(30.0), "reg-ok", "200 OK");
    register(c, next(5.0), "reg-403", "403 Forbidden");
    over_tcp(c, next(15.0), "tcp-1");
    call(c, next(30.0), &Talk { srtp: true, ..talk("srtp-1") });
    cap
}

/// Llamada por TCP, con el INVITE en dos trozos.
pub fn over_tcp(c: &mut Cap, t: f64, id: &str) {
    let (a, b) = ((PHONE, 40000), (PBX, 5060));
    let mut inv = req(id, "INVITE", 1, "");
    inv.body = sdp(PHONE, PORT_A, &[8, 101], "", false);
    let x = inv.bytes();
    // Llegan desordenados y el primero, repetido.
    c.tcp(t, a, b, 1000, &x[..150]);
    c.tcp(t + 0.001, a, b, 1300, &x[300..]);
    c.tcp(t + 0.002, a, b, 1000, &x[..150]);
    c.tcp(t + 0.003, a, b, 1150, &x[150..300]);
    let mut seq = 1000 + x.len() as u32;
    let mut ok = resp(&inv, "200 OK", "b1");
    ok.body = sdp(GW, PORT_B, &[8, 101], "", false);
    c.tcp(t + 1.0, b, a, 7000, &ok.bytes());
    let ack = req(id, "ACK", 1, "b1").bytes();
    c.tcp(t + 1.02, a, b, seq, &ack);
    seq += ack.len() as u32;
    voice(c, t + 1.05, 6.0, (PHONE, PORT_A), (GW, PORT_B), VOICE);
    voice(c, t + 1.05, 6.0, (GW, PORT_B), (PHONE, PORT_A), VOICE);
    let r = req(id, "BYE", 3, "b1");
    c.tcp(t + 7.2, a, b, seq, &r.bytes());
    c.tcp(t + 7.21, b, a, 7000 + ok.bytes().len() as u32, &resp(&r, "200 OK", "b1").bytes());
}
