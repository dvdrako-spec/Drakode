//! 2.5: portapapeles del escritorio remoto con archivos e imágenes, además de
//! texto. Lo que se copia aquí se pega allí y al revés.
//!
//! - De este equipo al servidor: se ofrece la lista (nombres y tamaños) y el
//!   contenido se lee solo cuando allí se pega. Nada más que lo copiado.
//! - Del servidor a este equipo: Drakode avisa de lo copiado y lo trae cuando
//!   se pide, a la carpeta de descargas del cliente; al terminar queda además
//!   en el portapapeles, listo para Ctrl+V en el Explorador.

#[cfg(not(windows))]
use crate::error::lock;
use ironrdp_cliprdr::backend::CliprdrBackend;
use ironrdp_cliprdr::pdu::{
    ClipboardFileAttributes, ClipboardFormat, ClipboardFormatId, ClipboardFormatName, ClipboardGeneralCapabilityFlags, FileContentsFlags, FileContentsRequest,
    FileContentsResponse, FileDescriptor, FormatDataRequest, FormatDataResponse, LockDataId, OwnedFormatDataResponse,
};
use ironrdp_cliprdr::CliprdrClient;
use ironrdp_session::{ActiveStage, ActiveStageOutput};
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
#[cfg(not(windows))]
use std::sync::Mutex;
use std::time::Instant;

/// Trozos que se piden al servidor y tope de lo que se le da de una vez.
const CHUNK: u32 = 1024 * 1024;
const MAX_READ: u32 = 16 * 1024 * 1024;
const MAX_FILES: usize = 10_000;
/// Una captura de 8K a 24 bits son 100 MB.
const MAX_IMAGE: usize = 128 * 1024 * 1024;

pub struct LocalFile {
    path: PathBuf,
    size: u64,
    desc: FileDescriptor,
}

#[derive(Clone, Default)]
pub enum Local {
    #[default]
    None,
    Text(String),
    /// CF_DIB (lo que entienden todas las aplicaciones de Windows).
    Image(Arc<Vec<u8>>),
    Files(Arc<Vec<LocalFile>>),
}

/// Lo que hay en el portapapeles y su huella, para no devolver al servidor lo
/// que acaba de llegar de él.
#[derive(Clone, Default)]
pub struct Copied {
    pub what: Local,
    pub sig: u64,
}

fn sig(x: impl Hash) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    x.hash(&mut h);
    h.finish().max(1)
}

impl Copied {
    pub fn text(t: String) -> Self {
        if t.is_empty() {
            return Self::default();
        }
        Self { sig: sig(t.replace("\r\n", "\n")), what: Local::Text(t) }
    }
    pub fn image(w: usize, h: usize, rgba: &[u8]) -> Self {
        match to_dib(w, h, rgba) {
            Some(d) => Self { sig: sig(&d), what: Local::Image(Arc::new(d)) },
            None => Self::default(),
        }
    }
    pub fn files(paths: &[PathBuf]) -> Self {
        let list = expand(paths);
        if list.is_empty() {
            return Self::default();
        }
        Self { sig: sig(paths), what: Local::Files(Arc::new(list)) }
    }
}

// ---------- imágenes ----------

/// RGBA → CF_DIB de 24 bits (de abajo arriba, filas de 4 en 4 bytes).
fn to_dib(w: usize, h: usize, rgba: &[u8]) -> Option<Vec<u8>> {
    let row = (w * 3 + 3) & !3;
    let size = row.checked_mul(h)?;
    if w == 0 || h == 0 || size > MAX_IMAGE || rgba.len() < w * h * 4 {
        return None;
    }
    let mut out = Vec::with_capacity(40 + size);
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&(w as i32).to_le_bytes());
    out.extend_from_slice(&(h as i32).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&24u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&(size as u32).to_le_bytes());
    out.extend_from_slice(&[0; 16]);
    for y in (0..h).rev() {
        for px in rgba[y * w * 4..(y + 1) * w * 4].chunks_exact(4) {
            out.extend_from_slice(&[px[2], px[1], px[0]]);
        }
        out.resize(out.len() + row - w * 3, 0);
    }
    Some(out)
}

/// CF_DIB de 24 o 32 bits → (ancho, alto, RGBA).
fn from_dib(d: &[u8]) -> Option<(usize, usize, Vec<u8>)> {
    let u32at = |i: usize| d.get(i..i + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
    let head = u32at(0)? as usize;
    let w = usize::try_from(u32at(4)? as i32).ok()?;
    let hh = u32at(8)? as i32;
    let h = hh.unsigned_abs() as usize;
    let bpp = u16::from_le_bytes([*d.get(14)?, *d.get(15)?]) as usize;
    let comp = u32at(16)?;
    let used = u32at(32)? as usize;
    if head < 40 || w == 0 || h == 0 || w > 32768 || h > 32768 || !matches!(bpp, 24 | 32) || !matches!(comp, 0 | 3) {
        return None;
    }
    // Las máscaras van detrás de la cabecera corta; en las largas, dentro.
    let (masks, extra) = if comp == 3 { ([u32at(40)?, u32at(44)?, u32at(48)?], if head == 40 { 12 } else { 0 }) } else { ([0xFF0000, 0xFF00, 0xFF], 0) };
    if masks.iter().any(|m| *m == 0 || (m >> m.trailing_zeros()) != 0xFF) {
        return None;
    }
    let at = head.checked_add(extra)?.checked_add(used.checked_mul(4)?)?;
    let row = (w * bpp / 8 + 3) & !3;
    let data = d.get(at..)?;
    if row.checked_mul(h)? > data.len().min(MAX_IMAGE * 2) {
        return None;
    }
    let mut out = Vec::with_capacity(w * h * 4);
    for y in 0..h {
        let src = if hh > 0 { h - 1 - y } else { y };
        for px in data[src * row..src * row + w * bpp / 8].chunks_exact(bpp / 8) {
            if bpp == 24 {
                out.extend_from_slice(&[px[2], px[1], px[0], 255]);
            } else {
                let v = u32::from_le_bytes([px[0], px[1], px[2], px[3]]);
                let c = |m: u32| ((v & m) >> m.trailing_zeros()) as u8;
                out.extend_from_slice(&[c(masks[0]), c(masks[1]), c(masks[2]), 255]);
            }
        }
    }
    Some((w, h, out))
}

// ---------- archivos de este equipo ----------

fn filetime(m: &std::fs::Metadata) -> Option<u64> {
    let d = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(d.as_nanos() as u64 / 100 + 116_444_736_000_000_000)
}

/// Lo copiado en el Explorador, con el contenido de las carpetas.
fn expand(paths: &[PathBuf]) -> Vec<LocalFile> {
    fn add(p: &Path, rel: &str, out: &mut Vec<LocalFile>) {
        let Ok(m) = std::fs::symlink_metadata(p) else { return };
        let Some(name) = p.file_name().map(|n| n.to_string_lossy().to_string()) else { return };
        // Los accesos raros (enlaces, dispositivos) no se siguen: darían vueltas.
        if out.len() >= MAX_FILES || !(m.is_dir() || m.is_file()) {
            return;
        }
        let mut d = FileDescriptor::new(name.clone());
        if !rel.is_empty() {
            d = d.with_relative_path(rel);
        }
        if let Some(t) = filetime(&m) {
            d = d.with_last_write_time(t);
        }
        d = if m.is_dir() {
            d.with_attributes(ClipboardFileAttributes::DIRECTORY)
        } else {
            d.with_attributes(ClipboardFileAttributes::ARCHIVE).with_file_size(m.len())
        };
        out.push(LocalFile { path: p.to_path_buf(), size: m.len(), desc: d });
        if m.is_dir() {
            let rel = if rel.is_empty() { name } else { format!("{rel}\\{name}") };
            let mut kids: Vec<PathBuf> = std::fs::read_dir(p).map(|r| r.flatten().map(|e| e.path()).collect()).unwrap_or_default();
            kids.sort();
            kids.iter().for_each(|k| add(k, &rel, out));
        }
    }
    let mut out = Vec::new();
    paths.iter().for_each(|p| add(p, "", &mut out));
    // Los de nombre demasiado largo no caben en el protocolo; se quitan aquí
    // para que los números de la lista sean los mismos en los dos lados.
    out.retain(|f| f.desc.relative_path.as_ref().map_or(0, |r| r.encode_utf16().count() + 1) + f.desc.name.encode_utf16().count() <= 259);
    out
}

fn read_part(f: &LocalFile, r: &FileContentsRequest) -> std::io::Result<Vec<u8>> {
    let mut file = std::fs::File::open(&f.path)?;
    file.seek(SeekFrom::Start(r.position))?;
    let mut buf = Vec::new();
    file.take(r.requested_size.min(MAX_READ) as u64).read_to_end(&mut buf)?;
    Ok(buf)
}

// ---------- portapapeles de este equipo ----------

/// En Linux (solo para desarrollar) se guarda el objeto: si se suelta, lo
/// copiado desaparece. En Windows se abre y se suelta en cada uso.
#[cfg(not(windows))]
static CLIP: Mutex<Option<arboard::Clipboard>> = Mutex::new(None);

fn using<T>(mut f: impl FnMut(&mut arboard::Clipboard) -> Result<T, arboard::Error>) -> Result<T, arboard::Error> {
    crate::clip::retry(|| {
        #[cfg(windows)]
        return f(&mut arboard::Clipboard::new()?);
        #[cfg(not(windows))]
        {
            let mut g = lock(&CLIP);
            if g.is_none() {
                *g = Some(arboard::Clipboard::new()?);
            }
            f(g.as_mut().expect("recién puesto"))
        }
    })
}

/// Lo que hay copiado: primero archivos, luego texto (Excel copia las dos
/// cosas y se quiere el texto) y, si no, imagen.
pub fn read_local() -> Copied {
    if let Ok(f) = using(|c| c.get().file_list()) {
        let c = Copied::files(&f);
        if c.sig != 0 {
            return c;
        }
    }
    if let Ok(t) = using(|c| c.get_text()) {
        if !t.is_empty() {
            return Copied::text(t);
        }
    }
    match using(|c| c.get_image()) {
        Ok(i) => Copied::image(i.width, i.height, &i.bytes),
        Err(_) => Copied::default(),
    }
}

fn put(f: impl FnMut(&mut arboard::Clipboard) -> Result<(), arboard::Error> + Send + 'static) {
    // Fuera del bucle de la sesión: con el portapapeles ocupado la pararía.
    std::thread::spawn(move || drop(using(f)));
}

// ---------- canal ----------

#[derive(Debug)]
pub enum ClipEvent {
    RemoteFormats(Vec<ClipboardFormat>),
    DataRequest(ClipboardFormatId),
    /// Respuesta a lo pedido (None: el servidor no lo tiene).
    Data(Option<Vec<u8>>),
    RemoteFiles(Vec<FileDescriptor>, Option<u32>),
    FileAsked(FileContentsRequest),
    FileRead(FileContentsResponse<'static>),
    FileData(u32, Option<Vec<u8>>),
    Lock(u32),
    Unlock(u32),
    Ready,
}

pub type Tell = Arc<dyn Fn(ClipEvent) + Send + Sync>;

pub struct ClipBackend(pub Tell);

impl std::fmt::Debug for ClipBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ClipBackend")
    }
}

impl ironrdp_core::AsAny for ClipBackend {
    fn as_any(&self) -> &dyn core::any::Any {
        self
    }
    fn as_any_mut(&mut self) -> &mut dyn core::any::Any {
        self
    }
}

impl CliprdrBackend for ClipBackend {
    fn temporary_directory(&self) -> &str {
        ".cliprdr"
    }
    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        use ClipboardGeneralCapabilityFlags as F;
        F::STREAM_FILECLIP_ENABLED | F::FILECLIP_NO_FILE_PATHS | F::CAN_LOCK_CLIPDATA | F::HUGE_FILE_SUPPORT_ENABLED
    }
    fn on_ready(&mut self) {
        (self.0)(ClipEvent::Ready);
    }
    fn on_request_format_list(&mut self) {
        (self.0)(ClipEvent::Ready);
    }
    fn on_process_negotiated_capabilities(&mut self, _c: ClipboardGeneralCapabilityFlags) {}
    fn on_remote_copy(&mut self, f: &[ClipboardFormat]) {
        (self.0)(ClipEvent::RemoteFormats(f.to_vec()));
    }
    fn on_format_data_request(&mut self, r: FormatDataRequest) {
        (self.0)(ClipEvent::DataRequest(r.format));
    }
    fn on_format_data_response(&mut self, r: FormatDataResponse<'_>) {
        (self.0)(ClipEvent::Data((!r.is_error()).then(|| r.into_data().into_owned())));
    }
    fn on_file_contents_request(&mut self, r: FileContentsRequest) {
        (self.0)(ClipEvent::FileAsked(r));
    }
    fn on_file_contents_response(&mut self, r: FileContentsResponse<'_>) {
        (self.0)(ClipEvent::FileData(r.stream_id(), (!r.is_error()).then(|| r.data().to_vec())));
    }
    fn on_remote_file_list(&mut self, files: &[FileDescriptor], id: Option<u32>) {
        (self.0)(ClipEvent::RemoteFiles(files.to_vec(), id));
    }
    fn on_lock(&mut self, id: LockDataId) {
        (self.0)(ClipEvent::Lock(id.0));
    }
    fn on_unlock(&mut self, id: LockDataId) {
        (self.0)(ClipEvent::Unlock(id.0));
    }
}

fn send<F>(stage: &mut ActiveStage, f: F) -> Vec<ActiveStageOutput>
where
    F: FnOnce(&mut CliprdrClient) -> ironrdp_pdu::PduResult<ironrdp_cliprdr::CliprdrSvcMessages<ironrdp_cliprdr::Client>>,
{
    let Some(c) = stage.get_svc_processor_mut::<CliprdrClient>() else { return vec![] };
    let Ok(msgs) = f(c) else { return vec![] };
    match stage.process_svc_processor_messages(msgs) {
        Ok(frame) if !frame.is_empty() => vec![ActiveStageOutput::ResponseFrame(frame)],
        _ => vec![],
    }
}

/// Windows espera CRLF: con saltos sueltos, el Bloc de notas pegaba todo en una línea.
fn crlf(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\n', "\r\n")
}

fn utf16(d: &[u8]) -> String {
    let u: Vec<u16> = d.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).take_while(|x| *x != 0).collect();
    String::from_utf16_lossy(&u)
}

fn is_dir(f: &FileDescriptor) -> bool {
    f.attributes.is_some_and(|a| a.contains(ClipboardFileAttributes::DIRECTORY))
}

/// Nombre que Windows acepta (el servidor puede ser un Linux).
fn clean(n: &str) -> String {
    let t: String = n.chars().map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c }).collect();
    let t = t.trim_end_matches(['.', ' ']).to_string();
    if t.is_empty() || ironrdp_cliprdr::is_windows_device_name(&t) {
        format!("_{t}")
    } else {
        t
    }
}

/// `dir/n`, o `n (2)`, `n (3)`… si ya hay uno.
fn free(dir: &Path, n: &str) -> PathBuf {
    let p = dir.join(n);
    if std::fs::symlink_metadata(&p).is_err() {
        return p;
    }
    let (stem, ext) = match n.rfind('.') {
        Some(i) if i > 0 => n.split_at(i),
        _ => (n, ""),
    };
    (2..).map(|i| dir.join(format!("{stem} ({i}){ext}"))).find(|p| std::fs::symlink_metadata(p).is_err()).expect("hay infinitos nombres")
}

/// Archivos del servidor que se están trayendo.
struct Fetch {
    files: Vec<FileDescriptor>,
    lock: Option<u32>,
    dir: PathBuf,
    /// Nombre de arriba del todo → con el que se guarda.
    tops: HashMap<String, PathBuf>,
    order: Vec<PathBuf>,
    i: usize,
    pos: u64,
    out: Option<(std::fs::File, PathBuf)>,
    stream: u32,
    asked: u32,
    done: u64,
    told: Instant,
}

impl Fetch {
    fn target(&mut self) -> PathBuf {
        let f = &self.files[self.i];
        let mut parts: Vec<String> = f.relative_path.iter().flat_map(|r| r.split('\\')).filter(|x| !x.is_empty()).map(clean).collect();
        parts.push(clean(&f.name));
        let top = parts.remove(0);
        let base = match self.tops.get(&top) {
            // Dentro de una carpeta ya empezada; si no, dos veces el mismo nombre.
            Some(p) if !parts.is_empty() => p.clone(),
            _ => {
                let p = free(&self.dir, &top);
                self.tops.insert(top, p.clone());
                self.order.push(p.clone());
                p
            }
        };
        parts.iter().fold(base, |p, x| p.join(x))
    }

    /// Prepara lo siguiente que hay que pedir (None: ya está todo).
    fn next(&mut self) -> std::io::Result<Option<FileContentsRequest>> {
        while let Some(f) = self.files.get(self.i) {
            if is_dir(f) {
                let p = self.target();
                std::fs::create_dir_all(p)?;
                self.i += 1;
                continue;
            }
            let size = f.file_size;
            self.stream += 1;
            let ask = |flags, position, n| FileContentsRequest {
                stream_id: self.stream,
                index: self.i as i32,
                flags,
                position,
                requested_size: n,
                data_id: self.lock,
            };
            let Some(size) = size else {
                self.asked = 0;
                return Ok(Some(ask(FileContentsFlags::SIZE, 0, 8)));
            };
            let req = ask(FileContentsFlags::RANGE, self.pos, (size - self.pos.min(size)).min(CHUNK as u64) as u32);
            if self.out.is_none() {
                let p = self.target();
                if let Some(d) = p.parent() {
                    std::fs::create_dir_all(d)?;
                }
                self.out = Some((std::fs::OpenOptions::new().write(true).create_new(true).open(&p)?, p));
            }
            if req.requested_size > 0 {
                self.asked = req.requested_size;
                return Ok(Some(req));
            }
            self.out = None;
            self.pos = 0;
            self.i += 1;
        }
        Ok(None)
    }

    fn take(&mut self, data: &[u8]) -> std::io::Result<()> {
        let bad = |m: &str| std::io::Error::other(m.to_string());
        if self.asked == 0 {
            let b: [u8; 8] = data.try_into().map_err(|_| bad("el servidor no dice cuánto ocupa el archivo"))?;
            self.files[self.i].file_size = Some(u64::from_le_bytes(b));
            return Ok(());
        }
        if data.is_empty() || data.len() > self.asked as usize {
            return Err(bad("el servidor ha cortado el archivo a medias"));
        }
        let Some((f, _)) = self.out.as_mut() else { return Err(bad("sin archivo")) };
        f.write_all(data)?;
        self.pos += data.len() as u64;
        self.done += data.len() as u64;
        Ok(())
    }

    fn total(&self) -> u64 {
        self.files.iter().filter_map(|f| f.file_size).fold(0, u64::saturating_add)
    }

    /// Lo que quedó a medias no se deja en la carpeta.
    fn drop_partial(&mut self) {
        if let Some((f, p)) = self.out.take() {
            drop(f);
            let _ = std::fs::remove_file(p);
        }
    }
}

/// Lo que se cuenta a la interfaz: (qué, texto).
type Say<'a> = &'a (dyn Fn(&'static str, String) + Send + Sync);

pub struct Clips {
    tell: Tell,
    local: Copied,
    /// Lo que se ha pedido al servidor, en orden (contesta en el mismo).
    asked: VecDeque<ClipboardFormatId>,
    locked: HashMap<u32, Arc<Vec<LocalFile>>>,
    remote: Option<(Vec<FileDescriptor>, Option<u32>)>,
    fetch: Option<Fetch>,
}

impl Clips {
    pub fn new(tell: Tell) -> Self {
        Self { tell, local: Copied::default(), asked: VecDeque::new(), locked: HashMap::new(), remote: None, fetch: None }
    }

    /// Lo copiado en este equipo. «force» vuelve a ofrecerlo aunque sea lo mismo
    /// (Reiniciar el portapapeles, si se quedó pillado).
    pub fn local(&mut self, stage: &mut ActiveStage, c: Copied, force: bool) -> Vec<ActiveStageOutput> {
        if c.sig == 0 || (c.sig == self.local.sig && !force) {
            return vec![];
        }
        self.local = c;
        self.offer(stage)
    }

    fn offer(&self, stage: &mut ActiveStage) -> Vec<ActiveStageOutput> {
        let one = |id| [ClipboardFormat::new(id)];
        match &self.local.what {
            // Al empezar hay que mandar una lista aunque esté vacía: con ella van
            // las capacidades (sin eso no hay archivos en ningún sentido).
            Local::None => send(stage, |c| if c.is_ready() { Ok(Vec::new().into()) } else { c.initiate_copy(&[]) }),
            Local::Text(_) => send(stage, |c| c.initiate_copy(&one(ClipboardFormatId::CF_UNICODETEXT))),
            Local::Image(_) => send(stage, |c| c.initiate_copy(&one(ClipboardFormatId::CF_DIB))),
            Local::Files(f) => {
                let list: Vec<FileDescriptor> = f.iter().map(|x| x.desc.clone()).collect();
                send(stage, |c| if c.is_ready() { c.initiate_file_copy(list) } else { c.initiate_copy(&[]) })
            }
        }
    }

    pub fn event(&mut self, stage: &mut ActiveStage, ev: ClipEvent, say: Say) -> Vec<ActiveStageOutput> {
        match ev {
            ClipEvent::Ready => self.offer(stage),
            ClipEvent::RemoteFormats(f) => {
                if self.remote.take().is_some() {
                    say("files", json!({ "count": 0 }).to_string());
                }
                let files = f.iter().find(|x| x.name() == Some(&ClipboardFormatName::FILE_LIST)).map(ClipboardFormat::id);
                let has = |id: ClipboardFormatId| f.iter().any(|x| x.id() == id).then_some(id);
                let Some(id) = files.or(has(ClipboardFormatId::CF_UNICODETEXT)).or(has(ClipboardFormatId::CF_DIB)) else { return vec![] };
                let out = send(stage, |c| c.initiate_paste(id));
                if !out.is_empty() {
                    self.asked.push_back(id);
                }
                out
            }
            ClipEvent::DataRequest(fmt) => {
                let resp = match &self.local.what {
                    Local::Text(t) if fmt == ClipboardFormatId::CF_UNICODETEXT => OwnedFormatDataResponse::new_unicode_string(&crlf(t)),
                    Local::Image(d) if fmt == ClipboardFormatId::CF_DIB => OwnedFormatDataResponse::new_data(d.as_ref().clone()),
                    _ => OwnedFormatDataResponse::new_error(),
                };
                send(stage, |c| c.submit_format_data(resp))
            }
            ClipEvent::Data(d) => {
                let (Some(id), Some(d)) = (self.asked.pop_front(), d) else { return vec![] };
                // Lo copiado en el servidor pasa al portapapeles de este equipo.
                if id == ClipboardFormatId::CF_UNICODETEXT {
                    let t = utf16(&d);
                    let c = Copied::text(t.clone());
                    if c.sig != 0 && c.sig != self.local.sig {
                        self.local = c;
                        put(move |c| c.set_text(t.clone()));
                        say("clipboard", "text".into());
                    }
                } else if id == ClipboardFormatId::CF_DIB {
                    if let Some((w, h, px)) = from_dib(&d) {
                        let c = Copied::image(w, h, &px);
                        if c.sig != 0 && c.sig != self.local.sig {
                            self.local = c;
                            put(move |c| c.set_image(arboard::ImageData { width: w, height: h, bytes: (&px[..]).into() }));
                            say("clipboard", "image".into());
                        }
                    }
                }
                vec![]
            }
            ClipEvent::RemoteFiles(files, lock) => {
                self.asked.pop_front();
                let real: Vec<&FileDescriptor> = files.iter().filter(|f| !is_dir(f)).collect();
                let total = real.iter().filter_map(|f| f.file_size).fold(0u64, u64::saturating_add);
                let top: Vec<&str> = files.iter().filter(|f| f.relative_path.is_none()).take(3).map(|f| f.name.as_str()).collect();
                if !files.is_empty() {
                    say(
                        "files",
                        json!({ "count": files.iter().filter(|f| f.relative_path.is_none()).count(), "files": real.len(), "total": total, "names": top })
                            .to_string(),
                    );
                    self.remote = Some((files, lock));
                }
                vec![]
            }
            ClipEvent::Lock(id) => {
                if let Local::Files(f) = &self.local.what {
                    // Un servidor no necesita más que unas pocas a la vez.
                    if self.locked.len() < 100 {
                        self.locked.insert(id, f.clone());
                    }
                }
                vec![]
            }
            ClipEvent::Unlock(id) => {
                self.locked.remove(&id);
                vec![]
            }
            ClipEvent::FileAsked(r) => {
                let list = r.data_id.and_then(|id| self.locked.get(&id)).cloned().or(match &self.local.what {
                    Local::Files(f) => Some(f.clone()),
                    _ => None,
                });
                let i = usize::try_from(r.index).unwrap_or(usize::MAX);
                let Some(list) = list.filter(|l| l.get(i).is_some_and(|f| !is_dir(&f.desc))) else {
                    return send(stage, |c| c.submit_file_contents(FileContentsResponse::new_error(r.stream_id)));
                };
                if r.flags.contains(FileContentsFlags::SIZE) {
                    return send(stage, |c| c.submit_file_contents(FileContentsResponse::new_size_response(r.stream_id, list[i].size)));
                }
                // El disco, fuera del bucle: la imagen no se para mientras se copia.
                let tell = self.tell.clone();
                tokio::task::spawn_blocking(move || {
                    let r = match read_part(&list[i], &r) {
                        Ok(d) => FileContentsResponse::new_data_response(r.stream_id, d),
                        Err(_) => FileContentsResponse::new_error(r.stream_id),
                    };
                    tell(ClipEvent::FileRead(r));
                });
                vec![]
            }
            ClipEvent::FileRead(r) => send(stage, |c| c.submit_file_contents(r)),
            ClipEvent::FileData(id, data) => {
                let Some(f) = self.fetch.as_mut().filter(|f| f.stream == id) else { return vec![] };
                let r = match data {
                    Some(d) => f.take(&d),
                    None => Err(std::io::Error::other("el servidor no ha dejado leer el archivo")),
                };
                match r {
                    Ok(()) => self.go_on(stage, say),
                    Err(e) => self.stop(say, Some(e.to_string())),
                }
            }
        }
    }

    /// Traer lo copiado en el servidor a `dir`.
    pub fn fetch(&mut self, stage: &mut ActiveStage, dir: PathBuf, say: Say) -> Vec<ActiveStageOutput> {
        if self.fetch.is_some() {
            return vec![];
        }
        let Some((files, lock)) = self.remote.clone() else {
            say("fetch", json!({ "error": "Ya no hay archivos copiados en el servidor" }).to_string());
            return vec![];
        };
        // `stream` sigue en cada tanda: una respuesta vieja no se confunde.
        self.fetch = Some(Fetch {
            files,
            lock,
            dir,
            tops: HashMap::new(),
            order: Vec::new(),
            i: 0,
            pos: 0,
            out: None,
            stream: crate::rdpclip::streams(),
            asked: 0,
            done: 0,
            told: Instant::now(),
        });
        self.go_on(stage, say)
    }

    fn go_on(&mut self, stage: &mut ActiveStage, say: Say) -> Vec<ActiveStageOutput> {
        let Some(f) = self.fetch.as_mut() else { return vec![] };
        match f.next() {
            Ok(Some(r)) => {
                if f.told.elapsed().as_millis() > 200 {
                    f.told = Instant::now();
                    say("fetch", json!({ "done": f.done, "total": f.total(), "name": f.files[f.i].name }).to_string());
                }
                send(stage, |c| c.request_file_contents(r))
            }
            Ok(None) => {
                let f = self.fetch.take().expect("está");
                say("fetch", json!({ "end": true, "dir": f.dir, "paths": f.order, "total": f.done }).to_string());
                self.local.sig = sig(&f.order);
                put(move |c| c.set().file_list(&f.order));
                vec![]
            }
            Err(e) => self.stop(say, Some(e.to_string())),
        }
    }

    pub fn stop(&mut self, say: Say, why: Option<String>) -> Vec<ActiveStageOutput> {
        if let Some(mut f) = self.fetch.take() {
            f.drop_partial();
            say("fetch", json!({ "error": why.unwrap_or_default(), "stopped": true }).to_string());
        }
        vec![]
    }

    /// Cada pocos segundos: suelta lo que ya no hace falta en el servidor.
    pub fn tidy(&mut self, stage: &mut ActiveStage) -> Vec<ActiveStageOutput> {
        send(stage, |c| if c.is_ready() { c.drive_timeouts() } else { Ok(Vec::new().into()) })
    }
}

impl Drop for Clips {
    fn drop(&mut self) {
        if let Some(f) = self.fetch.as_mut() {
            f.drop_partial();
        }
    }
}

fn streams() -> u32 {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    N.fetch_add(1 << 20, Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dib_round_trip() {
        let px: Vec<u8> = (0..3 * 2).flat_map(|i| [i as u8 * 10, 100 + i as u8, 200, 255]).collect();
        let d = to_dib(3, 2, &px).unwrap();
        assert_eq!(d.len(), 40 + 12 * 2);
        assert_eq!(from_dib(&d).unwrap(), (3, 2, px.clone()));
        // 32 bits con máscaras y de arriba abajo, como lo mandan otros programas.
        let mut e = Vec::new();
        for v in [40u32, 1, (-1i32) as u32, 1 | (32 << 16), 3, 4, 0, 0, 0, 0, 0xFF, 0xFF00, 0xFF0000] {
            e.extend_from_slice(&v.to_le_bytes());
        }
        e.extend_from_slice(&[1, 2, 3, 0]);
        assert_eq!(from_dib(&e).unwrap(), (1, 1, vec![1, 2, 3, 255]));
        assert!(from_dib(&d[..50]).is_none(), "cortado");
        assert!(from_dib(&[0; 10]).is_none());
        assert!(to_dib(0, 5, &[]).is_none());
    }

    #[test]
    fn local_folders_keep_their_shape() {
        let t = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(t.path().join("copia/dentro")).unwrap();
        std::fs::write(t.path().join("copia/dentro/a.txt"), "hola").unwrap();
        std::fs::write(t.path().join("suelto.txt"), "0123456789").unwrap();
        let l = expand(&[t.path().join("copia"), t.path().join("suelto.txt"), t.path().join("no-existe")]);
        let names: Vec<(Option<&str>, &str, bool)> = l.iter().map(|f| (f.desc.relative_path.as_deref(), f.desc.name.as_str(), is_dir(&f.desc))).collect();
        assert_eq!(names, [(None, "copia", true), (Some("copia"), "dentro", true), (Some("copia\\dentro"), "a.txt", false), (None, "suelto.txt", false)]);
        let r = FileContentsRequest { stream_id: 1, index: 3, flags: FileContentsFlags::RANGE, position: 7, requested_size: 100, data_id: None };
        assert_eq!(read_part(&l[3], &r).unwrap(), b"789");
    }

    fn fetch(dir: &Path, files: Vec<FileDescriptor>) -> Fetch {
        Fetch {
            files,
            lock: None,
            dir: dir.into(),
            tops: HashMap::new(),
            order: vec![],
            i: 0,
            pos: 0,
            out: None,
            stream: 0,
            asked: 0,
            done: 0,
            told: Instant::now(),
        }
    }

    #[test]
    fn brings_files_without_stepping_on_others() {
        let t = tempfile::tempdir().unwrap();
        std::fs::write(t.path().join("a.log"), "el de antes").unwrap();
        let dir = FileDescriptor::new("CON").with_attributes(ClipboardFileAttributes::DIRECTORY);
        let inner = FileDescriptor::new("b?.txt").with_relative_path("CON").with_file_size(0);
        // Sin tamaño: primero se pregunta.
        let mut f = fetch(t.path(), vec![FileDescriptor::new("a.log"), dir, inner]);
        let r = f.next().unwrap().unwrap();
        assert_eq!((r.flags, r.requested_size), (FileContentsFlags::SIZE, 8));
        f.take(&5u64.to_le_bytes()).unwrap();
        let r = f.next().unwrap().unwrap();
        assert_eq!((r.flags, r.position, r.requested_size), (FileContentsFlags::RANGE, 0, 5));
        f.take(b"hol").unwrap();
        let r = f.next().unwrap().unwrap();
        assert_eq!((r.position, r.requested_size), (3, 2));
        assert!(f.take(b"demasiado").is_err());
        f.take(b"a!").unwrap();
        assert!(f.next().unwrap().is_none());
        assert_eq!(std::fs::read_to_string(t.path().join("a (2).log")).unwrap(), "hola!");
        assert_eq!(std::fs::read_to_string(t.path().join("a.log")).unwrap(), "el de antes");
        assert!(t.path().join("_CON/b_.txt").is_file());
        assert_eq!(f.order, [t.path().join("a (2).log"), t.path().join("_CON")]);
    }

    #[test]
    fn cancel_leaves_no_half_file() {
        let t = tempfile::tempdir().unwrap();
        let mut f = fetch(t.path(), vec![FileDescriptor::new("x").with_file_size(9)]);
        f.next().unwrap().unwrap();
        f.take(b"abc").unwrap();
        f.drop_partial();
        assert_eq!(std::fs::read_dir(t.path()).unwrap().count(), 0);
    }

    #[test]
    fn text() {
        assert_eq!(crlf("a\nb\r\nc"), "a\r\nb\r\nc");
        assert_eq!(utf16(&[0x61, 0, 0xF1, 0, 0, 0, 0x62, 0]), "añ");
        assert_eq!(Copied::text("a\r\nb".into()).sig, Copied::text("a\nb".into()).sig);
        assert_eq!(Copied::text(String::new()).sig, 0);
    }
}
