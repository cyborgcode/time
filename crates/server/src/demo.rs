//! Sample history to explore the app with: about six weeks of study sessions
//! in the user's timezone. Every row id starts with `demo_` so it can be
//! removed again without touching real data.

use chrono::{Duration, NaiveDate, TimeZone};
use chrono_tz::Tz;
use time_engine::{pomodoro_score, BlockRecord, Phase, MINUTE};

use crate::db::{Db, Stmt};

struct Rng(u64);

impl Rng {
    fn new(seed: &str) -> Rng {
        Rng(seed.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3)) | 1)
    }
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn range(&mut self, lo: i64, hi: i64) -> i64 {
        lo + (self.next() % ((hi - lo + 1) as u64)) as i64
    }
    fn chance(&mut self, p: f64) -> bool {
        (self.next() % 10_000) as f64 / 10_000.0 < p
    }
}

fn local(tz: Tz, date: NaiveDate, minutes: i64) -> Option<i64> {
    let naive = date.and_hms_opt(0, 0, 0)? + Duration::minutes(minutes);
    tz.from_local_datetime(&naive).earliest().map(|d| d.timestamp_millis())
}

/// Statements inserting the sample history (oldest first).
pub fn history(user_id: &str, tz: Tz, now: i64) -> Vec<Stmt> {
    let mut rng = Rng::new(user_id);
    let today = time_engine::stats::local_date(now, tz);
    let mut stmts = Vec::new();
    let mut n = 0u32;
    for days_ago in (0..=42).rev() {
        let date = today - Duration::days(days_ago);
        // A current streak: the last 9 days are all solid study days.
        let streak = days_ago <= 9;
        if !streak && rng.chance(0.14) {
            continue;
        }
        let session_id = format!("demo_s{days_ago}");
        let mut sessions = vec![(rng.range(8 * 60 + 30, 10 * 60), rng.range(3, 5)), (rng.range(14 * 60, 15 * 60 + 30), rng.range(2, 4))];
        if streak || rng.chance(0.4) {
            sessions.push((rng.range(19 * 60 + 30, 21 * 60), rng.range(2, 3)));
        }
        for (start_min, pomodoros) in sessions {
            let Some(mut t) = local(tz, date, start_min) else { continue };
            for i in 0..pomodoros {
                let deep = rng.chance(0.15);
                let planned = if deep { 50 } else { 25 } * MINUTE;
                let partial = !streak && rng.chance(0.1);
                let focus = if partial { rng.range(8, 17) * MINUTE } else { planned };
                let interruptions = if rng.chance(0.3) { rng.range(1, 2) } else { 0 };
                let paused = interruptions * rng.range(1, 3) * MINUTE;
                let end = t + focus + paused;
                if end > now {
                    break;
                }
                let score = pomodoro_score(planned, focus);
                n += 1;
                let rec = BlockRecord {
                    id: format!("demo_{n}"),
                    session_id: session_id.clone(),
                    phase: Phase::Pomodoro,
                    started_at: t,
                    ended_at: end,
                    intended_ms: planned,
                    focus_ms: focus,
                    paused_ms: paused,
                    interruptions: interruptions as u32,
                    completed: score >= 1.0,
                    score,
                    subject_id: None,
                    task_id: None,
                };
                stmts.push(Db::insert_block_stmt(user_id, &rec, if partial { "stopped" } else { "finished" }));
                t = end;
                let long = i == pomodoros - 1 && pomodoros >= 4;
                let brk = if long { 15 } else if deep { 10 } else { 5 } * MINUTE;
                if i < pomodoros - 1 || long {
                    if t + brk > now {
                        break;
                    }
                    n += 1;
                    let rec = BlockRecord {
                        id: format!("demo_{n}"),
                        session_id: session_id.clone(),
                        phase: if long { Phase::LongBreak } else { Phase::ShortBreak },
                        started_at: t,
                        ended_at: t + brk,
                        intended_ms: brk,
                        focus_ms: brk,
                        paused_ms: 0,
                        interruptions: 0,
                        completed: true,
                        score: 0.0,
                        subject_id: None,
                        task_id: None,
                    };
                    stmts.push(Db::insert_block_stmt(user_id, &rec, "finished"));
                    t += brk + rng.range(0, 3) * MINUTE;
                }
            }
        }
    }
    stmts
}
