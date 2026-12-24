//! 2.5: consultas a SQL Server de solo lectura (la base de MiCC y compañía),
//! directas o por el SSH del cliente.
//!
//! Que no se pueda cambiar nada se asegura tres veces: solo se manda lo que
//! empieza por SELECT o WITH y no lleva ninguna orden que escriba; va dentro
//! de una transacción que siempre se deshace; y no espera ni pone bloqueos,
//! para no parar la centralita que está usando esas tablas.

use crate::error::{lock, CmdResult, E};
use crate::secrets::Secret;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, State};
use tiberius::{AuthMethod, ColumnData, EncryptionLevel, FromSql, QueryItem};
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

type Client = tiberius::Client<Compat<tokio::net::TcpStream>>;

pub const PORT: u16 = 1433;
/// Filas que se traen de una vez (y una más, para saber si hay más).
const MAX_ROWS: usize = 1000;
const MAX_CELL: usize = 4000;
const LIMIT: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct Sqls {
    next: AtomicU32,
    map: Mutex<HashMap<u32, Arc<tokio::sync::Mutex<Option<Client>>>>>,
    secrets: Mutex<HashMap<String, Secret>>,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SqlOpened {
    pub id: u32,
    /// «SQL Server 2019»
    pub version: String,
    pub database: String,
    pub databases: Vec<String>,
}

#[derive(Serialize, Debug, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SqlColumn {
    pub name: String,
    /// Número: se alinea a la derecha.
    pub num: bool,
}

#[derive(Serialize, Debug, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SqlRows {
    pub columns: Vec<SqlColumn>,
    pub rows: Vec<Vec<Option<String>>>,
    /// Había más de las que se traen.
    pub more: bool,
    pub ms: u32,
}

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SqlTable {
    pub schema: String,
    pub name: String,
    pub view: bool,
    #[ts(type = "number")]
    pub rows: i64,
}

// ---------- solo lectura ----------

/// Las palabras sueltas de una consulta, en mayúsculas: sin textos, sin
/// comentarios y sin nombres entre corchetes o comillas. `;` cuenta como palabra.
fn words(sql: &str) -> CmdResult<Vec<String>> {
    let c: Vec<char> = sql.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let open = |what: &str| E::msg(format!("La consulta tiene {what} sin cerrar"));
    while i < c.len() {
        let next = c.get(i + 1).copied();
        match c[i] {
            '-' if next == Some('-') => {
                while i < c.len() && c[i] != '\n' {
                    i += 1;
                }
            }
            '/' if next == Some('*') => {
                // En SQL Server los comentarios se anidan.
                let mut deep = 0;
                loop {
                    match (c.get(i), c.get(i + 1)) {
                        (Some('/'), Some('*')) => {
                            deep += 1;
                            i += 2;
                        }
                        (Some('*'), Some('/')) => {
                            deep -= 1;
                            i += 2;
                            if deep == 0 {
                                break;
                            }
                        }
                        (Some(_), _) => i += 1,
                        (None, _) => return Err(open("un comentario")),
                    }
                }
            }
            q @ ('\'' | '"' | '[') => {
                let end = if q == '[' { ']' } else { q };
                i += 1;
                loop {
                    match c.get(i) {
                        Some(x) if *x == end && c.get(i + 1) == Some(&end) => i += 2,
                        Some(x) if *x == end => break,
                        Some(_) => i += 1,
                        None => return Err(open(if q == '[' { "un corchete" } else { "unas comillas" })),
                    }
                }
                i += 1;
                out.push("·".into());
            }
            ';' => {
                out.push(";".into());
                i += 1;
            }
            x if x.is_alphabetic() || x == '_' || x == '@' || x == '#' => {
                let from = i;
                while i < c.len() && (c[i].is_alphanumeric() || matches!(c[i], '_' | '@' | '#' | '$')) {
                    i += 1;
                }
                out.push(c[from..i].iter().collect::<String>().to_uppercase());
            }
            _ => i += 1,
        }
    }
    Ok(out)
}

const WRITES: &[&str] = &[
    "INSERT",
    "UPDATE",
    "DELETE",
    "MERGE",
    "TRUNCATE",
    "DROP",
    "ALTER",
    "CREATE",
    "EXEC",
    "EXECUTE",
    "INTO",
    "GRANT",
    "REVOKE",
    "DENY",
    "BACKUP",
    "RESTORE",
    "OPENROWSET",
    "OPENQUERY",
    "OPENDATASOURCE",
    "SHUTDOWN",
    "KILL",
    "DBCC",
    "WAITFOR",
    "RECONFIGURE",
    "BULK",
    "WRITETEXT",
    "UPDATETEXT",
    "USE",
    "SET",
    "DECLARE",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVE",
    "GOTO",
    "WHILE",
    "IF",
    "PRINT",
    "RAISERROR",
    "THROW",
    "CHECKPOINT",
    "REVERT",
    "SETUSER",
    "DISABLE",
    "ENABLE",
    "SEND",
    "RECEIVE",
    "OPEN",
    "FETCH",
    "UPDLOCK",
    "XLOCK",
    "TABLOCK",
    "TABLOCKX",
    "HOLDLOCK",
    "PAGLOCK",
    "SERIALIZABLE",
    "REPEATABLEREAD",
];

/// ¿Es una consulta y nada más? Devuelve el texto sin el `;` del final.
pub fn read_only(sql: &str) -> CmdResult<String> {
    let text = sql.trim();
    let mut w = words(text)?;
    let ends = w.last().is_some_and(|x| x == ";");
    while w.last().is_some_and(|x| x == ";") {
        w.pop();
    }
    let no = |m: String| Err(E::code("sql_write", m));
    match w.first().map(String::as_str) {
        None => return Err(E::msg("Escribe una consulta")),
        Some("SELECT" | "WITH") => {}
        Some(x) => return no(format!("Aquí solo se puede consultar: empieza por SELECT (has escrito «{x}»)")),
    }
    if w.iter().any(|x| x == ";") {
        return no("Una consulta cada vez, sin «;» en medio".into());
    }
    // `OFFSET … FETCH NEXT` es de una consulta; FETCH suelto, de un cursor.
    let bad = w.iter().enumerate().find(|(i, x)| {
        let fetch = *x == "FETCH" && *i > 0 && matches!(w[i - 1].as_str(), "ROW" | "ROWS");
        !fetch && WRITES.contains(&x.as_str())
    });
    if let Some((_, x)) = bad {
        return no(format!("Aquí solo se puede consultar: «{x}» cambia algo. Si es el nombre de una columna, ponlo entre corchetes: [{x}]"));
    }
    if w.windows(3).any(|t| t[0] == "NEXT" && t[1] == "VALUE" && t[2] == "FOR") {
        return no("Aquí solo se puede consultar: «NEXT VALUE FOR» gasta un número de la secuencia".into());
    }
    Ok(if ends { text.trim_end_matches(|c: char| c == ';' || c.is_whitespace()).to_string() } else { text.to_string() })
}

fn name(n: &str) -> String {
    format!("[{}]", n.replace(']', "]]"))
}

// ---------- conexión ----------

fn explain(e: &tiberius::error::Error, host: &str) -> E {
    use tiberius::error::Error as X;
    match e {
        X::Server(t) => match t.code() {
            18456 => E::code("auth_failed", "SQL Server no acepta ese usuario o esa contraseña"),
            18452 => E::code("auth_failed", "Este SQL Server solo deja entrar con un usuario de Windows: escríbelo como DOMINIO\\usuario"),
            18487 | 18488 => E::code("expired", "La contraseña de este usuario de SQL ha caducado: hay que cambiarla en SQL Server"),
            4060 => E::msg("Este usuario no tiene permiso para esa base de datos"),
            1222 => E::code("busy", "Esa tabla está ocupada ahora mismo. Prueba otra vez en un momento"),
            229 | 230 => E::msg(format!("Este usuario no tiene permiso de lectura: {}", t.message())),
            _ => E::code("sql", if t.line() > 1 { format!("Línea {}: {}", t.line(), t.message()) } else { t.message().to_string() }),
        },
        X::Io { message, .. } => E::code("connect", format!("Se cortó la conexión con {host}: {message}")),
        X::Tls(m) => E::code("connect", format!("No se pudo cifrar la conexión con {host}: {m}")),
        e => E::code("sql", e.to_string()),
    }
}

fn auth(user: &str, pass: &Secret) -> CmdResult<AuthMethod> {
    #[cfg(windows)]
    if user.contains('\\') {
        return Ok(AuthMethod::windows(user, pass.as_str()));
    }
    #[cfg(not(windows))]
    if user.contains('\\') {
        return Err(E::msg("Entrar con un usuario de Windows solo funciona en Windows"));
    }
    Ok(AuthMethod::sql_server(user, pass.as_str()))
}

async fn dial(host: &str, addr: (&str, u16), user: &str, pass: &Secret) -> CmdResult<Client> {
    let mut c = tiberius::Config::new();
    c.host(host);
    c.port(addr.1);
    c.application_name("Drakode (solo lectura)");
    c.authentication(auth(user, pass)?);
    c.encryption(EncryptionLevel::Required);
    // SQL Server trae un certificado hecho por él mismo: no hay con qué compararlo.
    c.trust_cert();
    c.readonly(true);
    c.lossy_utf16_decoding(true);
    let go = async {
        let tcp = tokio::net::TcpStream::connect(addr).await.map_err(|e| E::code("connect", format!("No se llega a SQL Server en {host}: {e}")))?;
        let _ = tcp.set_nodelay(true);
        Client::connect(c, tcp.compat_write()).await.map_err(|e| explain(&e, host))
    };
    let mut client =
        tokio::time::timeout(Duration::from_secs(20), go).await.map_err(|_| E::code("timeout", format!("SQL Server de {host} no contesta en 20 s")))??;
    let setup = format!("SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 5000; SET TEXTSIZE 65536; SET ROWCOUNT {};", MAX_ROWS + 1);
    run(&mut client, &setup).await.map_err(|e| explain(&e, host))?;
    Ok(client)
}

/// Lo que se manda por dentro (sin resultado).
async fn run(c: &mut Client, sql: &str) -> tiberius::Result<()> {
    c.simple_query(sql).await?.into_results().await.map(drop)
}

fn cut(s: String) -> String {
    match s.char_indices().nth(MAX_CELL) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s,
    }
}

fn text(d: &ColumnData<'static>) -> Option<String> {
    fn date<'a, T: FromSql<'a> + ToString>(d: &'a ColumnData<'static>) -> Option<String> {
        T::from_sql(d).ok().flatten().map(|x| x.to_string())
    }
    match d {
        ColumnData::U8(v) => v.map(|x| x.to_string()),
        ColumnData::I16(v) => v.map(|x| x.to_string()),
        ColumnData::I32(v) => v.map(|x| x.to_string()),
        ColumnData::I64(v) => v.map(|x| x.to_string()),
        ColumnData::F32(v) => v.map(|x| x.to_string()),
        ColumnData::F64(v) => v.map(|x| x.to_string()),
        ColumnData::Bit(v) => v.map(|x| if x { "1" } else { "0" }.to_string()),
        ColumnData::String(v) => v.as_ref().map(|s| cut(s.to_string())),
        ColumnData::Guid(v) => v.map(|x| x.to_string().to_uppercase()),
        ColumnData::Binary(v) => v.as_ref().map(|b| format!("0x{}{}", hex::encode_upper(&b[..b.len().min(64)]), if b.len() > 64 { "…" } else { "" })),
        ColumnData::Numeric(v) => v.map(|x| x.to_string()),
        ColumnData::Xml(v) => v.as_ref().map(|x| cut(x.to_string())),
        ColumnData::DateTime(_) | ColumnData::SmallDateTime(_) | ColumnData::DateTime2(_) => date::<chrono::NaiveDateTime>(d),
        ColumnData::Time(_) => date::<chrono::NaiveTime>(d),
        ColumnData::Date(_) => date::<chrono::NaiveDate>(d),
        ColumnData::DateTimeOffset(_) => date::<chrono::DateTime<chrono::FixedOffset>>(d),
    }
}

fn is_num(t: tiberius::ColumnType) -> bool {
    use tiberius::ColumnType::*;
    matches!(t, Int1 | Int2 | Int4 | Int8 | Intn | Float4 | Float8 | Floatn | Decimaln | Numericn | Money | Money4)
}

async fn fetch(c: &mut Client, sql: &str) -> tiberius::Result<SqlRows> {
    use futures_util::TryStreamExt;
    let t = Instant::now();
    let mut out = SqlRows { columns: Vec::new(), rows: Vec::new(), more: false, ms: 0 };
    let mut st = c.simple_query(sql).await?;
    // Hasta el final: si no, lo que queda se mezclaría con la siguiente.
    while let Some(item) = st.try_next().await? {
        match item {
            QueryItem::Metadata(m) if out.columns.is_empty() => {
                out.columns = m.columns().iter().map(|c| SqlColumn { name: c.name().to_string(), num: is_num(c.column_type()) }).collect();
            }
            QueryItem::Metadata(_) => {}
            QueryItem::Row(r) if out.rows.len() < MAX_ROWS => out.rows.push(r.into_iter().map(|d| text(&d)).collect()),
            QueryItem::Row(_) => out.more = true,
        }
    }
    out.ms = t.elapsed().as_millis() as u32;
    Ok(out)
}

/// Una consulta en su transacción, que se deshace siempre.
async fn query(c: &mut Client, db: &str, sql: &str) -> tiberius::Result<SqlRows> {
    if !db.is_empty() {
        run(c, &format!("USE {}", name(db))).await?;
    }
    run(c, "BEGIN TRANSACTION").await?;
    let r = fetch(c, sql).await;
    let back = run(c, "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION").await;
    let r = r?;
    back?;
    Ok(r)
}

fn first_col(r: SqlRows) -> Vec<String> {
    r.rows.into_iter().filter_map(|mut x| x.first_mut().and_then(Option::take)).collect()
}

/// «Microsoft SQL Server 2019 (RTM-CU…)…» → «SQL Server 2019».
fn short_version(v: &str) -> String {
    v.split(" (").next().unwrap_or(v).lines().next().unwrap_or(v).trim_start_matches("Microsoft ").trim().to_string()
}

async fn welcome(c: &mut Client) -> tiberius::Result<(String, String, Vec<String>)> {
    let v = first_col(fetch(c, "SELECT @@VERSION").await?).pop().unwrap_or_default();
    let db = first_col(fetch(c, "SELECT DB_NAME()").await?).pop().unwrap_or_default();
    let all = first_col(
        fetch(c, "SELECT name FROM sys.databases WHERE HAS_DBACCESS(name) = 1 AND state = 0 ORDER BY CASE WHEN database_id <= 4 THEN 1 ELSE 0 END, name")
            .await?,
    );
    Ok((short_version(&v), db, all))
}

#[tauri::command]
pub async fn sql_open(app: AppHandle, sqls: State<'_, Sqls>, conn_id: String, password: Option<Secret>) -> CmdResult<SqlOpened> {
    let conn = crate::sftp::conn_by_id(&app, &conn_id).ok_or_else(|| E::msg("La conexión ya no existe"))?;
    let typed = password.filter(|p| !p.is_empty());
    let known = lock(&sqls.secrets).get(&conn_id).cloned();
    let secret = match typed.or(known) {
        Some(s) => s,
        None => crate::secrets::lookup_async(&conn).await.ok_or_else(|| E::code("need_secret", "Escribe la contraseña"))?,
    };
    let port = if conn.port == 0 { PORT } else { conn.port };
    let via = conn.via.trim();
    let (host, p) = if via.is_empty() {
        (conn.host.clone(), port)
    } else {
        ("127.0.0.1".to_string(), crate::tunnels::tunnel_local(app.clone(), via.to_string(), conn.host.clone(), port).await?)
    };
    let mut client = match dial(&conn.host, (&host, p), &conn.user, &secret).await {
        Ok(c) => c,
        Err(e) => {
            if e.code == "auth_failed" {
                lock(&sqls.secrets).remove(&conn_id);
            }
            return Err(e);
        }
    };
    lock(&sqls.secrets).insert(conn_id, secret);
    let (version, database, databases) = welcome(&mut client).await.map_err(|e| explain(&e, &conn.host))?;
    let id = sqls.next.fetch_add(1, Ordering::Relaxed) + 1;
    lock(&sqls.map).insert(id, Arc::new(tokio::sync::Mutex::new(Some(client))));
    Ok(SqlOpened { id, version, database, databases })
}

/// Usa la conexión de una pestaña. Si algo se corta o tarda demasiado, se
/// tira: a medias, la siguiente respuesta sería la de esta consulta.
async fn with(sqls: &Sqls, id: u32, db: &str, sql: &str) -> CmdResult<SqlRows> {
    let slot = lock(&sqls.map).get(&id).cloned().ok_or_else(|| E::code("not_connected", "La conexión con SQL Server está cerrada"))?;
    let mut g = slot.lock().await;
    let mut c = g.take().ok_or_else(|| E::code("not_connected", "La conexión con SQL Server se ha cerrado"))?;
    match tokio::time::timeout(LIMIT, query(&mut c, db, sql)).await {
        Err(_) => Err(E::code("timeout", "La consulta ha tardado más de 60 s y se ha parado. Pide menos filas (TOP 100) o un filtro más concreto")),
        Ok(Ok(r)) => {
            *g = Some(c);
            Ok(r)
        }
        Ok(Err(e)) => {
            if matches!(e, tiberius::error::Error::Server(_)) {
                *g = Some(c);
            }
            Err(explain(&e, "SQL Server"))
        }
    }
}

#[tauri::command]
pub async fn sql_query(sqls: State<'_, Sqls>, id: u32, db: String, sql: String) -> CmdResult<SqlRows> {
    let sql = read_only(&sql)?;
    with(&sqls, id, &db, &sql).await
}

const TABLES: &str = "SELECT TOP 1000 s.name, o.name, CASE WHEN o.type = 'V' THEN '1' ELSE '0' END, \
CAST(COALESCE((SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1)), 0) AS varchar(20)) \
FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 ORDER BY s.name, o.name";

#[tauri::command]
pub async fn sql_tables(sqls: State<'_, Sqls>, id: u32, db: String) -> CmdResult<Vec<SqlTable>> {
    let r = with(&sqls, id, &db, TABLES).await?;
    let s = |x: &Option<String>| x.clone().unwrap_or_default();
    Ok(r.rows.iter().map(|x| SqlTable { schema: s(&x[0]), name: s(&x[1]), view: s(&x[2]) == "1", rows: s(&x[3]).parse().unwrap_or(0) }).collect())
}

#[tauri::command]
pub async fn sql_close(sqls: State<'_, Sqls>, id: u32) -> CmdResult<()> {
    lock(&sqls.map).remove(&id);
    Ok(())
}

pub fn forget(app: &AppHandle, conn_id: &str) {
    use tauri::Manager;
    lock(&app.state::<Sqls>().secrets).remove(conn_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_reads() {
        for ok in [
            "SELECT TOP 10 * FROM dbo.Llamadas",
            " with x as (select 1 a) select * from x ; ",
            "select 'drop table x', [update], \"delete\" from t -- insert\n/* exec /* anidado */ x */ where a = 'it''s; ok'",
            "select * from t order by a offset 10 rows fetch next 5 rows only",
            "SELECT LastUpdate, IntoDate, SettingId FROM t WITH (NOLOCK)",
        ] {
            assert!(read_only(ok).is_ok(), "{ok}: {}", read_only(ok).unwrap_err().message);
        }
        assert_eq!(read_only("select 1 ; ").unwrap(), "select 1");
        for bad in [
            "",
            "-- nada",
            "delete from t",
            "select 1; drop table t",
            "select 1 drop table t",
            "select * into copia from t",
            "with x as (select 1 a) delete from x",
            "exec sp_who",
            "sp_who",
            "select 1 /* hola */ exec xp_cmdshell 'dir'",
            "select * from openrowset('x', 'y', 'z')",
            "select next value for dbo.Seq",
            "select * from t with (tablockx)",
            "select 'sin cerrar",
            "select 1 /* sin cerrar /* */",
            "set rowcount 0 select 1",
            "select 1 commit select 2",
            "select 1 waitfor delay '1:00'",
        ] {
            assert!(read_only(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn names() {
        assert_eq!(name("a]b"), "[a]]b]");
        assert_eq!(short_version("Microsoft SQL Server 2019 (RTM-CU22) - 15.0\n\tJul"), "SQL Server 2019");
    }

    /// Con un SQL Server de verdad: DRAKODE_TEST_SQL_PASS (usuario sa, 127.0.0.1:1433).
    #[tokio::test]
    #[ignore]
    async fn sql_real() {
        let pass = Secret::new(std::env::var("DRAKODE_TEST_SQL_PASS").unwrap());
        let at = ("127.0.0.1", PORT);
        assert_eq!(dial("prueba", at, "sa", &Secret::new("no-es-esta".into())).await.err().unwrap().code, "auth_failed");
        let mut c = dial("prueba", at, "sa", &pass).await.unwrap();
        let (v, db, all) = welcome(&mut c).await.unwrap();
        assert!(v.starts_with("SQL Server"), "{v}");
        assert!(db == "master" && all.contains(&"tempdb".to_string()), "{db} {all:?}");
        // Se prepara una tabla y se comprueba que lo de fuera no la toca.
        run(&mut c, "SET ROWCOUNT 0; IF OBJECT_ID('tempdb.dbo.prueba') IS NOT NULL DROP TABLE tempdb.dbo.prueba; \
            CREATE TABLE tempdb.dbo.prueba (id int, nombre nvarchar(50), cuando datetime2(0), dia date, saldo decimal(10,2), ok bit, bin varbinary(8), g uniqueidentifier, x xml, f float, m money, dt datetime); \
            INSERT tempdb.dbo.prueba VALUES (1, N'Señal ñ', '2026-12-24T10:30:00', '2026-12-24', 12.50, 1, 0x0AFF, '6F9619FF-8B86-D011-B42D-00C04FC964FF', '<a/>', 1.5, 3.25, '2026-12-24T10:30:00'), (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL); \
            SET ROWCOUNT 1001").await.unwrap();
        let r = query(&mut c, "tempdb", &read_only("SELECT * FROM prueba ORDER BY id;").unwrap()).await.unwrap();
        assert_eq!((r.columns[0].name.as_str(), r.columns[0].num, r.columns[1].num), ("id", true, false));
        let first: Vec<&str> = r.rows[0].iter().map(|x| x.as_deref().unwrap()).collect();
        assert_eq!(first[..8], ["1", "Señal ñ", "2026-12-24 10:30:00", "2026-12-24", "12.50", "1", "0x0AFF", "6F9619FF-8B86-D011-B42D-00C04FC964FF"]);
        assert!(r.rows[1][1..].iter().all(Option::is_none));
        assert!(query(&mut c, "tempdb", TABLES).await.unwrap().rows.iter().any(|x| x[1].as_deref() == Some("prueba")));
        // Aunque algo se colara, la transacción se deshace.
        query(&mut c, "tempdb", "DELETE FROM prueba").await.unwrap();
        assert_eq!(query(&mut c, "tempdb", "SELECT id FROM prueba").await.unwrap().rows.len(), 2);
        // Un error deja la conexión lista para la siguiente.
        let e = query(&mut c, "tempdb", "SELECT * FROM no_existe").await.unwrap_err();
        assert!(explain(&e, "x").message.contains("no_existe"));
        let many = query(&mut c, "", "SELECT a.object_id FROM sys.all_objects a CROSS JOIN sys.all_objects b").await.unwrap();
        assert!(many.rows.len() == MAX_ROWS && many.more);
    }
}
