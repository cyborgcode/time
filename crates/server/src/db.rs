//! SQLite persistence. One connection behind a mutex: every query is a few
//! microseconds, which is plenty for a personal / study-group server.

use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use anyhow::Context;
use kairos_core::{BlockRecord, Phase, Settings, TimerState};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
}

const MIGRATIONS: &[&str] = &[
    // v1
    r#"
    CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE tokens (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
    );
    CREATE TABLE settings (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        json TEXT NOT NULL
    );
    CREATE TABLE timer_state (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        json TEXT NOT NULL
    );
    CREATE TABLE blocks (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        intended_ms INTEGER NOT NULL,
        focus_ms INTEGER NOT NULL,
        paused_ms INTEGER NOT NULL,
        interruptions INTEGER NOT NULL,
        completed INTEGER NOT NULL,
        score REAL NOT NULL,
        subject_id TEXT,
        task_id TEXT,
        reason TEXT,
        note TEXT,
        rating INTEGER
    );
    CREATE INDEX blocks_user_time ON blocks(user_id, started_at);
    CREATE TABLE subjects (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        subject_id TEXT,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        estimate INTEGER NOT NULL DEFAULT 1,
        done INTEGER NOT NULL DEFAULT 0,
        done_at INTEGER,
        due TEXT,
        position REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE exams (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        subject_id TEXT,
        title TEXT NOT NULL,
        date TEXT NOT NULL,
        target_hours REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE distractions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        block_id TEXT,
        text TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_id TEXT,
        json TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE webhooks (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        events TEXT NOT NULL,
        secret TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    "#,
];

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

impl Db {
    pub fn open(path: &Path) -> anyhow::Result<Db> {
        let conn = Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )?;
        let version: usize = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(version) {
            conn.execute_batch(&format!("BEGIN; {sql}; PRAGMA user_version = {}; COMMIT;", i + 1))
                .with_context(|| format!("migration {}", i + 1))?;
        }
        Ok(Db { conn: Arc::new(Mutex::new(conn)) })
    }

    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    // --- meta ---------------------------------------------------------------

    pub fn meta_get(&self, key: &str) -> AppResult<Option<String>> {
        Ok(self.conn().query_row("SELECT value FROM meta WHERE key = ?", [key], |r| r.get(0)).optional()?)
    }

    pub fn meta_set(&self, key: &str, value: &str) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn backup_to(&self, path: &Path) -> AppResult<()> {
        let path = path.to_string_lossy().to_string();
        self.conn().execute("VACUUM INTO ?", [path])?;
        Ok(())
    }

    // --- users & tokens -----------------------------------------------------

    pub fn user_count(&self) -> AppResult<i64> {
        Ok(self.conn().query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?)
    }

    pub fn create_user(&self, user: &User, password_hash: &str) -> AppResult<()> {
        self.conn()
            .execute(
                "INSERT INTO users (id, username, password_hash, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![user.id, user.username, password_hash, user.created_at],
            )
            .map_err(|e| match AppError::from(e) {
                AppError::Conflict(_) => AppError::Conflict("username already taken".into()),
                other => other,
            })?;
        Ok(())
    }

    pub fn user_by_name(&self, username: &str) -> AppResult<Option<(User, String)>> {
        Ok(self
            .conn()
            .query_row(
                "SELECT id, username, created_at, password_hash FROM users WHERE username = ?",
                [username],
                |r| Ok((User { id: r.get(0)?, username: r.get(1)?, created_at: r.get(2)? }, r.get(3)?)),
            )
            .optional()?)
    }

    pub fn user_by_id(&self, id: &str) -> AppResult<(User, String)> {
        Ok(self.conn().query_row(
            "SELECT id, username, created_at, password_hash FROM users WHERE id = ?",
            [id],
            |r| Ok((User { id: r.get(0)?, username: r.get(1)?, created_at: r.get(2)? }, r.get(3)?)),
        )?)
    }

    pub fn set_password(&self, user_id: &str, hash: &str) -> AppResult<()> {
        self.conn().execute("UPDATE users SET password_hash = ? WHERE id = ?", params![hash, user_id])?;
        Ok(())
    }

    pub fn all_user_ids(&self) -> AppResult<Vec<String>> {
        let conn = self.conn();
        let mut stmt = conn.prepare("SELECT id FROM users")?;
        let rows = stmt.query_map([], |r| r.get(0))?.collect::<Result<Vec<String>, _>>()?;
        Ok(rows)
    }

    pub fn insert_token(&self, id: &str, hash: &str, user_id: &str, name: &str, kind: &str, now: i64) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO tokens (id, hash, user_id, name, kind, created_at, last_used_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            params![id, hash, user_id, name, kind, now],
        )?;
        Ok(())
    }

    /// Returns `(user_id, token_id)` and refreshes `last_used_at` (at most once a minute).
    pub fn token_lookup(&self, hash: &str, now: i64) -> AppResult<Option<(String, String)>> {
        let conn = self.conn();
        let found: Option<(String, String, Option<i64>)> = conn
            .query_row("SELECT user_id, id, last_used_at FROM tokens WHERE hash = ?", [hash], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        if let Some((user_id, id, last)) = found {
            if last.is_none_or(|l| now - l > 60_000) {
                conn.execute("UPDATE tokens SET last_used_at = ? WHERE id = ?", params![now, id])?;
            }
            return Ok(Some((user_id, id)));
        }
        Ok(None)
    }

    pub fn list_devices(&self, user_id: &str) -> AppResult<Vec<Device>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, kind, created_at, last_used_at FROM tokens WHERE user_id = ? ORDER BY created_at",
        )?;
        let rows = stmt
            .query_map([user_id], |r| {
                Ok(Device { id: r.get(0)?, name: r.get(1)?, kind: r.get(2)?, created_at: r.get(3)?, last_used_at: r.get(4)? })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn delete_token(&self, user_id: &str, token_id: &str) -> AppResult<()> {
        let conn = self.conn();
        conn.execute("DELETE FROM push_subscriptions WHERE user_id = ? AND token_id = ?", params![user_id, token_id])?;
        let n = conn.execute("DELETE FROM tokens WHERE user_id = ? AND id = ?", params![user_id, token_id])?;
        if n == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    pub fn delete_other_tokens(&self, user_id: &str, keep_token_id: &str) -> AppResult<()> {
        self.conn().execute("DELETE FROM tokens WHERE user_id = ? AND id != ?", params![user_id, keep_token_id])?;
        Ok(())
    }

    // --- settings & state ---------------------------------------------------

    pub fn load_settings(&self, user_id: &str) -> AppResult<Settings> {
        let json: Option<String> =
            self.conn().query_row("SELECT json FROM settings WHERE user_id = ?", [user_id], |r| r.get(0)).optional()?;
        Ok(json.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default())
    }

    pub fn save_settings(&self, user_id: &str, settings: &Settings) -> AppResult<()> {
        let json = serde_json::to_string(settings).map_err(anyhow::Error::from)?;
        self.conn().execute(
            "INSERT INTO settings (user_id, json) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET json = excluded.json",
            params![user_id, json],
        )?;
        Ok(())
    }

    pub fn load_state(&self, user_id: &str) -> AppResult<Option<TimerState>> {
        let json: Option<String> =
            self.conn().query_row("SELECT json FROM timer_state WHERE user_id = ?", [user_id], |r| r.get(0)).optional()?;
        Ok(json.and_then(|j| serde_json::from_str(&j).ok()))
    }

    pub fn save_state(&self, user_id: &str, state: &TimerState) -> AppResult<()> {
        let json = serde_json::to_string(state).map_err(anyhow::Error::from)?;
        self.conn().execute(
            "INSERT INTO timer_state (user_id, json) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET json = excluded.json",
            params![user_id, json],
        )?;
        Ok(())
    }

    // --- blocks -------------------------------------------------------------

    pub fn insert_block(&self, user_id: &str, r: &BlockRecord, reason: &str) -> AppResult<()> {
        self.conn().execute(
            "INSERT OR REPLACE INTO blocks (id, user_id, session_id, phase, started_at, ended_at, intended_ms, focus_ms,
                paused_ms, interruptions, completed, score, subject_id, task_id, reason)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![
                r.id,
                user_id,
                r.session_id,
                r.phase.as_str(),
                r.started_at,
                r.ended_at,
                r.intended_ms,
                r.focus_ms,
                r.paused_ms,
                r.interruptions,
                r.completed,
                r.score,
                r.subject_id,
                r.task_id,
                reason
            ],
        )?;
        Ok(())
    }

    fn block_from_row(r: &Row) -> rusqlite::Result<BlockRow> {
        let phase: String = r.get(3)?;
        Ok(BlockRow {
            record: BlockRecord {
                id: r.get(0)?,
                session_id: r.get(1)?,
                phase: Phase::parse(&phase).unwrap_or(Phase::Pomodoro),
                started_at: r.get(4)?,
                ended_at: r.get(5)?,
                intended_ms: r.get(6)?,
                focus_ms: r.get(7)?,
                paused_ms: r.get(8)?,
                interruptions: r.get(9)?,
                completed: r.get(10)?,
                score: r.get(11)?,
                subject_id: r.get(12)?,
                task_id: r.get(13)?,
            },
            reason: r.get(14)?,
            note: r.get(15)?,
            rating: r.get(16)?,
        })
    }

    /// Blocks overlapping `[from, to)`.
    pub fn blocks_between(&self, user_id: &str, from: i64, to: i64) -> AppResult<Vec<BlockRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, session_id, user_id, phase, started_at, ended_at, intended_ms, focus_ms, paused_ms,
                    interruptions, completed, score, subject_id, task_id, reason, note, rating
             FROM blocks WHERE user_id = ?1 AND ended_at >= ?2 AND started_at < ?3 ORDER BY started_at",
        )?;
        let rows = stmt.query_map(params![user_id, from, to], Self::block_from_row)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn update_block_meta(
        &self,
        user_id: &str,
        id: &str,
        note: Option<String>,
        rating: Option<u8>,
        subject_id: Option<Option<String>>,
        task_id: Option<Option<String>>,
    ) -> AppResult<()> {
        let conn = self.conn();
        let exists: Option<String> =
            conn.query_row("SELECT id FROM blocks WHERE user_id = ? AND id = ?", params![user_id, id], |r| r.get(0)).optional()?;
        if exists.is_none() {
            return Err(AppError::NotFound);
        }
        if let Some(note) = note {
            conn.execute("UPDATE blocks SET note = ? WHERE id = ?", params![note, id])?;
        }
        if let Some(rating) = rating {
            conn.execute("UPDATE blocks SET rating = ? WHERE id = ?", params![rating.clamp(1, 5), id])?;
        }
        if let Some(s) = subject_id {
            conn.execute("UPDATE blocks SET subject_id = ? WHERE id = ?", params![s, id])?;
        }
        if let Some(t) = task_id {
            conn.execute("UPDATE blocks SET task_id = ? WHERE id = ?", params![t, id])?;
        }
        Ok(())
    }

    pub fn delete_block(&self, user_id: &str, id: &str) -> AppResult<()> {
        let n = self.conn().execute("DELETE FROM blocks WHERE user_id = ? AND id = ?", params![user_id, id])?;
        if n == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    // --- subjects -----------------------------------------------------------

    pub fn list_subjects(&self, user_id: &str) -> AppResult<Vec<Subject>> {
        let conn = self.conn();
        let mut stmt =
            conn.prepare("SELECT id, name, color, archived, created_at FROM subjects WHERE user_id = ? ORDER BY archived, name")?;
        let rows = stmt
            .query_map([user_id], |r| {
                Ok(Subject { id: r.get(0)?, name: r.get(1)?, color: r.get(2)?, archived: r.get(3)?, created_at: r.get(4)? })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_subject(&self, user_id: &str, id: &str) -> AppResult<Subject> {
        Ok(self.conn().query_row(
            "SELECT id, name, color, archived, created_at FROM subjects WHERE user_id = ? AND id = ?",
            params![user_id, id],
            |r| Ok(Subject { id: r.get(0)?, name: r.get(1)?, color: r.get(2)?, archived: r.get(3)?, created_at: r.get(4)? }),
        )?)
    }

    pub fn upsert_subject(&self, user_id: &str, s: &Subject) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO subjects (id, user_id, name, color, archived, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color, archived = excluded.archived
             WHERE subjects.user_id = excluded.user_id",
            params![s.id, user_id, s.name, s.color, s.archived, s.created_at],
        )?;
        Ok(())
    }

    pub fn delete_subject(&self, user_id: &str, id: &str) -> AppResult<()> {
        let conn = self.conn();
        let n = conn.execute("DELETE FROM subjects WHERE user_id = ? AND id = ?", params![user_id, id])?;
        if n == 0 {
            return Err(AppError::NotFound);
        }
        conn.execute("UPDATE tasks SET subject_id = NULL WHERE user_id = ? AND subject_id = ?", params![user_id, id])?;
        conn.execute("UPDATE exams SET subject_id = NULL WHERE user_id = ? AND subject_id = ?", params![user_id, id])?;
        Ok(())
    }

    // --- tasks --------------------------------------------------------------

    const TASK_COLS: &'static str = "t.id, t.subject_id, t.title, t.notes, t.estimate, t.done, t.done_at, t.due, t.position, t.created_at,
        (SELECT COUNT(*) FROM blocks b WHERE b.user_id = t.user_id AND b.task_id = t.id AND b.phase = 'pomodoro' AND b.completed = 1),
        (SELECT COALESCE(SUM(focus_ms), 0) FROM blocks b WHERE b.user_id = t.user_id AND b.task_id = t.id AND b.phase = 'pomodoro')";

    fn task_from_row(r: &Row) -> rusqlite::Result<Task> {
        Ok(Task {
            id: r.get(0)?,
            subject_id: r.get(1)?,
            title: r.get(2)?,
            notes: r.get(3)?,
            estimate: r.get(4)?,
            done: r.get(5)?,
            done_at: r.get(6)?,
            due: r.get(7)?,
            position: r.get(8)?,
            created_at: r.get(9)?,
            pomodoros: r.get(10)?,
            focus_ms: r.get(11)?,
        })
    }

    pub fn list_tasks(&self, user_id: &str, include_done_since: i64) -> AppResult<Vec<Task>> {
        let conn = self.conn();
        let sql = format!(
            "SELECT {} FROM tasks t WHERE t.user_id = ?1 AND (t.done = 0 OR t.done_at >= ?2) ORDER BY t.done, t.position, t.created_at",
            Self::TASK_COLS
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![user_id, include_done_since], Self::task_from_row)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_task(&self, user_id: &str, id: &str) -> AppResult<Task> {
        let sql = format!("SELECT {} FROM tasks t WHERE t.user_id = ?1 AND t.id = ?2", Self::TASK_COLS);
        Ok(self.conn().query_row(&sql, params![user_id, id], Self::task_from_row)?)
    }

    pub fn upsert_task(&self, user_id: &str, t: &Task) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO tasks (id, user_id, subject_id, title, notes, estimate, done, done_at, due, position, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET subject_id = excluded.subject_id, title = excluded.title, notes = excluded.notes,
               estimate = excluded.estimate, done = excluded.done, done_at = excluded.done_at, due = excluded.due,
               position = excluded.position
             WHERE tasks.user_id = excluded.user_id",
            params![
                t.id,
                user_id,
                t.subject_id,
                t.title,
                t.notes,
                t.estimate,
                t.done,
                t.done_at,
                t.due,
                t.position,
                t.created_at
            ],
        )?;
        Ok(())
    }

    pub fn delete_task(&self, user_id: &str, id: &str) -> AppResult<()> {
        let n = self.conn().execute("DELETE FROM tasks WHERE user_id = ? AND id = ?", params![user_id, id])?;
        if n == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    pub fn max_task_position(&self, user_id: &str) -> AppResult<f64> {
        Ok(self
            .conn()
            .query_row("SELECT COALESCE(MAX(position), 0) FROM tasks WHERE user_id = ?", [user_id], |r| r.get(0))?)
    }

    // --- exams --------------------------------------------------------------

    const EXAM_COLS: &'static str = "e.id, e.subject_id, e.title, e.date, e.target_hours, e.created_at,
        (SELECT COALESCE(SUM(focus_ms), 0) FROM blocks b WHERE b.user_id = e.user_id AND b.phase = 'pomodoro'
           AND b.started_at >= e.created_at AND (e.subject_id IS NULL OR b.subject_id = e.subject_id))";

    fn exam_from_row(r: &Row) -> rusqlite::Result<Exam> {
        Ok(Exam {
            id: r.get(0)?,
            subject_id: r.get(1)?,
            title: r.get(2)?,
            date: r.get(3)?,
            target_hours: r.get(4)?,
            created_at: r.get(5)?,
            focus_ms: r.get(6)?,
        })
    }

    pub fn list_exams(&self, user_id: &str) -> AppResult<Vec<Exam>> {
        let conn = self.conn();
        let sql = format!("SELECT {} FROM exams e WHERE e.user_id = ?1 ORDER BY e.date", Self::EXAM_COLS);
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([user_id], Self::exam_from_row)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_exam(&self, user_id: &str, id: &str) -> AppResult<Exam> {
        let sql = format!("SELECT {} FROM exams e WHERE e.user_id = ?1 AND e.id = ?2", Self::EXAM_COLS);
        Ok(self.conn().query_row(&sql, params![user_id, id], Self::exam_from_row)?)
    }

    pub fn upsert_exam(&self, user_id: &str, e: &Exam) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO exams (id, user_id, subject_id, title, date, target_hours, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET subject_id = excluded.subject_id, title = excluded.title, date = excluded.date,
               target_hours = excluded.target_hours
             WHERE exams.user_id = excluded.user_id",
            params![e.id, user_id, e.subject_id, e.title, e.date, e.target_hours, e.created_at],
        )?;
        Ok(())
    }

    pub fn delete_exam(&self, user_id: &str, id: &str) -> AppResult<()> {
        let n = self.conn().execute("DELETE FROM exams WHERE user_id = ? AND id = ?", params![user_id, id])?;
        if n == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    // --- distractions -------------------------------------------------------

    pub fn list_distractions(&self, user_id: &str) -> AppResult<Vec<Distraction>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, block_id, text, resolved, created_at FROM distractions WHERE user_id = ?
             ORDER BY resolved, created_at DESC LIMIT 200",
        )?;
        let rows = stmt
            .query_map([user_id], |r| {
                Ok(Distraction { id: r.get(0)?, block_id: r.get(1)?, text: r.get(2)?, resolved: r.get(3)?, created_at: r.get(4)? })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_distraction(&self, user_id: &str, id: &str) -> AppResult<Distraction> {
        Ok(self.conn().query_row(
            "SELECT id, block_id, text, resolved, created_at FROM distractions WHERE user_id = ? AND id = ?",
            params![user_id, id],
            |r| Ok(Distraction { id: r.get(0)?, block_id: r.get(1)?, text: r.get(2)?, resolved: r.get(3)?, created_at: r.get(4)? }),
        )?)
    }

    pub fn upsert_distraction(&self, user_id: &str, d: &Distraction) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO distractions (id, user_id, block_id, text, resolved, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET text = excluded.text, resolved = excluded.resolved
             WHERE distractions.user_id = excluded.user_id",
            params![d.id, user_id, d.block_id, d.text, d.resolved, d.created_at],
        )?;
        Ok(())
    }

    pub fn delete_distraction(&self, user_id: &str, id: &str) -> AppResult<()> {
        let n = self.conn().execute("DELETE FROM distractions WHERE user_id = ? AND id = ?", params![user_id, id])?;
        if n == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }

    // --- push subscriptions -------------------------------------------------

    pub fn save_push(&self, user_id: &str, token_id: &str, endpoint: &str, json: &str, now: i64) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO push_subscriptions (endpoint, user_id, token_id, json, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, token_id = excluded.token_id, json = excluded.json",
            params![endpoint, user_id, token_id, json, now],
        )?;
        Ok(())
    }

    pub fn push_subscriptions(&self, user_id: &str) -> AppResult<Vec<(String, String)>> {
        let conn = self.conn();
        let mut stmt = conn.prepare("SELECT endpoint, json FROM push_subscriptions WHERE user_id = ?")?;
        let rows = stmt.query_map([user_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn delete_push(&self, endpoint: &str) -> AppResult<()> {
        self.conn().execute("DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint])?;
        Ok(())
    }

    pub fn delete_push_for_user(&self, user_id: &str, endpoint: &str) -> AppResult<()> {
        self.conn().execute("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?", params![endpoint, user_id])?;
        Ok(())
    }

    pub fn has_push_for_token(&self, user_id: &str, token_id: &str) -> AppResult<bool> {
        let n: i64 = self.conn().query_row(
            "SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ? AND token_id = ?",
            params![user_id, token_id],
            |r| r.get(0),
        )?;
        Ok(n > 0)
    }

    // --- webhooks -----------------------------------------------------------

    pub fn list_webhooks(&self, user_id: &str) -> AppResult<Vec<Webhook>> {
        let conn = self.conn();
        let mut stmt =
            conn.prepare("SELECT id, url, events, secret, enabled, created_at FROM webhooks WHERE user_id = ? ORDER BY created_at")?;
        let rows = stmt
            .query_map([user_id], |r| {
                let events: String = r.get(2)?;
                Ok(Webhook {
                    id: r.get(0)?,
                    url: r.get(1)?,
                    events: events.split(',').filter(|s| !s.is_empty()).map(String::from).collect(),
                    secret: r.get(3)?,
                    enabled: r.get(4)?,
                    created_at: r.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn insert_webhook(&self, user_id: &str, w: &Webhook) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO webhooks (id, user_id, url, events, secret, enabled, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![w.id, user_id, w.url, w.events.join(","), w.secret, w.enabled, w.created_at],
        )?;
        Ok(())
    }

    pub fn delete_webhook(&self, user_id: &str, id: &str) -> AppResult<()> {
        let n = self.conn().execute("DELETE FROM webhooks WHERE user_id = ? AND id = ?", params![user_id, id])?;
        if n == 0 {
            return Err(AppError::NotFound);
        }
        Ok(())
    }
}
