//! Kairos core: the timer engine shared by the server and the CLI.

pub mod engine;
pub mod model;
#[cfg(feature = "stats")]
pub mod stats;

pub use engine::{flow_break_ms, pomodoro_score, COMPLETION_THRESHOLD};
pub use model::*;

#[cfg(feature = "uuid")]
pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Without `uuid` (WebAssembly), ids come from a seeded xorshift generator.
/// They only need to be unique on the device: the server assigns its own.
#[cfg(not(feature = "uuid"))]
static ID_STATE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0x9E37_79B9_7F4A_7C15);

#[cfg(not(feature = "uuid"))]
pub fn seed_ids(seed: u64) {
    ID_STATE.store(seed | 1, std::sync::atomic::Ordering::Relaxed);
}

#[cfg(not(feature = "uuid"))]
pub fn new_id() -> String {
    use std::sync::atomic::Ordering;
    let mut out = String::with_capacity(32);
    for _ in 0..2 {
        let mut x = ID_STATE.load(Ordering::Relaxed);
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        ID_STATE.store(x, Ordering::Relaxed);
        out.push_str(&format!("{x:016x}"));
    }
    out
}

#[cfg(all(test, feature = "stats", feature = "uuid"))]
mod tests;
