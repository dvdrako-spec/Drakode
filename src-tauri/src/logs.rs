//! Visor de registros grandes en solo lectura.
//!
//! Se indexan los inicios de línea (8 bytes por línea) y solo se lee del disco
//! lo que se ve. Los registros remotos se descargan a la caché local y, en
//! «Seguir el final», se piden solo los bytes nuevos por SFTP.

use crate::error::{lock, CmdResult, E};
use crate::profiles::{self, Group};
use crate::sftp::Sftp;
use memchr::memchr_iter;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const MAX_LINE_SHOWN: usize = 4000;
const MAX_HITS_PER_GROUP: usize = 20000;

pub struct Filter {
    pub matches: Vec<u32>,
    re: regex::bytes::Regex,
    invert: bool,
}

pub struct Session {
    pub file: PathBuf,
    pub offsets: Vec<u64>,
    pub size: u64,
    pub remote: Option<(String, String, u64)>, // (conn, ruta, bytes ya traídos)
    pub filter: Option<Filter>,
    /// `file` es una copia convertida o descomprimida de `src`.
    pub utf16: bool,
    pub src: PathBuf,
    /// Un «Seguir el final» cada vez: dos a la vez repetían líneas.
    pub busy: Arc<tokio::sync::Mutex<()>>,
    pub display: String,
}

/// Cada registro abierto tiene su propio candado: filtrar uno grande no
/// bloquea el mapa ni los demás registros.
type Shared = Arc<Mutex<Session>>;

#[derive(Default)]
pub struct Logs {
    sessions: Mutex<HashMap<u64, Shared>>,
    next: AtomicU64,
}

impl Logs {
    /// Saca el registro del mapa y suelta enseguida el candado del mapa.
    fn get(&self, id: u64) -> CmdResult<Shared> {
        lock(&self.sessions).get(&id).cloned().ok_or_else(|| E::msg("Registro cerrado"))
    }
    fn insert(&self, s: Session) -> u64 {
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        lock(&self.sessions).insert(id, Arc::new(Mutex::new(s)));
        id
    }
}

/// Lectura de disco pesada en un hilo aparte: la interfaz y el resto de
/// comandos siguen respondiendo mientras tanto.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> CmdResult<T> + Send + 'static) -> CmdResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| E::msg(format!("La tarea se interrumpió: {e}")))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogInfo {
    pub id: u64,
    pub lines: usize,
    pub size: u64,
    pub display: String,
    pub ms: u128,
}

#[derive(Serialize)]
pub struct Line {
    pub n: u32,
    pub text: String,
}

/// Índice de inicios de línea a partir de `start`, leyendo hasta el final.
fn index_from(path: &Path, start: u64, offsets: &mut Vec<u64>) -> std::io::Result<u64> {
    let mut f = std::fs::File::open(path)?;
    f.seek(SeekFrom::Start(start))?;
    let mut buf = vec![0u8; 1 << 20];
    let mut pos = start;
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        for i in memchr_iter(b'\n', &buf[..n]) {
            offsets.push(pos + i as u64 + 1);
        }
        pos += n as u64;
    }
    Ok(pos)
}

/// Prepara el índice. `offsets` siempre empieza en 0; la última entrada
/// puede ser el final del archivo (línea vacía) y se descarta al contar.
fn build_index(path: &Path) -> std::io::Result<(Vec<u64>, u64)> {
    let mut offsets = vec![0u64];
    let size = index_from(path, 0, &mut offsets)?;
    Ok((offsets, size))
}

fn line_count(s: &Session) -> usize {
    let n = s.offsets.len();
    if n > 0 && *s.offsets.last().unwrap() >= s.size {
        n - 1
    } else {
        n
    }
}

fn decode_line(b: &[u8]) -> String {
    let b = b.strip_suffix(b"\n").unwrap_or(b);
    let b = b.strip_suffix(b"\r").unwrap_or(b);
    let s = match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::WINDOWS_1252.decode(b).0.into_owned(),
    };
    if s.len() > MAX_LINE_SHOWN {
        let mut cut = MAX_LINE_SHOWN;
        while !s.is_char_boundary(cut) {
            cut -= 1;
        }
        format!("{}… [línea cortada, {} caracteres]", &s[..cut], s.len())
    } else {
        s
    }
}

fn read_lines(s: &Session, line_nums: &[u32]) -> std::io::Result<Vec<Line>> {
    let mut f = std::fs::File::open(&s.file)?;
    let total = line_count(s);
    let mut out = Vec::with_capacity(line_nums.len());
    let mut buf = Vec::new();
    for &n in line_nums {
        let i = n as usize;
        if i >= total {
            continue;
        }
        let a = s.offsets[i];
        let b = s.offsets.get(i + 1).copied().unwrap_or(s.size).min(a + 64 * 1024);
        buf.resize((b - a) as usize, 0);
        f.seek(SeekFrom::Start(a))?;
        f.read_exact(&mut buf)?;
        out.push(Line { n: n + 1, text: decode_line(&buf) });
    }
    Ok(out)
}

/// Recorre todas las líneas desde `from` llamando a `cb(índice, bytes)`.
fn scan(s: &Session, from: usize, mut cb: impl FnMut(usize, &[u8])) -> std::io::Result<()> {
    let total = line_count(s);
    if from >= total {
        return Ok(());
    }
    let mut f = std::fs::File::open(&s.file)?;
    f.seek(SeekFrom::Start(s.offsets[from]))?;
    let mut r = std::io::BufReader::with_capacity(1 << 20, f);
    let mut line = Vec::with_capacity(512);
    let mut i = from;
    use std::io::BufRead;
    while i < total {
        line.clear();
        if r.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        cb(i, &line);
        i += 1;
    }
    Ok(())
}

/// Los registros UTF-16 (habituales en servidores Windows, p. ej. MiCC) se
/// pasan a UTF-8 en la caché para poder indexarlos.
fn maybe_transcode(path: &Path, display: &str) -> std::io::Result<(PathBuf, bool)> {
    let mut head = [0u8; 2];
    let mut f = std::fs::File::open(path)?;
    let n = f.read(&mut head)?;
    // .gz: se descomprime a la caché y se trata como un registro normal.
    if n == 2 && head == [0x1f, 0x8b] {
        // Se descomprime por bloques directamente al disco: un .gz enorme no
        // pasa nunca entero por la memoria.
        let out = crate::store::cache_dir().join(format!("gz-{}.log", short_hash(display)));
        {
            let src = std::io::BufReader::new(std::fs::File::open(path)?);
            let mut dec = flate2::read::MultiGzDecoder::new(src);
            let mut dst = std::io::BufWriter::new(std::fs::File::create(&out)?);
            std::io::copy(&mut dec, &mut dst)?;
            use std::io::Write;
            dst.flush()?;
        }
        return maybe_transcode(&out, &format!("{display}#gz")).map(|(p, _)| (p, true));
    }
    if n == 2 && (head == [0xFF, 0xFE] || head == [0xFE, 0xFF]) {
        let bytes = std::fs::read(path)?;
        let d = crate::encoding::decode(&bytes);
        let out = crate::store::cache_dir().join(format!("utf8-{}.log", short_hash(display)));
        std::fs::write(&out, d.text.as_bytes())?;
        return Ok((out, true));
    }
    Ok((path.to_path_buf(), false))
}

fn short_hash(s: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(&Sha256::digest(s.as_bytes())[..8])
}

fn cache_key(src: &Path) -> String {
    src.to_string_lossy().to_string()
}

/// Baja un registro del servidor a `dst`, por bloques. Devuelve los bytes.
async fn fetch_remote(l: &crate::sftp::Live, path: &str, dst: &Path) -> CmdResult<u64> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let size = crate::sftp::remote_size(l, path).await?;
    let mut fin = l.sftp()?.open(path.to_string()).await.map_err(|e| E::msg(format!("«{path}»: {e}")))?;
    let mut fout = tokio::fs::File::create(dst).await?;
    let mut buf = vec![0u8; 256 * 1024];
    let mut got = 0u64;
    loop {
        let n = fin.read(&mut buf).await.map_err(|e| E::msg(format!("«{path}»: {e}")))?;
        if n == 0 {
            break;
        }
        fout.write_all(&buf[..n]).await?;
        got += n as u64;
        if got >= size.max(1) * 4 {
            break; // el archivo crece sin parar: suficiente por ahora
        }
    }
    fout.flush().await?;
    Ok(got)
}

/// Prepara el índice (lo pesado) sin tocar el mapa de registros.
fn prepare_session(file: PathBuf, display: String, remote: Option<(String, String, u64)>) -> CmdResult<Session> {
    let src = file;
    let (file, utf16) = maybe_transcode(&src, &cache_key(&src)).map_err(|e| E::io(&display, e))?;
    let (offsets, size) = build_index(&file).map_err(|e| E::io(&display, e))?;
    Ok(Session { file, offsets, size, remote, filter: None, utf16, src, busy: Default::default(), display })
}

async fn open_session(logs: &Logs, file: PathBuf, display: String, remote: Option<(String, String, u64)>) -> CmdResult<LogInfo> {
    let t0 = std::time::Instant::now();
    let s = blocking(move || prepare_session(file, display, remote)).await?;
    let (lines, size, display) = (line_count(&s), s.size, s.display.clone());
    let id = logs.insert(s);
    Ok(LogInfo { id, lines, size, display, ms: t0.elapsed().as_millis() })
}

#[tauri::command]
pub async fn log_open_local(state: tauri::State<'_, Logs>, path: String) -> CmdResult<LogInfo> {
    open_session(&state, PathBuf::from(&path), path.clone(), None).await
}

#[tauri::command]
pub async fn log_open_remote(logs: tauri::State<'_, Logs>, sftp: tauri::State<'_, Sftp>, id: String, path: String) -> CmdResult<LogInfo> {
    let l = sftp.get(&id).await?;
    let display = format!("{}:{}", l.conn.name, path);
    // Nombre propio por pestaña: el mismo registro abierto dos veces no se mezcla.
    let cache = crate::store::cache_dir().join(format!("remoto-{}-{}.log", short_hash(&format!("{id}:{path}")), crate::sftp::new_id()));
    let fetched = fetch_remote(&l, &path, &cache).await?;
    open_session(&logs, cache, display, Some((id, path, fetched))).await
}

#[tauri::command]
pub async fn log_close(state: tauri::State<'_, Logs>, id: u64) -> CmdResult<()> {
    let s = lock(&state.sessions).remove(&id);
    // Lo bajado de un servidor ya no hace falta: fuera de la caché.
    if let Some(s) = s {
        let s = lock(&s);
        if s.remote.is_some() {
            for p in [&s.src, &s.file] {
                if p.starts_with(crate::store::cache_dir()) {
                    let _ = std::fs::remove_file(p);
                }
            }
        }
    }
    Ok(())
}

/// Líneas `start..start+count` (índices base 0), del archivo o del filtro activo.
#[tauri::command]
pub async fn log_lines(state: tauri::State<'_, Logs>, id: u64, start: usize, count: usize, filtered: bool) -> CmdResult<Vec<Line>> {
    let sh = state.get(id)?;
    blocking(move || {
        let s = &*lock(&sh);
        let nums: Vec<u32> = match (&s.filter, filtered) {
            (Some(f), true) => f.matches.iter().skip(start).take(count).copied().collect(),
            _ => {
                let total = line_count(s);
                (start..(start + count).min(total)).map(|n| n as u32).collect()
            }
        };
        read_lines(s, &nums).map_err(|e| E::io(&s.display, e))
    })
    .await
}

/// Líneas alrededor de `line` (base 1) para el contexto de un fallo.
#[tauri::command]
pub async fn log_context(state: tauri::State<'_, Logs>, id: u64, line: usize, before: usize, after: usize) -> CmdResult<Vec<Line>> {
    let sh = state.get(id)?;
    blocking(move || {
        let s = &*lock(&sh);
        let i = line.saturating_sub(1);
        let total = line_count(s);
        let nums: Vec<u32> = (i.saturating_sub(before)..(i + after + 1).min(total)).map(|n| n as u32).collect();
        read_lines(s, &nums).map_err(|e| E::io(&s.display, e))
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterInfo {
    pub matched: usize,
    pub total: usize,
    pub errors: usize,
    pub warnings: usize,
    pub ms: u128,
}

fn level_regexes() -> (regex::bytes::Regex, regex::bytes::Regex) {
    (regex::bytes::Regex::new(r"(?i)\b(error|err|crit|critical|fatal|alert|emerg)\b").unwrap(), regex::bytes::Regex::new(r"(?i)\b(warn|warning)\b").unwrap())
}

pub fn build_filter_regex(pattern: &str, is_regex: bool, case: bool) -> CmdResult<regex::bytes::Regex> {
    let p = if is_regex { pattern.to_string() } else { regex::escape(pattern) };
    Ok(regex::bytes::RegexBuilder::new(&p).case_insensitive(!case).size_limit(50 << 20).build()?)
}

#[tauri::command]
pub async fn log_filter(state: tauri::State<'_, Logs>, id: u64, pattern: String, is_regex: bool, case: bool, invert: bool) -> CmdResult<FilterInfo> {
    let t0 = std::time::Instant::now();
    let sh = state.get(id)?;
    blocking(move || {
        let mut guard = lock(&sh);
        let s = &mut *guard;
        let total = line_count(s);
        if pattern.is_empty() {
            s.filter = None;
            let (er, wr) = level_regexes();
            let (mut e, mut w) = (0, 0);
            scan(s, 0, |_, b| {
                if er.is_match(b) {
                    e += 1
                } else if wr.is_match(b) {
                    w += 1
                }
            })
            .map_err(|e| E::io(&s.display, e))?;
            return Ok(FilterInfo { matched: total, total, errors: e, warnings: w, ms: t0.elapsed().as_millis() });
        }
        let re = build_filter_regex(&pattern, is_regex, case)?;
        let (er, wr) = level_regexes();
        let mut matches = Vec::new();
        let (mut e, mut w) = (0, 0);
        scan(s, 0, |i, b| {
            if re.is_match(b) != invert {
                matches.push(i as u32);
                if er.is_match(b) {
                    e += 1
                } else if wr.is_match(b) {
                    w += 1
                }
            }
        })
        .map_err(|er| E::io(&s.display, er))?;
        let matched = matches.len();
        s.filter = Some(Filter { matches, re, invert });
        Ok(FilterInfo { matched, total, errors: e, warnings: w, ms: t0.elapsed().as_millis() })
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshInfo {
    pub lines: usize,
    pub matched: usize,
    pub size: u64,
    pub grew: bool,
    pub rotated: bool,
}

fn extend_after_growth(s: &mut Session, old_size: u64) -> std::io::Result<()> {
    // La última línea podía estar incompleta: se reindexa desde su inicio.
    let old_lines = line_count(s);
    let last_start = if old_lines > 0 { s.offsets[old_lines - 1] } else { 0 };
    let _ = old_size;
    s.offsets.truncate(old_lines.max(1));
    if s.offsets.is_empty() {
        s.offsets.push(0);
    }
    s.size = index_from(&s.file, *s.offsets.last().unwrap_or(&0), &mut s.offsets)?;
    // index_from empieza en el último inicio conocido; ese inicio ya está en offsets.
    let new_total = line_count(s);
    if let Some(f) = &mut s.filter {
        let from = old_lines.saturating_sub(1);
        f.matches.retain(|&m| (m as usize) < from);
        let re = f.re.clone();
        let invert = f.invert;
        let mut add = Vec::new();
        let tmp = Session {
            file: s.file.clone(),
            offsets: s.offsets.clone(),
            size: s.size,
            remote: None,
            filter: None,
            utf16: false,
            src: PathBuf::new(),
            busy: Default::default(),
            display: String::new(),
        };
        scan(&tmp, from, |i, b| {
            if re.is_match(b) != invert {
                add.push(i as u32)
            }
        })?;
        if let Some(f) = &mut s.filter {
            f.matches.extend(add);
        }
    }
    let _ = (last_start, new_total);
    Ok(())
}

fn reindex_all(s: &mut Session) -> std::io::Result<()> {
    let (o, size) = build_index(&s.file)?;
    s.offsets = o;
    s.size = size;
    if let Some(f) = &mut s.filter {
        let re = f.re.clone();
        let invert = f.invert;
        let mut m = Vec::new();
        let tmp = Session {
            file: s.file.clone(),
            offsets: s.offsets.clone(),
            size: s.size,
            remote: None,
            filter: None,
            utf16: false,
            src: PathBuf::new(),
            busy: Default::default(),
            display: String::new(),
        };
        scan(&tmp, 0, |i, b| {
            if re.is_match(b) != invert {
                m.push(i as u32)
            }
        })?;
        if let Some(f) = &mut s.filter {
            f.matches = m;
        }
    }
    Ok(())
}

/// Comprueba si el registro creció («Seguir el final»).
#[tauri::command]
pub async fn log_refresh(logs: tauri::State<'_, Logs>, sftp: tauri::State<'_, Sftp>, id: u64) -> CmdResult<RefreshInfo> {
    let sh = logs.get(id)?;
    let busy = lock(&sh).busy.clone();
    let _turn = busy.lock().await;
    let (remote, file, utf16, src) = {
        let s = lock(&sh);
        (s.remote.clone(), s.file.clone(), s.utf16, s.src.clone())
    };
    let mut rotated = false;
    let mut again = false;
    if let Some((conn, rpath, fetched)) = remote {
        let l = sftp.get(&conn).await?;
        let rsize = crate::sftp::remote_size(&l, &rpath).await?;
        if rsize < fetched || (utf16 && rsize > fetched) {
            // Rotado o truncado: se descarga de nuevo desde el principio. También
            // los UTF-16 que crecen: lo que se ve es su copia en UTF-8 y pegarle
            // los bytes nuevos tal cual la estropeaba.
            rotated = rsize < fetched;
            again = true;
            let n = fetch_remote(&l, &rpath, &src).await?;
            if utf16 {
                let p = src.clone();
                blocking(move || maybe_transcode(&p, &cache_key(&p)).map_err(E::from)).await?;
            }
            lock(&sh).remote = Some((conn, rpath, n));
        } else if rsize > fetched {
            // Como mucho 64 MB por vuelta: el resto, en la siguiente.
            let bytes = crate::sftp::read_from(&l, &rpath, fetched, (rsize - fetched).min(64 << 20)).await?;
            use tokio::io::AsyncWriteExt;
            let mut f = tokio::fs::OpenOptions::new().append(true).open(&file).await?;
            f.write_all(&bytes).await?;
            f.flush().await?;
            lock(&sh).remote = Some((conn, rpath, fetched + bytes.len() as u64));
        }
    } else if utf16 {
        // Local UTF-16: se vuelve a convertir entero si cambió.
        let _ = blocking(move || maybe_transcode(&src, &cache_key(&src)).map_err(E::from)).await;
    }

    blocking(move || {
        let mut guard = lock(&sh);
        let s = &mut *guard;
        let now = std::fs::metadata(&s.file).map(|m| m.len()).unwrap_or(0);
        let old_size = s.size;
        let mut grew = false;
        if now < old_size || again {
            reindex_all(s).map_err(|e| E::io(&s.display, e))?;
            rotated |= now < old_size;
            grew = true;
        } else if now > old_size {
            extend_after_growth(s, old_size).map_err(|e| E::io(&s.display, e))?;
            grew = true;
        }
        let lines = line_count(s);
        let matched = s.filter.as_ref().map(|f| f.matches.len()).unwrap_or(lines);
        Ok(RefreshInfo { lines, matched, size: s.size, grew, rotated })
    })
    .await
}

// ---------- Buscar fallos ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaultGroup {
    pub name: String,
    pub severity: String,
    pub next_step: String,
    pub origin: String,
    pub count: usize,
    pub last_line: u32,
    pub last_time: String,
    pub sample: String,
    /// Números de línea (base 1), como mucho 20.000.
    pub lines: Vec<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaultReport {
    pub groups: Vec<FaultGroup>,
    pub lines_with_faults: usize,
    pub scanned: usize,
    pub reference_time: String,
    pub ms: u128,
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// Segundos en un calendario de meses de 31 días (solo para comparar).
fn approx_secs(y: i64, mo: i64, d: i64, h: i64, mi: i64, se: i64) -> i64 {
    ((((y * 12 + (mo - 1)) * 31 + (d - 1)) * 24 + h) * 60 + mi) * 60 + se
}

/// (año, ahora) en el calendario de `approx_secs`. Se mira el reloj como mucho
/// una vez por minuto: esto se llama en cada línea del registro.
fn today() -> (i64, i64) {
    use chrono::{Datelike, Timelike};
    use std::time::{Duration, Instant};
    type Seen = Option<(Instant, (i64, i64))>;
    thread_local!(static LAST: std::cell::Cell<Seen> = const { std::cell::Cell::new(None) });
    if let Some((at, v)) = LAST.get() {
        if at.elapsed() < Duration::from_secs(60) {
            return v;
        }
    }
    let n = chrono::Local::now();
    let v = (n.year() as i64, approx_secs(n.year() as i64, n.month() as i64, n.day() as i64, n.hour() as i64, 0, 0));
    LAST.set(Some((Instant::now(), v)));
    v
}

/// Extrae la fecha y hora de una línea: syslog («Nov 24 21:39:51»),
/// ISO («2026-11-24T21:39:51» / «2026-11-24 21:39:51») o «24/11/2026 21:39:51».
/// Devuelve segundos en un calendario aproximado (sirve para comparar).
pub fn parse_time(line: &[u8], year: i64) -> Option<i64> {
    let head = &line[..line.len().min(40)];
    // El corte (o una letra en otra codificación) no estropea la fecha de delante.
    let s = match std::str::from_utf8(head) {
        Ok(s) => s,
        Err(e) => std::str::from_utf8(&head[..e.valid_up_to()]).ok()?,
    };
    let secs = approx_secs;
    let hms = |t: &str| -> Option<(i64, i64, i64)> {
        let mut it = t.split(':');
        let h = it.next()?.parse().ok()?;
        let m = it.next()?.parse().ok()?;
        let sec: String = it.next()?.chars().take_while(|c| c.is_ascii_digit()).collect();
        Some((h, m, sec.parse().ok()?))
    };
    // syslog
    if s.len() >= 15 {
        if let Some(mo) = MONTHS.iter().position(|m| s.starts_with(m)) {
            let rest = s[3..].trim_start();
            let mut parts = rest.splitn(3, ' ').filter(|p| !p.is_empty());
            let d: i64 = parts.next()?.parse().ok()?;
            let (h, mi, se) = hms(parts.next()?)?;
            let t = secs(year, mo as i64 + 1, d, h, mi, se);
            // syslog no dice el año: en enero, lo de diciembre es del año pasado.
            let (this_year, today) = today();
            return Some(if year == this_year && t > today + 2 * 86400 { secs(year - 1, mo as i64 + 1, d, h, mi, se) } else { t });
        }
    }
    let b = s.as_bytes();
    // ISO
    if b.len() >= 19 && b[4] == b'-' && b[7] == b'-' && (b[10] == b'T' || b[10] == b' ') {
        let y = s[0..4].parse().ok()?;
        let mo = s[5..7].parse().ok()?;
        let d = s[8..10].parse().ok()?;
        let (h, mi, se) = hms(s.get(11..19)?)?;
        return Some(secs(y, mo, d, h, mi, se));
    }
    // dd/mm/yyyy hh:mm:ss
    if b.len() >= 19 && b[2] == b'/' && b[5] == b'/' {
        let d = s[0..2].parse().ok()?;
        let mo = s[3..5].parse().ok()?;
        let y = s.get(6..10)?.parse().ok()?;
        let (h, mi, se) = hms(s.get(11..)?.split(' ').next()?)?;
        return Some(secs(y, mo, d, h, mi, se));
    }
    None
}

fn time_label(line: &str) -> String {
    // HH:MM de la marca de tiempo, si se reconoce.
    let head: String = line.chars().take(40).collect();
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"\b(\d{2}:\d{2})(:\d{2})?\b").unwrap());
    RE.captures(&head).map(|c| c[1].to_string()).unwrap_or_default()
}

pub fn find_faults_in(s: &Session, groups: &[Group], period_secs: Option<i64>) -> CmdResult<FaultReport> {
    let t0 = std::time::Instant::now();
    let regs = profiles::compile_group_list(groups)?;
    let set = regex::bytes::RegexSetBuilder::new(regs.iter().map(|r| r.as_str())).size_limit(50 << 20).build().map_err(|e| E::msg(e.to_string()))?;
    let year = chrono::Datelike::year(&chrono::Local::now()) as i64;

    // 1.ª pasada (solo si hay periodo): la hora de referencia es la más reciente del log.
    let mut reference: Option<i64> = None;
    let mut start_line = 0usize;
    if let Some(p) = period_secs {
        let total = line_count(s);
        // Busca la última marca de tiempo desde el final.
        let tail: Vec<u32> = (total.saturating_sub(500)..total).rev().map(|n| n as u32).collect();
        for l in read_lines(s, &tail).map_err(|e| E::io(&s.display, e))? {
            if let Some(t) = parse_time(l.text.as_bytes(), year) {
                reference = Some(t);
                break;
            }
        }
        if let Some(r) = reference {
            // Búsqueda binaria aproximada de la primera línea dentro del periodo.
            let (mut lo, mut hi) = (0usize, total);
            let limit = r - p;
            while lo < hi {
                let mid = (lo + hi) / 2;
                let probe: Vec<u32> = (mid..(mid + 50).min(total)).map(|n| n as u32).collect();
                let t = read_lines(s, &probe).map_err(|e| E::io(&s.display, e))?.iter().find_map(|l| parse_time(l.text.as_bytes(), year));
                match t {
                    Some(t) if t < limit => lo = mid + 1,
                    Some(_) => hi = mid,
                    None => break,
                }
            }
            start_line = lo;
        }
    }

    let mut hits: Vec<Vec<u32>> = vec![Vec::new(); groups.len()];
    let mut counts = vec![0usize; groups.len()];
    let mut lines_with = 0usize;
    let mut scanned = 0usize;
    scan(s, start_line, |i, b| {
        scanned += 1;
        let m = set.matches(b);
        if m.matched_any() {
            lines_with += 1;
            for gi in m.iter() {
                counts[gi] += 1;
                if hits[gi].len() < MAX_HITS_PER_GROUP {
                    hits[gi].push(i as u32 + 1);
                }
            }
        }
    })
    .map_err(|e| E::io(&s.display, e))?;

    let mut out = Vec::new();
    for (gi, gr) in groups.iter().enumerate() {
        if counts[gi] == 0 {
            continue;
        }
        let last = *hits[gi].last().unwrap_or(&0);
        let last_text = read_lines(s, &[last.saturating_sub(1)]).ok().and_then(|v| v.into_iter().next()).map(|l| l.text).unwrap_or_default();
        let sample = regs[gi].find(last_text.as_bytes()).map(|m| String::from_utf8_lossy(m.as_bytes()).trim().to_string()).unwrap_or_default();
        out.push(FaultGroup {
            name: gr.name.clone(),
            severity: gr.severity.clone(),
            next_step: gr.next_step.clone(),
            origin: gr.origin.clone(),
            count: counts[gi],
            last_line: last,
            last_time: time_label(&last_text),
            sample,
            lines: std::mem::take(&mut hits[gi]),
        });
    }
    Ok(FaultReport {
        groups: out,
        lines_with_faults: lines_with,
        scanned,
        reference_time: reference.map(|_| "la última línea del registro".to_string()).unwrap_or_default(),
        ms: t0.elapsed().as_millis(),
    })
}

#[tauri::command]
pub async fn log_find_faults(state: tauri::State<'_, Logs>, id: u64, groups: Vec<Group>, period: String) -> CmdResult<FaultReport> {
    let sh = state.get(id)?;
    let p = match period.as_str() {
        "1h" => Some(3600),
        "24h" => Some(86400),
        "7d" => Some(7 * 86400),
        _ => None,
    };
    blocking(move || find_faults_in(&lock(&sh), &groups, p)).await
}

// ---------- línea de tiempo, comparar, buscar, fusionar ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    /// «24/11 21 h»
    pub label: String,
    pub first_line: u32,
    pub total: usize,
    pub errors: usize,
    pub warnings: usize,
}

fn hour_label(t: i64) -> String {
    let h = (t / 3600) % 24;
    let d = (t / 86400) % 31 + 1;
    let mo = (t / (86400 * 31)) % 12 + 1;
    format!("{d:02}/{mo:02} {h:02} h")
}

pub fn timeline_of(s: &Session) -> std::io::Result<Vec<Bucket>> {
    let year = chrono::Datelike::year(&chrono::Local::now()) as i64;
    let (er, wr) = level_regexes();
    let mut out: Vec<Bucket> = Vec::new();
    let mut key: Option<i64> = None;
    scan(s, 0, |i, b| {
        if let Some(t) = parse_time(b, year) {
            let k = t / 3600;
            if key != Some(k) {
                key = Some(k);
                out.push(Bucket { label: hour_label(t), first_line: i as u32 + 1, total: 0, errors: 0, warnings: 0 });
            }
        }
        if let Some(bk) = out.last_mut() {
            bk.total += 1;
            if er.is_match(b) {
                bk.errors += 1
            } else if wr.is_match(b) {
                bk.warnings += 1
            }
        }
    })?;
    // Si las horas no van en orden (logs mezclados), se agrupan igualmente por etiqueta.
    let mut merged: Vec<Bucket> = Vec::new();
    for b in out {
        if let Some(m) = merged.iter_mut().find(|m| m.label == b.label) {
            m.total += b.total;
            m.errors += b.errors;
            m.warnings += b.warnings;
        } else {
            merged.push(b);
        }
    }
    Ok(merged)
}

/// Errores y avisos por hora, para ver cuándo empezó un problema.
#[tauri::command]
pub async fn log_timeline(state: tauri::State<'_, Logs>, id: u64) -> CmdResult<Vec<Bucket>> {
    let sh = state.get(id)?;
    blocking(move || {
        let s = &*lock(&sh);
        timeline_of(s).map_err(|e| E::io(&s.display, e))
    })
    .await
}

/// Quita la marca de tiempo y cambia los números por # para comparar «el mismo tipo de mensaje».
pub fn normalize(line: &[u8]) -> u64 {
    use std::hash::{Hash, Hasher};
    let txt = String::from_utf8_lossy(line);
    let t = txt.trim_end();
    // salta la marca de tiempo inicial (syslog, ISO o dd/mm/aaaa hh:mm:ss)
    let skip = {
        // Se compila una vez: antes se hacía en cada línea del registro.
        static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"^(?:[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}/\d{2}/\d{4}\s+\d{2}:\d{2}:\d{2})\s*").unwrap()
        });
        RE.find(t).map(|m| m.end()).unwrap_or(0)
    };
    let mut h = std::collections::hash_map::DefaultHasher::new();
    let mut in_num = false;
    for c in t[skip..].chars() {
        if c.is_ascii_hexdigit() && c.is_ascii_digit() || (in_num && c.is_ascii_hexdigit()) {
            if !in_num {
                '#'.hash(&mut h);
                in_num = true;
            }
        } else {
            in_num = false;
            c.hash(&mut h);
        }
    }
    h.finish()
}

/// Deja visibles solo las líneas de `id` cuyo tipo de mensaje no aparece en `base_id`.
#[tauri::command]
pub async fn log_only_new(state: tauri::State<'_, Logs>, id: u64, base_id: u64) -> CmdResult<FilterInfo> {
    let t0 = std::time::Instant::now();
    let sh = state.get(id)?;
    let base = state.get(base_id).map_err(|_| E::msg("El registro de referencia está cerrado"))?;
    blocking(move || {
        let mut seen = std::collections::HashSet::new();
        {
            let b = &*lock(&base);
            scan(b, 0, |_, l| {
                seen.insert(normalize(l));
            })
            .map_err(|e| E::io(&b.display, e))?;
        }
        let mut guard = lock(&sh);
        let s = &mut *guard;
        let total = line_count(s);
        let (er, wr) = level_regexes();
        let (mut e, mut w) = (0, 0);
        let mut matches = Vec::new();
        let mut new_kinds = std::collections::HashSet::new();
        scan(s, 0, |i, l| {
            let k = normalize(l);
            if !seen.contains(&k) {
                matches.push(i as u32);
                new_kinds.insert(k);
                if er.is_match(l) {
                    e += 1
                } else if wr.is_match(l) {
                    w += 1
                }
            }
        })
        .map_err(|er| E::io(&s.display, er))?;
        let matched = matches.len();
        // Expresión que nunca coincide: al seguir el final no se añaden líneas al filtro.
        let never = regex::bytes::Regex::new(r"[^\s\S]").unwrap();
        s.filter = Some(Filter { matches, re: never, invert: false });
        Ok(FilterInfo { matched, total, errors: e, warnings: w, ms: t0.elapsed().as_millis() })
    })
    .await
}

#[derive(Serialize)]
pub struct SearchHits {
    pub count: usize,
    pub lines: Vec<Line>,
}

/// Busca sin tocar el filtro de la pestaña (para «Seguir un número»).
#[tauri::command]
pub async fn log_search(state: tauri::State<'_, Logs>, id: u64, pattern: String, is_regex: bool, limit: usize) -> CmdResult<SearchHits> {
    let sh = state.get(id)?;
    let re = build_filter_regex(&pattern, is_regex, false)?;
    blocking(move || {
        let s = &*lock(&sh);
        let mut nums = Vec::new();
        let mut count = 0;
        scan(s, 0, |i, b| {
            if re.is_match(b) {
                count += 1;
                if nums.len() < limit {
                    nums.push(i as u32);
                }
            }
        })
        .map_err(|e| E::io(&s.display, e))?;
        let lines = read_lines(s, &nums).map_err(|e| E::io(&s.display, e))?;
        Ok(SearchHits { count, lines })
    })
    .await
}

/// Fusiona varios registros abiertos ordenando las líneas por hora.
/// Cada línea lleva delante la etiqueta de su origen: «[MX-ONE] …».
#[tauri::command]
pub async fn log_open_merged(state: tauri::State<'_, Logs>, ids: Vec<u64>, labels: Vec<String>) -> CmdResult<LogInfo> {
    let shared = ids.iter().map(|id| state.get(*id).map_err(|_| E::msg("Uno de los registros está cerrado"))).collect::<CmdResult<Vec<_>>>()?;
    let (out_path, display) = blocking(move || {
        let year = chrono::Datelike::year(&chrono::Local::now()) as i64;
        let mut sources: Vec<(String, Vec<u8>)> = Vec::new();
        let mut displays = Vec::new();
        {
            let mut total = 0u64;
            for (k, sh) in shared.iter().enumerate() {
                let s = lock(sh);
                total += s.size;
                if total > 600 << 20 {
                    return Err(E::msg("Los registros juntos pasan de 600 MB; filtra o recorta antes de fusionarlos"));
                }
                let bytes = std::fs::read(&s.file).map_err(|e| E::io(&s.display, e))?;
                let label = labels.get(k).cloned().unwrap_or_else(|| format!("{}", k + 1));
                displays.push(label.clone());
                sources.push((label, bytes));
            }
        }
        // (hora, origen, inicio, fin): las líneas sin hora heredan la anterior.
        let mut rows: Vec<(i64, usize, usize, usize)> = Vec::new();
        for (si, (_, bytes)) in sources.iter().enumerate() {
            let mut last = i64::MIN;
            let mut start = 0usize;
            for end in memchr_iter(b'\n', bytes).map(|i| i + 1).chain(std::iter::once(bytes.len())) {
                if end <= start {
                    continue;
                }
                let line = &bytes[start..end];
                if let Some(t) = parse_time(line, year) {
                    last = t;
                }
                rows.push((last, si, start, end));
                start = end;
            }
        }
        rows.sort_by_key(|r| r.0); // estable: dentro de la misma hora se respeta el orden
        let width = displays.iter().map(|d| d.chars().count()).max().unwrap_or(0);
        let out_path = crate::store::cache_dir().join(format!("fusion-{}.log", short_hash(&format!("{ids:?}{}", chrono::Local::now()))));
        {
            use std::io::Write;
            let mut w = std::io::BufWriter::new(std::fs::File::create(&out_path)?);
            for (_, si, a, b) in rows {
                let (label, bytes) = &sources[si];
                write!(w, "[{label:<width$}] ")?;
                w.write_all(&bytes[a..b])?;
                if !bytes[a..b].ends_with(b"\n") {
                    w.write_all(b"\n")?;
                }
            }
            w.flush()?;
        }
        let display = format!("Fusión: {}", displays.join(" + "));
        Ok((out_path, display))
    })
    .await?;
    open_session(&state, out_path, display, None).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// El patrón que hace la interfaz (src/foldtext.ts) para «como» sin mirar tildes.
    #[test]
    fn filter_ignores_accents() {
        let re = build_filter_regex(r"[cçćĉċč]\p{M}*[oòóôõöōŏő]\p{M}*m[oòóôõöōŏő]\p{M}*", true, false).unwrap();
        for t in ["cómo", "COMO", "co\u{301}mo"] {
            assert!(re.is_match(t.as_bytes()), "{t}");
        }
        assert!(!re.is_match("cama".as_bytes()));
    }

    #[test]
    fn only_new_and_timeline() {
        let (_a, base) = session_for("Nov 24 10:00:01 mx sip: register ok ext 2001\nNov 24 10:05:00 mx board 3 ok\n");
        let (_b, s) = session_for("Nov 25 10:00:01 mx sip: register ok ext 2044\nNov 25 11:00:00 mx error: LIM 2 down\nNov 25 11:10:00 mx board 3 ok\n");
        let seen: std::collections::HashSet<u64> = {
            let mut h = std::collections::HashSet::new();
            scan(&base, 0, |_, l| {
                h.insert(normalize(l));
            })
            .unwrap();
            h
        };
        let mut new = vec![];
        scan(&s, 0, |i, l| {
            if !seen.contains(&normalize(l)) {
                new.push(i)
            }
        })
        .unwrap();
        assert_eq!(new, vec![1]);
        let tl = timeline_of(&s).unwrap();
        assert_eq!(tl.len(), 2);
        assert_eq!(tl[1].errors, 1);
        assert_eq!(tl[0].label, "25/11 10 h");
    }

    fn session_for(text: &str) -> (tempfile::TempDir, Session) {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("messages");
        std::fs::write(&p, text).unwrap();
        let (offsets, size) = build_index(&p).unwrap();
        (dir, Session { file: p, offsets, size, remote: None, filter: None, utf16: false, src: PathBuf::new(), busy: Default::default(), display: "t".into() })
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // a propósito: simula un registro ocupado
    async fn busy_log_does_not_block_others() {
        let logs = Logs::default();
        let (_a, s1) = session_for("uno\n");
        let (_b, s2) = session_for("dos\n");
        let busy = logs.insert(s1);
        let other = logs.insert(s2);
        // Un registro ocupado (p. ej. filtrando) no impide usar el otro.
        let sh = logs.get(busy).unwrap();
        let _held = lock(&sh);
        let sh2 = logs.get(other).unwrap();
        let lines = blocking(move || {
            let s = &*lock(&sh2);
            read_lines(s, &[0]).map_err(|e| E::io(&s.display, e))
        })
        .await
        .unwrap();
        assert_eq!(lines[0].text, "dos");
        assert!(logs.get(99).is_err());
    }

    #[test]
    fn index_and_read() {
        let (_d, s) = session_for("uno\ndos\r\ntres");
        assert_eq!(line_count(&s), 3);
        let l = read_lines(&s, &[0, 1, 2]).unwrap();
        assert_eq!(l[1].text, "dos");
        assert_eq!(l[2].text, "tres");
        let (_d, s) = session_for("a\nb\n");
        assert_eq!(line_count(&s), 2);
    }

    #[test]
    fn growth_is_indexed() {
        let (_d, mut s) = session_for("a\nb");
        let mut f = std::fs::OpenOptions::new().append(true).open(&s.file).unwrap();
        use std::io::Write;
        f.write_all(b"c\nd\n").unwrap();
        let old = s.size;
        extend_after_growth(&mut s, old).unwrap();
        assert_eq!(line_count(&s), 3);
        let l = read_lines(&s, &[1, 2]).unwrap();
        assert_eq!(l[0].text, "bc");
        assert_eq!(l[1].text, "d");
    }

    #[test]
    fn faults_grouped_with_period() {
        let log = "Nov 23 10:00:00 mx alarma 0:34 LIM OUT OF ORDER UNIT 1\n\
                   Nov 24 21:39:51 mx supervision LIM 2: sin respuesta\n\
                   Nov 24 21:40:10 mx alarma 0:34 LIM OUT OF ORDER UNIT 2\n\
                   Nov 24 21:41:09 mx alarma 0:73 LIM RESTARTED UNIT 2\n\
                   Nov 24 21:46:03 mx sip: connection refused\n";
        let (_d, s) = session_for(log);
        let groups = crate::profiles::defaults()[0].groups.clone();
        let all = find_faults_in(&s, &groups, None).unwrap();
        let lim = all.groups.iter().find(|g| g.name == "LIM fuera de servicio").unwrap();
        assert_eq!(lim.count, 2);
        assert_eq!(lim.last_line, 3);
        assert_eq!(lim.last_time, "21:40");
        let day = find_faults_in(&s, &groups, Some(86400)).unwrap();
        let lim = day.groups.iter().find(|g| g.name == "LIM fuera de servicio").unwrap();
        assert_eq!(lim.count, 1);
        assert!(day.groups.iter().any(|g| g.name == "Reinicios"));
        assert!(day.groups.iter().any(|g| g.name == "Errores genéricos"));
    }

    #[test]
    fn time_parsing() {
        assert!(parse_time(b"Nov 24 21:39:51 host x", 2026).is_some());
        assert!(parse_time(b"Nov  4 01:02:03 host x", 2026).is_some());
        assert!(parse_time(b"2026-11-24T21:39:51.123Z x", 2026).is_some());
        assert!(parse_time(b"24/11/2026 21:39:51 x", 2026).is_some());
        assert!(parse_time(b"sin fecha", 2026).is_none());
        // Bytes raros junto a la fecha: antes podía fallar por dentro.
        assert!(parse_time("2026-11-24T21:39:5ñ x".as_bytes(), 2026).is_none());
        assert!(parse_time("24/11/202ñ 21:39:51".as_bytes(), 2026).is_none());
        assert!(parse_time(b"Nov 24 21:39:51 mx caf\xe9", 2026).is_some());
        // Lo que saldría en el futuro es del año pasado.
        let (y, now) = today();
        let far = chrono::Local::now() + chrono::Duration::days(40);
        let line = far.format("%b %d 10:00:00 mx").to_string();
        assert!(parse_time(line.as_bytes(), y).unwrap() < now);
        let a = parse_time(b"Nov 24 21:39:51", 2026).unwrap();
        let b = parse_time(b"Nov 24 22:39:51", 2026).unwrap();
        assert_eq!(b - a, 3600);
    }
}
