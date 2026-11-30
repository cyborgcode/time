//! Data types shared by the server, the CLI and (through JSON) every client.
//!
//! All timestamps are milliseconds since the Unix epoch (UTC). The timer never
//! stores a ticking counter: it stores *when* things happened, so any device
//! can compute the exact remaining time locally and the server can be
//! restarted without losing a second.

use serde::{Deserialize, Serialize};

pub const SECOND: i64 = 1_000;
pub const MINUTE: i64 = 60 * SECOND;
pub const HOUR: i64 = 60 * MINUTE;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Hash, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Pomodoro,
    ShortBreak,
    LongBreak,
}

impl Phase {
    pub fn is_break(self) -> bool {
        !matches!(self, Phase::Pomodoro)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Phase::Pomodoro => "pomodoro",
            Phase::ShortBreak => "short_break",
            Phase::LongBreak => "long_break",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Phase::Pomodoro => "Focus",
            Phase::ShortBreak => "Short break",
            Phase::LongBreak => "Long break",
        }
    }

    pub fn parse(s: &str) -> Option<Phase> {
        match s {
            "pomodoro" | "focus" | "work" => Some(Phase::Pomodoro),
            "short_break" | "short-break" | "break" => Some(Phase::ShortBreak),
            "long_break" | "long-break" => Some(Phase::LongBreak),
            _ => None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    /// Nothing is scheduled. `phase` is what `start` will begin.
    Stopped,
    Running,
    Paused,
    /// A block ended and the next one waits for the user to confirm.
    Waiting,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// Classic fixed-length focus blocks.
    #[default]
    Pomodoro,
    /// Open-ended focus (counts up); the break is proportional to the focus time.
    Flowtime,
    /// Count up while working; pausing counts break time; stop shows both.
    Infinite,
}

/// Settings that are synced across every device of a user.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(default)]
pub struct Settings {
    pub mode: Mode,
    pub pomodoro_secs: u32,
    pub short_break_secs: u32,
    pub long_break_secs: u32,
    /// Pomodoros before a long break (0 disables long breaks).
    pub cycles: u32,
    pub auto_start_breaks: bool,
    pub auto_start_pomodoros: bool,
    /// Warn this many seconds before a block ends (0 disables).
    pub announce_secs: u32,
    /// Forget session progress after this much inactivity.
    pub expiry_secs: u32,
    /// Flowtime: break = focus / ratio.
    pub flow_break_ratio: f64,
    pub flow_min_break_secs: u32,
    pub flow_max_break_secs: u32,
    /// Flowtime: a focus block is closed automatically after this long.
    pub flow_max_focus_secs: u32,
    pub daily_goal_mins: u32,
    /// IANA timezone used for statistics ("Europe/Paris").
    pub timezone: String,
    /// 0 = Sunday, 1 = Monday.
    pub week_start: u8,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            mode: Mode::Pomodoro,
            pomodoro_secs: 25 * 60,
            short_break_secs: 5 * 60,
            long_break_secs: 15 * 60,
            cycles: 4,
            auto_start_breaks: true,
            auto_start_pomodoros: false,
            announce_secs: 60,
            expiry_secs: 60 * 60,
            flow_break_ratio: 5.0,
            flow_min_break_secs: 3 * 60,
            flow_max_break_secs: 30 * 60,
            flow_max_focus_secs: 3 * 60 * 60,
            daily_goal_mins: 4 * 60,
            timezone: "UTC".into(),
            week_start: 1,
        }
    }
}

impl Settings {
    /// Clamp every field to a sane range so a bad client can't break the engine.
    pub fn sanitized(mut self) -> Settings {
        self.pomodoro_secs = self.pomodoro_secs.clamp(60, 4 * 3600);
        self.short_break_secs = self.short_break_secs.clamp(30, 2 * 3600);
        self.long_break_secs = self.long_break_secs.clamp(30, 4 * 3600);
        self.cycles = self.cycles.min(12);
        self.announce_secs = self.announce_secs.min(15 * 60);
        self.expiry_secs = self.expiry_secs.clamp(5 * 60, 24 * 3600);
        if !self.flow_break_ratio.is_finite() {
            self.flow_break_ratio = 5.0;
        }
        self.flow_break_ratio = self.flow_break_ratio.clamp(1.0, 20.0);
        self.flow_min_break_secs = self.flow_min_break_secs.clamp(30, 3600);
        self.flow_max_break_secs = self.flow_max_break_secs.clamp(self.flow_min_break_secs, 4 * 3600);
        self.flow_max_focus_secs = self.flow_max_focus_secs.clamp(15 * 60, 8 * 3600);
        self.daily_goal_mins = self.daily_goal_mins.min(24 * 60);
        #[cfg(feature = "stats")]
        if self.timezone.parse::<chrono_tz::Tz>().is_err() {
            self.timezone = "UTC".into();
        }
        self.week_start = self.week_start.min(1);
        self
    }

    pub fn duration_ms(&self, phase: Phase) -> i64 {
        let secs = match phase {
            Phase::Pomodoro => self.pomodoro_secs,
            Phase::ShortBreak => self.short_break_secs,
            Phase::LongBreak => self.long_break_secs,
        };
        secs as i64 * SECOND
    }

    #[cfg(feature = "stats")]
    pub fn tz(&self) -> chrono_tz::Tz {
        self.timezone.parse().unwrap_or(chrono_tz::UTC)
    }
}

/// Progress through one Pomodoro session (a run of cycles ending in a long break).
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Session {
    pub id: String,
    /// Pomodoros counted toward the long break (extended blocks can count twice).
    pub score: f64,
    /// Completed focus blocks in this session.
    pub pomodoros: u32,
    pub started_at: Option<i64>,
    /// Totals of finished blocks in this session (Infinite mode shows them on stop).
    #[serde(default)]
    pub focus_ms: i64,
    #[serde(default)]
    pub break_ms: i64,
}

impl Session {
    pub fn new() -> Session {
        Session { id: crate::new_id(), score: 0.0, pomodoros: 0, started_at: None, focus_ms: 0, break_ms: 0 }
    }

    pub fn has_progress(&self) -> bool {
        self.started_at.is_some()
    }
}

impl Default for Session {
    fn default() -> Self {
        Session::new()
    }
}

/// The complete, authoritative timer state of one user.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct TimerState {
    pub status: Status,
    pub phase: Phase,
    /// Intended length of the current (or next) block.
    pub duration_ms: i64,
    /// Length planned before the block started. Shortening a running block
    /// can't turn it into a completed one: completion is judged against
    /// `max(duration_ms, planned_ms)`.
    #[serde(default)]
    pub planned_ms: i64,
    /// Flowtime focus: counts up, `duration_ms` is only a safety cap.
    pub open_ended: bool,
    pub started_at: Option<i64>,
    pub paused_at: Option<i64>,
    /// Sum of finished pauses inside the current block.
    pub paused_ms: i64,
    pub interruptions: u32,
    pub block_id: String,
    pub announced: bool,
    /// Whether the current block was started automatically.
    pub auto_started: bool,
    pub subject_id: Option<String>,
    pub task_id: Option<String>,
    pub session: Session,
    pub changed_at: i64,
    pub version: u64,
}

/// A finished (or interrupted) block, persisted for statistics.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct BlockRecord {
    pub id: String,
    pub session_id: String,
    pub phase: Phase,
    pub started_at: i64,
    pub ended_at: i64,
    pub intended_ms: i64,
    /// Time actually spent in the block, pauses excluded.
    pub focus_ms: i64,
    pub paused_ms: i64,
    pub interruptions: u32,
    pub completed: bool,
    /// Contribution toward the long break (pomodoros only).
    pub score: f64,
    pub subject_id: Option<String>,
    pub task_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum EndReason {
    Finished,
    Skipped,
    Stopped,
    Reset,
    Switched,
}

/// Something that happened while applying a command or a tick.
/// The server turns these into notifications, webhooks and database rows.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Started { phase: Phase, auto: bool },
    Paused { phase: Phase },
    Resumed { phase: Phase },
    Stopped { phase: Phase },
    Skipped { phase: Phase },
    Finished { phase: Phase, next: Phase },
    Waiting { next: Phase },
    AboutToEnd { phase: Phase, remaining_ms: i64 },
    BlockEnded { record: BlockRecord, reason: EndReason },
    SessionCompleted { pomodoros: u32 },
    SessionReset { expired: bool },
    Changed,
}

impl Event {
    /// Stable event name used by webhooks and CLI hooks.
    pub fn name(&self) -> &'static str {
        match self {
            Event::Started { .. } => "start",
            Event::Paused { .. } => "pause",
            Event::Resumed { .. } => "resume",
            Event::Stopped { .. } => "stop",
            Event::Skipped { .. } => "skip",
            Event::Finished { .. } => "finish",
            Event::Waiting { .. } => "waiting",
            Event::AboutToEnd { .. } => "about_to_end",
            Event::BlockEnded { .. } => "block_ended",
            Event::SessionCompleted { .. } => "session_completed",
            Event::SessionReset { expired: true } => "expire",
            Event::SessionReset { expired: false } => "reset",
            Event::Changed => "change",
        }
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Command {
    /// Start the next block, resume a paused one, or switch to `phase`.
    Start {
        #[serde(default)]
        phase: Option<Phase>,
    },
    Pause,
    Resume,
    /// Pause when running, resume when paused, start otherwise.
    Toggle,
    /// End the current block; session progress is kept.
    Stop,
    /// End the current block and start the next one.
    Skip,
    /// Forget session progress and stop.
    Reset,
    /// Lengthen (or shorten, if negative) the current block.
    Extend { ms: i64 },
    /// "I got distracted for the last N ms": marks that time as a pause.
    Rewind { ms: i64 },
    /// Choose what the focus time is spent on.
    SetFocus {
        #[serde(default)]
        subject_id: Option<String>,
        #[serde(default)]
        task_id: Option<String>,
    },
}
