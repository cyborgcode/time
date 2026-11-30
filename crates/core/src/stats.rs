//! Statistics: daily / weekly / monthly totals, per-subject breakdown,
//! best hours of the day, streaks. Time is split into 15-minute UTC slots,
//! which line up with local hours in every timezone (all offsets are
//! multiples of 15 minutes), so a block crossing midnight is split correctly.

use std::collections::{BTreeMap, HashMap};

use chrono::{Datelike, Duration, NaiveDate, TimeZone, Timelike};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};

use crate::model::{BlockRecord, Phase, MINUTE};

const SLOT: i64 = 15 * MINUTE;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct DayStat {
    pub date: NaiveDate,
    pub focus_ms: i64,
    pub break_ms: i64,
    pub pomodoros: u32,
    pub interruptions: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SubjectStat {
    pub subject_id: Option<String>,
    pub focus_ms: i64,
    pub pomodoros: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Streak {
    pub current: u32,
    pub best: u32,
    pub goal_met_today: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Report {
    pub from: NaiveDate,
    pub to: NaiveDate,
    pub days: Vec<DayStat>,
    pub subjects: Vec<SubjectStat>,
    /// Focus time per local hour of the day (0-23).
    pub hours: Vec<i64>,
    /// Break time per local hour of the day (0-23).
    pub break_hours: Vec<i64>,
    /// Focus time per weekday, Monday first.
    pub weekdays: Vec<i64>,
    pub total_focus_ms: i64,
    pub total_break_ms: i64,
    pub pomodoros: u32,
    pub started_pomodoros: u32,
    pub interruptions: u32,
    /// Share of started focus blocks that reached the completion threshold.
    pub completion_rate: f64,
    /// Average focus over days with any focus.
    pub avg_active_day_ms: i64,
    pub active_days: u32,
    pub best_day: Option<DayStat>,
}

pub fn local_date(ts: i64, tz: Tz) -> NaiveDate {
    tz.timestamp_millis_opt(ts).single().map(|d| d.date_naive()).unwrap_or_default()
}

/// UTC millisecond bounds `[start, end)` covering the local days `from..=to`.
pub fn range_bounds(from: NaiveDate, to: NaiveDate, tz: Tz) -> (i64, i64) {
    let start = local_midnight(from, tz);
    let end = local_midnight(to + Duration::days(1), tz);
    (start, end)
}

fn local_midnight(date: NaiveDate, tz: Tz) -> i64 {
    let naive = date.and_hms_opt(0, 0, 0).expect("valid time");
    match tz.from_local_datetime(&naive) {
        chrono::LocalResult::Single(d) => d.timestamp_millis(),
        chrono::LocalResult::Ambiguous(a, _) => a.timestamp_millis(),
        // Midnight skipped by DST: take 1 a.m.
        chrono::LocalResult::None => tz
            .from_local_datetime(&(naive + Duration::hours(1)))
            .earliest()
            .map(|d| d.timestamp_millis())
            .unwrap_or_else(|| naive.and_utc().timestamp_millis()),
    }
}

/// Spread `amount_ms` evenly across the wall-clock span of a block and call
/// `f(local_date, local_hour, weekday_from_monday, ms)` for each slot.
fn for_each_slot(start: i64, end: i64, amount_ms: i64, tz: Tz, mut f: impl FnMut(NaiveDate, u32, u32, i64)) {
    if amount_ms <= 0 {
        return;
    }
    let span = (end - start).max(1);
    if end <= start {
        let local = tz.timestamp_millis_opt(start).single();
        if let Some(l) = local {
            f(l.date_naive(), l.hour(), l.weekday().num_days_from_monday(), amount_ms);
        }
        return;
    }
    let mut t = start;
    let mut assigned = 0i64;
    while t < end {
        let next = (t.div_euclid(SLOT) + 1) * SLOT;
        let seg_end = next.min(end);
        let share = if seg_end == end {
            amount_ms - assigned
        } else {
            ((seg_end - t) as i128 * amount_ms as i128 / span as i128) as i64
        };
        assigned += share;
        if let Some(l) = tz.timestamp_millis_opt(t).single() {
            f(l.date_naive(), l.hour(), l.weekday().num_days_from_monday(), share);
        }
        t = seg_end;
    }
}

/// Build a report for the local days `from..=to`.
pub fn build_report(records: &[BlockRecord], tz: Tz, from: NaiveDate, to: NaiveDate) -> Report {
    let mut days: BTreeMap<NaiveDate, DayStat> = BTreeMap::new();
    let mut d = from;
    while d <= to {
        days.insert(d, DayStat { date: d, ..Default::default() });
        d += Duration::days(1);
    }
    let mut hours = vec![0i64; 24];
    let mut break_hours = vec![0i64; 24];
    let mut weekdays = vec![0i64; 7];
    let mut subjects: HashMap<Option<String>, SubjectStat> = HashMap::new();
    let mut started_pomodoros = 0u32;

    for r in records {
        let in_range = |date: &NaiveDate| *date >= from && *date <= to;
        match r.phase {
            Phase::Pomodoro => {
                let start_date = local_date(r.started_at, tz);
                if in_range(&start_date) {
                    started_pomodoros += 1;
                    let day = days.get_mut(&start_date).expect("zero-filled");
                    day.interruptions += r.interruptions;
                    let subject = subjects.entry(r.subject_id.clone()).or_insert_with(|| SubjectStat {
                        subject_id: r.subject_id.clone(),
                        focus_ms: 0,
                        pomodoros: 0,
                    });
                    if r.completed {
                        day.pomodoros += 1;
                        subject.pomodoros += 1;
                    }
                }
                for_each_slot(r.started_at, r.ended_at, r.focus_ms, tz, |date, hour, wd, ms| {
                    if let Some(day) = days.get_mut(&date) {
                        day.focus_ms += ms;
                        hours[hour as usize] += ms;
                        weekdays[wd as usize] += ms;
                        subjects
                            .entry(r.subject_id.clone())
                            .or_insert_with(|| SubjectStat { subject_id: r.subject_id.clone(), focus_ms: 0, pomodoros: 0 })
                            .focus_ms += ms;
                    }
                });
            }
            Phase::ShortBreak | Phase::LongBreak => {
                for_each_slot(r.started_at, r.ended_at, r.focus_ms, tz, |date, hour, _, ms| {
                    if let Some(day) = days.get_mut(&date) {
                        day.break_ms += ms;
                        break_hours[hour as usize] += ms;
                    }
                });
            }
        }
    }

    let days: Vec<DayStat> = days.into_values().collect();
    let total_focus_ms: i64 = days.iter().map(|d| d.focus_ms).sum();
    let total_break_ms: i64 = days.iter().map(|d| d.break_ms).sum();
    let pomodoros: u32 = days.iter().map(|d| d.pomodoros).sum();
    let interruptions: u32 = days.iter().map(|d| d.interruptions).sum();
    let active_days = days.iter().filter(|d| d.focus_ms >= MINUTE).count() as u32;
    let best_day = days.iter().filter(|d| d.focus_ms > 0).max_by_key(|d| d.focus_ms).cloned();
    let mut subjects: Vec<SubjectStat> = subjects.into_values().filter(|s| s.focus_ms > 0 || s.pomodoros > 0).collect();
    subjects.sort_by_key(|s| std::cmp::Reverse(s.focus_ms));

    Report {
        from,
        to,
        hours,
        break_hours,
        weekdays,
        total_focus_ms,
        total_break_ms,
        pomodoros,
        started_pomodoros,
        interruptions,
        completion_rate: if started_pomodoros > 0 { pomodoros as f64 / started_pomodoros as f64 } else { 0.0 },
        avg_active_day_ms: if active_days > 0 { total_focus_ms / active_days as i64 } else { 0 },
        active_days,
        best_day,
        subjects,
        days,
    }
}

/// Total focus per local day.
pub fn daily_focus(records: &[BlockRecord], tz: Tz) -> BTreeMap<NaiveDate, i64> {
    let mut out = BTreeMap::new();
    for r in records.iter().filter(|r| r.phase == Phase::Pomodoro) {
        for_each_slot(r.started_at, r.ended_at, r.focus_ms, tz, |date, _, _, ms| {
            *out.entry(date).or_insert(0) += ms;
        });
    }
    out
}

/// Consecutive days meeting the daily goal. Today only extends the streak
/// once the goal is met; not meeting it *yet* does not break it.
pub fn streaks(daily: &BTreeMap<NaiveDate, i64>, goal_ms: i64, today: NaiveDate) -> Streak {
    let goal = goal_ms.max(MINUTE);
    let met = |d: &NaiveDate| daily.get(d).copied().unwrap_or(0) >= goal;

    let goal_met_today = met(&today);
    let mut current = 0;
    let mut day = if goal_met_today { today } else { today - Duration::days(1) };
    while met(&day) {
        current += 1;
        day -= Duration::days(1);
    }

    let mut best = 0;
    let mut run = 0;
    let mut prev: Option<NaiveDate> = None;
    for (date, ms) in daily.iter() {
        if *ms >= goal {
            run = match prev {
                Some(p) if *date - p == Duration::days(1) => run + 1,
                _ => 1,
            };
            prev = Some(*date);
            best = best.max(run);
        } else {
            run = 0;
            prev = None;
        }
    }
    Streak { current, best: best.max(current), goal_met_today }
}
