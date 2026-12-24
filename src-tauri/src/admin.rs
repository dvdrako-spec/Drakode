//! 2.5: lo que se hace en un servidor con permisos de administrador (`sudo`):
//! abrir y guardar archivos que no son tuyos, ver qué llena el disco y
//! reiniciar. Y quién más está dentro.
//!
//! La contraseña va por la entrada estándar de `sudo -S`, nunca en la línea
//! del comando (la vería cualquiera con `ps`), y solo vive en memoria.

use crate::error::{lock, CmdResult, E};
use crate::secrets::Secret;
use crate::sftp::{ExecOut, Live, Sftp};
use russh::{client, ChannelMsg};
use russh_sftp::client::SftpSession;
use serde::Serialize;
use std::time::Duration;
use tauri::State;

/// Ids de «la misma conexión, como administrador» (no se guardan).
pub const PREFIX: &str = "admin-";

/// Con qué se pide: `None` si `sudo` no pide contraseña a este usuario.
pub type Sudo = Option<Secret>;

/// Texto entre comillas simples para `sh`.
pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn sudo_line(pass: &Sudo, command: &str) -> String {
    // -k: no vale lo que recuerde de otra vez; así se nota si está mal.
    let how = if pass.is_some() { "-S -k -p ''" } else { "-n" };
    format!("LC_ALL=C sudo {how} sh -c {}", quote(command))
}

async fn feed(ch: &russh::Channel<client::Msg>, pass: &Sudo) -> CmdResult<()> {
    let Some(p) = pass else { return Ok(()) };
    let mut b = zeroize::Zeroizing::new(p.as_bytes().to_vec());
    b.push(b'\n');
    ch.data(&b[..]).await.map_err(|e| E::msg(format!("Se cortó al pedir permiso: {e}")))
}

/// Ejecuta un comando como administrador y recoge la salida.
pub async fn exec(handle: &client::Handle<crate::sftp::Client>, pass: &Sudo, command: &str, limit: Duration) -> CmdResult<ExecOut> {
    let mut ch = handle.channel_open_session().await.map_err(|e| E::msg(format!("No se pudo abrir un canal: {e}")))?;
    ch.exec(true, sudo_line(pass, command).as_bytes()).await.map_err(|e| E::msg(format!("El servidor no aceptó el comando: {e}")))?;
    feed(&ch, pass).await?;
    // Sin más entrada: si la contraseña está mal, sudo no se queda esperando otra.
    let _ = ch.eof().await;
    let mut out = crate::sftp::collect(&mut ch, limit).await?;
    // Algunos sudo saltan de línea tras leer la contraseña: no es del comando.
    if pass.is_some() && out.output.starts_with('\n') {
        out.output.remove(0);
    }
    Ok(out)
}

/// Por qué no ha querido `sudo`, en cristiano.
fn refused(out: &str) -> E {
    let low = out.to_lowercase();
    let any = |l: &[&str]| l.iter().any(|x| low.contains(x));
    if any(&["not in the sudoers", "not allowed to", "may not run sudo", "afraid i can't do that"]) {
        E::code("sudo_no", "Este usuario no tiene permiso de administrador (sudo) en el equipo")
    } else if any(&["not found", "no such file"]) {
        E::code("sudo_no", "Este equipo no tiene sudo")
    } else if any(&["must have a tty", "you must have a terminal"]) {
        E::code("sudo_no", "Este equipo solo deja usar sudo desde la terminal (requiretty)")
    } else if any(&["account validation failure", "password expired", "expired"]) {
        E::code("sudo_no", "La contraseña de administrador ha caducado: cámbiala en la terminal")
    } else {
        E::code("sudo_secret", "La contraseña de administrador no es correcta")
    }
}

/// ¿Con qué contraseña deja `sudo`? Prueba primero sin ninguna y después con
/// `known`. Una sola vez con cada una, para no bloquear la cuenta.
pub async fn unlock(handle: &client::Handle<crate::sftp::Client>, known: Option<Secret>) -> CmdResult<Sudo> {
    let limit = Duration::from_secs(20);
    let free = exec(handle, &None, "exit 0", limit).await?;
    if free.code == Some(0) {
        return Ok(None);
    }
    let why = refused(&free.output);
    if why.code == "sudo_no" {
        return Err(why);
    }
    let Some(pass) = known else {
        return Err(E::code("sudo_secret", "Escribe la contraseña de administrador (sudo)"));
    };
    let pass = Some(pass);
    let r = exec(handle, &pass, "exit 0", limit).await?;
    if r.code == Some(0) {
        return Ok(pass);
    }
    Err(if r.timed_out { E::code("timeout", "sudo no contesta en este equipo") } else { refused(&r.output) })
}

const SERVERS: &str = "/usr/lib/openssh/sftp-server /usr/lib/ssh/sftp-server /usr/libexec/openssh/sftp-server /usr/libexec/sftp-server \
/usr/lib/sftp-server /usr/lib64/ssh/sftp-server /usr/lib64/misc/sftp-server /usr/local/libexec/sftp-server";
const READY: &str = "DRAKODE-SFTP";

/// SFTP como administrador: el mismo programa del servidor, arrancado con sudo.
pub async fn sftp(handle: &client::Handle<crate::sftp::Client>, pass: &Sudo) -> CmdResult<SftpSession> {
    let script = format!("for f in {SERVERS}; do [ -x \"$f\" ] && {{ echo {READY}; exec \"$f\"; }}; done; exit 44");
    let mut ch = handle.channel_open_session().await.map_err(|e| E::msg(format!("No se pudo abrir un canal: {e}")))?;
    ch.exec(true, sudo_line(pass, &script).as_bytes()).await.map_err(|e| E::msg(format!("El servidor no aceptó el comando: {e}")))?;
    feed(&ch, pass).await?;
    let mut err = Vec::new();
    let mut code = None;
    let ready = async {
        let mut out = Vec::new();
        while let Some(m) = ch.wait().await {
            match m {
                ChannelMsg::Data { data } => {
                    out.extend_from_slice(&data);
                    if String::from_utf8_lossy(&out).lines().any(|l| l == READY) && out.ends_with(b"\n") {
                        return true;
                    }
                }
                ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                ChannelMsg::Close => return false,
                _ => {}
            }
        }
        false
    };
    if !tokio::time::timeout(Duration::from_secs(20), ready).await.unwrap_or(false) {
        let _ = ch.close().await;
        return Err(if code == Some(44) {
            E::code("sudo_no", "No se encuentra el servidor de archivos (sftp-server) en este equipo")
        } else {
            refused(&String::from_utf8_lossy(&err))
        });
    }
    let s = tokio::time::timeout(Duration::from_secs(10), SftpSession::new(ch.into_stream()))
        .await
        .map_err(|_| E::code("timeout", "El servidor de archivos no contesta"))?
        .map_err(|e| E::msg(format!("No se pudo abrir SFTP como administrador: {e}")))?;
    s.set_timeout(60);
    Ok(s)
}

/// La misma conexión, para abrir y guardar archivos como administrador.
#[tauri::command]
pub async fn conn_admin(state: State<'_, Sftp>, id: String) -> CmdResult<crate::sftp::Conn> {
    let id = if id.starts_with(PREFIX) { id } else { format!("{PREFIX}{id}") };
    let c = crate::sftp::find_conn_pub(&state, &id).ok_or_else(|| E::msg("Conexión no encontrada"))?;
    lock(&state.admins).insert(id);
    Ok(c)
}

/// La contraseña de `sudo` de un equipo, solo en memoria. None: olvidarla.
#[tauri::command]
pub async fn sudo_secret(state: State<'_, Sftp>, id: String, secret: Option<Secret>) -> CmdResult<()> {
    let id = id.trim_start_matches(PREFIX).to_string();
    let mut g = lock(&state.sudo);
    match secret {
        Some(s) => g.insert(id, s),
        None => g.remove(&id),
    };
    Ok(())
}

/// Ejecuta como administrador en una conexión abierta (si ya entró como root,
/// tal cual). La contraseña: la de sudo que se haya escrito o la de la conexión.
async fn as_root(state: &Sftp, l: &Live, command: &str, limit: Duration) -> CmdResult<ExecOut> {
    if l.conn.elevated || l.conn.user == "root" {
        return crate::sftp::exec(l, command, limit).await;
    }
    let pass = unlock(&l.handle, crate::sftp::sudo_pass(state, &l.conn).await).await?;
    exec(&l.handle, &pass, command, limit).await
}

// ---------- reiniciar ----------

/// Pide el reinicio. La sesión se cortará sola en unos segundos.
#[tauri::command]
pub async fn ssh_reboot(state: State<'_, Sftp>, id: String) -> CmdResult<()> {
    let l = state.get(&id).await?;
    // En segundo plano y con un respiro: así da tiempo a contestar que sí.
    let cmd = "command -v systemctl >/dev/null || command -v reboot >/dev/null || command -v shutdown >/dev/null || exit 45; \
(sleep 2; systemctl reboot || reboot || shutdown -r now) >/dev/null 2>&1 </dev/null & exit 0";
    let r = as_root(&state, &l, cmd, Duration::from_secs(20)).await?;
    match r.code {
        Some(0) => Ok(()),
        Some(45) => Err(E::msg("Este equipo no tiene ninguna orden para reiniciar")),
        _ if r.timed_out => Err(E::msg("El equipo no ha contestado a la orden de reiniciar")),
        _ => Err(E::msg(format!("El equipo no ha querido reiniciar: {}", r.output.trim()))),
    }
}

/// Suelta la sesión de un equipo que se ha apagado, sin olvidar la contraseña:
/// las pestañas se dan por cortadas y vuelven solas.
#[tauri::command]
pub async fn ssh_drop(state: State<'_, Sftp>, id: String) -> CmdResult<()> {
    let old = state.live.lock().await.remove(&id);
    if let Some(l) = old {
        let bye = l.handle.disconnect(russh::Disconnect::ByApplication, "", "es");
        let _ = tokio::time::timeout(Duration::from_secs(2), bye).await;
    }
    Ok(())
}

// ---------- quién más está dentro ----------

#[derive(Serialize, Debug, PartialEq, Clone, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Inside {
    pub user: String,
    /// Terminal (pts/0, tty1).
    pub tty: String,
    /// Desde dónde (IP o nombre; vacío en la consola del propio equipo).
    pub from: String,
    pub since: String,
    /// Tiempo sin escribir: "" ahora mismo, «00:05», o «más de un día».
    pub idle: String,
}

const WHO: &str = "LC_ALL=C who -u 2>/dev/null; echo '==='; LC_ALL=C ps -o tty= --ppid $PPID 2>/dev/null; echo '==='; echo \"$SSH_CLIENT\"";

/// Lee `who -u` y quita las sesiones propias (las que cuelgan de la misma
/// conexión SSH; si el equipo no lo dice, una con el mismo usuario e IP).
fn parse_who(out: &str, me: &str) -> Vec<Inside> {
    let mut parts = out.split("===");
    let who = parts.next().unwrap_or_default();
    let mine: Vec<&str> = parts.next().unwrap_or_default().split_whitespace().filter(|t| *t != "?").collect();
    let ip = parts.next().unwrap_or_default().split_whitespace().next().unwrap_or_default();
    let mut v = Vec::new();
    for line in who.lines() {
        let (line, from) = match line.trim_end().strip_suffix(')').and_then(|l| l.rsplit_once('(')) {
            Some((l, f)) => (l, f.trim().to_string()),
            None => (line, String::new()),
        };
        let w: Vec<&str> = line.split_whitespace().collect();
        // usuario, terminal, fecha (2 o 3 partes), inactividad y proceso.
        let Some(pid) = w.iter().rposition(|x| x.chars().all(|c| c.is_ascii_digit())) else { continue };
        if pid < 4 {
            continue;
        }
        let idle = match w[pid - 1] {
            "." => String::new(),
            "old" => "más de un día".into(),
            "?" => "?".into(),
            t => t.to_string(),
        };
        v.push(Inside { user: w[0].into(), tty: w[1].into(), from, since: w[2..pid - 1].join(" "), idle });
    }
    if mine.is_empty() {
        if let Some(i) = v.iter().rposition(|x| x.user == me && x.from == ip) {
            v.remove(i);
        }
    } else {
        v.retain(|x| !mine.contains(&x.tty.as_str()));
    }
    v
}

/// Solo en servidores con SFTP y consola normal: a un switch no se le lanza nada.
#[tauri::command]
pub async fn ssh_who(state: State<'_, Sftp>, id: String) -> CmdResult<Vec<Inside>> {
    let l = state.get(&id).await?;
    if l.windows || l.sftp_session.is_none() {
        return Ok(Vec::new());
    }
    let r = crate::sftp::exec(&l, WHO, Duration::from_secs(8)).await?;
    Ok(if r.timed_out { Vec::new() } else { parse_who(&r.output, &l.conn.user) })
}

// ---------- qué llena el disco ----------

#[derive(Serialize, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Volume {
    pub mount: String,
    #[ts(type = "number")]
    pub total: u64,
    #[ts(type = "number")]
    pub used: u64,
    #[ts(type = "number")]
    pub free: u64,
}

#[derive(Serialize, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Heavy {
    pub path: String,
    pub dir: bool,
    #[ts(type = "number")]
    pub size: u64,
}

#[derive(Serialize, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiskUse {
    #[ts(type = "number")]
    pub total: u64,
    /// De mayor a menor.
    pub items: Vec<Heavy>,
    /// Hay carpetas que este usuario no puede leer: lo contado se queda corto.
    pub partial: bool,
}

fn parse_df(out: &str) -> Vec<Volume> {
    let mut v: Vec<Volume> = out
        .lines()
        .skip(1)
        .filter_map(|l| {
            let w: Vec<&str> = l.split_whitespace().collect();
            let n = |i: usize| w.get(i)?.parse::<u64>().ok().map(|k| k * 1024);
            // Lo que no es un disco de verdad no se llena.
            if ["tmpfs", "devtmpfs", "udev", "overlay", "none", "shm", "efivarfs"].contains(w.first()?) && w.get(5) != Some(&"/") {
                return None;
            }
            Some(Volume { total: n(1).filter(|t| *t > 0)?, used: n(2)?, free: n(3)?, mount: w.get(5..)?.join(" ") })
        })
        .filter(|v| !v.mount.starts_with("/snap/") && !v.mount.is_empty())
        .collect();
    v.sort_by(|a, b| (b.used * 100 / b.total.max(1)).cmp(&(a.used * 100 / a.total.max(1))).then(a.mount.cmp(&b.mount)));
    v
}

#[tauri::command]
pub async fn disk_volumes(state: State<'_, Sftp>, id: String) -> CmdResult<Vec<Volume>> {
    let l = state.get(&id).await?;
    let r = crate::sftp::exec(&l, "LC_ALL=C df -P -k", Duration::from_secs(20)).await?;
    let v = parse_df(&r.output);
    if v.is_empty() {
        return Err(E::msg("Este equipo no dice cuánto disco tiene (no contesta a «df»)"));
    }
    Ok(v)
}

fn parse_du(out: &str, root: &str) -> DiskUse {
    let (list, rest) = out.split_once("\n===\n").unwrap_or((out, ""));
    let (files, state) = rest.split_once("\n===\n").or_else(|| rest.strip_prefix("===\n").map(|s| ("", s))).unwrap_or((rest, ""));
    let mut total = 0;
    let mut items = Vec::new();
    let clean = root.trim_end_matches('/');
    for l in list.lines() {
        let Some((k, p)) = l.split_once('\t') else { continue };
        let Ok(k) = k.trim().parse::<u64>() else { continue };
        if p.trim_end_matches('/') == clean {
            total = k * 1024;
        } else {
            items.push(Heavy { path: p.into(), dir: true, size: k * 1024 });
        }
    }
    for l in files.lines() {
        let Some((k, p)) = l.trim_start().split_once(' ') else { continue };
        let Ok(k) = k.parse::<u64>() else { continue };
        items.push(Heavy { path: p.trim_start().into(), dir: false, size: k * 1024 });
    }
    items.sort_by(|a, b| b.size.cmp(&a.size).then(a.path.cmp(&b.path)));
    items.truncate(60);
    DiskUse { total, items, partial: state.trim() == "1" }
}

/// Lo que ocupa cada cosa de una carpeta (un solo nivel, sin salir de su disco).
#[tauri::command]
pub async fn disk_usage(state: State<'_, Sftp>, id: String, path: String) -> CmdResult<DiskUse> {
    let l = state.get(&id).await?;
    let q = quote(&path);
    // Con poca prioridad, para no molestar al equipo mientras cuenta.
    let cmd = format!(
        "cd {q} || exit 46; e=$(mktemp 2>/dev/null || echo /dev/null); LC_ALL=C nice -n 19 du -xk --max-depth=1 {q} 2>\"$e\"; echo; echo '==='; \
LC_ALL=C find {q} -xdev -maxdepth 1 -type f -size +100k -exec du -k {{}} + 2>/dev/null | sed 's/\\t/ /'; echo; echo '==='; \
if [ -s \"$e\" ]; then echo 1; else echo 0; fi; [ \"$e\" = /dev/null ] || rm -f \"$e\""
    );
    let r = crate::sftp::exec(&l, &cmd, Duration::from_secs(180)).await?;
    if r.timed_out {
        return Err(E::code("timeout", format!("«{path}» es muy grande: no ha terminado de contar en 3 minutos. Entra en una de sus carpetas.")));
    }
    if r.code == Some(46) {
        return Err(E::code("denied", format!("No tienes permiso para entrar en «{path}»")));
    }
    Ok(parse_du(&r.output, &path))
}

/// Los archivos más grandes por debajo de una carpeta.
#[tauri::command]
pub async fn disk_biggest(state: State<'_, Sftp>, id: String, path: String) -> CmdResult<Vec<Heavy>> {
    let l = state.get(&id).await?;
    let cmd =
        format!("LC_ALL=C nice -n 19 find {} -xdev -type f -size +20480k -exec du -k {{}} + 2>/dev/null | sort -rn | head -40 | sed 's/\\t/ /'", quote(&path));
    let r = crate::sftp::exec(&l, &cmd, Duration::from_secs(180)).await?;
    if r.timed_out {
        return Err(E::code("timeout", "No ha terminado de buscar en 3 minutos"));
    }
    Ok(parse_du(&format!("\n===\n{}\n===\n0", r.output), "").items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn who_without_my_sessions() {
        let who = "admin    pts/0        Dec 24 10:00   .         4120 (10.0.0.5)\n\
                   tecnico2 pts/1        2026-12-24 09:10 00:12        3001 (10.0.0.9)\n\
                   root     tty1         Dec 23 08:00  old          900\n";
        let v = parse_who(&format!("{who}===\npts/0\n?\n===\n10.0.0.5 50000 22\n"), "admin");
        assert_eq!(v.len(), 2);
        assert_eq!((v[0].user.as_str(), v[0].from.as_str(), v[0].since.as_str(), v[0].idle.as_str()), ("tecnico2", "10.0.0.9", "2026-12-24 09:10", "00:12"));
        assert_eq!((v[1].tty.as_str(), v[1].from.as_str(), v[1].idle.as_str()), ("tty1", "", "más de un día"));
        // Sin `ps`: se quita una sola con mi usuario y mi IP.
        let two = "admin pts/0 Dec 24 10:00 . 1 (10.0.0.5)\nadmin pts/2 Dec 24 10:01 . 2 (10.0.0.5)\n===\n===\n10.0.0.5 1 22";
        assert_eq!(parse_who(two, "admin").len(), 1);
        assert!(parse_who("% Invalid command\n===\n===\n", "admin").is_empty());
    }

    #[test]
    fn disk() {
        let df = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 900 100 90% /\ntmpfs 100 0 100 0% /run\n/dev/sdb1 1000 950 50 95% /var/mis datos\n";
        let v = parse_df(df);
        assert_eq!(v.iter().map(|x| x.mount.as_str()).collect::<Vec<_>>(), ["/var/mis datos", "/"]);
        assert_eq!(v[1].used, 900 * 1024);
        let du = "40\t/var/log\n200\t/var/lib\n300\t/var\n\n===\n120 /var/volcado grande.sql\n\n===\n1\n";
        let d = parse_du(du, "/var/");
        assert_eq!(d.total, 300 * 1024);
        assert!(d.partial);
        assert_eq!(
            d.items.iter().map(|i| (i.path.as_str(), i.dir)).collect::<Vec<_>>(),
            [("/var/lib", true), ("/var/volcado grande.sql", false), ("/var/log", true)]
        );
    }

    /// Contra el servidor de `.github/scripts/sshd-prueba.sh`.
    #[tokio::test]
    #[ignore]
    async fn admin_real() {
        use crate::sftp::{exec as run, open, Conn};
        let v = |k: &str| std::env::var(format!("DRAKODE_TEST_{k}")).unwrap();
        let pw = || Some(Secret::new(v("PASS")));
        let conn = |user: &str| Conn { host: v("HOST"), port: v("PORT").parse().unwrap(), user: user.into(), auth: "password".into(), ..Default::default() };
        let enter = |c: Conn| async move {
            let fp = open(&c, pw(), None, false).await.err().map(|e| e.message);
            open(&c, pw(), fp, false).await.unwrap()
        };
        let secret = "/root/drakode-prueba/secreto.conf";
        for (user, asks) in [("drakode", true), ("drakode-libre", false)] {
            let mut l = enter(conn(user)).await;
            assert!(crate::sftp::read_all(&l, secret).await.is_err(), "sin permiso no se lee");
            if asks {
                assert_eq!(unlock(&l.handle, None).await.unwrap_err().code, "sudo_secret");
                assert_eq!(unlock(&l.handle, Some(Secret::new("no-es".into()))).await.unwrap_err().code, "sudo_secret");
            }
            let pass = unlock(&l.handle, pw()).await.unwrap();
            assert_eq!(pass.is_some(), asks);
            l.sftp_session = Some(sftp(&l.handle, &pass).await.unwrap());
            l.sudo = pass;
            l.conn.elevated = true;
            let old = crate::sftp::read_all(&l, secret).await.unwrap();
            let text = format!("solo root, guardado por {user}\n");
            crate::safesave::save(l.sftp().unwrap(), "x", secret, text.as_bytes()).await.unwrap();
            assert_ne!(old, text.as_bytes());
            assert_eq!(crate::sftp::read_all(&l, secret).await.unwrap(), text.as_bytes());
            let r = run(&l, "stat -c '%a %U' /root/drakode-prueba/secreto.conf; id -u; echo \"it's\"", Duration::from_secs(10)).await.unwrap();
            assert_eq!(r.output, "600 root\n0\nit's\n");
        }
        let l = enter(conn("drakode-no")).await;
        assert_eq!(unlock(&l.handle, pw()).await.unwrap_err().code, "sudo_no");
        let r = run(&l, WHO, Duration::from_secs(8)).await.unwrap();
        assert_eq!(r.output.matches("===").count(), 2, "{}", r.output);
        assert!(!parse_df(&run(&l, "LC_ALL=C df -P -k", Duration::from_secs(8)).await.unwrap().output).is_empty());
    }

    #[test]
    fn quoting() {
        assert_eq!(quote("/a b/c'd"), "'/a b/c'\\''d'");
        assert_eq!(refused("user is not in the sudoers file.").code, "sudo_no");
        // sudo-rs, el de las Ubuntu nuevas.
        assert_eq!(refused("sudo: I'm sorry ana. I'm afraid I can't do that").code, "sudo_no");
        assert_eq!(refused("Sorry, try again.").code, "sudo_secret");
    }
}
