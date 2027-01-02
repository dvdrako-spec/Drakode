//! PC-Regen de una MX-ONE: recoge sus datos en segundo plano y baja el zip.
//!
//! Los scripts (`data_gen.batch` y compañía) los genera el PC-Regen-compact de
//! Mitel para cada versión y los pone el técnico: Drakode no trae ninguno. Se
//! guardan por juegos en Documentos\Drakode\pcregen\<juego>.
//!
//! En la centralita todo va en una carpeta del usuario (`~/.drakode-pcregen`).
//! La recogida se suelta de la sesión: si se corta, sigue, y la vez siguiente
//! se encuentra donde estaba. Solo se borra cuando el zip ha llegado entero.
//! Cargar datos (REGENCMD.TXT) no se hace desde aquí.

use crate::admin::quote;
use crate::error::{CmdResult, E};
use crate::sftp::{exec, Live, Sftp};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::State;

const ZIP: &str = "pcregenSource.zip";
const MAX_ZIP: u64 = 1024 * 1024 * 1024;
const MAX_SCRIPT: u64 = 5 * 1024 * 1024;
const MAX_SCRIPTS: usize = 50;

// ---------- los juegos de scripts, en este PC ----------

#[derive(Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RegenSet {
    pub name: String,
    pub files: Vec<String>,
}

fn sets_dir() -> PathBuf {
    dirs::document_dir().unwrap_or_else(std::env::temp_dir).join("Drakode").join("pcregen")
}

fn is_main(name: &str) -> bool {
    matches!(name.to_lowercase().as_str(), "data_gen.batch" | "data_gen.bat")
}

/// Los scripts de una carpeta. El nombre viaja a una orden: solo letras, números, «.», «_» y «-».
fn scripts_in(dir: &Path) -> CmdResult<Vec<String>> {
    let shown = dir.to_string_lossy();
    let mut v = Vec::new();
    for e in std::fs::read_dir(dir).map_err(|e| E::io(&shown, e))? {
        let e = e.map_err(|e| E::io(&shown, e))?;
        let name = e.file_name().to_string_lossy().to_string();
        let low = name.to_lowercase();
        let plain = !name.starts_with(['.', '-']) && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
        if plain && (low.ends_with(".batch") || low.ends_with(".bat")) && e.path().is_file() {
            v.push(name);
        }
    }
    v.sort();
    Ok(v)
}

fn list_sets(base: &Path) -> CmdResult<Vec<RegenSet>> {
    let list = match std::fs::read_dir(base) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        r => r.map_err(|e| E::io(&base.to_string_lossy(), e))?,
    };
    let mut v = Vec::new();
    for e in list.flatten().filter(|e| e.path().is_dir()) {
        let files = scripts_in(&e.path())?;
        if files.iter().any(|f| is_main(f)) {
            v.push(RegenSet { name: e.file_name().to_string_lossy().to_string(), files });
        }
    }
    v.sort_by_key(|s| s.name.to_lowercase());
    Ok(v)
}

fn add_set(base: &Path, name: &str, from: &Path) -> CmdResult<RegenSet> {
    if name.trim_matches(['.', ' ', '_']).is_empty() {
        return Err(E::msg("Pon un nombre a este juego de scripts, por ejemplo la versión: 7.2"));
    }
    let name = crate::term::safe(name);
    let files = scripts_in(from)?;
    if !files.iter().any(|f| is_main(f)) {
        return Err(E::msg("En esa carpeta no está data_gen.batch. Es la carpeta «source» donde PC-Regen-compact deja los scripts que genera."));
    }
    let to = base.join(&name);
    if to.exists() {
        return Err(E::msg(format!("Ya hay un juego de scripts llamado «{name}»")));
    }
    // Primero todo leído: un juego a medias no llega a existir.
    let all = read_set(from, &files)?;
    std::fs::create_dir_all(&to).map_err(|e| E::io(&to.to_string_lossy(), e))?;
    for (f, bytes) in &all {
        let p = to.join(f);
        crate::fsops::write_atomic(&p, bytes).map_err(|e| E::io(&p.to_string_lossy(), e))?;
    }
    Ok(RegenSet { name, files })
}

/// Lee los scripts con saltos de línea de Linux (lo que hace `dos2unix`).
fn read_set(dir: &Path, files: &[String]) -> CmdResult<Vec<(String, Vec<u8>)>> {
    if files.len() > MAX_SCRIPTS {
        return Err(E::msg("Hay demasiados scripts en esa carpeta: deja solo los de PC-Regen"));
    }
    let mut v = Vec::new();
    for f in files {
        let p = dir.join(f);
        let shown = p.to_string_lossy();
        if std::fs::metadata(&p).map_err(|e| E::io(&shown, e))?.len() > MAX_SCRIPT {
            return Err(E::msg(format!("«{f}» es demasiado grande para ser un script de PC-Regen")));
        }
        v.push((f.clone(), unix_eol(&std::fs::read(&p).map_err(|e| E::io(&shown, e))?)));
    }
    Ok(v)
}

fn unix_eol(b: &[u8]) -> Vec<u8> {
    let next = b.iter().skip(1).copied().map(Some).chain([None]);
    b.iter().copied().zip(next).filter(|x| *x != (b'\r', Some(b'\n'))).map(|x| x.0).collect()
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> CmdResult<T> + Send + 'static) -> CmdResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| E::msg(e.to_string()))?
}

#[tauri::command]
pub async fn pcregen_sets() -> CmdResult<Vec<RegenSet>> {
    blocking(|| list_sets(&sets_dir())).await
}

/// La carpeta elegida o, si no tiene los scripts, la única de dentro que sí
/// (se suele elegir la de PC-Regen en vez de su «source»).
fn find_source(from: &Path) -> CmdResult<PathBuf> {
    let has = |d: &Path| scripts_in(d).is_ok_and(|v| v.iter().any(|f| is_main(f)));
    if has(from) {
        return Ok(from.to_path_buf());
    }
    let (mut found, mut seen) = (Vec::new(), Vec::new());
    for e in std::fs::read_dir(from).map_err(|e| E::io(&from.to_string_lossy(), e))?.flatten().take(500) {
        let p = e.path();
        if seen.len() < 6 {
            seen.push(e.file_name().to_string_lossy().to_string());
        }
        if p.is_dir() && has(&p) {
            found.push(p);
        }
    }
    match found.len() {
        1 => Ok(found.remove(0)),
        0 => Err(E::msg(format!(
            "En esa carpeta no está data_gen.batch. {} Elige la carpeta «source» donde PC-Regen-compact deja los scripts; si los tienes en un zip, descomprímelo antes.",
            if seen.is_empty() { "Está vacía.".to_string() } else { format!("Lo que hay: {}.", seen.join(", ")) }
        ))),
        _ => Err(E::msg("En esa carpeta hay scripts de varias versiones: elige la de una sola")),
    }
}

/// Guarda como juego los scripts de una carpeta (solo los .batch y .bat).
#[tauri::command]
pub async fn pcregen_add(name: String, folder: String) -> CmdResult<RegenSet> {
    blocking(move || add_set(&sets_dir(), &name, &find_source(Path::new(&folder))?)).await
}

// ---------- en la centralita ----------

#[derive(Debug, Serialize, Default, ts_rs::TS, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RegenLook {
    /// none | running | done | broken (se paró sin acabar, p. ej. un reinicio)
    pub state: String,
    pub secs: u32,
    /// Archivos de datos recogidos, y cuántos de ellos están vacíos.
    pub files: u32,
    pub empty: u32,
    /// Tamaño del zip (solo al acabar).
    pub zip: u32,
    /// Líneas del registro que parecen un error.
    pub errors: u32,
    /// Lo último del registro si no se ha recogido nada, o por qué no hay zip.
    pub tail: String,
    /// Línea de `ts_about` con la versión (vacía si no se sabe).
    pub version: String,
}

#[derive(Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RegenZip {
    pub dir: String,
    pub path: String,
    pub bytes: u32,
    /// Se ha borrado lo que quedaba en la centralita.
    pub cleaned: bool,
}

/// Lo común a todas las órdenes. `vivo`: la recogida apuntada sigue en marcha
/// (se mira su orden: el número de proceso puede ser ya de otro).
/// La de root es la suya, aunque con `sudo` $HOME siga siendo la del usuario.
const HEAD: &str = r#"export LC_ALL=C; [ "$(id -u)" = 0 ] && export HOME=~root; D="$HOME/.drakode-pcregen"; PATH="$PATH:/opt/eri_sn/bin"
vivo(){ p=$(cat "$D/pid" 2>/dev/null); case "$p" in ''|*[!0-9]*) return 1;; esac; tr '\0' ' ' <"/proc/$p/cmdline" 2>/dev/null | grep -q 'drakode-pcregen'; }
datos(){ find "$D/datos" -type f ! -iname '*.batch' ! -iname '*.bat' ! -name logFile.txt "$@" 2>/dev/null; }
"#;

const LOOK: &str = r#"
if vivo; then echo "state running"; elif [ -f "$D/fin" ]; then echo "state done"; elif [ -f "$D/pid" ]; then echo "state broken"; else echo "state none"; fi
[ -f "$D/pid" ] && { a=$(stat -c %Y "$D/pid"); b=$(stat -c %Y "$D/fin" 2>/dev/null || date +%s); echo "secs $((b-a))"; }
n=$(datos | wc -l); echo "files $n"; echo "empty $(datos -size 0 | wc -l)"
if [ -f "$D/fin" ]; then
  echo "zip $(stat -c %s "$D/pcregenSource.zip" 2>/dev/null || echo 0)"
  mal='command not found|permission denied|not authori[sz]ed|not permitted|no such file'
  echo "errors $(grep -ciE "$mal" "$D/datos/logFile.txt" 2>/dev/null)"
  if [ "$n" -gt 0 ]; then grep -iE "$mal" "$D/datos/logFile.txt" 2>/dev/null | sort -u | head -n 5 | cut -c1-200 | sed 's/^/tail /'; fi
  if [ "$n" -eq 0 ]; then tail -n 8 "$D/datos/logFile.txt" 2>/dev/null | cut -c1-200 | sed 's/^/tail /'; fi
  if [ ! -s "$D/pcregenSource.zip" ]; then tail -n 3 "$D/zip.log" 2>/dev/null | cut -c1-200 | sed 's/^/tail /'; fi
fi
"#;

/// La versión, según `ts_about`. Con límite: hay equipos donde no existe o no
/// contesta. Va a un archivo porque lo que deje colgado retendría una tubería.
const VERSION: &str = r#"t=$(mktemp) || exit 0; timeout -k 2 10 ts_about >"$t" 2>/dev/null </dev/null; tr -d '\r' <"$t" | grep -E '[0-9]+\.[0-9]+' | head -n 1 | cut -c1-120 | sed 's/^/version /'; rm -f "$t"
"#;

/// Deja la carpeta vacía y dice cuál es. Antes comprueba lo que haría perder el tiempo.
const PREPARE: &str = r#"
vivo && { echo "no ya-esta"; exit 0; }
for c in zip setsid; do command -v $c >/dev/null 2>&1 || { echo "no falta $c"; exit 0; }; done
libre=$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2{print $4}'); [ "${libre:-0}" -ge 204800 ] || { echo "no sitio $HOME $(( ${libre:-0} / 1024 ))"; exit 0; }
umask 077; rm -rf "$D" && mkdir -p "$D/datos" && echo "dir $D"
"#;

/// Lo que corre suelto. Como en la guía de Mitel: `source` del script con su
/// registro y `zip -j` de todo. Con poca prioridad, que la centralita va antes.
/// El entorno del usuario se carga en otro bash: si su perfil falla o sale, queda
/// en el registro en vez de parecer que no ha arrancado.
const JOB: &str = r#"D=$1; umask 077; echo $$ >"$D/pid"; renice -n 10 -p $$ >/dev/null 2>&1; PATH="$PATH:/opt/eri_sn/bin"
cd "$D/datos" || exit 1
bash -lc 'shopt -s expand_aliases; PATH="$PATH:/opt/eri_sn/bin"; cd "$1/datos" && source "./$2"' drakode-pcregen "$D" "$2" >logFile.txt 2>&1 </dev/null
cd "$D/datos" && zip -q -j "$D/pcregenSource.zip" * >"$D/zip.log" 2>&1
echo $? >"$D/fin.tmp"; mv "$D/fin.tmp" "$D/fin""#;

const STOP: &str = r#"
if vivo; then kill -TERM -- "-$p" 2>/dev/null; for i in 1 2 3 4 5; do vivo || break; sleep 1; done; vivo && kill -KILL -- "-$p" 2>/dev/null; sleep 1; fi
vivo && { echo "no"; exit 0; }
rm -rf "$D" && echo "ok"
"#;

const CLEAN: &str = r#"vivo || { rm -rf "$D" && echo "ok"; }"#;

fn sh(body: &str) -> String {
    format!("bash -c {}", quote(&format!("{HEAD}{body}")))
}

async fn run(l: &Live, body: &str, secs: u64) -> CmdResult<String> {
    let r = exec(l, &sh(body), Duration::from_secs(secs)).await?;
    if r.timed_out {
        return Err(E::code("timeout", "La centralita tarda demasiado en contestar"));
    }
    if r.code.is_none() && l.handle.is_closed() {
        return Err(E::code("not_connected", "Se cortó la conexión"));
    }
    Ok(r.output)
}

/// Lo que ha contestado el equipo, para enseñarlo en un error.
fn first_lines(out: &str) -> String {
    let t: String = out.lines().map(str::trim).filter(|l| !l.is_empty()).take(4).collect::<Vec<_>>().join("\n").chars().take(400).collect();
    if t.is_empty() {
        " No ha contestado nada.".into()
    } else {
        format!("\nHa contestado:\n{t}")
    }
}

fn parse(out: &str) -> CmdResult<RegenLook> {
    let mut k = RegenLook::default();
    for (key, v) in out.lines().filter_map(|l| l.split_once(' ')) {
        let n = || v.trim().parse().unwrap_or(0);
        match key {
            "state" => k.state = v.trim().into(),
            "secs" => k.secs = n(),
            "files" => k.files = n(),
            "empty" => k.empty = n(),
            "zip" => k.zip = n(),
            "errors" => k.errors = n(),
            "tail" => {
                if !k.tail.is_empty() {
                    k.tail.push('\n');
                }
                k.tail.push_str(v);
            }
            _ => {}
        }
    }
    if k.state.is_empty() {
        let said = first_lines(out);
        return Err(E::msg(format!("El equipo no contesta como una MX-ONE: hace falta una consola Linux con bash.{said}")));
    }
    Ok(k)
}

async fn look(l: &Live, version: bool) -> CmdResult<RegenLook> {
    let mut k = parse(&run(l, LOOK, 30).await?)?;
    // No saber la versión no impide recoger.
    if version {
        let out = run(l, VERSION, 20).await.unwrap_or_default();
        k.version = out.lines().find_map(|x| x.strip_prefix("version ")).unwrap_or_default().trim().into();
    }
    Ok(k)
}

async fn start(l: &Live, files: &[(String, Vec<u8>)]) -> CmdResult<()> {
    let main = files.iter().map(|f| f.0.as_str()).find(|f| is_main(f)).ok_or_else(|| E::msg("En este juego falta data_gen.batch"))?;
    let s = l.sftp()?;
    let out = run(l, PREPARE, 30).await?;
    let Some(dir) = out.lines().find_map(|x| x.strip_prefix("dir ")) else {
        let why = out.lines().find_map(|x| x.strip_prefix("no ")).unwrap_or_default();
        return Err(E::msg(match why {
            "ya-esta" => "Ya hay una recogida en marcha en esta centralita".to_string(),
            w if w.starts_with("sitio ") => {
                let (home, free) = w[6..].rsplit_once(' ').unwrap_or((&w[6..], "0"));
                format!("No se ha empezado: hacen falta 200 MB libres en «{home}» y quedan {free}")
            }
            w if w.starts_with("falta ") => format!("No se ha empezado: la centralita no tiene el programa «{}»", &w[6..]),
            _ => format!("No se pudo crear la carpeta .drakode-pcregen en la centralita.{}", first_lines(&out)),
        }));
    };
    for (name, bytes) in files {
        let p = format!("{dir}/datos/{name}");
        let up = async {
            use tokio::io::AsyncWriteExt;
            let mut f = s.create(p.clone()).await.map_err(|e| e.to_string())?;
            f.write_all(bytes).await.map_err(|e| e.to_string())?;
            f.shutdown().await.map_err(|e| e.to_string())
        };
        up.await.map_err(|e| E::msg(format!("No se pudo subir «{name}»: {e}")))?;
    }
    let go = format!(
        "setsid nohup bash -c {} drakode-pcregen \"$D\" {} >\"$D/arranque.log\" 2>&1 </dev/null &\nfor i in 1 2 3 4 5 6 7 8 9 10; do [ -s \"$D/pid\" ] && break; sleep 1; done; if [ -s \"$D/pid\" ]; then echo ok; else cat \"$D/arranque.log\"; fi",
        quote(JOB),
        quote(main)
    );
    let out = run(l, &go, 30).await?;
    if out.lines().any(|x| x == "ok") {
        Ok(())
    } else {
        Err(E::msg(format!("La centralita no ha arrancado la recogida.{}", first_lines(&out))))
    }
}

async fn fetch(l: &Live, base: &Path, client: &str, host: &str) -> CmdResult<RegenZip> {
    let k = look(l, false).await?;
    if k.state != "done" || k.zip == 0 {
        return Err(E::msg("En la centralita no hay ningún zip terminado que bajar"));
    }
    let out = run(l, "echo \"dir $D\"", 20).await?;
    let dir = out.lines().find_map(|x| x.strip_prefix("dir ")).ok_or_else(|| E::msg("La centralita no dice dónde está el zip"))?;
    let (to, bytes) = crate::backup::fetch_one(l, &format!("{dir}/{ZIP}"), u64::from(k.zip), MAX_ZIP, base, client, host, "PC-Regen").await?;
    if bytes != u64::from(k.zip) {
        return Err(E::msg(format!("El zip llegó incompleto: {bytes} bytes de {}. Sigue en la centralita.", k.zip)));
    }
    // Ya está aquí entero: en la centralita no queda nada.
    let cleaned = matches!(run(l, CLEAN, 30).await, Ok(o) if o.contains("ok"));
    Ok(RegenZip { path: to.join(ZIP).to_string_lossy().to_string(), dir: to.to_string_lossy().to_string(), bytes: k.zip, cleaned })
}

/// Cómo va la recogida de esta centralita. `version`: preguntar también cuál es.
#[tauri::command]
pub async fn pcregen_look(state: State<'_, Sftp>, id: String, version: bool) -> CmdResult<RegenLook> {
    let l = state.get(&id).await?;
    if l.windows {
        return Err(E::msg("PC-Regen es para centralitas MX-ONE"));
    }
    look(&l, version).await
}

#[tauri::command]
pub async fn pcregen_start(state: State<'_, Sftp>, id: String, set: String) -> CmdResult<()> {
    let l = state.get(&id).await?;
    let files = blocking(move || {
        let base = sets_dir();
        // Solo un juego de la lista: el nombre no puede llevar a otra carpeta.
        let s = list_sets(&base)?.into_iter().find(|s| s.name == set).ok_or_else(|| E::code("no_set", format!("Ya no está el juego de scripts «{set}»")))?;
        read_set(&base.join(&s.name), &s.files)
    })
    .await?;
    start(&l, &files).await
}

/// Para la recogida y borra lo recogido.
#[tauri::command]
pub async fn pcregen_stop(state: State<'_, Sftp>, id: String) -> CmdResult<()> {
    let l = state.get(&id).await?;
    if run(&l, STOP, 30).await?.lines().any(|x| x == "ok") {
        Ok(())
    } else {
        Err(E::msg("No se ha podido parar la recogida en la centralita"))
    }
}

/// Baja el zip a la carpeta de copias del cliente y limpia la centralita.
#[tauri::command]
pub async fn pcregen_fetch(state: State<'_, Sftp>, id: String, base_dir: String, client: String, host: String) -> CmdResult<RegenZip> {
    let l = state.get(&id).await?;
    fetch(&l, &crate::backup::base_or_default(&base_dir), &client, &host).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sets_come_from_a_folder_with_data_gen() {
        let t = tempfile::tempdir().unwrap();
        let (src, base) = (t.path().join("source"), t.path().join("juegos"));
        std::fs::create_dir(&src).unwrap();
        assert!(list_sets(&base).unwrap().is_empty());
        std::fs::write(src.join("racep2.batch"), "echo\r\n").unwrap();
        assert!(add_set(&base, "7.2", &src).is_err(), "falta data_gen.batch");
        assert!(find_source(t.path()).unwrap_err().message.contains("source"), "dice lo que hay");
        std::fs::write(src.join("data_gen.batch"), "uno\r\ndos\\r\r\n").unwrap();
        std::fs::write(src.join("REGENCMD.TXT"), "no se copia").unwrap();
        assert_eq!(find_source(t.path()).unwrap(), src, "vale la carpeta de encima");
        std::fs::write(src.join("a;b.batch"), "nombre raro").unwrap();
        assert_eq!(add_set(&base, "7.2", &src).unwrap().files, ["data_gen.batch", "racep2.batch"]);
        assert!(add_set(&base, "7.2", &src).is_err(), "no se pisa otro juego");
        assert!(add_set(&base, " .. ", &src).is_err());
        assert_eq!(list_sets(&base).unwrap().len(), 1);
        assert_eq!(std::fs::read(base.join("7.2").join("data_gen.batch")).unwrap(), b"uno\ndos\\r\n");
    }

    #[test]
    fn reads_what_the_exchange_says() {
        let k = parse("aviso del equipo\nstate done\nsecs 61\nfiles 12\nempty 2\nzip 900\nerrors 1\n").unwrap();
        assert_eq!((k.state.as_str(), k.secs, k.files, k.empty, k.zip, k.errors), ("done", 61, 12, 2, 900, 1));
        assert_eq!(parse("state done\ntail a\ntail b c\n").unwrap().tail, "a\nb c");
        assert!(parse("% Invalid input\n").unwrap_err().message.contains("% Invalid input"));
    }

    /// Contra el servidor de `.github/scripts/sshd-prueba.sh`, con scripts de mentira.
    #[tokio::test]
    #[ignore]
    async fn pcregen_real() {
        use crate::secrets::Secret;
        use crate::sftp::{open, Conn};
        let v = |k: &str| std::env::var(format!("DRAKODE_TEST_{k}")).unwrap();
        let c = Conn { host: v("HOST"), port: v("PORT").parse().unwrap(), user: v("USER"), auth: "password".into(), ..Default::default() };
        let pw = || Some(Secret::new(v("PASS")));
        let fp = open(&c, pw(), None, true).await.err().map(|e| e.message);
        let enter = || async { open(&c, pw(), fp.clone(), true).await.unwrap() };
        let set =
            |main: &str| vec![("data_gen.batch".to_string(), main.as_bytes().to_vec()), ("racep2.batch".to_string(), b"echo dos | tee -a RACEP\n".to_vec())];
        async fn end(l: &Live) -> RegenLook {
            for _ in 0..60 {
                let k = look(l, false).await.unwrap();
                if k.state != "running" {
                    return k;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            panic!("no acaba");
        }
        let t = tempfile::tempdir().unwrap();
        let l = enter().await;
        let _ = run(&l, STOP, 30).await.unwrap();
        assert_eq!(look(&l, true).await.unwrap().state, "none");
        assert!(fetch(&l, t.path(), "CLIENTE EJEMPLO", "MX-ONE").await.is_err());

        // Se corta la sesión a mitad: sigue sola y se baja desde la siguiente.
        start(&l, &set("echo uno | tee -a board_list\nsource racep2.batch\n: > vacio\nno_existe_esta_orden\nsleep 4\nexit 3\n")).await.unwrap();
        let k = look(&l, false).await.unwrap();
        assert_eq!(k.state, "running");
        assert!(start(&l, &set("echo")).await.unwrap_err().message.contains("en marcha"));
        l.handle.disconnect(russh::Disconnect::ByApplication, "", "es").await.unwrap();
        drop(l);
        let l = enter().await;
        let k = end(&l).await;
        assert_eq!((k.state.as_str(), k.files, k.empty, k.errors), ("done", 3, 1, 1), "{k:?}");
        let z = fetch(&l, t.path(), "CLIENTE EJEMPLO", "MX-ONE").await.unwrap();
        assert!(z.cleaned && z.dir.ends_with("PC-Regen"), "{z:?}");
        let list = std::process::Command::new("unzip").args(["-Z1", &z.path]).output().unwrap();
        let mut names: Vec<_> = String::from_utf8_lossy(&list.stdout).lines().map(String::from).collect();
        names.sort();
        assert_eq!(names, ["RACEP", "board_list", "data_gen.batch", "logFile.txt", "racep2.batch", "vacio"]);
        assert_eq!(look(&l, false).await.unwrap().state, "none", "no queda nada en la centralita");

        // Sin datos: se dice, con lo último del registro.
        start(&l, &set("mdsh_no_esta\n")).await.unwrap();
        let k = end(&l).await;
        assert_eq!((k.files, k.errors), (0, 1));
        assert!(k.tail.contains("not found") && k.zip > 0, "{k:?}");

        // Un perfil que se sale no parece un arranque fallido: queda en el registro.
        run(&l, "echo 'echo perfil-raro; exit 5' >~/.bash_profile", 10).await.unwrap();
        let began = start(&l, &set("echo x > a\n")).await;
        let k = end(&l).await;
        run(&l, "rm -f ~/.bash_profile", 10).await.unwrap();
        began.unwrap();
        assert!(k.files == 0 && k.tail.contains("perfil-raro"), "{k:?}");

        // Parar corta también lo que cuelga del script, y no deja rastro.
        start(&l, &set("echo x > a\nsleep 987\n")).await.unwrap();
        assert!(run(&l, STOP, 30).await.unwrap().contains("ok"));
        assert_eq!(look(&l, false).await.unwrap().state, "none");
        assert!(!run(&l, "pgrep -f '^sleep 987' && echo sigue", 10).await.unwrap().contains("sigue"));
    }
}
