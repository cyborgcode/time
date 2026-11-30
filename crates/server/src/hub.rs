//! The hub owns every user's live timer. Commands from any device and the
//! passage of time (the scheduler) go through here; the resulting state is
//! persisted, broadcast to every connected device and turned into push
//! notifications and webhooks.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use kairos_core::stats;
use kairos_core::{Command, Event, Phase, Settings, TimerState, MINUTE};
use serde::Serialize;
use serde_json::json;
use tokio::sync::{broadcast, Notify};

use crate::db::Db;
use crate::error::AppResult;
use crate::push::{Notification, NotificationAction, Push};
use crate::{now_ms, webhook};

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

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Origin {
    /// A device sent a command; that device's user is looking at a screen.
    User,
    /// The clock moved the timer; nobody may be looking: notify.
    Clock,
}

pub struct Hub {
    db: Db,
    push: Arc<Push>,
    http: reqwest::Client,
    allow_private_webhooks: bool,
    users: Mutex<HashMap<String, Cell>>,
    wake: Notify,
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

impl Hub {
    pub fn new(db: Db, push: Arc<Push>, http: reqwest::Client, allow_private_webhooks: bool) -> Arc<Hub> {
        Arc::new(Hub { db, push, http, allow_private_webhooks, users: Mutex::new(HashMap::new()), wake: Notify::new() })
    }

    pub fn allow_private_webhooks(&self) -> bool {
        self.allow_private_webhooks
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Cell>> {
        self.users.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Load every user's timer so the scheduler can catch up after a restart.
    pub fn load_all(&self) -> AppResult<()> {
        for id in self.db.all_user_ids()? {
            self.ensure(&id)?;
        }
        Ok(())
    }

    fn ensure(&self, user_id: &str) -> AppResult<()> {
        if self.lock().contains_key(user_id) {
            return Ok(());
        }
        let settings = self.db.load_settings(user_id)?.sanitized();
        let state = match self.db.load_state(user_id)? {
            Some(s) => s,
            None => {
                let s = TimerState::new(&settings, now_ms());
                self.db.save_state(user_id, &s)?;
                s
            }
        };
        let (tx, _) = broadcast::channel(64);
        self.lock().entry(user_id.to_string()).or_insert(Cell { state, settings, tx });
        self.wake.notify_one();
        Ok(())
    }

    pub fn snapshot(&self, user_id: &str) -> AppResult<Snapshot> {
        self.ensure(user_id)?;
        let users = self.lock();
        let cell = users.get(user_id).expect("ensured");
        Ok(snapshot_of(&cell.state, &cell.settings, now_ms()))
    }

    pub fn settings(&self, user_id: &str) -> AppResult<Settings> {
        self.ensure(user_id)?;
        Ok(self.lock().get(user_id).expect("ensured").settings.clone())
    }

    pub fn subscribe(&self, user_id: &str) -> AppResult<broadcast::Receiver<Arc<str>>> {
        self.ensure(user_id)?;
        Ok(self.lock().get(user_id).expect("ensured").tx.subscribe())
    }

    fn broadcast(&self, user_id: &str, msg: serde_json::Value) {
        if let Some(cell) = self.lock().get(user_id) {
            let _ = cell.tx.send(Arc::from(msg.to_string()));
        }
    }

    /// Tell other devices that a list changed so they refetch it.
    pub fn notify_data(&self, user_id: &str, kind: &str) {
        self.broadcast(user_id, json!({ "type": "data", "kind": kind, "server_time": now_ms() }));
    }

    /// Apply a command. `at` lets an offline device replay a queued action at
    /// the time it was pressed; it is clamped so history can't be rewritten.
    pub async fn command(&self, user_id: &str, cmd: Command, at: Option<i64>) -> AppResult<Snapshot> {
        self.ensure(user_id)?;
        let now = now_ms();
        let (events, state, settings) = {
            let mut users = self.lock();
            let cell = users.get_mut(user_id).expect("ensured");
            let when = at.map(|t| t.max(cell.state.changed_at).min(now)).unwrap_or(now);
            let version = cell.state.version;
            let mut events = cell.state.apply(cmd, &cell.settings, when);
            if when < now {
                events.extend(cell.state.tick(&cell.settings, now));
            }
            if cell.state.version == version {
                return Ok(snapshot_of(&cell.state, &cell.settings, now));
            }
            (events, cell.state.clone(), cell.settings.clone())
        };
        self.after_change(user_id, &state, &settings, events, Origin::User, now).await;
        Ok(snapshot_of(&state, &settings, now))
    }

    pub async fn update_settings(&self, user_id: &str, settings: Settings) -> AppResult<Settings> {
        self.ensure(user_id)?;
        let settings = settings.sanitized();
        self.db.save_settings(user_id, &settings)?;
        let now = now_ms();
        let changed_state = {
            let mut users = self.lock();
            let cell = users.get_mut(user_id).expect("ensured");
            cell.settings = settings.clone();
            cell.state.apply_settings(&settings, now).then(|| cell.state.clone())
        };
        self.broadcast(user_id, json!({ "type": "settings", "settings": settings, "server_time": now }));
        if let Some(state) = changed_state {
            self.after_change(user_id, &state, &settings, vec![Event::Changed], Origin::User, now).await;
        }
        Ok(settings)
    }

    /// Persist, broadcast, notify.
    async fn after_change(&self, user_id: &str, state: &TimerState, settings: &Settings, events: Vec<Event>, origin: Origin, now: i64) {
        if let Err(e) = self.db.save_state(user_id, state) {
            tracing::error!("saving timer state: {e:?}");
        }
        let mut goal_reached = None;
        for e in &events {
            if let Event::BlockEnded { record, reason } = e {
                let reason = serde_json::to_value(reason).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default();
                if let Err(err) = self.db.insert_block(user_id, record, &reason) {
                    tracing::error!("saving block: {err:?}");
                }
                if record.phase == Phase::Pomodoro && record.focus_ms > 0 {
                    goal_reached = goal_reached.or(self.check_goal(user_id, settings, record.focus_ms, now));
                }
            }
        }

        let snapshot = snapshot_of(state, settings, now);
        let public_events: Vec<&Event> = events.iter().filter(|e| !matches!(e, Event::BlockEnded { .. })).collect();
        self.broadcast(
            user_id,
            json!({ "type": "state", "snapshot": snapshot, "events": public_events, "server_time": now }),
        );
        if let Some(streak) = goal_reached {
            self.broadcast(user_id, json!({ "type": "goal_reached", "streak": streak, "server_time": now }));
        }
        self.wake.notify_one();

        // Push notifications and webhooks run in the background.
        let notification = if origin == Origin::Clock { compose_notification(&events, state, settings) } else { None };
        let goal_note = goal_reached.map(|streak| Notification {
            title: "Daily goal reached 🎯".into(),
            body: if streak > 1 { format!("{streak}-day streak — keep it going!") } else { "Great work today!".into() },
            tag: "kairos-goal".into(),
            kind: "goal_reached".into(),
            ..Default::default()
        });
        let hooks = self.db.list_webhooks(user_id).unwrap_or_default();
        let push = self.push.clone();
        let db = self.db.clone();
        let http = self.http.clone();
        let user = user_id.to_string();
        let mut hook_events: Vec<(String, serde_json::Value)> =
            events.iter().map(|e| (e.name().to_string(), serde_json::to_value(e).unwrap_or_default())).collect();
        if let Some(streak) = goal_reached {
            hook_events.push(("goal_reached".into(), json!({ "type": "goal_reached", "streak": streak })));
        }
        tokio::spawn(async move {
            if let Some(n) = notification {
                push.send_to_user(&db, &user, &n).await;
            }
            if let Some(n) = goal_note {
                push.send_to_user(&db, &user, &n).await;
            }
            for (name, data) in hook_events {
                for hook in hooks.iter().filter(|h| webhook::matches(h, &name)) {
                    let payload = json!({ "event": name, "at": now, "data": data, "snapshot": snapshot });
                    if let Err(e) = webhook::deliver(&http, hook, &payload).await {
                        tracing::warn!("webhook {} failed: {e:#}", hook.url);
                    }
                }
            }
        });
    }

    /// Returns the current streak if this block pushed today over the goal.
    fn check_goal(&self, user_id: &str, settings: &Settings, added_ms: i64, now: i64) -> Option<u32> {
        let goal = settings.daily_goal_mins as i64 * MINUTE;
        if goal <= 0 {
            return None;
        }
        let tz = settings.tz();
        let today = stats::local_date(now, tz);
        let from = today - chrono::Duration::days(400);
        let (start, end) = stats::range_bounds(from, today, tz);
        let rows = self.db.blocks_between(user_id, start, end).ok()?;
        let records: Vec<_> = rows.into_iter().map(|r| r.record).collect();
        let daily = stats::daily_focus(&records, tz);
        let total = daily.get(&today).copied().unwrap_or(0);
        if total >= goal && total - added_ms < goal {
            Some(stats::streaks(&daily, goal, today).current)
        } else {
            None
        }
    }

    // ------------------------------------------------------------------
    // Scheduler: the timer keeps running here while every device is off.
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
                let changed = {
                    let mut users = self.lock();
                    let Some(cell) = users.get_mut(id) else { continue };
                    let version = cell.state.version;
                    let events = cell.state.tick(&cell.settings, now);
                    (cell.state.version != version).then(|| (events, cell.state.clone(), cell.settings.clone()))
                };
                if let Some((events, state, settings)) = changed {
                    self.after_change(id, &state, &settings, events, Origin::Clock, now).await;
                }
            }
            if !due.is_empty() {
                // Re-scan right away (a tick can schedule an immediate follow-up),
                // with a tiny pause as a guard against a hot loop.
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
        tag: "kairos-timer".into(),
        kind: kind.into(),
        ..Default::default()
    };
    let session_done = events.iter().find_map(|e| match e {
        Event::SessionCompleted { pomodoros } => Some(*pomodoros),
        _ => None,
    });
    if let Some(p) = session_done {
        let mut n = base(
            "Session complete 💪".into(),
            format!("{p} pomodoros done. Start a new session whenever you're ready."),
            "session_completed",
        );
        n.actions = vec![NotificationAction::new("start", "Start focus")];
        return Some(n);
    }
    if let Some(next) = events.iter().rev().find_map(|e| match e {
        Event::Waiting { next } => Some(*next),
        _ => None,
    }) {
        let dur = minutes(state.duration_ms);
        let mut n = if next.is_break() {
            let mut n = base("Focus block done 🎉".into(), format!("Start your {dur} {}?", next.label().to_lowercase()), "waiting");
            n.actions = vec![NotificationAction::new("start", "Start break"), NotificationAction::new("skip", "Skip break")];
            n
        } else {
            let body = if state.open_ended {
                "Ready for the next flow session?".to_string()
            } else {
                format!("Ready for {dur} of focus?")
            };
            let mut n = base("Break's over ☕".into(), body, "waiting");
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
            base(format!("{} — {dur}", phase.label()), format!("Focus block done{progress}. Stand up, stretch, drink water."), "break_started")
        } else {
            base("Back to focus 🎯".into(), format!("{dur} focus block started."), "focus_started")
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
        let what = if phase.is_break() { "Break" } else { "Focus block" };
        let mut n = base(format!("{left} left"), format!("{what} ends soon."), "about_to_end");
        n.actions = vec![NotificationAction::new("extend", "+5 min")];
        n.silent = true;
        return Some(n);
    }
    None
}
