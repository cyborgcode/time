//! Persistence with two interchangeable backends:
//!
//! * **SQLite file** (self-hosting): one connection behind a mutex; every
//!   query takes microseconds.
//! * **Turso / libSQL over HTTP** (serverless, e.g. Vercel): the same SQL,
//!   sent with the Hrana pipeline protocol. Several statements can share one
//!   round trip.

use std::sync::Arc;
#[cfg(feature = "sqlite")]
use std::sync::Mutex;

use time_engine::{BlockRecord, Phase, Settings, TimerState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};

// ---------------------------------------------------------------------------
// Values and rows
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub enum Val {
    Null,
    Int(i64),
    Real(f64),
    Text(String),
}

macro_rules! from_int {
    ($($t:ty),*) => {$(impl From<$t> for Val { fn from(v: $t) -> Val { Val::Int(v as i64) } })*};
}
from_int!(i64, i32, u32, u8, u64, usize);

impl From<bool> for Val {
    fn from(v: bool) -> Val {
        Val::Int(v as i64)
    }
}
impl From<f64> for Val {
    fn from(v: f64) -> Val {
        Val::Real(v)
    }
}
impl From<String> for Val {
    fn from(v: String) -> Val {
        Val::Text(v)
    }
}
impl From<&String> for Val {
    fn from(v: &String) -> Val {
        Val::Text(v.clone())
    }
}
impl From<&str> for Val {
    fn from(v: &str) -> Val {
        Val::Text(v.to_string())
    }
}
impl<T: Clone + Into<Val>> From<Option<T>> for Val {
    fn from(v: Option<T>) -> Val {
        v.map(Into::into).unwrap_or(Val::Null)
    }
}
impl<T: Clone + Into<Val>> From<&Option<T>> for Val {
    fn from(v: &Option<T>) -> Val {
        v.clone().map(Into::into).unwrap_or(Val::Null)
    }
}

macro_rules! vals {
    ($($x:expr),* $(,)?) => { vec![$(Val::from($x)),*] };
}

#[derive(Debug, Clone)]
pub struct Row(Vec<Val>);

impl Row {
    fn val(&self, i: usize) -> &Val {
        self.0.get(i).unwrap_or(&Val::Null)
    }
    pub fn str(&self, i: usize) -> String {
        self.opt_str(i).unwrap_or_default()
    }
    pub fn opt_str(&self, i: usize) -> Option<String> {
        match self.val(i) {
            Val::Text(s) => Some(s.clone()),
            Val::Int(n) => Some(n.to_string()),
            Val::Real(f) => Some(f.to_string()),
            Val::Null => None,
        }
    }
    pub fn opt_i64(&self, i: usize) -> Option<i64> {
        match self.val(i) {
            Val::Int(n) => Some(*n),
            Val::Real(f) => Some(*f as i64),
            Val::Text(s) => s.parse().ok(),
            Val::Null => None,
        }
    }
    pub fn i64(&self, i: usize) -> i64 {
        self.opt_i64(i).unwrap_or(0)
    }
    pub fn f64(&self, i: usize) -> f64 {
        match self.val(i) {
            Val::Real(f) => *f,
            Val::Int(n) => *n as f64,
            Val::Text(s) => s.parse().unwrap_or(0.0),
            Val::Null => 0.0,
        }
    }
    pub fn bool(&self, i: usize) -> bool {
        self.i64(i) != 0
    }
}

pub struct Stmt {
    sql: String,
    args: Vec<Val>,
}

pub fn stmt(sql: &str, args: Vec<Val>) -> Stmt {
    Stmt { sql: sql.to_string(), args }
}

pub struct Outcome {
    pub rows: Vec<Row>,
    pub affected: u64,
}

// ---------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------

enum Backend {
    #[cfg(feature = "sqlite")]
    Local(Mutex<rusqlite::Connection>),
    Remote(Turso),
}

#[derive(Clone)]
pub struct Db {
    backend: Arc<Backend>,
    /// The VAPID key, read in the same round trip as the schema check.
    vapid: Arc<std::sync::OnceLock<String>>,
}

struct Turso {
    endpoint: String,
    token: String,
    http: reqwest::Client,
}

#[cfg(feature = "sqlite")]
impl rusqlite::ToSql for Val {
    fn to_sql(&self) -> rusqlite::Result<rusqlite::types::ToSqlOutput<'_>> {
        use rusqlite::types::{ToSqlOutput, Value as V};
        Ok(ToSqlOutput::Owned(match self {
            Val::Null => V::Null,
            Val::Int(n) => V::Integer(*n),
            Val::Real(f) => V::Real(*f),
            Val::Text(s) => V::Text(s.clone()),
        }))
    }
}

#[cfg(feature = "sqlite")]
fn local_run(conn: &rusqlite::Connection, s: &Stmt) -> AppResult<Outcome> {
    use rusqlite::types::ValueRef;
    let mut prepared = conn.prepare_cached(&s.sql)?;
    let cols = prepared.column_count();
    if cols == 0 {
        let affected = prepared.execute(rusqlite::params_from_iter(s.args.iter()))? as u64;
        return Ok(Outcome { rows: vec![], affected });
    }
    let rows = prepared
        .query_map(rusqlite::params_from_iter(s.args.iter()), |r| {
            (0..cols)
                .map(|i| {
                    Ok(match r.get_ref(i)? {
                        ValueRef::Null => Val::Null,
                        ValueRef::Integer(n) => Val::Int(n),
                        ValueRef::Real(f) => Val::Real(f),
                        ValueRef::Text(t) => Val::Text(String::from_utf8_lossy(t).into_owned()),
                        ValueRef::Blob(b) => Val::Text(String::from_utf8_lossy(b).into_owned()),
                    })
                })
                .collect::<rusqlite::Result<Vec<Val>>>()
                .map(Row)
        })?
        .collect::<rusqlite::Result<Vec<Row>>>()?;
    Ok(Outcome { rows, affected: 0 })
}

impl Turso {
    fn encode(v: &Val) -> Value {
        match v {
            Val::Null => json!({ "type": "null" }),
            Val::Int(n) => json!({ "type": "integer", "value": n.to_string() }),
            Val::Real(f) => json!({ "type": "float", "value": f }),
            Val::Text(s) => json!({ "type": "text", "value": s }),
        }
    }

    fn decode(v: &Value) -> Val {
        match v["type"].as_str() {
            Some("integer") => Val::Int(v["value"].as_str().and_then(|s| s.parse().ok()).or_else(|| v["value"].as_i64()).unwrap_or(0)),
            Some("float") => Val::Real(v["value"].as_f64().unwrap_or(0.0)),
            Some("text") => Val::Text(v["value"].as_str().unwrap_or_default().to_string()),
            _ => Val::Null,
        }
    }

    async fn pipeline(&self, stmts: &[Stmt]) -> AppResult<Vec<Outcome>> {
        let mut requests: Vec<Value> = stmts
            .iter()
            .map(|s| {
                json!({ "type": "execute", "stmt": { "sql": s.sql, "args": s.args.iter().map(Self::encode).collect::<Vec<_>>() } })
            })
            .collect();
        requests.push(json!({ "type": "close" }));
        let resp = self
            .http
            .post(&self.endpoint)
            .bearer_auth(&self.token)
            .json(&json!({ "baton": null, "requests": requests }))
            .timeout(std::time::Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| AppError::Internal(anyhow::anyhow!("database unreachable: {e}")))?;
        let status = resp.status();
        let body: Value = resp.json().await.map_err(|e| AppError::Internal(anyhow::anyhow!("database reply: {e}")))?;
        if !status.is_success() {
            return Err(AppError::Internal(anyhow::anyhow!("database answered {status}: {body}")));
        }
        let results = body["results"].as_array().cloned().unwrap_or_default();
        let mut out = Vec::with_capacity(stmts.len());
        for (i, r) in results.iter().take(stmts.len()).enumerate() {
            if r["type"] == "error" {
                let msg = r["error"]["message"].as_str().unwrap_or("database error").to_string();
                let code = r["error"]["code"].as_str().unwrap_or_default();
                if code.contains("CONSTRAINT") || msg.contains("UNIQUE constraint") {
                    return Err(AppError::Conflict(msg));
                }
                return Err(AppError::Internal(anyhow::anyhow!("{msg} (statement {i}: {})", stmts[i].sql)));
            }
            let result = &r["response"]["result"];
            let rows = result["rows"]
                .as_array()
                .map(|rows| {
                    rows.iter()
                        .map(|row| Row(row.as_array().map(|c| c.iter().map(Self::decode).collect()).unwrap_or_default()))
                        .collect()
                })
                .unwrap_or_default();
            out.push(Outcome { rows, affected: result["affected_row_count"].as_u64().unwrap_or(0) });
        }
        if out.len() != stmts.len() {
            return Err(AppError::Internal(anyhow::anyhow!("database returned {} results for {} statements", out.len(), stmts.len())));
        }
        Ok(out)
    }
}

const MIGRATIONS: &[&[&str]] = &[
    // v1
    &[
        "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER)",
        "CREATE TABLE IF NOT EXISTS settings (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, json TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS timer_state (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, json TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS blocks (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, session_id TEXT NOT NULL, phase TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, intended_ms INTEGER NOT NULL, focus_ms INTEGER NOT NULL, paused_ms INTEGER NOT NULL, interruptions INTEGER NOT NULL, completed INTEGER NOT NULL, score REAL NOT NULL, subject_id TEXT, task_id TEXT, reason TEXT, note TEXT, rating INTEGER)",
        "CREATE INDEX IF NOT EXISTS blocks_user_time ON blocks(user_id, started_at)",
        "CREATE TABLE IF NOT EXISTS subjects (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, color TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, subject_id TEXT, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', estimate INTEGER NOT NULL DEFAULT 1, done INTEGER NOT NULL DEFAULT 0, done_at INTEGER, due TEXT, position REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS exams (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, subject_id TEXT, title TEXT NOT NULL, date TEXT NOT NULL, target_hours REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS distractions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, block_id TEXT, text TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_id TEXT, json TEXT NOT NULL, created_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, url TEXT NOT NULL, events TEXT NOT NULL, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)",
    ],
    // v2: optimistic concurrency, deadlines for serverless wake-ups, change counter for polling clients
    &[
        "ALTER TABLE timer_state ADD COLUMN version INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE timer_state ADD COLUMN deadline INTEGER",
        "ALTER TABLE timer_state ADD COLUMN scheduled INTEGER",
        "ALTER TABLE timer_state ADD COLUMN data_version INTEGER NOT NULL DEFAULT 0",
        "CREATE INDEX IF NOT EXISTS timer_state_deadline ON timer_state(deadline)",
    ],
];

/// What `load_timer` returns: the stored state plus bookkeeping columns.
pub struct StoredTimer {
    pub state: TimerState,
    /// The `version` column, used for compare-and-swap saves.
    pub row_version: u64,
    pub scheduled: Option<i64>,
    pub data_version: i64,
}
// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct User {
    pub id: String,
    pub username: String,
    pub created_at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Subject {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub created_at: i64,
}

fn default_color() -> String {
    "#e4572e".into()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Task {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub subject_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default = "one")]
    pub estimate: u32,
    #[serde(default)]
    pub done: bool,
    #[serde(default)]
    pub done_at: Option<i64>,
    /// Due date, `YYYY-MM-DD`.
    #[serde(default)]
    pub due: Option<String>,
    #[serde(default)]
    pub position: f64,
    #[serde(default)]
    pub created_at: i64,
    /// Completed pomodoros spent on this task (computed).
    #[serde(default, skip_deserializing)]
    pub pomodoros: u32,
    #[serde(default, skip_deserializing)]
    pub focus_ms: i64,
}

fn one() -> u32 {
    1
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Exam {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub subject_id: Option<String>,
    pub title: String,
    /// `YYYY-MM-DD`
    pub date: String,
    #[serde(default)]
    pub target_hours: f64,
    #[serde(default)]
    pub created_at: i64,
    /// Focus time on the exam's subject since the exam was added (computed).
    #[serde(default, skip_deserializing)]
    pub focus_ms: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Distraction {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub block_id: Option<String>,
    pub text: String,
    #[serde(default)]
    pub resolved: bool,
    #[serde(default)]
    pub created_at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Webhook {
    #[serde(default)]
    pub id: String,
    pub url: String,
    /// Event names, or `["*"]` for everything.
    #[serde(default = "all_events")]
    pub events: Vec<String>,
    #[serde(default)]
    pub secret: String,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub created_at: i64,
}

fn all_events() -> Vec<String> {
    vec!["*".into()]
}

fn yes() -> bool {
    true
}

/// A stored block plus the user's reflection on it.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct BlockRow {
    #[serde(flatten)]
    pub record: BlockRecord,
    pub reason: Option<String>,
    pub note: Option<String>,
    pub rating: Option<u8>,
}

// ---------------------------------------------------------------------------

fn user_from(r: &Row) -> User {
    User { id: r.str(0), username: r.str(1), created_at: r.i64(2) }
}

fn subject_from(r: &Row) -> Subject {
    Subject { id: r.str(0), name: r.str(1), color: r.str(2), archived: r.bool(3), created_at: r.i64(4) }
}

fn distraction_from(r: &Row) -> Distraction {
    Distraction { id: r.str(0), block_id: r.opt_str(1), text: r.str(2), resolved: r.bool(3), created_at: r.i64(4) }
}

fn block_from(r: &Row) -> BlockRow {
    BlockRow {
        record: BlockRecord {
            id: r.str(0),
            session_id: r.str(1),
            phase: Phase::parse(&r.str(3)).unwrap_or(Phase::Pomodoro),
            started_at: r.i64(4),
            ended_at: r.i64(5),
            intended_ms: r.i64(6),
            focus_ms: r.i64(7),
            paused_ms: r.i64(8),
            interruptions: r.i64(9) as u32,
            completed: r.bool(10),
            score: r.f64(11),
            subject_id: r.opt_str(12),
            task_id: r.opt_str(13),
        },
        reason: r.opt_str(14),
        note: r.opt_str(15),
        rating: r.opt_i64(16).map(|n| n as u8),
    }
}

fn task_from(r: &Row) -> Task {
    Task {
        id: r.str(0),
        subject_id: r.opt_str(1),
        title: r.str(2),
        notes: r.str(3),
        estimate: r.i64(4) as u32,
        done: r.bool(5),
        done_at: r.opt_i64(6),
        due: r.opt_str(7),
        position: r.f64(8),
        created_at: r.i64(9),
        pomodoros: r.i64(10) as u32,
        focus_ms: r.i64(11),
    }
}

pub fn webhook_from(r: &Row) -> Webhook {
    Webhook {
        id: r.str(0),
        url: r.str(1),
        events: r.str(2).split(',').filter(|s| !s.is_empty()).map(String::from).collect(),
        secret: r.str(3),
        enabled: r.bool(4),
        created_at: r.i64(5),
    }
}

fn exam_from(r: &Row) -> Exam {
    Exam {
        id: r.str(0),
        subject_id: r.opt_str(1),
        title: r.str(2),
        date: r.str(3),
        target_hours: r.f64(4),
        created_at: r.i64(5),
        focus_ms: r.i64(6),
    }
}

const TASK_COLS: &str = "t.id, t.subject_id, t.title, t.notes, t.estimate, t.done, t.done_at, t.due, t.position, t.created_at,
    (SELECT COUNT(*) FROM blocks b WHERE b.user_id = t.user_id AND b.task_id = t.id AND b.phase = 'pomodoro' AND b.completed = 1),
    (SELECT COALESCE(SUM(focus_ms), 0) FROM blocks b WHERE b.user_id = t.user_id AND b.task_id = t.id AND b.phase = 'pomodoro')";

const EXAM_COLS: &str = "e.id, e.subject_id, e.title, e.date, e.target_hours, e.created_at,
    (SELECT COALESCE(SUM(focus_ms), 0) FROM blocks b WHERE b.user_id = e.user_id AND b.phase = 'pomodoro'
       AND b.started_at >= e.created_at AND (e.subject_id IS NULL OR b.subject_id = e.subject_id))";

const BLOCK_COLS: &str = "id, session_id, user_id, phase, started_at, ended_at, intended_ms, focus_ms, paused_ms,
    interruptions, completed, score, subject_id, task_id, reason, note, rating";

impl Db {
    /// Local SQLite file (self-hosting).
    #[cfg(feature = "sqlite")]
    pub async fn open_local(path: &std::path::Path) -> anyhow::Result<Db> {
        use anyhow::Context;
        let conn = rusqlite::Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )?;
        let legacy: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let db = Db { backend: Arc::new(Backend::Local(Mutex::new(conn))), vapid: Default::default() };
        db.migrate(legacy).await.map_err(|e| anyhow::anyhow!("migrating database: {e:?}"))?;
        Ok(db)
    }

    /// Turso / libSQL over HTTP (serverless). `url` may be `libsql://…` or `https://…`.
    pub async fn open_remote(url: &str, token: &str, http: reqwest::Client) -> anyhow::Result<Db> {
        let base = url.trim().trim_end_matches('/').replacen("libsql://", "https://", 1).replacen("wss://", "https://", 1);
        let db = Db {
            backend: Arc::new(Backend::Remote(Turso { endpoint: format!("{base}/v2/pipeline"), token: token.trim().to_string(), http })),
            vapid: Default::default(),
        };
        db.migrate(0).await.map_err(|e| anyhow::anyhow!("migrating database: {e:?}"))?;
        Ok(db)
    }

    pub fn is_remote(&self) -> bool {
        matches!(*self.backend, Backend::Remote(_))
    }

    /// Run statements in order (one network round trip for the remote backend).
    pub async fn pipeline(&self, stmts: Vec<Stmt>) -> AppResult<Vec<Outcome>> {
        match &*self.backend {
            #[cfg(feature = "sqlite")]
            Backend::Local(conn) => {
                let conn = conn.lock().unwrap_or_else(|e| e.into_inner());
                stmts.iter().map(|s| local_run(&conn, s)).collect()
            }
            Backend::Remote(t) => t.pipeline(&stmts).await,
        }
    }

    pub async fn query(&self, sql: &str, args: Vec<Val>) -> AppResult<Vec<Row>> {
        Ok(self.pipeline(vec![stmt(sql, args)]).await?.pop().map(|o| o.rows).unwrap_or_default())
    }

    pub async fn query_one(&self, sql: &str, args: Vec<Val>) -> AppResult<Option<Row>> {
        Ok(self.query(sql, args).await?.into_iter().next())
    }

    pub async fn execute(&self, sql: &str, args: Vec<Val>) -> AppResult<u64> {
        Ok(self.pipeline(vec![stmt(sql, args)]).await?.pop().map(|o| o.affected).unwrap_or(0))
    }

    async fn migrate(&self, legacy_user_version: i64) -> AppResult<()> {
        let out = self
            .pipeline(vec![
                stmt("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)", vec![]),
                stmt("SELECT value FROM meta WHERE key = 'schema_version'", vec![]),
                stmt("SELECT value FROM meta WHERE key = 'vapid_private_key'", vec![]),
            ])
            .await?;
        if let Some(r) = out[2].rows.first() {
            let _ = self.vapid.set(r.str(0));
        }
        let mut version = out[1].rows.first().and_then(|r| r.str(0).parse::<usize>().ok()).unwrap_or(0);
        if version == 0 && legacy_user_version > 0 {
            version = legacy_user_version as usize; // databases created before the meta-based scheme
        }
        for (i, statements) in MIGRATIONS.iter().enumerate().skip(version) {
            let mut batch: Vec<Stmt> = statements.iter().map(|s| stmt(s, vec![])).collect();
            batch.push(stmt(
                "INSERT INTO meta (key, value) VALUES ('schema_version', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                vals![(i + 1).to_string()],
            ));
            if let Err(e) = self.pipeline(batch).await {
                // Another cold start may have migrated concurrently.
                let now = self.query_one("SELECT value FROM meta WHERE key = 'schema_version'", vec![]).await?;
                if now.and_then(|r| r.str(0).parse::<usize>().ok()).unwrap_or(0) <= i {
                    return Err(e);
                }
            }
        }
        Ok(())
    }

    // --- meta ---------------------------------------------------------------

    pub async fn meta_get(&self, key: &str) -> AppResult<Option<String>> {
        if key == "vapid_private_key" {
            if let Some(v) = self.vapid.get() {
                return Ok(Some(v.clone()));
            }
        }
        Ok(self.query_one("SELECT value FROM meta WHERE key = ?1", vals![key]).await?.map(|r| r.str(0)))
    }

    /// Insert unless present; returns the stored value (first writer wins).
    pub async fn meta_init(&self, key: &str, value: &str) -> AppResult<String> {
        let out = self
            .pipeline(vec![
                stmt("INSERT OR IGNORE INTO meta (key, value) VALUES (?1, ?2)", vals![key, value]),
                stmt("SELECT value FROM meta WHERE key = ?1", vals![key]),
            ])
            .await?;
        Ok(out[1].rows.first().map(|r| r.str(0)).unwrap_or_else(|| value.to_string()))
    }

    #[cfg(feature = "sqlite")]
    pub async fn backup_to(&self, path: &std::path::Path) -> AppResult<()> {
        self.execute("VACUUM INTO ?1", vals![path.to_string_lossy().to_string()]).await?;
        Ok(())
    }

    // --- users & tokens -----------------------------------------------------

    pub async fn user_count(&self) -> AppResult<i64> {
        Ok(self.query_one("SELECT COUNT(*) FROM users", vec![]).await?.map(|r| r.i64(0)).unwrap_or(0))
    }

    pub async fn create_user(&self, user: &User, password_hash: &str) -> AppResult<()> {
        self.execute(
            "INSERT INTO users (id, username, password_hash, created_at) VALUES (?1, ?2, ?3, ?4)",
            vals![&user.id, &user.username, password_hash, user.created_at],
        )
        .await
        .map_err(|e| match e {
            AppError::Conflict(_) => AppError::Conflict("username already taken".into()),
            other => other,
        })?;
        Ok(())
    }

    pub async fn user_by_name(&self, username: &str) -> AppResult<Option<(User, String)>> {
        Ok(self
            .query_one("SELECT id, username, created_at, password_hash FROM users WHERE username = ?1", vals![username])
            .await?
            .map(|r| (user_from(&r), r.str(3))))
    }

    pub async fn user_by_id(&self, id: &str) -> AppResult<(User, String)> {
        self.query_one("SELECT id, username, created_at, password_hash FROM users WHERE id = ?1", vals![id])
            .await?
            .map(|r| (user_from(&r), r.str(3)))
            .ok_or(AppError::NotFound)
    }

    pub async fn set_password(&self, user_id: &str, hash: &str) -> AppResult<()> {
        self.execute("UPDATE users SET password_hash = ?1 WHERE id = ?2", vals![hash, user_id]).await?;
        Ok(())
    }

    pub async fn all_user_ids(&self) -> AppResult<Vec<String>> {
        Ok(self.query("SELECT id FROM users", vec![]).await?.iter().map(|r| r.str(0)).collect())
    }

    pub async fn insert_token(&self, id: &str, hash: &str, user_id: &str, name: &str, kind: &str, now: i64) -> AppResult<()> {
        self.execute(
            "INSERT INTO tokens (id, hash, user_id, name, kind, created_at, last_used_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            vals![id, hash, user_id, name, kind, now],
        )
        .await?;
        Ok(())
    }

    /// Returns `(user_id, token_id)` and refreshes `last_used_at` (at most every 10 minutes).
    pub async fn token_lookup(&self, hash: &str, now: i64) -> AppResult<Option<(String, String)>> {
        let Some(r) = self.query_one("SELECT user_id, id, last_used_at FROM tokens WHERE hash = ?1", vals![hash]).await? else {
            return Ok(None);
        };
        let (user_id, id, last) = (r.str(0), r.str(1), r.opt_i64(2));
        if last.is_none_or(|l| now - l > 600_000) {
            self.execute("UPDATE tokens SET last_used_at = ?1 WHERE id = ?2", vals![now, &id]).await?;
        }
        Ok(Some((user_id, id)))
    }

    pub async fn list_devices(&self, user_id: &str) -> AppResult<Vec<Device>> {
        Ok(self
            .query("SELECT id, name, kind, created_at, last_used_at FROM tokens WHERE user_id = ?1 ORDER BY created_at", vals![user_id])
            .await?
            .iter()
            .map(|r| Device { id: r.str(0), name: r.str(1), kind: r.str(2), created_at: r.i64(3), last_used_at: r.opt_i64(4) })
            .collect())
    }

    pub async fn delete_token(&self, user_id: &str, token_id: &str) -> AppResult<()> {
        let out = self
            .pipeline(vec![
                stmt("DELETE FROM push_subscriptions WHERE user_id = ?1 AND token_id = ?2", vals![user_id, token_id]),
                stmt("DELETE FROM tokens WHERE user_id = ?1 AND id = ?2", vals![user_id, token_id]),
            ])
            .await?;
        if out[1].affected == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    pub async fn delete_other_tokens(&self, user_id: &str, keep_token_id: &str) -> AppResult<()> {
        self.execute("DELETE FROM tokens WHERE user_id = ?1 AND id != ?2", vals![user_id, keep_token_id]).await?;
        Ok(())
    }

    // --- settings & timer state ---------------------------------------------

    pub async fn load_settings(&self, user_id: &str) -> AppResult<Settings> {
        let json = self.query_one("SELECT json FROM settings WHERE user_id = ?1", vals![user_id]).await?.map(|r| r.str(0));
        Ok(json.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default())
    }

    pub async fn save_settings(&self, user_id: &str, settings: &Settings) -> AppResult<()> {
        let json = serde_json::to_string(settings).map_err(anyhow::Error::from)?;
        self.execute(
            "INSERT INTO settings (user_id, json) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET json = excluded.json",
            vals![user_id, json],
        )
        .await?;
        Ok(())
    }

    /// Settings and timer state in one round trip.
    pub async fn load_timer(&self, user_id: &str) -> AppResult<(Settings, Option<StoredTimer>)> {
        let out = self
            .pipeline(vec![
                stmt("SELECT json FROM settings WHERE user_id = ?1", vals![user_id]),
                stmt("SELECT json, scheduled, data_version, version FROM timer_state WHERE user_id = ?1", vals![user_id]),
            ])
            .await?;
        let settings = out[0].rows.first().and_then(|r| serde_json::from_str(&r.str(0)).ok()).unwrap_or_default();
        let stored = out[1].rows.first().and_then(|r| {
            serde_json::from_str::<TimerState>(&r.str(0))
                .ok()
                .map(|state| StoredTimer { state, row_version: r.i64(3) as u64, scheduled: r.opt_i64(1), data_version: r.i64(2) })
        });
        Ok((settings, stored))
    }

    pub async fn load_state(&self, user_id: &str) -> AppResult<Option<TimerState>> {
        let json = self.query_one("SELECT json FROM timer_state WHERE user_id = ?1", vals![user_id]).await?.map(|r| r.str(0));
        Ok(json.and_then(|j| serde_json::from_str(&j).ok()))
    }

    /// Unconditional save (self-hosted mode, where one process owns the state).
    pub async fn save_state(&self, user_id: &str, state: &TimerState, deadline: Option<i64>) -> AppResult<()> {
        let json = serde_json::to_string(state).map_err(anyhow::Error::from)?;
        self.execute(
            "INSERT INTO timer_state (user_id, json, version, deadline) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(user_id) DO UPDATE SET json = excluded.json, version = excluded.version, deadline = excluded.deadline",
            vals![user_id, json, state.version, deadline],
        )
        .await?;
        Ok(())
    }

    /// Compare-and-swap save for serverless mode: succeeds only if nobody else
    /// saved since we loaded `expected_version` (`None` = row must not exist).
    pub async fn save_state_cas(&self, user_id: &str, state: &TimerState, expected_version: Option<u64>, deadline: Option<i64>) -> AppResult<bool> {
        let json = serde_json::to_string(state).map_err(anyhow::Error::from)?;
        let affected = match expected_version {
            Some(v) => {
                self.execute(
                    "UPDATE timer_state SET json = ?1, version = ?2, deadline = ?3 WHERE user_id = ?4 AND version = ?5",
                    vals![json, state.version, deadline, user_id, v],
                )
                .await?
            }
            None => {
                self.execute(
                    "INSERT OR IGNORE INTO timer_state (user_id, json, version, deadline) VALUES (?1, ?2, ?3, ?4)",
                    vals![user_id, json, state.version, deadline],
                )
                .await?
            }
        };
        Ok(affected > 0)
    }

    pub async fn set_scheduled(&self, user_id: &str, at: i64) -> AppResult<()> {
        self.execute("UPDATE timer_state SET scheduled = ?1 WHERE user_id = ?2", vals![at, user_id]).await?;
        Ok(())
    }

    pub async fn bump_data_version(&self, user_id: &str) -> AppResult<()> {
        self.execute("UPDATE timer_state SET data_version = data_version + 1 WHERE user_id = ?1", vals![user_id]).await?;
        Ok(())
    }

    pub async fn due_users(&self, now: i64) -> AppResult<Vec<String>> {
        Ok(self
            .query("SELECT user_id FROM timer_state WHERE deadline IS NOT NULL AND deadline <= ?1 LIMIT 500", vals![now])
            .await?
            .iter()
            .map(|r| r.str(0))
            .collect())
    }

    // --- blocks -------------------------------------------------------------

    pub fn insert_block_stmt(user_id: &str, r: &BlockRecord, reason: &str) -> Stmt {
        stmt(
            "INSERT OR REPLACE INTO blocks (id, user_id, session_id, phase, started_at, ended_at, intended_ms, focus_ms,
                paused_ms, interruptions, completed, score, subject_id, task_id, reason)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            vals![
                &r.id,
                user_id,
                &r.session_id,
                r.phase.as_str(),
                r.started_at,
                r.ended_at,
                r.intended_ms,
                r.focus_ms,
                r.paused_ms,
                r.interruptions,
                r.completed,
                r.score,
                &r.subject_id,
                &r.task_id,
                reason
            ],
        )
    }

    /// Blocks overlapping `[from, to)`.
    pub async fn blocks_between(&self, user_id: &str, from: i64, to: i64) -> AppResult<Vec<BlockRow>> {
        let sql = format!("SELECT {BLOCK_COLS} FROM blocks WHERE user_id = ?1 AND ended_at >= ?2 AND started_at < ?3 ORDER BY started_at");
        Ok(self.query(&sql, vals![user_id, from, to]).await?.iter().map(block_from).collect())
    }

    pub async fn update_block_meta(
        &self,
        user_id: &str,
        id: &str,
        note: Option<String>,
        rating: Option<u8>,
        subject_id: Option<Option<String>>,
        task_id: Option<Option<String>>,
    ) -> AppResult<()> {
        if self.query_one("SELECT id FROM blocks WHERE user_id = ?1 AND id = ?2", vals![user_id, id]).await?.is_none() {
            return Err(AppError::NotFound);
        }
        let mut batch = Vec::new();
        if let Some(note) = note {
            batch.push(stmt("UPDATE blocks SET note = ?1 WHERE id = ?2", vals![note, id]));
        }
        if let Some(rating) = rating {
            batch.push(stmt("UPDATE blocks SET rating = ?1 WHERE id = ?2", vals![rating.clamp(1, 5), id]));
        }
        if let Some(s) = subject_id {
            batch.push(stmt("UPDATE blocks SET subject_id = ?1 WHERE id = ?2", vals![s, id]));
        }
        if let Some(t) = task_id {
            batch.push(stmt("UPDATE blocks SET task_id = ?1 WHERE id = ?2", vals![t, id]));
        }
        if !batch.is_empty() {
            self.pipeline(batch).await?;
        }
        Ok(())
    }

    pub async fn delete_block(&self, user_id: &str, id: &str) -> AppResult<()> {
        if self.execute("DELETE FROM blocks WHERE user_id = ?1 AND id = ?2", vals![user_id, id]).await? == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    // --- subjects -----------------------------------------------------------

    pub async fn list_subjects(&self, user_id: &str) -> AppResult<Vec<Subject>> {
        Ok(self
            .query("SELECT id, name, color, archived, created_at FROM subjects WHERE user_id = ?1 ORDER BY archived, name", vals![user_id])
            .await?
            .iter()
            .map(subject_from)
            .collect())
    }

    pub async fn get_subject(&self, user_id: &str, id: &str) -> AppResult<Subject> {
        self.query_one("SELECT id, name, color, archived, created_at FROM subjects WHERE user_id = ?1 AND id = ?2", vals![user_id, id])
            .await?
            .map(|r| subject_from(&r))
            .ok_or(AppError::NotFound)
    }

    pub async fn upsert_subject(&self, user_id: &str, s: &Subject) -> AppResult<()> {
        self.execute(
            "INSERT INTO subjects (id, user_id, name, color, archived, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color, archived = excluded.archived
             WHERE subjects.user_id = excluded.user_id",
            vals![&s.id, user_id, &s.name, &s.color, s.archived, s.created_at],
        )
        .await?;
        Ok(())
    }

    pub async fn delete_subject(&self, user_id: &str, id: &str) -> AppResult<()> {
        let out = self
            .pipeline(vec![
                stmt("DELETE FROM subjects WHERE user_id = ?1 AND id = ?2", vals![user_id, id]),
                stmt("UPDATE tasks SET subject_id = NULL WHERE user_id = ?1 AND subject_id = ?2", vals![user_id, id]),
                stmt("UPDATE exams SET subject_id = NULL WHERE user_id = ?1 AND subject_id = ?2", vals![user_id, id]),
            ])
            .await?;
        if out[0].affected == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    // --- tasks --------------------------------------------------------------

    pub async fn list_tasks(&self, user_id: &str, include_done_since: i64) -> AppResult<Vec<Task>> {
        let sql = format!(
            "SELECT {TASK_COLS} FROM tasks t WHERE t.user_id = ?1 AND (t.done = 0 OR t.done_at >= ?2) ORDER BY t.done, t.position, t.created_at"
        );
        Ok(self.query(&sql, vals![user_id, include_done_since]).await?.iter().map(task_from).collect())
    }

    pub async fn get_task(&self, user_id: &str, id: &str) -> AppResult<Task> {
        let sql = format!("SELECT {TASK_COLS} FROM tasks t WHERE t.user_id = ?1 AND t.id = ?2");
        self.query_one(&sql, vals![user_id, id]).await?.map(|r| task_from(&r)).ok_or(AppError::NotFound)
    }

    pub async fn upsert_task(&self, user_id: &str, t: &Task) -> AppResult<()> {
        self.execute(
            "INSERT INTO tasks (id, user_id, subject_id, title, notes, estimate, done, done_at, due, position, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET subject_id = excluded.subject_id, title = excluded.title, notes = excluded.notes,
               estimate = excluded.estimate, done = excluded.done, done_at = excluded.done_at, due = excluded.due,
               position = excluded.position
             WHERE tasks.user_id = excluded.user_id",
            vals![&t.id, user_id, &t.subject_id, &t.title, &t.notes, t.estimate, t.done, t.done_at, &t.due, t.position, t.created_at],
        )
        .await?;
        Ok(())
    }

    pub async fn delete_task(&self, user_id: &str, id: &str) -> AppResult<()> {
        if self.execute("DELETE FROM tasks WHERE user_id = ?1 AND id = ?2", vals![user_id, id]).await? == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    /// Insert or update a task and read it back (with its counters) in one round trip.
    pub async fn save_task(&self, user_id: &str, t: &Task) -> AppResult<Task> {
        let out = self
            .pipeline(vec![
                stmt(
                    "INSERT INTO tasks (id, user_id, subject_id, title, notes, estimate, done, done_at, due, position, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
                             CASE WHEN ?10 > 0 THEN ?10 ELSE (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE user_id = ?2) END, ?11)
                     ON CONFLICT(id) DO UPDATE SET subject_id = excluded.subject_id, title = excluded.title, notes = excluded.notes,
                       estimate = excluded.estimate, done = excluded.done, done_at = excluded.done_at, due = excluded.due,
                       position = excluded.position
                     WHERE tasks.user_id = excluded.user_id",
                    vals![&t.id, user_id, &t.subject_id, &t.title, &t.notes, t.estimate, t.done, t.done_at, &t.due, t.position, t.created_at],
                ),
                stmt(&format!("SELECT {TASK_COLS} FROM tasks t WHERE t.user_id = ?1 AND t.id = ?2"), vals![user_id, &t.id]),
            ])
            .await?;
        out[1].rows.first().map(task_from).ok_or(AppError::NotFound)
    }

    /// The signed-in user, their settings and whether this device gets push.
    pub async fn me_bundle(&self, user_id: &str, token_id: &str) -> AppResult<(User, Settings, bool)> {
        let out = self
            .pipeline(vec![
                stmt("SELECT id, username, created_at FROM users WHERE id = ?1", vals![user_id]),
                stmt("SELECT json FROM settings WHERE user_id = ?1", vals![user_id]),
                stmt("SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ?1 AND token_id = ?2", vals![user_id, token_id]),
            ])
            .await?;
        let user = out[0].rows.first().map(user_from).ok_or(AppError::NotFound)?;
        let settings = out[1].rows.first().and_then(|r| serde_json::from_str(&r.str(0)).ok()).unwrap_or_default();
        let push = out[2].rows.first().map(|r| r.i64(0) > 0).unwrap_or(false);
        Ok((user, settings, push))
    }

    pub async fn max_task_position(&self, user_id: &str) -> AppResult<f64> {
        Ok(self
            .query_one("SELECT COALESCE(MAX(position), 0) FROM tasks WHERE user_id = ?1", vals![user_id])
            .await?
            .map(|r| r.f64(0))
            .unwrap_or(0.0))
    }

    // --- exams --------------------------------------------------------------

    pub async fn list_exams(&self, user_id: &str) -> AppResult<Vec<Exam>> {
        let sql = format!("SELECT {EXAM_COLS} FROM exams e WHERE e.user_id = ?1 ORDER BY e.date");
        Ok(self.query(&sql, vals![user_id]).await?.iter().map(exam_from).collect())
    }

    pub async fn get_exam(&self, user_id: &str, id: &str) -> AppResult<Exam> {
        let sql = format!("SELECT {EXAM_COLS} FROM exams e WHERE e.user_id = ?1 AND e.id = ?2");
        self.query_one(&sql, vals![user_id, id]).await?.map(|r| exam_from(&r)).ok_or(AppError::NotFound)
    }

    pub async fn upsert_exam(&self, user_id: &str, e: &Exam) -> AppResult<()> {
        self.execute(
            "INSERT INTO exams (id, user_id, subject_id, title, date, target_hours, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET subject_id = excluded.subject_id, title = excluded.title, date = excluded.date,
               target_hours = excluded.target_hours
             WHERE exams.user_id = excluded.user_id",
            vals![&e.id, user_id, &e.subject_id, &e.title, &e.date, e.target_hours, e.created_at],
        )
        .await?;
        Ok(())
    }

    pub async fn delete_exam(&self, user_id: &str, id: &str) -> AppResult<()> {
        if self.execute("DELETE FROM exams WHERE user_id = ?1 AND id = ?2", vals![user_id, id]).await? == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    // --- distractions -------------------------------------------------------

    pub async fn list_distractions(&self, user_id: &str) -> AppResult<Vec<Distraction>> {
        Ok(self
            .query(
                "SELECT id, block_id, text, resolved, created_at FROM distractions WHERE user_id = ?1
                 ORDER BY resolved, created_at DESC LIMIT 200",
                vals![user_id],
            )
            .await?
            .iter()
            .map(distraction_from)
            .collect())
    }

    pub async fn get_distraction(&self, user_id: &str, id: &str) -> AppResult<Distraction> {
        self.query_one("SELECT id, block_id, text, resolved, created_at FROM distractions WHERE user_id = ?1 AND id = ?2", vals![user_id, id])
            .await?
            .map(|r| distraction_from(&r))
            .ok_or(AppError::NotFound)
    }

    pub async fn upsert_distraction(&self, user_id: &str, d: &Distraction) -> AppResult<()> {
        self.execute(
            "INSERT INTO distractions (id, user_id, block_id, text, resolved, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET text = excluded.text, resolved = excluded.resolved
             WHERE distractions.user_id = excluded.user_id",
            vals![&d.id, user_id, &d.block_id, &d.text, d.resolved, d.created_at],
        )
        .await?;
        Ok(())
    }

    pub async fn delete_distraction(&self, user_id: &str, id: &str) -> AppResult<()> {
        if self.execute("DELETE FROM distractions WHERE user_id = ?1 AND id = ?2", vals![user_id, id]).await? == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    // --- push subscriptions -------------------------------------------------

    pub async fn save_push(&self, user_id: &str, token_id: &str, endpoint: &str, json: &str, now: i64) -> AppResult<()> {
        self.execute(
            "INSERT INTO push_subscriptions (endpoint, user_id, token_id, json, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, token_id = excluded.token_id, json = excluded.json",
            vals![endpoint, user_id, token_id, json, now],
        )
        .await?;
        Ok(())
    }

    pub async fn push_subscriptions(&self, user_id: &str) -> AppResult<Vec<(String, String)>> {
        Ok(self
            .query("SELECT endpoint, json FROM push_subscriptions WHERE user_id = ?1", vals![user_id])
            .await?
            .iter()
            .map(|r| (r.str(0), r.str(1)))
            .collect())
    }

    pub async fn delete_push(&self, endpoint: &str) -> AppResult<()> {
        self.execute("DELETE FROM push_subscriptions WHERE endpoint = ?1", vals![endpoint]).await?;
        Ok(())
    }

    pub async fn delete_push_for_user(&self, user_id: &str, endpoint: &str) -> AppResult<()> {
        self.execute("DELETE FROM push_subscriptions WHERE endpoint = ?1 AND user_id = ?2", vals![endpoint, user_id]).await?;
        Ok(())
    }

    pub async fn has_push_for_token(&self, user_id: &str, token_id: &str) -> AppResult<bool> {
        Ok(self
            .query_one("SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ?1 AND token_id = ?2", vals![user_id, token_id])
            .await?
            .map(|r| r.i64(0) > 0)
            .unwrap_or(false))
    }

    // --- webhooks -----------------------------------------------------------

    pub fn webhooks_stmt(user_id: &str) -> Stmt {
        stmt("SELECT id, url, events, secret, enabled, created_at FROM webhooks WHERE user_id = ?1 ORDER BY created_at", vals![user_id])
    }

    pub async fn list_webhooks(&self, user_id: &str) -> AppResult<Vec<Webhook>> {
        Ok(self.pipeline(vec![Self::webhooks_stmt(user_id)]).await?.pop().map(|o| o.rows.iter().map(webhook_from).collect()).unwrap_or_default())
    }

    pub async fn insert_webhook(&self, user_id: &str, w: &Webhook) -> AppResult<()> {
        self.execute(
            "INSERT INTO webhooks (id, user_id, url, events, secret, enabled, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            vals![&w.id, user_id, &w.url, w.events.join(","), &w.secret, w.enabled, w.created_at],
        )
        .await?;
        Ok(())
    }

    pub async fn delete_webhook(&self, user_id: &str, id: &str) -> AppResult<()> {
        if self.execute("DELETE FROM webhooks WHERE user_id = ?1 AND id = ?2", vals![user_id, id]).await? == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }
}
