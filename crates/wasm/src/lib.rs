//! The Kairos engine for devices, with a deliberately tiny ABI so it loads the
//! same way in browsers and in GJS (GNOME Shell) without generated glue:
//!
//! ```text
//! ptr = alloc(len)                 // write UTF-8 JSON request at ptr
//! packed = run(ptr, len)           // (out_ptr << 32) | out_len, JSON reply
//! dealloc(out_ptr, out_len)
//! ```
//!
//! Requests: `{"op": "tick" | "apply" | "settings" | "new", "state", "settings",
//! "command", "now", "seed"}`. Replies: `{"state", "events", "deadline"}` or
//! `{"error"}`. Same code as the server, so offline transitions match.

use kairos_core::{Command, Event, Settings, TimerState};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Request {
    op: String,
    #[serde(default)]
    state: Option<TimerState>,
    #[serde(default)]
    settings: Option<Settings>,
    #[serde(default)]
    command: Option<Command>,
    now: i64,
    #[serde(default)]
    seed: Option<u64>,
}

/// The engine call, usable natively too (tests).
pub fn handle(input: &str) -> String {
    let req: Request = match serde_json::from_str(input) {
        Ok(r) => r,
        Err(e) => return json!({ "error": format!("bad request: {e}") }).to_string(),
    };
    #[cfg(target_arch = "wasm32")]
    if let Some(seed) = req.seed {
        kairos_core::seed_ids(seed);
    }
    #[cfg(not(target_arch = "wasm32"))]
    let _ = req.seed;
    let settings = req.settings.unwrap_or_default().sanitized();
    let mut state = match (req.state, req.op.as_str()) {
        (_, "new") | (None, _) => TimerState::new(&settings, req.now),
        (Some(s), _) => s,
    };
    let events: Vec<Event> = match req.op.as_str() {
        "new" => vec![],
        "tick" => state.tick(&settings, req.now),
        "apply" => match req.command {
            Some(cmd) => state.apply(cmd, &settings, req.now),
            None => return json!({ "error": "missing command" }).to_string(),
        },
        "settings" => {
            if state.apply_settings(&settings, req.now) {
                vec![Event::Changed]
            } else {
                vec![]
            }
        }
        other => return json!({ "error": format!("unknown op {other}") }).to_string(),
    };
    // Block records are a server concern; devices only need the public events.
    let events: Vec<&Event> = events.iter().filter(|e| !matches!(e, Event::BlockEnded { .. })).collect();
    json!({ "state": state, "events": events, "deadline": state.next_deadline(&settings) }).to_string()
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// # Safety
/// `ptr`/`len` must come from `alloc` or from a `run` reply.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

/// # Safety
/// `ptr` must point to `len` bytes written into a buffer from `alloc`.
#[no_mangle]
pub unsafe extern "C" fn run(ptr: *mut u8, len: usize) -> u64 {
    let input = Vec::from_raw_parts(ptr, len, len.max(1));
    let reply = handle(std::str::from_utf8(&input).unwrap_or("")).into_bytes();
    drop(input);
    let mut reply = std::mem::ManuallyDrop::new(reply.into_boxed_slice());
    let out_len = reply.len();
    ((reply.as_mut_ptr() as u64) << 32) | out_len as u64
}

#[cfg(test)]
mod tests {
    use super::handle;
    use serde_json::Value;

    #[test]
    fn start_then_finish_offline() {
        let r: Value = serde_json::from_str(&handle(r#"{"op":"new","now":0}"#)).unwrap();
        let state = r["state"].clone();
        let req = serde_json::json!({ "op": "apply", "state": state, "command": { "action": "start" }, "now": 0 });
        let r: Value = serde_json::from_str(&handle(&req.to_string())).unwrap();
        assert_eq!(r["state"]["status"], "running");
        assert_eq!(r["deadline"], 24 * 60_000);
        let req = serde_json::json!({ "op": "tick", "state": r["state"], "now": 25 * 60_000 });
        let r: Value = serde_json::from_str(&handle(&req.to_string())).unwrap();
        assert_eq!(r["state"]["phase"], "short_break");
        let types: Vec<&str> = r["events"].as_array().unwrap().iter().map(|e| e["type"].as_str().unwrap()).collect();
        assert_eq!(types, vec!["finished", "started"]);
    }
}
