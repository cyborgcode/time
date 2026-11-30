//! The timer state machine.
//!
//! `apply` handles user commands and `tick` handles the passage of time
//! (blocks finishing, "about to end" warnings, session expiry). Both are pure:
//! they take `now` as an argument and return the events they produced, which
//! makes the cloud scheduler trivial and the logic fully testable.

use crate::model::*;

/// A block counts as completed once this fraction of it was spent focusing.
pub const COMPLETION_THRESHOLD: f64 = 0.75;
/// Focus blocks at least this long may count as more than one pomodoro.
const EXTRA_SCORE_THRESHOLD: i64 = 20 * MINUTE;
const MAX_SCORE: f64 = 2.0;
/// Safety net if a server was offline for days with auto-start on.
const MAX_CATCH_UP: usize = 64;
const MAX_DURATION: i64 = 8 * HOUR;
/// An Infinite-mode block that nobody stops ends after this long.
const INFINITE_CAP: i64 = 12 * HOUR;

/// How many pomodoros a focus block is worth toward the long break.
///
/// Mirrors the original Focus Timer rule: a block counts once 75% of it was
/// spent; blocks of 20 min or more can count up to twice when extended.
pub fn pomodoro_score(intended_ms: i64, focus_ms: i64) -> f64 {
    if intended_ms <= 0 || focus_ms <= 0 {
        return 0.0;
    }
    let mut intended = intended_ms;
    if focus_ms >= EXTRA_SCORE_THRESHOLD {
        intended = intended.max(EXTRA_SCORE_THRESHOLD);
    }
    let threshold = ((intended as f64) * COMPLETION_THRESHOLD).floor().max(1.0);
    if intended >= EXTRA_SCORE_THRESHOLD {
        let base = focus_ms / intended;
        let partial = (focus_ms - base * intended) as f64 / threshold;
        (base as f64 + partial).floor().clamp(0.0, MAX_SCORE)
    } else {
        (focus_ms as f64 / threshold).floor().clamp(0.0, 1.0)
    }
}

impl TimerState {
    pub fn new(settings: &Settings, now: i64) -> TimerState {
        let (duration_ms, open_ended) = block_length(Phase::Pomodoro, settings);
        TimerState {
            status: Status::Stopped,
            phase: Phase::Pomodoro,
            duration_ms,
            planned_ms: duration_ms,
            open_ended,
            started_at: None,
            paused_at: None,
            paused_ms: 0,
            interruptions: 0,
            block_id: crate::new_id(),
            announced: false,
            auto_started: false,
            subject_id: None,
            task_id: None,
            session: Session::new(),
            changed_at: now,
            version: 0,
        }
    }

    pub fn is_active(&self) -> bool {
        matches!(self.status, Status::Running | Status::Paused)
    }

    /// Time spent in the current block, pauses excluded.
    pub fn elapsed(&self, now: i64) -> i64 {
        let Some(started) = self.started_at else { return 0 };
        let until = match self.status {
            Status::Running => now,
            Status::Paused => self.paused_at.unwrap_or(now),
            _ => return 0,
        };
        (until - started - self.paused_ms).max(0)
    }

    pub fn remaining(&self, now: i64) -> i64 {
        (self.duration_ms - self.elapsed(now)).max(0)
    }

    /// Wall-clock time at which the running block will finish.
    pub fn end_at(&self) -> Option<i64> {
        match (self.status, self.started_at) {
            (Status::Running, Some(started)) => Some(started + self.paused_ms + self.duration_ms),
            _ => None,
        }
    }

    pub fn needs_long_break(&self, settings: &Settings) -> bool {
        settings.cycles > 0 && self.session.score >= settings.cycles as f64
    }

    /// The earliest moment `tick` has something to do, so the server can
    /// sleep until then instead of polling.
    pub fn next_deadline(&self, settings: &Settings) -> Option<i64> {
        match self.status {
            Status::Running => {
                let end = self.end_at()?;
                let announce = settings.announce_secs as i64 * SECOND;
                if !self.announced && !self.open_ended && announce > 0 && self.duration_ms > announce * 2 {
                    Some(end - announce)
                } else {
                    Some(end)
                }
            }
            Status::Stopped | Status::Waiting if self.session.has_progress() => {
                Some(self.changed_at + settings.expiry_secs as i64 * SECOND)
            }
            _ => None,
        }
    }

    // ----------------------------------------------------------------------
    // Commands
    // ----------------------------------------------------------------------

    pub fn apply(&mut self, cmd: Command, settings: &Settings, now: i64) -> Vec<Event> {
        let mut events = self.tick(settings, now);
        let before = self.clone();

        match cmd {
            Command::Toggle if settings.mode == Mode::Infinite && self.status == Status::Running => {
                let cmd = if self.phase == Phase::Pomodoro { Command::Pause } else { Command::Resume };
                let mut more = self.apply(cmd, settings, now);
                events.append(&mut more);
                return events;
            }
            Command::Pause | Command::Resume | Command::Skip
                if settings.mode == Mode::Infinite && self.status == Status::Running && self.open_ended =>
            {
                // Infinite: "pause" starts counting break time, "resume" goes back to work.
                let to_break = self.phase == Phase::Pomodoro;
                let wanted = match cmd {
                    Command::Pause => to_break,
                    Command::Resume => !to_break,
                    _ => true,
                };
                if wanted {
                    let next = if to_break { Phase::ShortBreak } else { Phase::Pomodoro };
                    self.close_block(settings, now, EndReason::Switched, &mut events);
                    self.prepare(next, settings, Status::Stopped, now);
                    self.start_block(now, false, &mut events);
                    events.push(if to_break { Event::Paused { phase: Phase::Pomodoro } } else { Event::Resumed { phase: Phase::Pomodoro } });
                }
            }
            Command::Toggle => {
                let cmd = match self.status {
                    Status::Running => Command::Pause,
                    Status::Paused => Command::Resume,
                    _ => Command::Start { phase: None },
                };
                return {
                    let mut more = self.apply(cmd, settings, now);
                    events.append(&mut more);
                    events
                };
            }
            Command::Start { phase } => self.cmd_start(phase, settings, now, &mut events),
            Command::Pause => {
                if self.status == Status::Running {
                    self.status = Status::Paused;
                    self.paused_at = Some(now);
                    if self.phase == Phase::Pomodoro {
                        self.interruptions += 1;
                    }
                    events.push(Event::Paused { phase: self.phase });
                }
            }
            Command::Resume => self.resume(now, &mut events),
            Command::Stop => {
                if self.is_active() {
                    let phase = self.phase;
                    self.close_block(settings, now, EndReason::Stopped, &mut events);
                    self.prepare(Phase::Pomodoro, settings, Status::Stopped, now);
                    events.push(Event::Stopped { phase });
                } else if self.status == Status::Waiting {
                    let phase = self.phase;
                    self.prepare(Phase::Pomodoro, settings, Status::Stopped, now);
                    events.push(Event::Stopped { phase });
                }
            }
            Command::Skip => self.cmd_skip(settings, now, &mut events),
            Command::Reset => {
                if self.is_active() {
                    self.close_block(settings, now, EndReason::Reset, &mut events);
                }
                self.session = Session::new();
                self.prepare(Phase::Pomodoro, settings, Status::Stopped, now);
                events.push(Event::SessionReset { expired: false });
            }
            Command::Extend { ms } => {
                if self.status == Status::Stopped || self.status == Status::Waiting {
                    self.duration_ms = (self.duration_ms + ms).clamp(MINUTE, MAX_DURATION);
                    self.planned_ms = self.duration_ms;
                } else {
                    let elapsed = self.elapsed(now);
                    self.duration_ms = (self.duration_ms + ms).max(elapsed).clamp(0, MAX_DURATION);
                    let announce = settings.announce_secs as i64 * SECOND;
                    if self.remaining(now) > announce {
                        self.announced = false;
                    }
                }
                events.push(Event::Changed);
            }
            Command::Rewind { ms } => {
                let ms = ms.max(0);
                match self.status {
                    Status::Running => {
                        let elapsed = self.elapsed(now);
                        self.paused_ms += ms.min(elapsed);
                        if self.phase == Phase::Pomodoro {
                            self.interruptions += 1;
                        }
                        events.push(Event::Changed);
                    }
                    Status::Paused => {
                        let elapsed = self.elapsed(now);
                        if let Some(p) = self.paused_at.as_mut() {
                            *p -= ms.min(elapsed);
                        }
                        events.push(Event::Changed);
                    }
                    _ => {}
                }
            }
            Command::SetFocus { subject_id, task_id } => {
                self.subject_id = subject_id.filter(|s| !s.is_empty());
                self.task_id = task_id.filter(|s| !s.is_empty());
                events.push(Event::Changed);
            }
        }

        if *self != before {
            self.touch(now);
        }
        // A command may have made the block due (e.g. shortening it).
        events.extend(self.tick(settings, now));
        events
    }

    fn cmd_start(&mut self, phase: Option<Phase>, settings: &Settings, now: i64, events: &mut Vec<Event>) {
        match self.status {
            Status::Stopped if settings.mode == Mode::Infinite => {
                // Every Infinite run is its own session, so its totals start at zero.
                self.session = Session::new();
                self.prepare(Phase::Pomodoro, settings, Status::Stopped, now);
                self.start_block(now, false, events);
            }
            Status::Stopped | Status::Waiting => {
                let target = phase.unwrap_or(self.phase);
                // Keep a computed duration (Flowtime break, user extension) when
                // confirming the block that is already waiting.
                if target != self.phase || self.status == Status::Stopped && phase.is_some() {
                    self.prepare(target, settings, self.status, now);
                }
                self.start_block(now, false, events);
            }
            Status::Paused if phase.is_none() || phase == Some(self.phase) => self.resume(now, events),
            Status::Running if phase.is_none() || phase == Some(self.phase) => {}
            Status::Running | Status::Paused => {
                let target = phase.expect("checked above");
                self.close_block(settings, now, EndReason::Switched, events);
                self.prepare(target, settings, Status::Stopped, now);
                self.start_block(now, false, events);
            }
        }
    }

    fn cmd_skip(&mut self, settings: &Settings, now: i64, events: &mut Vec<Event>) {
        match self.status {
            Status::Running | Status::Paused => {
                let phase = self.phase;
                let was_open_ended = self.open_ended;
                let focus = self.elapsed(now);
                let record = self.close_block(settings, now, EndReason::Skipped, events);
                events.push(Event::Skipped { phase });
                let completed_long_break = phase == Phase::LongBreak && record.completed;
                let next = self.next_phase(phase, settings);
                if completed_long_break {
                    self.complete_session(events);
                }
                self.prepare(next, settings, Status::Stopped, now);
                if phase == Phase::Pomodoro && was_open_ended {
                    self.duration_ms = flow_break_ms(focus, settings);
                    self.planned_ms = self.duration_ms;
                }
                self.start_block(now, false, events);
            }
            Status::Waiting => {
                let skipped = self.phase;
                events.push(Event::Skipped { phase: skipped });
                let next = if skipped.is_break() { Phase::Pomodoro } else { self.next_phase(Phase::Pomodoro, settings) };
                self.prepare(next, settings, Status::Stopped, now);
                self.start_block(now, false, events);
            }
            Status::Stopped => {}
        }
    }

    fn resume(&mut self, now: i64, events: &mut Vec<Event>) {
        if self.status == Status::Paused {
            if let Some(p) = self.paused_at.take() {
                self.paused_ms += (now - p).max(0);
            }
            self.status = Status::Running;
            events.push(Event::Resumed { phase: self.phase });
        }
    }

    // ----------------------------------------------------------------------
    // Passage of time
    // ----------------------------------------------------------------------

    /// Advance the state to `now`: finish blocks whose time is up (chaining
    /// auto-started blocks at their exact boundaries), announce blocks that
    /// are about to end, and expire stale sessions.
    pub fn tick(&mut self, settings: &Settings, now: i64) -> Vec<Event> {
        let mut events = Vec::new();
        let before_version = self.clone();

        for _ in 0..MAX_CATCH_UP {
            let Some(end) = self.end_at() else { break };
            if end > now {
                break;
            }
            self.finish_block(settings, end, &mut events);
        }

        if self.status == Status::Running && !self.announced && !self.open_ended {
            let announce = settings.announce_secs as i64 * SECOND;
            let remaining = self.remaining(now);
            if announce > 0 && remaining <= announce && remaining > 0 {
                self.announced = true;
                if self.duration_ms > announce * 2 {
                    events.push(Event::AboutToEnd { phase: self.phase, remaining_ms: remaining });
                }
            }
        }

        if matches!(self.status, Status::Stopped | Status::Waiting)
            && self.session.has_progress()
            && now - self.changed_at >= settings.expiry_secs as i64 * SECOND
        {
            let at = self.changed_at + settings.expiry_secs as i64 * SECOND;
            self.session = Session::new();
            self.prepare(Phase::Pomodoro, settings, Status::Stopped, at);
            self.touch(at);
            events.push(Event::SessionReset { expired: true });
        }

        if *self != before_version && self.version == before_version.version {
            self.touch(self.changed_at.max(before_version.changed_at));
        }
        events
    }

    fn finish_block(&mut self, settings: &Settings, end: i64, events: &mut Vec<Event>) {
        let phase = self.phase;
        if settings.mode == Mode::Infinite && self.open_ended {
            self.close_block(settings, end, EndReason::Finished, events);
            self.prepare(Phase::Pomodoro, settings, Status::Stopped, end);
            events.push(Event::Stopped { phase });
            return;
        }
        let was_open_ended = self.open_ended;
        let focus = self.elapsed(end);
        let record = self.close_block(settings, end, EndReason::Finished, events);
        let next = self.next_phase(phase, settings);
        events.push(Event::Finished { phase, next });

        let session_done = phase == Phase::LongBreak && record.completed;
        if session_done {
            self.complete_session(events);
        }

        let status = if session_done {
            Status::Waiting
        } else if next.is_break() {
            if settings.auto_start_breaks { Status::Running } else { Status::Waiting }
        } else if settings.auto_start_pomodoros {
            Status::Running
        } else {
            Status::Waiting
        };

        self.prepare(next, settings, Status::Waiting, end);
        if phase == Phase::Pomodoro && was_open_ended {
            self.duration_ms = flow_break_ms(focus, settings);
            self.planned_ms = self.duration_ms;
        }
        if status == Status::Running {
            self.start_block(end, true, events);
        } else {
            self.touch(end);
            events.push(Event::Waiting { next });
        }
    }

    // ----------------------------------------------------------------------
    // Helpers
    // ----------------------------------------------------------------------

    fn next_phase(&self, after: Phase, settings: &Settings) -> Phase {
        match after {
            Phase::Pomodoro if self.needs_long_break(settings) => Phase::LongBreak,
            Phase::Pomodoro => Phase::ShortBreak,
            _ => Phase::Pomodoro,
        }
    }

    fn complete_session(&mut self, events: &mut Vec<Event>) {
        events.push(Event::SessionCompleted { pomodoros: self.session.pomodoros });
        self.session = Session::new();
    }

    /// Set up (without starting) the block for `phase`.
    fn prepare(&mut self, phase: Phase, settings: &Settings, status: Status, now: i64) {
        self.status = status;
        self.phase = phase;
        (self.duration_ms, self.open_ended) = block_length(phase, settings);
        self.planned_ms = self.duration_ms;
        self.started_at = None;
        self.paused_at = None;
        self.paused_ms = 0;
        self.interruptions = 0;
        self.announced = false;
        self.auto_started = false;
        self.block_id = crate::new_id();
        self.touch(now);
    }

    fn start_block(&mut self, at: i64, auto: bool, events: &mut Vec<Event>) {
        self.status = Status::Running;
        self.started_at = Some(at);
        self.paused_at = None;
        self.paused_ms = 0;
        self.interruptions = 0;
        self.announced = false;
        self.auto_started = auto;
        if self.session.started_at.is_none() {
            self.session.started_at = Some(at);
        }
        self.touch(at);
        events.push(Event::Started { phase: self.phase, auto });
    }

    /// Close the active block at `at` and emit its record.
    fn close_block(&mut self, settings: &Settings, at: i64, reason: EndReason, events: &mut Vec<Event>) -> BlockRecord {
        let started_at = self.started_at.unwrap_or(at);
        let focus_ms = self.elapsed(at);
        let ongoing_pause = match (self.status, self.paused_at) {
            (Status::Paused, Some(p)) => (at - p).max(0),
            _ => 0,
        };
        let intended_ms = if self.open_ended && self.phase == Phase::Pomodoro {
            settings.duration_ms(Phase::Pomodoro)
        } else if self.open_ended {
            focus_ms.max(1) // a counted-up break is complete by definition
        } else {
            // States saved before `planned_ms` existed fall back to the settings.
            let planned = if self.planned_ms > 0 { self.planned_ms } else { settings.duration_ms(self.phase) };
            self.duration_ms.max(planned)
        };

        let (completed, score) = match self.phase {
            Phase::Pomodoro => {
                let score = pomodoro_score(intended_ms, focus_ms);
                (score >= 1.0, score)
            }
            Phase::ShortBreak => (focus_ms as f64 >= intended_ms as f64 * COMPLETION_THRESHOLD, 0.0),
            Phase::LongBreak => {
                let threshold = (settings.duration_ms(Phase::ShortBreak) + intended_ms) / 2;
                (focus_ms >= threshold.min(intended_ms), 0.0)
            }
        };

        if self.phase == Phase::Pomodoro {
            self.session.focus_ms += focus_ms;
        } else {
            self.session.break_ms += focus_ms;
        }
        if self.phase == Phase::Pomodoro {
            self.session.score += score;
            if completed {
                self.session.pomodoros += 1;
            }
        }

        let record = BlockRecord {
            id: self.block_id.clone(),
            session_id: self.session.id.clone(),
            phase: self.phase,
            started_at,
            ended_at: at.max(started_at),
            intended_ms,
            focus_ms,
            paused_ms: self.paused_ms + ongoing_pause,
            interruptions: self.interruptions,
            completed,
            score,
            subject_id: self.subject_id.clone(),
            task_id: self.task_id.clone(),
        };
        events.push(Event::BlockEnded { record: record.clone(), reason });
        record
    }

    fn touch(&mut self, at: i64) {
        self.changed_at = at;
        self.version += 1;
    }

    /// Re-read durations after the user changed their settings. A running
    /// block keeps its length (use `Extend` for that); a waiting one updates.
    pub fn apply_settings(&mut self, settings: &Settings, now: i64) -> bool {
        if self.is_active() {
            return false;
        }
        let (duration, open_ended) = block_length(self.phase, settings);
        if duration != self.duration_ms || open_ended != self.open_ended {
            self.duration_ms = duration;
            self.planned_ms = duration;
            self.open_ended = open_ended;
            self.touch(now);
            return true;
        }
        false
    }
}

/// Default length of a block and whether it counts up (Flowtime focus).
fn block_length(phase: Phase, settings: &Settings) -> (i64, bool) {
    if settings.mode == Mode::Infinite {
        // Both work and break count up; the cap is only a safety net.
        return (INFINITE_CAP, true);
    }
    if phase == Phase::Pomodoro && settings.mode == Mode::Flowtime {
        (settings.flow_max_focus_secs as i64 * SECOND, true)
    } else {
        (settings.duration_ms(phase), false)
    }
}

/// Flowtime break length for a given amount of focus.
pub fn flow_break_ms(focus_ms: i64, settings: &Settings) -> i64 {
    let ms = (focus_ms as f64 / settings.flow_break_ratio) as i64;
    let min = settings.flow_min_break_secs as i64 * SECOND;
    let max = settings.flow_max_break_secs as i64 * SECOND;
    // Round to whole minutes to keep the countdown friendly.
    let ms = ((ms + MINUTE / 2) / MINUTE) * MINUTE;
    ms.clamp(min, max)
}
