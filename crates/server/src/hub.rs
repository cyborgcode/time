//! The hub owns every user's timer. Commands from any device and the passage
//! of time go through here; the resulting state is persisted, delivered to
//! devices and turned into push notifications and webhooks.
//!
//! Two modes:
//! * **Persistent** (self-hosted): timers live in memory, devices get live
//!   updates over WebSockets and an in-process scheduler sleeps until the next
//!   deadline.
//! * **Serverless** (Vercel): no process outlives a request. Every request
//!   loads the state, advances it to "now", saves it with a compare-and-swap
//!   and returns it; devices poll. A delayed HTTP callback (Upstash QStash)
//!   wakes the server at the next deadline so phones still get notified when
//!   every device is closed.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use time_engine::stats;
use time_engine::{Command, Event, Phase, Settings, TimerState, MINUTE};
use serde::Serialize;
use serde_json::json;
use tokio::sync::{broadcast, Notify};

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::push::{Notification, NotificationAction, Push};
use crate::{now_ms, webhook};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Persistent,
    Serverless,
}

struct Cell {
    state: TimerState,
    settings: Settings,
    tx: broadcast::Sender<Arc<str>>,
}

/// What clients receive: the raw state plus derived values, so thin clients
/// (CLI, panel indicator) don't have to re-implement the engine.
#[derive(Serialize, Clone, Debug)]
pub struct Snapshot {
    pub state: TimerState,
    pub server_time: i64,
    pub elapsed_ms: i64,
    pub remaining_ms: i64,
    pub end_at: Option<i64>,
    pub cycles: u32,
    pub needs_long_break: bool,
}

/// Delayed wake-ups through Upstash QStash (serverless mode).
#[derive(Clone)]
pub struct Waker {
    pub qstash_url: String,
    pub token: String,
    /// Public base URL of this deployment, e.g. https://time.vercel.app
    pub callback_base: String,
    pub secret: String,
}

impl Waker {
    async fn schedule(&self, http: &reqwest::Client, user_id: &str, at_ms: i64) -> anyhow::Result<()> {
        let dest = format!("{}/api/cron/tick/{}/{}", self.callback_base.trim_end_matches('/'), user_id, self.secret);
        let url = format!("{}/v2/publish/{}", self.qstash_url.trim_end_matches('/'), dest);
        let resp = http
            .post(url)
            .bearer_auth(&self.token)
            .header("Upstash-Not-Before", ((at_ms + 999) / 1000).to_string())
            .header("Upstash-Retries", "2")
            .header("Content-Type", "application/json")
            .body("{}")
            .timeout(std::time::Duration::from_secs(8))
            .send()
            .await?;
        if !resp.status().is_success() {
            anyhow::bail!("QStash answered {}: {}", resp.status(), resp.text().await.unwrap_or_default());
        }
        Ok(())
    }
}

pub struct Hub {
    db: Db,
    push: Arc<Push>,
    http: reqwest::Client,
    allow_private_webhooks: bool,
    mode: Mode,
    waker: Option<Waker>,
    users: Mutex<HashMap<String, Cell>>,
    wake: Notify,
}

enum Op {
    Tick,
    /// One device's taps, oldest first, each with when it was made.
    Commands(Vec<(Command, Option<i64>)>),
    Settings(Settings),
}

pub struct Synced {
    pub snapshot: Snapshot,
    pub settings: Settings,
    pub data_version: i64,
}

fn snapshot_of(state: &TimerState, settings: &Settings, now: i64) -> Snapshot {
    Snapshot {
        state: state.clone(),
        server_time: now,
        elapsed_ms: state.elapsed(now),
        remaining_ms: state.remaining(now),
        end_at: state.end_at(),
        cycles: settings.cycles,
        needs_long_break: state.needs_long_break(settings),
    }
}

/// Advance the state (clock events) and apply the operation (user events).
fn run_op(state: &mut TimerState, settings: &Settings, op: &Op, now: i64) -> (Vec<Event>, Vec<Event>) {
    match op {
        Op::Tick => (state.tick(settings, now), vec![]),
        // Taps land at the moment they were made (`at`), which can lie in the
        // past: the clock runs up to the first, each applies where it was
        // made, and only then does the clock run on to now (see
        // `TimerState::apply_all_at`). Taps aimed at a timer that has changed
        // since on another device are dropped (see `TimerState::is_stale`),
        // and then time passing up to now is all the clock's doing.
        Op::Commands(taps) => {
            let taps: Vec<(Command, i64)> = taps.iter().map(|(cmd, at)| (cmd.clone(), at.map_or(now, |t| t.min(now)))).collect();
            let start = match taps.first() {
                Some((cmd, at)) if !state.is_stale(cmd, *at) => (*at).max(state.changed_at),
                _ => now,
            };
            let clock = state.tick(settings, start);
            let user = state.apply_all_at(taps, settings, now);
            (clock, user)
        }
        Op::Settings(s) => {
            let clock = state.tick(settings, now);
            let user = if state.apply_settings(s, now) { vec![Event::Changed] } else { vec![] };
            (clock, user)
        }
    }
}

impl Hub {
    pub fn new(db: Db, push: Arc<Push>, http: reqwest::Client, allow_private_webhooks: bool, mode: Mode, waker: Option<Waker>) -> Arc<Hub> {
        Arc::new(Hub {
            db,
            push,
            http,
            allow_private_webhooks,
            mode,
            waker,
            users: Mutex::new(HashMap::new()),
            wake: Notify::new(),
        })
    }

    pub fn allow_private_webhooks(&self) -> bool {
        self.allow_private_webhooks
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }

    pub fn has_waker(&self) -> bool {
        self.waker.is_some()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Cell>> {
        self.users.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Load every user's timer so the scheduler can catch up after a restart.
    pub async fn load_all(&self) -> AppResult<()> {
        for id in self.db.all_user_ids().await? {
            self.ensure(&id).await?;
        }
        Ok(())
    }

    async fn ensure(&self, user_id: &str) -> AppResult<()> {
        if self.lock().contains_key(user_id) {
            return Ok(());
        }
        let settings = self.db.load_settings(user_id).await?.sanitized();
        let state = match self.db.load_state(user_id).await? {
            Some(s) => s,
            None => {
                let s = TimerState::new(&settings, now_ms());
                self.db.save_state(user_id, &s, None).await?;
                s
            }
        };
        let (tx, _) = broadcast::channel(64);
        self.lock().entry(user_id.to_string()).or_insert(Cell { state, settings, tx });
        self.wake.notify_one();
        Ok(())
    }

    // ------------------------------------------------------------------
    // Public operations
    // ------------------------------------------------------------------

    pub async fn snapshot(&self, user_id: &str) -> AppResult<Snapshot> {
        Ok(self.run(user_id, Op::Tick).await?.snapshot)
    }

    /// Everything a polling client needs in one request.
    pub async fn sync(&self, user_id: &str) -> AppResult<Synced> {
        self.run(user_id, Op::Tick).await
    }

    pub async fn settings(&self, user_id: &str) -> AppResult<Settings> {
        match self.mode {
            Mode::Persistent => {
                self.ensure(user_id).await?;
                Ok(self.lock().get(user_id).expect("ensured").settings.clone())
            }
            Mode::Serverless => Ok(self.db.load_settings(user_id).await?.sanitized()),
        }
    }

    pub async fn subscribe(&self, user_id: &str) -> AppResult<broadcast::Receiver<Arc<str>>> {
        if self.mode == Mode::Serverless {
            return Err(AppError::NotFound);
        }
        self.ensure(user_id).await?;
        Ok(self.lock().get(user_id).expect("ensured").tx.subscribe())
    }

    fn broadcast(&self, user_id: &str, msg: serde_json::Value) {
        if let Some(cell) = self.lock().get(user_id) {
            let _ = cell.tx.send(Arc::from(msg.to_string()));
        }
    }

    /// Tell other devices that a list changed so they refetch it.
    pub async fn notify_data(&self, user_id: &str, kind: &str) {
        match self.mode {
            Mode::Persistent => self.broadcast(user_id, json!({ "type": "data", "kind": kind, "server_time": now_ms() })),
            Mode::Serverless => {
                // Other devices learn about it on their next poll; no need to wait.
                let (db, user) = (self.db.clone(), user_id.to_string());
                crate::after_response(async move {
                    if let Err(e) = db.bump_data_version(&user).await {
                        tracing::warn!("bumping data version: {e:?}");
                    }
                })
                .await;
            }
        }
    }

    /// Apply a command. `at` lets an offline device replay a queued action at
    /// the time it was pressed; it is clamped so history can't be rewritten.
    pub async fn command(&self, user_id: &str, cmd: Command, at: Option<i64>) -> AppResult<Snapshot> {
        self.commands(user_id, vec![(cmd, at)]).await
    }

    /// Apply a device's queued commands (oldest first) in one go, so the
    /// clock only runs on to now after the last of them.
    pub async fn commands(&self, user_id: &str, taps: Vec<(Command, Option<i64>)>) -> AppResult<Snapshot> {
        Ok(self.run(user_id, Op::Commands(taps)).await?.snapshot)
    }

    pub async fn update_settings(&self, user_id: &str, settings: Settings) -> AppResult<Settings> {
        let settings = settings.sanitized();
        self.db.save_settings(user_id, &settings).await?;
        if self.mode == Mode::Persistent {
            self.ensure(user_id).await?;
            self.broadcast(user_id, json!({ "type": "settings", "settings": settings, "server_time": now_ms() }));
        }
        self.run(user_id, Op::Settings(settings.clone())).await?;
        Ok(settings)
    }

    /// Serverless: advance every timer whose deadline has passed (cron / QStash).
    pub async fn tick_due(&self) -> AppResult<usize> {
        let users = self.db.due_users(now_ms()).await?;
        for u in &users {
            if let Err(e) = self.run(u, Op::Tick).await {
                tracing::warn!("tick {u}: {e:?}");
            }
        }
        Ok(users.len())
    }

    // ------------------------------------------------------------------
    // Core
    // ------------------------------------------------------------------

    async fn run(&self, user_id: &str, op: Op) -> AppResult<Synced> {
        match self.mode {
            Mode::Persistent => self.run_persistent(user_id, op).await,
            Mode::Serverless => self.run_serverless(user_id, op).await,
        }
    }

    async fn run_persistent(&self, user_id: &str, op: Op) -> AppResult<Synced> {
        self.ensure(user_id).await?;
        let now = now_ms();
        let (changed, clock, user, state, settings) = {
            let mut users = self.lock();
            let cell = users.get_mut(user_id).expect("ensured");
            if let Op::Settings(s) = &op {
                cell.settings = s.clone();
            }
            let version = cell.state.version;
            let (clock, user) = run_op(&mut cell.state, &cell.settings, &op, now);
            (cell.state.version != version, clock, user, cell.state.clone(), cell.settings.clone())
        };
        if changed {
            let deadline = state.next_deadline(&settings);
            if let Err(e) = self.db.save_state(user_id, &state, deadline).await {
                tracing::error!("saving timer state: {e:?}");
            }
            self.after_change(user_id, &state, &settings, clock, user, now, None).await;
        }
        Ok(Synced { snapshot: snapshot_of(&state, &settings, now), settings, data_version: 0 })
    }

    async fn run_serverless(&self, user_id: &str, op: Op) -> AppResult<Synced> {
        for _attempt in 0..5 {
            let (stored_settings, stored) = self.db.load_timer(user_id).await?;
            let settings = match &op {
                Op::Settings(s) => s.clone(),
                _ => stored_settings.sanitized(),
            };
            let now = now_ms();
            let (mut state, expected, scheduled, data_version) = match stored {
                Some(st) => (st.state, Some(st.row_version), st.scheduled, st.data_version),
                None => (TimerState::new(&settings, now), None, None, 0),
            };
            let version = state.version;
            let (clock, user) = run_op(&mut state, &settings, &op, now);
            if state.version != version || expected.is_none() {
                let deadline = state.next_deadline(&settings);
                if !self.db.save_state_cas(user_id, &state, expected, deadline).await? {
                    continue; // another device saved first: reload and redo
                }
                self.after_change(user_id, &state, &settings, clock, user, now, Some(scheduled)).await;
            }
            return Ok(Synced { snapshot: snapshot_of(&state, &settings, now), settings, data_version });
        }
        Err(AppError::Conflict("the timer is busy, try again".into()))
    }

    /// Deliver the new state to devices, then do the bookkeeping (block
    /// records, daily goal, push, webhooks, next wake-up). Serverless, the
    /// bookkeeping runs after the reply so buttons never wait for it.
    #[allow(clippy::too_many_arguments)]
    async fn after_change(
        &self,
        user_id: &str,
        state: &TimerState,
        settings: &Settings,
        clock: Vec<Event>,
        user: Vec<Event>,
        now: i64,
        scheduled: Option<Option<i64>>,
    ) {
        let events: Vec<Event> = clock.iter().chain(user.iter()).cloned().collect();
        let snapshot = snapshot_of(state, settings, now);
        let tx = if self.mode == Mode::Persistent {
            let public: Vec<&Event> = events.iter().filter(|e| !matches!(e, Event::BlockEnded { .. })).collect();
            self.broadcast(user_id, json!({ "type": "state", "snapshot": snapshot, "events": public, "server_time": now }));
            self.wake.notify_one();
            self.lock().get(user_id).map(|c| c.tx.clone())
        } else {
            None
        };
        let effects = Effects {
            db: self.db.clone(),
            push: self.push.clone(),
            http: self.http.clone(),
            waker: self.waker.clone(),
            tx,
            user: user_id.to_string(),
            state: state.clone(),
            settings: settings.clone(),
            snapshot,
            clock,
            events,
            now,
            scheduled,
        };
        match self.mode {
            Mode::Persistent => {
                tokio::spawn(effects.run());
            }
            Mode::Serverless => crate::after_response(effects.run()).await,
        }
    }

    // ------------------------------------------------------------------
    // Persistent mode scheduler: the timer keeps running here.
    // ------------------------------------------------------------------

    pub async fn run_scheduler(self: Arc<Self>) {
        loop {
            let now = now_ms();
            let mut due = Vec::new();
            let mut next = now + 60_000;
            {
                let users = self.lock();
                for (id, cell) in users.iter() {
                    if let Some(deadline) = cell.state.next_deadline(&cell.settings) {
                        if deadline <= now {
                            due.push(id.clone());
                        } else {
                            next = next.min(deadline);
                        }
                    }
                }
            }
            for id in &due {
                if let Err(e) = self.run(id, Op::Tick).await {
                    tracing::warn!("tick {id}: {e:?}");
                }
            }
            if !due.is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                continue;
            }
            let wait = (next - now).clamp(5, 60_000) as u64;
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_millis(wait)) => {}
                _ = self.wake.notified() => {}
            }
        }
    }
}

/// Everything that follows a state change but nobody needs to wait for.
struct Effects {
    db: Db,
    push: Arc<Push>,
    http: reqwest::Client,
    waker: Option<Waker>,
    tx: Option<broadcast::Sender<Arc<str>>>,
    user: String,
    state: TimerState,
    settings: Settings,
    snapshot: Snapshot,
    clock: Vec<Event>,
    events: Vec<Event>,
    now: i64,
    scheduled: Option<Option<i64>>,
}

impl Effects {
    async fn run(self) {
        let Effects { db, push, http, waker, tx, user, state, settings, snapshot, clock, events, now, scheduled } = self;

        // Block records and the user's webhooks in one round trip.
        let mut stmts = Vec::new();
        let mut focus_added = 0;
        for e in &events {
            if let Event::BlockEnded { record, reason } = e {
                let reason = serde_json::to_value(reason).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default();
                stmts.push(Db::insert_block_stmt(&user, record, &reason));
                if record.phase == Phase::Pomodoro {
                    focus_added += record.focus_ms;
                }
            }
        }
        let n_blocks = stmts.len();
        stmts.push(Db::webhooks_stmt(&user));
        let hooks = match db.pipeline(stmts).await {
            Ok(out) => out[n_blocks].rows.iter().map(crate::db::webhook_from).collect(),
            Err(e) => {
                tracing::error!("saving blocks: {e:?}");
                Vec::new()
            }
        };

        // Serverless: make sure something wakes us at the next deadline.
        if let (Some(waker), Some(scheduled)) = (&waker, scheduled) {
            if let Some(deadline) = state.next_deadline(&settings) {
                if scheduled != Some(deadline) {
                    match waker.schedule(&http, &user, deadline).await {
                        Ok(()) => {
                            let _ = db.set_scheduled(&user, deadline).await;
                        }
                        Err(e) => tracing::warn!("scheduling wake-up: {e:#}"),
                    }
                }
            }
        }

        let goal_reached = if focus_added > 0 { check_goal(&db, &user, &settings, focus_added, now).await } else { None };
        if let (Some(streak), Some(tx)) = (goal_reached, &tx) {
            let _ = tx.send(Arc::from(json!({ "type": "goal_reached", "streak": streak, "server_time": now }).to_string()));
        }

        // Only time passing triggers push: whoever pressed a button is looking at a screen.
        if let Some(n) = compose_notification(&clock, &state, &settings) {
            push.send_to_user(&db, &user, &n).await;
        }
        if let Some(streak) = goal_reached {
            let n = Notification {
                title: "Daily goal reached 🎯".into(),
                body: if streak > 1 { format!("{streak}-day streak — keep it going!") } else { "Great work today!".into() },
                tag: "time-goal".into(),
                kind: "goal_reached".into(),
                ..Default::default()
            };
            push.send_to_user(&db, &user, &n).await;
        }

        let mut hook_events: Vec<(String, serde_json::Value)> =
            events.iter().map(|e| (e.name().to_string(), serde_json::to_value(e).unwrap_or_default())).collect();
        if let Some(streak) = goal_reached {
            hook_events.push(("goal_reached".into(), json!({ "type": "goal_reached", "streak": streak })));
        }
        for (name, data) in hook_events {
            for hook in hooks.iter().filter(|h| webhook::matches(h, &name)) {
                let payload = json!({ "event": name, "at": now, "data": data, "snapshot": snapshot });
                if let Err(e) = webhook::deliver(&http, hook, &payload).await {
                    tracing::warn!("webhook {} failed: {e:#}", hook.url);
                }
            }
        }
    }
}

/// Returns the current streak if this block pushed today over the goal.
async fn check_goal(db: &Db, user_id: &str, settings: &Settings, added_ms: i64, now: i64) -> Option<u32> {
    let goal = settings.daily_goal_mins as i64 * MINUTE;
    if goal <= 0 {
        return None;
    }
    let tz = settings.tz();
    let today = stats::local_date(now, tz);
    let from = today - chrono::Duration::days(400);
    let (start, end) = stats::range_bounds(from, today, tz);
    let rows = db.blocks_between(user_id, start, end).await.ok()?;
    let records: Vec<_> = rows.into_iter().map(|r| r.record).collect();
    let daily = stats::daily_focus(&records, tz);
    let total = daily.get(&today).copied().unwrap_or(0);
    if total >= goal && total - added_ms < goal {
        Some(stats::streaks(&daily, goal, today).current)
    } else {
        None
    }
}

fn minutes(ms: i64) -> String {
    let m = (ms + 30_000) / 60_000;
    if m >= 60 && m % 60 == 0 {
        format!("{} h", m / 60)
    } else if m >= 60 {
        format!("{} h {} min", m / 60, m % 60)
    } else {
        format!("{m} min")
    }
}

/// Pick the single most useful notification for a batch of clock events.
fn compose_notification(events: &[Event], state: &TimerState, settings: &Settings) -> Option<Notification> {
    let base = |title: String, body: String, kind: &str| Notification {
        title,
        body,
        tag: "time-timer".into(),
        kind: kind.into(),
        ..Default::default()
    };
    if let Some(p) = events.iter().find_map(|e| match e {
        Event::SessionCompleted { pomodoros } => Some(*pomodoros),
        _ => None,
    }) {
        let mut n = base("Session complete 💪".into(), format!("{p} pomodoros done. Start a new session whenever you're ready."), "session_completed");
        n.actions = vec![NotificationAction::new("start", "Start focus")];
        return Some(n);
    }
    if let Some(next) = events.iter().rev().find_map(|e| match e {
        Event::Waiting { next } => Some(*next),
        _ => None,
    }) {
        let dur = minutes(state.duration_ms);
        let mut n = if next.is_break() {
            let mut n = base("Pomodoro finished 🎉".into(), format!("Start your {dur} {}?", next.label().to_lowercase()), "waiting");
            n.actions = vec![NotificationAction::new("start", "Start break"), NotificationAction::new("skip", "Skip break")];
            n
        } else {
            let body = if state.open_ended { "Ready for the next flow session?".to_string() } else { format!("Ready for {dur} of focus?") };
            let mut n = base("Break is over ☕".into(), body, "waiting");
            n.actions = vec![NotificationAction::new("start", "Start focus"), NotificationAction::new("stop", "Not now")];
            n
        };
        n.require_interaction = true;
        return Some(n);
    }
    if let Some(phase) = events.iter().rev().find_map(|e| match e {
        Event::Started { phase, auto: true } => Some(*phase),
        _ => None,
    }) {
        let dur = minutes(state.duration_ms);
        let mut n = if phase.is_break() {
            let done = state.session.pomodoros;
            let cycles = settings.cycles;
            let progress = if cycles > 0 { format!(" ({}/{cycles} this session)", done.min(cycles)) } else { String::new() };
            base(format!("{} — {dur}", phase.label()), format!("Pomodoro finished{progress}. Stand up, stretch, drink water."), "break_started")
        } else {
            base("Back to focus 🎯".into(), format!("{dur} pomodoro started."), "focus_started")
        };
        n.actions = vec![NotificationAction::new("skip", "Skip"), NotificationAction::new("pause", "Pause")];
        return Some(n);
    }
    if let Some((phase, remaining)) = events.iter().find_map(|e| match e {
        Event::AboutToEnd { phase, remaining_ms } => Some((*phase, *remaining_ms)),
        _ => None,
    }) {
        let secs = (remaining + 500) / 1000;
        let left = if secs >= 60 { format!("{} min", (secs + 30) / 60) } else { format!("{secs} s") };
        let what = if phase.is_break() { "Break" } else { "Pomodoro" };
        let mut n = base(format!("{left} left"), format!("{what} ends soon."), "about_to_end");
        n.actions = vec![NotificationAction::new("extend", "+5 min")];
        n.silent = true;
        return Some(n);
    }
    None
}
