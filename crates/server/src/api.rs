//! REST + WebSocket API.

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use time_engine::stats::{self, Report, Streak};
use time_engine::{new_id, Command, Phase, Settings, MINUTE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::auth::{self, AuthUser};
use crate::db::{Distraction, Exam, Subject, Task, User, Webhook};
use crate::error::{AppError, AppResult};
use crate::hub::{Mode, Snapshot};
use crate::{now_ms, webhook, AppState, Signup};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/health", get(|| async { Json(json!({ "ok": true })) }))
        .route("/api/config", get(config))
        .route("/api/auth/register", post(register))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/password", post(change_password))
        .route("/api/me", get(me))
        .route("/api/devices", get(list_devices).post(create_device))
        .route("/api/devices/{id}", delete(delete_device))
        .route("/api/timer", get(timer).post(timer_command))
        .route("/api/timer/{action}", post(timer_action))
        .route("/api/settings", get(get_settings).put(put_settings))
        .route("/api/subjects", get(list_subjects).post(create_subject))
        .route("/api/subjects/{id}", patch(update_subject).delete(delete_subject))
        .route("/api/tasks", get(list_tasks).post(create_task))
        .route("/api/tasks/{id}", patch(update_task).delete(delete_task))
        .route("/api/exams", get(list_exams).post(create_exam))
        .route("/api/exams/{id}", patch(update_exam).delete(delete_exam))
        .route("/api/distractions", get(list_distractions).post(create_distraction))
        .route("/api/distractions/{id}", patch(update_distraction).delete(delete_distraction))
        .route("/api/blocks", get(list_blocks))
        .route("/api/blocks/{id}", patch(update_block).delete(delete_block))
        .route("/api/stats", get(get_stats))
        .route("/api/stats/summary", get(stats_summary))
        .route("/api/export/blocks.csv", get(export_csv))
        .route("/api/export/all.json", get(export_json))
        .route("/api/push/subscribe", post(push_subscribe))
        .route("/api/push/unsubscribe", post(push_unsubscribe))
        .route("/api/push/test", post(push_test))
        .route("/api/webhooks", get(list_webhooks).post(create_webhook))
        .route("/api/webhooks/{id}", delete(delete_webhook))
        .route("/api/webhooks/{id}/test", post(test_webhook))
        .route("/api/ws", get(ws))
        .route("/api/demo", post(load_demo).delete(remove_demo))
        .route("/api/sync", get(sync))
        .route("/api/cron/tick", get(cron_tick).post(cron_tick))
        .route("/api/cron/tick/{user}/{key}", get(wake_user).post(wake_user))
}

// ---------------------------------------------------------------------------
// Config & auth
// ---------------------------------------------------------------------------

async fn config(State(app): State<AppState>) -> AppResult<Json<Value>> {
    Ok(Json(json!({
        "name": "time",
        "version": env!("CARGO_PKG_VERSION"),
        "signup_allowed": signup_allowed(&app).await?,
        "vapid_public_key": app.push.public_key,
        // Serverless hosts (Vercel) can't keep WebSockets open: clients poll /api/sync.
        "realtime": if app.hub.mode() == Mode::Serverless { "poll" } else { "websocket" },
        "server_time": now_ms(),
    })))
}

async fn signup_allowed(app: &AppState) -> AppResult<bool> {
    Ok(match app.signup {
        Signup::Open => true,
        Signup::Closed => false,
        Signup::First => app.db.user_count().await? == 0,
    })
}

#[derive(Deserialize)]
struct Credentials {
    username: String,
    password: String,
    #[serde(default)]
    device_name: Option<String>,
    #[serde(default)]
    device_kind: Option<String>,
    /// Browser timezone, used as the default for statistics on sign-up.
    #[serde(default)]
    timezone: Option<String>,
}

#[derive(Serialize)]
struct Session {
    token: String,
    user: User,
}

async fn issue_token(app: &AppState, user_id: &str, name: Option<String>, kind: Option<String>) -> AppResult<String> {
    let token = auth::new_token();
    let name = name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "Unnamed device".into());
    let kind = kind.filter(|k| ["web", "gnome", "cli", "other"].contains(&k.as_str())).unwrap_or_else(|| "web".into());
    app.db.insert_token(&new_id(), &auth::hash_token(&token), user_id, truncate(&name, 60), &kind, now_ms()).await?;
    Ok(token)
}

fn truncate(s: &str, max: usize) -> &str {
    match s.char_indices().nth(max) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

async fn register(State(app): State<AppState>, Json(c): Json<Credentials>) -> AppResult<Json<Session>> {
    if !signup_allowed(&app).await? {
        return Err(AppError::Forbidden("sign-up is closed on this server".into()));
    }
    let username = c.username.trim().to_string();
    auth::validate_credentials(&username, &c.password)?;
    let hash = auth::hash_password(&c.password)?;
    let user = User { id: new_id(), username, created_at: now_ms() };
    app.db.create_user(&user, &hash).await?;
    if let Some(tz) = c.timezone.filter(|tz| tz.parse::<chrono_tz::Tz>().is_ok()) {
        let settings = Settings { timezone: tz, ..Settings::default() };
        app.hub.update_settings(&user.id, settings).await?;
    }
    let token = issue_token(&app, &user.id, c.device_name, c.device_kind).await?;
    Ok(Json(Session { token, user }))
}

async fn login(State(app): State<AppState>, Json(c): Json<Credentials>) -> AppResult<Json<Session>> {
    let now = now_ms();
    let username = c.username.trim().to_string();
    app.limiter.check(&username, now)?;
    let found = app.db.user_by_name(&username).await?;
    let verified = match &found {
        Some((_, hash)) => {
            let (password, hash) = (c.password.clone(), hash.clone());
            tokio::task::spawn_blocking(move || auth::verify_password(&password, &hash)).await.unwrap_or(false)
        }
        None => {
            // Spend the same time as a real check so usernames can't be probed.
            let password = c.password.clone();
            let _ = tokio::task::spawn_blocking(move || auth::hash_password(&password)).await;
            false
        }
    };
    match found {
        Some((user, _)) if verified => {
            app.limiter.succeed(&username);
            let token = issue_token(&app, &user.id, c.device_name, c.device_kind).await?;
            Ok(Json(Session { token, user }))
        }
        _ => {
            app.limiter.fail(&username, now);
            Err(AppError::Unauthorized("wrong username or password".into()))
        }
    }
}

async fn logout(State(app): State<AppState>, auth: AuthUser) -> AppResult<StatusCode> {
    app.db.delete_token(&auth.user_id, &auth.token_id).await?;
    auth::forget_tokens(&auth.user_id);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct PasswordChange {
    old_password: String,
    new_password: String,
    #[serde(default)]
    sign_out_others: bool,
}

async fn change_password(State(app): State<AppState>, auth: AuthUser, Json(p): Json<PasswordChange>) -> AppResult<StatusCode> {
    let (user, hash) = app.db.user_by_id(&auth.user_id).await?;
    if !auth::verify_password(&p.old_password, &hash) {
        return Err(AppError::Unauthorized("current password is wrong".into()));
    }
    auth::validate_credentials(&user.username, &p.new_password)?;
    app.db.set_password(&auth.user_id, &auth::hash_password(&p.new_password)?).await?;
    if p.sign_out_others {
        app.db.delete_other_tokens(&auth.user_id, &auth.token_id).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn me(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Value>> {
    // One database round trip for everything the app needs at start.
    let (user, stored, push) = app.db.me_bundle(&auth.user_id, &auth.token_id).await?;
    let settings = match app.hub.mode() {
        Mode::Persistent => app.hub.settings(&auth.user_id).await?,
        Mode::Serverless => stored.sanitized(),
    };
    Ok(Json(json!({ "user": user, "token_id": auth.token_id, "settings": settings, "push_enabled_here": push })))
}

async fn list_devices(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Value>> {
    let devices = app.db.list_devices(&auth.user_id).await?;
    Ok(Json(json!({ "devices": devices, "current": auth.token_id })))
}

#[derive(Deserialize)]
struct NewDevice {
    name: String,
    #[serde(default)]
    kind: Option<String>,
}

/// Create a token for another device (GNOME extension, CLI, a friend's... no, yours).
async fn create_device(State(app): State<AppState>, auth: AuthUser, Json(d): Json<NewDevice>) -> AppResult<Json<Value>> {
    let token = issue_token(&app, &auth.user_id, Some(d.name), d.kind).await?;
    Ok(Json(json!({ "token": token })))
}

async fn delete_device(State(app): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> AppResult<StatusCode> {
    app.db.delete_token(&auth.user_id, &id).await?;
    auth::forget_tokens(&auth.user_id);
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Timer
// ---------------------------------------------------------------------------

async fn timer(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Snapshot>> {
    Ok(Json(app.hub.snapshot(&auth.user_id).await?))
}

#[derive(Deserialize)]
struct TimedCommand {
    #[serde(flatten)]
    command: Command,
    /// When the button was pressed (offline replay), ms since epoch.
    #[serde(default)]
    at: Option<i64>,
}

/// One command, or a device's whole outbox as a list (oldest first), replayed
/// in one go. In a list, a command the server can't take is dropped on its
/// own, as it would be if sent alone.
async fn timer_command(State(app): State<AppState>, auth: AuthUser, Json(body): Json<Value>) -> AppResult<Json<Snapshot>> {
    let taps = match body {
        Value::Array(items) => {
            let mut taps = Vec::with_capacity(items.len());
            for item in items {
                let Ok(c) = serde_json::from_value::<TimedCommand>(item) else { continue };
                if validate_focus(&app, &auth, &c.command).await.is_ok() {
                    taps.push((c.command, c.at));
                }
            }
            taps
        }
        one => {
            let c: TimedCommand = serde_json::from_value(one).map_err(|e| AppError::bad(e.to_string()))?;
            validate_focus(&app, &auth, &c.command).await?;
            vec![(c.command, c.at)]
        }
    };
    Ok(Json(app.hub.commands(&auth.user_id, taps).await?))
}

async fn validate_focus(app: &AppState, auth: &AuthUser, cmd: &Command) -> AppResult<()> {
    if let Command::SetFocus { subject_id, task_id } = cmd {
        if let Some(id) = subject_id.as_deref().filter(|s| !s.is_empty()) {
            app.db.get_subject(&auth.user_id, id).await.map_err(|_| AppError::bad("unknown subject"))?;
        }
        if let Some(id) = task_id.as_deref().filter(|s| !s.is_empty()) {
            app.db.get_task(&auth.user_id, id).await.map_err(|_| AppError::bad("unknown task"))?;
        }
    }
    Ok(())
}

#[derive(Deserialize, Default)]
struct ActionParams {
    phase: Option<String>,
    minutes: Option<f64>,
}

/// Convenience endpoints for scripts and keyboard shortcuts:
/// `POST /api/timer/toggle`, `/api/timer/extend?minutes=5`, `/api/timer/start?phase=long_break`.
async fn timer_action(
    State(app): State<AppState>,
    auth: AuthUser,
    Path(action): Path<String>,
    Query(p): Query<ActionParams>,
) -> AppResult<Json<Snapshot>> {
    let phase = match p.phase.as_deref() {
        Some(s) => Some(Phase::parse(s).ok_or_else(|| AppError::bad("unknown phase"))?),
        None => None,
    };
    let ms = (p.minutes.unwrap_or(1.0) * MINUTE as f64) as i64;
    let cmd = match action.as_str() {
        "start" => Command::Start { phase },
        "pause" => Command::Pause,
        "resume" => Command::Resume,
        "toggle" => Command::Toggle,
        "stop" => Command::Stop,
        "skip" => Command::Skip,
        "reset" => Command::Reset,
        "extend" => Command::Extend { ms },
        "shorten" => Command::Extend { ms: -ms },
        "rewind" => Command::Rewind { ms },
        _ => return Err(AppError::NotFound),
    };
    Ok(Json(app.hub.command(&auth.user_id, cmd, None).await?))
}

async fn get_settings(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Settings>> {
    Ok(Json(app.hub.settings(&auth.user_id).await?))
}

async fn put_settings(State(app): State<AppState>, auth: AuthUser, Json(patch): Json<Value>) -> AppResult<Json<Settings>> {
    // Accept partial updates: merge onto the current settings.
    let current = serde_json::to_value(app.hub.settings(&auth.user_id).await?).map_err(anyhow::Error::from)?;
    let merged = merge(current, patch, &[]);
    let settings: Settings = serde_json::from_value(merged)?;
    Ok(Json(app.hub.update_settings(&auth.user_id, settings).await?))
}

/// Shallow JSON merge; `protected` keys keep their current value.
fn merge(mut base: Value, patch: Value, protected: &[&str]) -> Value {
    if let (Some(b), Value::Object(p)) = (base.as_object_mut(), patch) {
        for (k, v) in p {
            if !protected.contains(&k.as_str()) && b.contains_key(&k) {
                b.insert(k, v);
            }
        }
    }
    base
}

const PROTECTED: &[&str] = &["id", "created_at", "pomodoros", "focus_ms", "block_id"];

fn apply_patch<T: Serialize + for<'de> Deserialize<'de>>(current: &T, patch: Value) -> AppResult<T> {
    let base = serde_json::to_value(current).map_err(anyhow::Error::from)?;
    Ok(serde_json::from_value(merge(base, patch, PROTECTED))?)
}

fn clean_text(s: &str, max: usize, what: &str) -> AppResult<String> {
    let s = s.trim();
    if s.is_empty() {
        return Err(AppError::bad(format!("{what} can't be empty")));
    }
    Ok(truncate(s, max).to_string())
}

fn valid_date(s: &str) -> AppResult<()> {
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").map(|_| ()).map_err(|_| AppError::bad("dates use YYYY-MM-DD"))
}

fn valid_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

// ---------------------------------------------------------------------------
// Subjects
// ---------------------------------------------------------------------------

async fn list_subjects(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Vec<Subject>>> {
    Ok(Json(app.db.list_subjects(&auth.user_id).await?))
}

fn check_subject(s: &mut Subject) -> AppResult<()> {
    s.name = clean_text(&s.name, 60, "name")?;
    if !valid_color(&s.color) {
        return Err(AppError::bad("color must look like #a1b2c3"));
    }
    Ok(())
}

async fn create_subject(State(app): State<AppState>, auth: AuthUser, Json(mut s): Json<Subject>) -> AppResult<Json<Subject>> {
    s.id = new_id();
    s.created_at = now_ms();
    check_subject(&mut s)?;
    app.db.upsert_subject(&auth.user_id, &s).await?;
    app.hub.notify_data(&auth.user_id, "subjects").await;
    Ok(Json(s))
}

async fn update_subject(
    State(app): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(patch): Json<Value>,
) -> AppResult<Json<Subject>> {
    let current = app.db.get_subject(&auth.user_id, &id).await?;
    let mut s = apply_patch(&current, patch)?;
    check_subject(&mut s)?;
    app.db.upsert_subject(&auth.user_id, &s).await?;
    app.hub.notify_data(&auth.user_id, "subjects").await;
    Ok(Json(s))
}

async fn delete_subject(State(app): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> AppResult<StatusCode> {
    app.db.delete_subject(&auth.user_id, &id).await?;
    if app.hub.snapshot(&auth.user_id).await?.state.subject_id.as_deref() == Some(id.as_str()) {
        let task_id = app.hub.snapshot(&auth.user_id).await?.state.task_id;
        app.hub.command(&auth.user_id, Command::SetFocus { subject_id: None, task_id }, None).await?;
    }
    app.hub.notify_data(&auth.user_id, "subjects").await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct TaskQuery {
    /// Also return tasks completed within this many days (default 7).
    done_days: Option<i64>,
}

async fn list_tasks(State(app): State<AppState>, auth: AuthUser, Query(q): Query<TaskQuery>) -> AppResult<Json<Vec<Task>>> {
    let since = now_ms() - q.done_days.unwrap_or(7).clamp(0, 3650) * 24 * 60 * MINUTE;
    Ok(Json(app.db.list_tasks(&auth.user_id, since).await?))
}

async fn check_task(app: &AppState, user_id: &str, t: &mut Task) -> AppResult<()> {
    t.title = clean_text(&t.title, 200, "title")?;
    t.notes = truncate(t.notes.trim(), 4000).to_string();
    t.estimate = t.estimate.clamp(0, 50);
    if let Some(due) = t.due.as_deref().filter(|d| !d.is_empty()) {
        valid_date(due)?;
    } else {
        t.due = None;
    }
    if let Some(sid) = t.subject_id.as_deref().filter(|s| !s.is_empty()) {
        app.db.get_subject(user_id, sid).await.map_err(|_| AppError::bad("unknown subject"))?;
    } else {
        t.subject_id = None;
    }
    Ok(())
}

async fn create_task(State(app): State<AppState>, auth: AuthUser, Json(mut t): Json<Task>) -> AppResult<Json<Task>> {
    t.id = new_id();
    t.created_at = now_ms();
    t.done_at = if t.done { Some(t.created_at) } else { None };
    check_task(&app, &auth.user_id, &mut t).await?;
    let saved = app.db.save_task(&auth.user_id, &t).await?;
    app.hub.notify_data(&auth.user_id, "tasks").await;
    Ok(Json(saved))
}

async fn update_task(
    State(app): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(patch): Json<Value>,
) -> AppResult<Json<Task>> {
    let current = app.db.get_task(&auth.user_id, &id).await?;
    let mut t = apply_patch(&current, patch)?;
    if t.done && !current.done {
        t.done_at = Some(now_ms());
    } else if !t.done {
        t.done_at = None;
    }
    check_task(&app, &auth.user_id, &mut t).await?;
    let saved = app.db.save_task(&auth.user_id, &t).await?;
    // Finishing the task you're focusing on clears it from the timer.
    if t.done {
        let snap = app.hub.snapshot(&auth.user_id).await?;
        if snap.state.task_id.as_deref() == Some(id.as_str()) {
            app.hub.command(&auth.user_id, Command::SetFocus { subject_id: snap.state.subject_id, task_id: None }, None).await?;
        }
    }
    app.hub.notify_data(&auth.user_id, "tasks").await;
    Ok(Json(saved))
}

async fn delete_task(State(app): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> AppResult<StatusCode> {
    app.db.delete_task(&auth.user_id, &id).await?;
    let snap = app.hub.snapshot(&auth.user_id).await?;
    if snap.state.task_id.as_deref() == Some(id.as_str()) {
        app.hub.command(&auth.user_id, Command::SetFocus { subject_id: snap.state.subject_id, task_id: None }, None).await?;
    }
    app.hub.notify_data(&auth.user_id, "tasks").await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Exams
// ---------------------------------------------------------------------------

async fn list_exams(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Vec<Exam>>> {
    Ok(Json(app.db.list_exams(&auth.user_id).await?))
}

async fn check_exam(app: &AppState, user_id: &str, e: &mut Exam) -> AppResult<()> {
    e.title = clean_text(&e.title, 120, "title")?;
    valid_date(&e.date)?;
    if !e.target_hours.is_finite() {
        e.target_hours = 0.0;
    }
    e.target_hours = e.target_hours.clamp(0.0, 2000.0);
    if let Some(sid) = e.subject_id.as_deref().filter(|s| !s.is_empty()) {
        app.db.get_subject(user_id, sid).await.map_err(|_| AppError::bad("unknown subject"))?;
    } else {
        e.subject_id = None;
    }
    Ok(())
}

async fn create_exam(State(app): State<AppState>, auth: AuthUser, Json(mut e): Json<Exam>) -> AppResult<Json<Exam>> {
    e.id = new_id();
    e.created_at = now_ms();
    check_exam(&app, &auth.user_id, &mut e).await?;
    app.db.upsert_exam(&auth.user_id, &e).await?;
    app.hub.notify_data(&auth.user_id, "exams").await;
    Ok(Json(app.db.get_exam(&auth.user_id, &e.id).await?))
}

async fn update_exam(
    State(app): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(patch): Json<Value>,
) -> AppResult<Json<Exam>> {
    let current = app.db.get_exam(&auth.user_id, &id).await?;
    let mut e = apply_patch(&current, patch)?;
    check_exam(&app, &auth.user_id, &mut e).await?;
    app.db.upsert_exam(&auth.user_id, &e).await?;
    app.hub.notify_data(&auth.user_id, "exams").await;
    Ok(Json(app.db.get_exam(&auth.user_id, &id).await?))
}

async fn delete_exam(State(app): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> AppResult<StatusCode> {
    app.db.delete_exam(&auth.user_id, &id).await?;
    app.hub.notify_data(&auth.user_id, "exams").await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Distractions ("jot it down and get back to work")
// ---------------------------------------------------------------------------

async fn list_distractions(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Vec<Distraction>>> {
    Ok(Json(app.db.list_distractions(&auth.user_id).await?))
}

async fn create_distraction(
    State(app): State<AppState>,
    auth: AuthUser,
    Json(mut d): Json<Distraction>,
) -> AppResult<Json<Distraction>> {
    d.id = new_id();
    d.created_at = now_ms();
    d.text = clean_text(&d.text, 500, "text")?;
    let snap = app.hub.snapshot(&auth.user_id).await?;
    d.block_id = snap.state.is_active().then(|| snap.state.block_id.clone());
    app.db.upsert_distraction(&auth.user_id, &d).await?;
    app.hub.notify_data(&auth.user_id, "distractions").await;
    Ok(Json(d))
}

async fn update_distraction(
    State(app): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(patch): Json<Value>,
) -> AppResult<Json<Distraction>> {
    let current = app.db.get_distraction(&auth.user_id, &id).await?;
    let mut d = apply_patch(&current, patch)?;
    d.text = clean_text(&d.text, 500, "text")?;
    app.db.upsert_distraction(&auth.user_id, &d).await?;
    app.hub.notify_data(&auth.user_id, "distractions").await;
    Ok(Json(d))
}

async fn delete_distraction(State(app): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> AppResult<StatusCode> {
    app.db.delete_distraction(&auth.user_id, &id).await?;
    app.hub.notify_data(&auth.user_id, "distractions").await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// History & statistics
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct RangeQuery {
    from: Option<String>,
    to: Option<String>,
}

fn parse_range(settings: &Settings, q: &RangeQuery, default_days: i64) -> AppResult<(chrono::NaiveDate, chrono::NaiveDate)> {
    let today = stats::local_date(now_ms(), settings.tz());
    let parse = |s: &str| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| AppError::bad("dates use YYYY-MM-DD"));
    let to = match q.to.as_deref() {
        Some(s) => parse(s)?,
        None => today,
    };
    let from = match q.from.as_deref() {
        Some(s) => parse(s)?,
        None => to - chrono::Duration::days(default_days - 1),
    };
    if from > to || (to - from).num_days() > 3700 {
        return Err(AppError::bad("invalid date range"));
    }
    Ok((from, to))
}

async fn list_blocks(State(app): State<AppState>, auth: AuthUser, Query(q): Query<RangeQuery>) -> AppResult<Json<Value>> {
    let settings = app.hub.settings(&auth.user_id).await?;
    let (from, to) = parse_range(&settings, &q, 1)?;
    let (start, end) = stats::range_bounds(from, to, settings.tz());
    Ok(Json(json!({ "blocks": app.db.blocks_between(&auth.user_id, start, end).await? })))
}

#[derive(Deserialize)]
struct BlockPatch {
    note: Option<String>,
    rating: Option<u8>,
    #[serde(default, deserialize_with = "double_option")]
    subject_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    task_id: Option<Option<String>>,
}

/// Distinguish "field absent" (None) from "field set to null" (Some(None)).
fn double_option<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Ok(Some(Option::<String>::deserialize(d)?))
}

async fn update_block(
    State(app): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(p): Json<BlockPatch>,
) -> AppResult<StatusCode> {
    let note = p.note.map(|n| truncate(n.trim(), 2000).to_string());
    app.db.update_block_meta(&auth.user_id, &id, note, p.rating, p.subject_id, p.task_id).await?;
    app.hub.notify_data(&auth.user_id, "blocks").await;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_block(State(app): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> AppResult<StatusCode> {
    app.db.delete_block(&auth.user_id, &id).await?;
    app.hub.notify_data(&auth.user_id, "blocks").await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
struct StatsResponse {
    report: Report,
    streak: Streak,
    goal_ms: i64,
    today: chrono::NaiveDate,
    today_focus_ms: i64,
    /// Daily focus for the last year (heatmap).
    heatmap: Vec<(chrono::NaiveDate, i64)>,
}

async fn get_stats(State(app): State<AppState>, auth: AuthUser, Query(q): Query<RangeQuery>) -> AppResult<Json<StatsResponse>> {
    let settings = app.hub.settings(&auth.user_id).await?;
    let tz = settings.tz();
    let (from, to) = parse_range(&settings, &q, 7)?;
    let today = stats::local_date(now_ms(), tz);
    let year_ago = today - chrono::Duration::days(370);
    let fetch_from = from.min(year_ago);
    let fetch_to = to.max(today);
    let (start, end) = stats::range_bounds(fetch_from, fetch_to, tz);
    let records: Vec<_> = app.db.blocks_between(&auth.user_id, start, end).await?.into_iter().map(|r| r.record).collect();
    let report = stats::build_report(&records, tz, from, to);
    let daily = stats::daily_focus(&records, tz);
    let goal_ms = settings.daily_goal_mins as i64 * MINUTE;
    let streak = stats::streaks(&daily, goal_ms, today);
    let heatmap = daily.range(year_ago..=today).map(|(d, ms)| (*d, *ms)).collect();
    Ok(Json(StatsResponse { report, streak, goal_ms, today, today_focus_ms: daily.get(&today).copied().unwrap_or(0), heatmap }))
}

/// Small payload for panel indicators: today's focus, goal, streak.
async fn stats_summary(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Value>> {
    let settings = app.hub.settings(&auth.user_id).await?;
    let tz = settings.tz();
    let today = stats::local_date(now_ms(), tz);
    let (start, end) = stats::range_bounds(today - chrono::Duration::days(400), today, tz);
    let records: Vec<_> = app.db.blocks_between(&auth.user_id, start, end).await?.into_iter().map(|r| r.record).collect();
    let daily = stats::daily_focus(&records, tz);
    let goal_ms = settings.daily_goal_mins as i64 * MINUTE;
    let report = stats::build_report(&records, tz, today, today);
    Ok(Json(json!({
        "today": today,
        "today_focus_ms": daily.get(&today).copied().unwrap_or(0),
        "today_pomodoros": report.pomodoros,
        "goal_ms": goal_ms,
        "streak": stats::streaks(&daily, goal_ms, today),
    })))
}

async fn export_csv(State(app): State<AppState>, auth: AuthUser) -> AppResult<Response> {
    let settings = app.hub.settings(&auth.user_id).await?;
    let tz = settings.tz();
    let subjects: std::collections::HashMap<String, String> =
        app.db.list_subjects(&auth.user_id).await?.into_iter().map(|s| (s.id, s.name)).collect();
    let tasks: std::collections::HashMap<String, String> =
        app.db.list_tasks(&auth.user_id, 0).await?.into_iter().map(|t| (t.id, t.title)).collect();
    let rows = app.db.blocks_between(&auth.user_id, 0, i64::MAX).await?;
    let esc = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
    let mut out = String::from(
        "started,ended,phase,focus_minutes,paused_minutes,intended_minutes,completed,interruptions,subject,task,rating,note,end_reason\n",
    );
    for r in rows {
        let fmt = |ts: i64| {
            use chrono::TimeZone;
            tz.timestamp_millis_opt(ts).single().map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string()).unwrap_or_default()
        };
        let rec = &r.record;
        out.push_str(&format!(
            "{},{},{},{:.2},{:.2},{:.2},{},{},{},{},{},{},{}\n",
            fmt(rec.started_at),
            fmt(rec.ended_at),
            rec.phase.as_str(),
            rec.focus_ms as f64 / MINUTE as f64,
            rec.paused_ms as f64 / MINUTE as f64,
            rec.intended_ms as f64 / MINUTE as f64,
            rec.completed,
            rec.interruptions,
            esc(rec.subject_id.as_ref().and_then(|id| subjects.get(id)).map(String::as_str).unwrap_or("")),
            esc(rec.task_id.as_ref().and_then(|id| tasks.get(id)).map(String::as_str).unwrap_or("")),
            r.rating.map(|x| x.to_string()).unwrap_or_default(),
            esc(r.note.as_deref().unwrap_or("")),
            r.reason.as_deref().unwrap_or(""),
        ));
    }
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"time-sessions.csv\""),
        ],
        out,
    )
        .into_response())
}

async fn export_json(State(app): State<AppState>, auth: AuthUser) -> AppResult<Response> {
    let (user, _) = app.db.user_by_id(&auth.user_id).await?;
    let body = json!({
        "exported_at": now_ms(),
        "user": user,
        "settings": app.hub.settings(&auth.user_id).await?,
        "subjects": app.db.list_subjects(&auth.user_id).await?,
        "tasks": app.db.list_tasks(&auth.user_id, 0).await?,
        "exams": app.db.list_exams(&auth.user_id).await?,
        "distractions": app.db.list_distractions(&auth.user_id).await?,
        "blocks": app.db.blocks_between(&auth.user_id, 0, i64::MAX).await?,
    });
    Ok((
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"time-export.json\""),
        ],
        body.to_string(),
    )
        .into_response())
}

// ---------------------------------------------------------------------------
// Push & webhooks
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct PushSubscribe {
    subscription: Value,
}

async fn push_subscribe(State(app): State<AppState>, auth: AuthUser, Json(p): Json<PushSubscribe>) -> AppResult<StatusCode> {
    // Validate by parsing it the way we'll use it.
    let json = p.subscription.to_string();
    serde_json::from_str::<web_push_native::WebPushBuilder>(&json).map_err(|e| AppError::bad(format!("bad subscription: {e}")))?;
    let endpoint = p.subscription.get("endpoint").and_then(|e| e.as_str()).ok_or_else(|| AppError::bad("missing endpoint"))?;
    if !endpoint.starts_with("https://") {
        return Err(AppError::bad("push endpoint must be https"));
    }
    app.db.save_push(&auth.user_id, &auth.token_id, endpoint, &json, now_ms()).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct PushUnsubscribe {
    endpoint: String,
}

async fn push_unsubscribe(State(app): State<AppState>, auth: AuthUser, Json(p): Json<PushUnsubscribe>) -> AppResult<StatusCode> {
    app.db.delete_push_for_user(&auth.user_id, &p.endpoint).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn push_test(State(app): State<AppState>, auth: AuthUser) -> AppResult<StatusCode> {
    let n = crate::push::Notification {
        title: "time notifications work ✅".into(),
        body: "You'll be notified here when a focus block or break ends.".into(),
        tag: "time-test".into(),
        kind: "test".into(),
        ..Default::default()
    };
    app.push.send_to_user(&app.db, &auth.user_id, &n).await;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_webhooks(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Vec<Webhook>>> {
    Ok(Json(app.db.list_webhooks(&auth.user_id).await?))
}

async fn create_webhook(State(app): State<AppState>, auth: AuthUser, Json(mut w): Json<Webhook>) -> AppResult<Json<Webhook>> {
    webhook::validate_url(&w.url, app.hub.allow_private_webhooks()).map_err(AppError::BadRequest)?;
    if app.db.list_webhooks(&auth.user_id).await?.len() >= 20 {
        return Err(AppError::bad("too many webhooks"));
    }
    w.id = new_id();
    w.created_at = now_ms();
    w.events.retain(|e| !e.trim().is_empty());
    if w.events.is_empty() {
        w.events = vec!["*".into()];
    }
    if w.secret.is_empty() {
        w.secret = auth::new_token().replacen("time_", "whsec_", 1);
    }
    app.db.insert_webhook(&auth.user_id, &w).await?;
    Ok(Json(w))
}

async fn delete_webhook(State(app): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> AppResult<StatusCode> {
    app.db.delete_webhook(&auth.user_id, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn test_webhook(State(app): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    let hook = app.db.list_webhooks(&auth.user_id).await?.into_iter().find(|h| h.id == id).ok_or(AppError::NotFound)?;
    let payload = json!({ "event": "test", "at": now_ms(), "data": {}, "snapshot": app.hub.snapshot(&auth.user_id).await? });
    match webhook::deliver(&app.http, &hook, &payload).await {
        Ok(status) => Ok(Json(json!({ "status": status }))),
        Err(e) => Ok(Json(json!({ "error": e.to_string() }))),
    }
}

// ---------------------------------------------------------------------------
// Sample data to explore the app with
// ---------------------------------------------------------------------------

async fn load_demo(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Value>> {
    let settings = app.hub.settings(&auth.user_id).await?;
    remove_demo_rows(&app, &auth.user_id).await?;
    let mut stmts = crate::demo::history(&auth.user_id, settings.tz(), now_ms());
    let inserted = stmts.len();
    while !stmts.is_empty() {
        let rest = stmts.split_off(stmts.len().min(100));
        app.db.pipeline(stmts).await?;
        stmts = rest;
    }
    app.hub.notify_data(&auth.user_id, "blocks").await;
    Ok(Json(json!({ "inserted": inserted })))
}

async fn remove_demo(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Value>> {
    let removed = remove_demo_rows(&app, &auth.user_id).await?;
    app.hub.notify_data(&auth.user_id, "blocks").await;
    Ok(Json(json!({ "removed": removed })))
}

async fn remove_demo_rows(app: &AppState, user_id: &str) -> AppResult<u64> {
    app.db.execute("DELETE FROM blocks WHERE user_id = ?1 AND substr(id, 1, 5) = 'demo_'", vec![user_id.into()]).await
}

// ---------------------------------------------------------------------------
// Polling sync (serverless) and wake-ups
// ---------------------------------------------------------------------------

/// Timer, settings and a change counter for lists, in one small response.
async fn sync(State(app): State<AppState>, auth: AuthUser) -> AppResult<Json<Value>> {
    // Both ends of the server's work, so clients can set their clocks without
    // counting the database time as network delay (NTP-style).
    let received_at = now_ms();
    let synced = app.hub.sync(&auth.user_id).await?;
    Ok(Json(json!({
        "snapshot": synced.snapshot,
        "settings": synced.settings,
        "data_version": synced.data_version,
        "received_at": received_at,
        "server_time": now_ms(),
    })))
}

#[derive(Deserialize)]
struct CronQuery {
    key: Option<String>,
}

fn cron_authorized(app: &AppState, headers: &axum::http::HeaderMap, key: Option<&str>) -> bool {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    let expected = app.cron_secret.as_str();
    [bearer, key].into_iter().flatten().any(|k| !expected.is_empty() && webhook::constant_time_eq(k, expected))
}

/// Advance every timer whose deadline passed. For Vercel Cron, cron-job.org…
/// (`Authorization: Bearer $CRON_SECRET` or `?key=`).
async fn cron_tick(State(app): State<AppState>, headers: axum::http::HeaderMap, Query(q): Query<CronQuery>) -> AppResult<Json<Value>> {
    if !cron_authorized(&app, &headers, q.key.as_deref()) {
        return Err(AppError::Unauthorized("bad cron key".into()));
    }
    Ok(Json(json!({ "ticked": app.hub.tick_due().await? })))
}

/// Delayed callback from QStash at one user's deadline.
async fn wake_user(State(app): State<AppState>, headers: axum::http::HeaderMap, Path((user, key)): Path<(String, String)>) -> AppResult<StatusCode> {
    if !cron_authorized(&app, &headers, Some(&key)) {
        return Err(AppError::Unauthorized("bad cron key".into()));
    }
    app.hub.snapshot(&user).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// WebSocket: live state for every device
// ---------------------------------------------------------------------------

async fn ws(State(app): State<AppState>, auth: AuthUser, upgrade: WebSocketUpgrade) -> AppResult<Response> {
    let rx = app.hub.subscribe(&auth.user_id).await?;
    Ok(upgrade.on_upgrade(move |socket| client_loop(socket, app, auth, rx)))
}

async fn hello(app: &AppState, user_id: &str) -> Option<String> {
    let synced = app.hub.sync(user_id).await.ok()?;
    Some(json!({ "type": "hello", "snapshot": synced.snapshot, "settings": synced.settings, "server_time": now_ms(), "events": [] }).to_string())
}

async fn client_loop(socket: WebSocket, app: AppState, auth: AuthUser, mut rx: tokio::sync::broadcast::Receiver<std::sync::Arc<str>>) {
    let (mut sink, mut stream) = socket.split();
    let Some(first) = hello(&app, &auth.user_id).await else { return };
    if sink.send(Message::Text(first.into())).await.is_err() {
        return;
    }
    let mut ping = tokio::time::interval(std::time::Duration::from_secs(25));
    ping.tick().await;
    loop {
        tokio::select! {
            msg = rx.recv() => match msg {
                Ok(text) => {
                    if sink.send(Message::Text(text.as_ref().into())).await.is_err() { break; }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    let Some(msg) = hello(&app, &auth.user_id).await else { break };
                    if sink.send(Message::Text(msg.into())).await.is_err() { break; }
                }
                Err(_) => break,
            },
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    // Clock sync: {"type":"ping","t":<client ms>} -> pong with server time.
                    if let Ok(v) = serde_json::from_str::<Value>(&text) {
                        if v.get("type").and_then(|t| t.as_str()) == Some("ping") {
                            let reply = json!({ "type": "pong", "t": v.get("t"), "server_time": now_ms() });
                            if sink.send(Message::Text(reply.to_string().into())).await.is_err() { break; }
                        }
                    }
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => {}
            },
            _ = ping.tick() => {
                if sink.send(Message::Ping(Vec::new().into())).await.is_err() { break; }
            }
        }
    }
}
