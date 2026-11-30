//! Kairos core: the timer engine shared by the server and the CLI.

pub mod engine;
pub mod model;
pub mod stats;

pub use engine::{flow_break_ms, pomodoro_score, COMPLETION_THRESHOLD};
pub use model::*;

pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

#[cfg(test)]
mod tests;
