use chrono::NaiveDate;

use crate::model::*;
use crate::stats;
use crate::*;

const T0: i64 = 1_700_000_000_000;

fn settings() -> Settings {
    Settings::default()
}

fn records(events: &[Event]) -> Vec<BlockRecord> {
    events
        .iter()
        .filter_map(|e| match e {
            Event::BlockEnded { record, .. } => Some(record.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn start_pause_resume_accounts_for_pauses() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    assert_eq!(t.status, Status::Running);
    assert_eq!(t.remaining(T0 + 5 * MINUTE), 20 * MINUTE);

    t.apply(Command::Pause, &s, T0 + 5 * MINUTE);
    assert_eq!(t.remaining(T0 + 30 * MINUTE), 20 * MINUTE, "paused time does not count");
    t.apply(Command::Resume, &s, T0 + 10 * MINUTE);
    assert_eq!(t.remaining(T0 + 10 * MINUTE), 20 * MINUTE);
    assert_eq!(t.end_at(), Some(T0 + 30 * MINUTE));
    assert_eq!(t.interruptions, 1);
}

#[test]
fn finishing_a_pomodoro_auto_starts_a_break_at_the_exact_boundary() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    // The server was asleep and ticks 2 minutes late.
    let events = t.tick(&s, T0 + 27 * MINUTE);
    assert!(events.iter().any(|e| matches!(e, Event::Finished { phase: Phase::Pomodoro, .. })));
    assert_eq!(t.phase, Phase::ShortBreak);
    assert_eq!(t.status, Status::Running);
    assert_eq!(t.started_at, Some(T0 + 25 * MINUTE), "no drift");
    assert_eq!(t.remaining(T0 + 27 * MINUTE), 3 * MINUTE);
    let recs = records(&events);
    assert_eq!(recs.len(), 1);
    assert!(recs[0].completed);
    assert_eq!(recs[0].focus_ms, 25 * MINUTE);
    assert_eq!(t.session.pomodoros, 1);
}

#[test]
fn break_end_waits_for_confirmation_by_default() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    let events = t.tick(&s, T0 + 31 * MINUTE);
    assert_eq!(t.status, Status::Waiting);
    assert_eq!(t.phase, Phase::Pomodoro);
    assert!(events.iter().any(|e| matches!(e, Event::Waiting { next: Phase::Pomodoro })));
    t.apply(Command::Start { phase: None }, &s, T0 + 32 * MINUTE);
    assert_eq!(t.status, Status::Running);
    assert_eq!(t.started_at, Some(T0 + 32 * MINUTE));
}

#[test]
fn long_break_after_four_cycles_then_session_completes() {
    let s = Settings { auto_start_pomodoros: true, ..settings() };
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    let mut phases = vec![];
    let mut now = T0;
    for _ in 0..8 {
        now = t.end_at().unwrap();
        t.tick(&s, now);
        phases.push(t.phase);
    }
    assert_eq!(
        phases,
        vec![
            Phase::ShortBreak,
            Phase::Pomodoro,
            Phase::ShortBreak,
            Phase::Pomodoro,
            Phase::ShortBreak,
            Phase::Pomodoro,
            Phase::LongBreak,
            Phase::Pomodoro,
        ]
    );
    // After the long break the session is complete and waits for a new start.
    assert_eq!(t.status, Status::Waiting);
    assert_eq!(t.session.pomodoros, 0);
    assert!(!t.session.has_progress());
    let _ = now;
}

#[test]
fn skipping_early_does_not_count_but_75_percent_does() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    let ev = t.apply(Command::Skip, &s, T0 + 10 * MINUTE);
    let r = &records(&ev)[0];
    assert!(!r.completed);
    assert_eq!(t.phase, Phase::ShortBreak);
    assert_eq!(t.status, Status::Running);
    assert_eq!(t.session.pomodoros, 0);

    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    let ev = t.apply(Command::Skip, &s, T0 + 19 * MINUTE);
    assert!(records(&ev)[0].completed, "19/25 min is over 75%");
    assert_eq!(t.session.pomodoros, 1);
}

#[test]
fn scoring_matches_reference_rules() {
    assert_eq!(pomodoro_score(25 * MINUTE, 18 * MINUTE), 0.0);
    assert_eq!(pomodoro_score(25 * MINUTE, 19 * MINUTE), 1.0);
    assert_eq!(pomodoro_score(25 * MINUTE, 50 * MINUTE), 2.0);
    assert_eq!(pomodoro_score(25 * MINUTE, 200 * MINUTE), 2.0, "capped");
    assert_eq!(pomodoro_score(10 * MINUTE, 8 * MINUTE), 1.0);
    assert_eq!(pomodoro_score(10 * MINUTE, 30 * MINUTE), 1.0, "short blocks count once");
}

#[test]
fn stop_keeps_session_and_expiry_resets_it() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    t.apply(Command::Stop, &s, T0 + 20 * MINUTE);
    assert_eq!(t.status, Status::Stopped);
    assert_eq!(t.session.pomodoros, 1);
    assert!(t.tick(&s, T0 + 50 * MINUTE).is_empty());
    let ev = t.tick(&s, T0 + 81 * MINUTE);
    assert!(ev.iter().any(|e| matches!(e, Event::SessionReset { expired: true })));
    assert_eq!(t.session.pomodoros, 0);
}

#[test]
fn announcement_fires_once_before_end() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    assert_eq!(t.next_deadline(&s), Some(T0 + 24 * MINUTE));
    let ev = t.tick(&s, T0 + 24 * MINUTE + 10 * SECOND);
    assert!(ev.iter().any(|e| matches!(e, Event::AboutToEnd { .. })));
    assert!(t.tick(&s, T0 + 24 * MINUTE + 20 * SECOND).is_empty());
    assert_eq!(t.next_deadline(&s), Some(T0 + 25 * MINUTE));
}

#[test]
fn extend_and_rewind() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    t.apply(Command::Extend { ms: 5 * MINUTE }, &s, T0 + MINUTE);
    assert_eq!(t.end_at(), Some(T0 + 30 * MINUTE));
    t.apply(Command::Rewind { ms: 2 * MINUTE }, &s, T0 + 10 * MINUTE);
    assert_eq!(t.elapsed(T0 + 10 * MINUTE), 8 * MINUTE);
    // Shortening past the elapsed time finishes the block right away...
    let ev = t.apply(Command::Extend { ms: -60 * MINUTE }, &s, T0 + 10 * MINUTE);
    assert!(ev.iter().any(|e| matches!(e, Event::Finished { .. })));
    // ...but 8 minutes of a planned 25 is not a completed pomodoro.
    assert!(!records(&ev)[0].completed);
    assert_eq!(t.session.pomodoros, 0);
}

#[test]
fn flowtime_break_is_proportional() {
    let s = Settings { mode: Mode::Flowtime, ..settings() };
    let mut t = TimerState::new(&s, T0);
    assert!(t.open_ended);
    t.apply(Command::Start { phase: None }, &s, T0);
    t.apply(Command::Skip, &s, T0 + 50 * MINUTE);
    assert_eq!(t.phase, Phase::ShortBreak);
    assert_eq!(t.duration_ms, 10 * MINUTE);
    assert!(!t.open_ended);
    assert_eq!(t.session.score, 2.0);
}

#[test]
fn switching_phase_while_running_records_the_partial_block() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    let ev = t.apply(Command::Start { phase: Some(Phase::LongBreak) }, &s, T0 + 5 * MINUTE);
    assert_eq!(records(&ev).len(), 1);
    assert_eq!(t.phase, Phase::LongBreak);
    assert_eq!(t.duration_ms, 15 * MINUTE);
}

#[test]
fn toggle_cycles_states_and_version_increases() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    let v0 = t.version;
    t.apply(Command::Toggle, &s, T0);
    assert_eq!(t.status, Status::Running);
    t.apply(Command::Toggle, &s, T0 + 1000);
    assert_eq!(t.status, Status::Paused);
    t.apply(Command::Toggle, &s, T0 + 2000);
    assert_eq!(t.status, Status::Running);
    assert!(t.version > v0);
    // No-op commands do not bump the version.
    let v = t.version;
    t.apply(Command::Resume, &s, T0 + 3000);
    assert_eq!(t.version, v);
}

#[test]
fn json_round_trip_for_commands() {
    let c: Command = serde_json::from_str(r#"{"action":"start","phase":"long_break"}"#).unwrap();
    assert_eq!(c, Command::Start { phase: Some(Phase::LongBreak) });
    let c: Command = serde_json::from_str(r#"{"action":"extend","ms":60000}"#).unwrap();
    assert_eq!(c, Command::Extend { ms: 60000 });
    let c: Command = serde_json::from_str(r#"{"action":"toggle"}"#).unwrap();
    assert_eq!(c, Command::Toggle);
}

#[test]
fn stats_split_across_midnight_in_local_time() {
    let tz: chrono_tz::Tz = "Europe/Paris".parse().unwrap();
    // 2024-03-10 23:50 Paris = 22:50 UTC.
    let start = chrono::DateTime::parse_from_rfc3339("2024-03-10T22:50:00Z").unwrap().timestamp_millis();
    let rec = BlockRecord {
        id: "a".into(),
        session_id: "s".into(),
        phase: Phase::Pomodoro,
        started_at: start,
        ended_at: start + 20 * MINUTE,
        intended_ms: 25 * MINUTE,
        focus_ms: 20 * MINUTE,
        paused_ms: 0,
        interruptions: 0,
        completed: true,
        score: 1.0,
        subject_id: Some("math".into()),
        task_id: None,
    };
    let d1 = NaiveDate::from_ymd_opt(2024, 3, 10).unwrap();
    let d2 = NaiveDate::from_ymd_opt(2024, 3, 11).unwrap();
    let r = stats::build_report(std::slice::from_ref(&rec), tz, d1, d2);
    assert_eq!(r.days[0].focus_ms, 10 * MINUTE);
    assert_eq!(r.days[1].focus_ms, 10 * MINUTE);
    assert_eq!(r.days[0].pomodoros, 1);
    assert_eq!(r.hours[23], 10 * MINUTE);
    assert_eq!(r.hours[0], 10 * MINUTE);
    assert_eq!(r.subjects[0].subject_id.as_deref(), Some("math"));
    assert_eq!(r.total_focus_ms, 20 * MINUTE);
}

#[test]
fn streaks_count_consecutive_goal_days() {
    let d = |n| NaiveDate::from_ymd_opt(2024, 1, n).unwrap();
    let goal = 60 * MINUTE;
    let mut daily = std::collections::BTreeMap::new();
    for n in [1, 2, 3, 5, 6] {
        daily.insert(d(n), goal);
    }
    daily.insert(d(7), 10 * MINUTE);
    let s = stats::streaks(&daily, goal, d(7));
    assert_eq!(s.current, 2, "today not met yet does not break the streak");
    assert_eq!(s.best, 3);
    assert!(!s.goal_met_today);
    let s = stats::streaks(&daily, goal, d(8));
    assert_eq!(s.current, 0);
}

#[test]
fn settings_are_sanitized() {
    let s = Settings { pomodoro_secs: 1, timezone: "Mars/Olympus".into(), flow_break_ratio: f64::NAN, ..settings() }.sanitized();
    assert_eq!(s.pomodoro_secs, 60);
    assert_eq!(s.timezone, "UTC");
    assert_eq!(s.flow_break_ratio, 5.0);
}


#[test]
fn leftovers_of_the_removed_infinite_mode_become_normal_blocks() {
    // Settings saved with mode "infinite" load as Pomodoro.
    let s: Settings = serde_json::from_value(serde_json::json!({ "mode": "infinite", "pomodoro_secs": 1500 })).unwrap();
    assert_eq!(s.mode, Mode::Pomodoro);
    // A running block it left behind counted up for 12 hours: it gets the
    // normal 25 minutes and ends then.
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    t.duration_ms = 12 * HOUR;
    t.planned_ms = 12 * HOUR;
    t.open_ended = true;
    t.tick(&s, T0 + MINUTE);
    assert!(!t.open_ended);
    assert_eq!(t.duration_ms, 25 * MINUTE);
    let ev = t.tick(&s, T0 + 26 * MINUTE);
    assert!(ev.iter().any(|e| matches!(e, Event::Finished { phase: Phase::Pomodoro, .. })));
    // A stopped one shows 25:00 again instead of counting up.
    let mut idle = TimerState::new(&s, T0);
    idle.duration_ms = 12 * HOUR;
    idle.open_ended = true;
    idle.tick(&s, T0);
    assert_eq!((idle.duration_ms, idle.open_ended), (25 * MINUTE, false));
}

#[test]
fn a_late_tap_lands_on_the_block_that_was_on_screen() {
    let s = settings();
    let mut t = TimerState::new(&s, T0);
    t.apply(Command::Start { phase: None }, &s, T0);
    // Skip tapped a second before the pomodoro ends, arriving 5 s after it.
    let tap = T0 + 25 * MINUTE - SECOND;
    t.apply_at(Command::Skip, &s, tap, T0 + 25 * MINUTE + 5 * SECOND);
    // It skipped the pomodoro (the break starts at the tap), not the break.
    assert_eq!((t.phase, t.status), (Phase::ShortBreak, Status::Running));
    assert_eq!(t.started_at, Some(tap));
}

#[test]
fn an_offline_tap_never_overrides_a_newer_change_from_another_device() {
    let s = settings();
    // The phone saw the timer stopped and tapped start while offline at T0.
    // Meanwhile the computer started at T0 + 5 min and paused at + 10 min.
    let mut t = TimerState::new(&s, T0 - HOUR);
    t.apply(Command::Start { phase: None }, &s, T0 + 5 * MINUTE);
    t.apply(Command::Pause, &s, T0 + 10 * MINUTE);
    let before = t.clone();
    // The phone comes back online at + 20 min and replays its tap: dropped.
    assert!(t.is_stale(&Command::Toggle, T0));
    t.apply_at(Command::Toggle, &s, T0, T0 + 20 * MINUTE);
    assert_eq!(t, before, "the computer's pause stays");
    // Choosing what to focus on still applies.
    let focus = Command::SetFocus { subject_id: Some("maths".into()), task_id: None };
    assert!(!t.is_stale(&focus, T0));
    t.apply_at(focus, &s, T0, T0 + 20 * MINUTE);
    assert_eq!(t.subject_id.as_deref(), Some("maths"));
}

#[test]
fn taps_replayed_in_order_all_apply() {
    let s = settings();
    let mut t = TimerState::new(&s, T0 - HOUR);
    // Offline: start at T0, pause at + 5 min; replayed at + 20 min.
    let now = T0 + 20 * MINUTE;
    t.apply_at(Command::Start { phase: None }, &s, T0, now);
    t.apply_at(Command::Pause, &s, T0 + 5 * MINUTE, now);
    assert_eq!(t.status, Status::Paused);
    assert_eq!(t.elapsed(now), 5 * MINUTE);
    // A block that ended while the device was offline is caught up too.
    let mut u = TimerState::new(&s, T0 - HOUR);
    u.apply_at(Command::Start { phase: None }, &s, T0, T0 + 27 * MINUTE);
    assert_eq!((u.phase, u.status), (Phase::ShortBreak, Status::Running));
    assert_eq!(u.started_at, Some(T0 + 25 * MINUTE));
}

#[test]
fn an_outbox_replayed_after_its_block_would_have_ended_keeps_every_tap() {
    let s = settings();
    // Offline: start at T0, pause at + 10 min; back online at + 40 min, when
    // the pomodoro would long have ended had nobody paused it.
    let now = T0 + 40 * MINUTE;
    let taps = [(Command::Start { phase: None }, T0), (Command::Pause, T0 + 10 * MINUTE)];
    // Replayed one at a time, the start runs on to now and ends the block,
    // so the pause looks older than the timer's latest change.
    let mut apart = TimerState::new(&s, T0 - HOUR);
    for (cmd, at) in taps.clone() {
        apart.apply_at(cmd, &s, at, now);
    }
    assert_eq!(apart.status, Status::Waiting, "the pause was lost");
    // Replayed in one go, the pause lands where it was made.
    let mut t = TimerState::new(&s, T0 - HOUR);
    let events = t.apply_all_at(taps, &s, now);
    assert_eq!((t.phase, t.status), (Phase::Pomodoro, Status::Paused));
    assert_eq!(t.elapsed(now), 10 * MINUTE);
    assert!(records(&events).is_empty(), "no pomodoro was finished");
}

#[test]
fn the_device_that_syncs_second_loses_its_whole_offline_run() {
    let s = settings();
    let now = T0 + 40 * MINUTE;
    // Both offline. The computer started at T0 and paused at + 10 min, the
    // phone started at + 5 min and stopped at + 28 min. The computer syncs
    // first.
    let mut t = TimerState::new(&s, T0 - HOUR);
    t.apply_all_at([(Command::Start { phase: None }, T0), (Command::Pause, T0 + 10 * MINUTE)], &s, now);
    let computer = t.clone();
    // The phone's start is older than the computer's pause, so the stop that
    // followed it was meant for a block that never existed here: both are
    // dropped. What it chose to focus on still applies.
    let focus = Command::SetFocus { subject_id: Some("maths".into()), task_id: None };
    let events = t.apply_all_at(
        [(Command::Start { phase: None }, T0 + 5 * MINUTE), (Command::Stop, T0 + 28 * MINUTE), (focus, T0 + 29 * MINUTE)],
        &s,
        now,
    );
    assert!(records(&events).is_empty());
    assert_eq!((t.status, t.elapsed(now)), (Status::Paused, 10 * MINUTE), "the computer's pause stays");
    assert_eq!(t.subject_id.as_deref(), Some("maths"));
    assert_eq!(t.started_at, computer.started_at);
}
