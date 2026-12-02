//! `time-cli` — command line for the time focus timer.
//!
//!   time-cli login --server https://time.example.com
//!   time-cli toggle | start [long_break] | pause | resume | skip | stop | reset
//!   time-cli extend 5 | rewind 2
//!   time-cli status --format '{icon} {time}' --watch     (waybar / polybar)
//!   time-cli hook --on start,finish --exec 'notify-send "$TIME_EVENT"'

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use clap::{Parser, Subcommand};
use time_engine::{Phase, Status, TimerState, MINUTE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Parser)]
#[command(name = "time-cli", version, about = "Control your time focus timer from the terminal")]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Connect this computer to your time server.
    Login {
        #[arg(long)]
        server: String,
        /// Use an existing device token (from the web app) instead of a password.
        #[arg(long)]
        token: Option<String>,
        #[arg(long)]
        username: Option<String>,
    },
    /// Forget the saved server and token.
    Logout,
    /// Show the timer. Placeholders: {icon} {time} {phase} {status} {task} {subject} {done} {cycles}
    Status {
        #[arg(long, short)]
        format: Option<String>,
        /// Print JSON instead of text.
        #[arg(long)]
        json: bool,
        /// Keep printing a line every second (for status bars).
        #[arg(long, short)]
        watch: bool,
    },
    /// Start focusing (or a given phase: pomodoro, short_break, long_break), or resume.
    Start { phase: Option<String> },
    Pause,
    Resume,
    /// Start, pause or resume — whatever makes sense. Bind this to a key.
    Toggle,
    /// End the current block (session progress is kept).
    Stop,
    /// End the current block and start the next one.
    Skip,
    /// Forget session progress.
    Reset,
    /// Add minutes to the current block (negative to shorten).
    Extend {
        #[arg(allow_hyphen_values = true)]
        minutes: f64,
    },
    /// Don't count the last N minutes as focus ("I got distracted").
    Rewind { minutes: f64 },
    /// Note a distraction in your inbox and get back to work.
    Note { text: Vec<String> },
    /// Add a task.
    Task {
        title: Vec<String>,
        #[arg(long, short, default_value_t = 1)]
        estimate: u32,
    },
    /// Today's focus time, goal and streak.
    Today,
    /// Print every timer event as a JSON line.
    Watch,
    /// Run a shell command on timer events (start, pause, resume, stop, skip,
    /// finish, waiting, about_to_end, session_completed, reset, expire, change, *).
    /// The command gets TIME_EVENT, TIME_PHASE, TIME_STATUS, TIME_REMAINING and TIME_JSON.
    Hook {
        #[arg(long, value_delimiter = ',', default_value = "*")]
        on: Vec<String>,
        #[arg(long)]
        exec: String,
    },
}

#[derive(Serialize, Deserialize, Default)]
struct Config {
    server: String,
    token: String,
}

fn config_path() -> PathBuf {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("time-cli").join("config.json")
}

/// The app used to be called Kairos: read its config if there's no new one yet.
fn legacy_config_path() -> PathBuf {
    config_path().parent().and_then(|p| p.parent()).map(|b| b.join("kairos").join("config.json")).unwrap_or_default()
}

fn load_config() -> Result<Config, String> {
    if let (Ok(server), Ok(token)) = (std::env::var("TIME_SERVER"), std::env::var("TIME_TOKEN")) {
        return Ok(Config { server, token });
    }
    let path = config_path();
    let text = std::fs::read_to_string(&path).or_else(|_| std::fs::read_to_string(legacy_config_path())).map_err(|_| "not logged in — run `time-cli login --server <url>`".to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
}

fn save_config(cfg: &Config) -> Result<(), String> {
    let path = config_path();
    std::fs::create_dir_all(path.parent().expect("has parent")).map_err(|e| e.to_string())?;
    std::fs::write(&path, serde_json::to_string_pretty(cfg).expect("serializable")).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

struct Api {
    cfg: Config,
    agent: ureq::Agent,
}

impl Api {
    fn new(cfg: Config) -> Api {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .user_agent(concat!("time-cli/", env!("CARGO_PKG_VERSION")))
            .build();
        Api { cfg, agent }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.cfg.server.trim_end_matches('/'), path)
    }

    fn call(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
        let req = self.agent.request(method, &self.url(path)).set("Authorization", &format!("Bearer {}", self.cfg.token));
        let res = match body {
            Some(b) => req.send_json(b),
            None => req.call(),
        };
        match res {
            Ok(r) if r.status() == 204 => Ok(Value::Null),
            Ok(r) => r.into_json().map_err(|e| e.to_string()),
            Err(ureq::Error::Status(code, r)) => {
                let msg = r.into_json::<Value>().ok().and_then(|v| v["error"].as_str().map(String::from)).unwrap_or_default();
                Err(if code == 401 { "token rejected — run `time-cli login` again".into() } else { format!("HTTP {code}: {msg}") })
            }
            Err(e) => Err(format!("cannot reach {}: {e}", self.cfg.server)),
        }
    }

    fn timer(&self, cmd: Value) -> Result<Snapshot, String> {
        let v = self.call("POST", "/api/timer", Some(cmd))?;
        serde_json::from_value(v).map_err(|e| e.to_string())
    }

    fn snapshot(&self) -> Result<Snapshot, String> {
        let v = self.call("GET", "/api/timer", None)?;
        serde_json::from_value(v).map_err(|e| e.to_string())
    }
}

#[derive(Deserialize, Clone)]
struct Snapshot {
    state: TimerState,
    server_time: i64,
    cycles: u32,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn clock(ms: i64) -> String {
    let s = (ms.max(0) + 999) / 1000;
    if s >= 3600 {
        format!("{}:{:02}:{:02}", s / 3600, (s % 3600) / 60, s % 60)
    } else {
        format!("{:02}:{:02}", s / 60, s % 60)
    }
}

struct Names {
    subjects: Vec<(String, String)>,
    tasks: Vec<(String, String)>,
}

impl Names {
    fn load(api: &Api) -> Names {
        let pairs = |v: Result<Value, String>, key: &str| -> Vec<(String, String)> {
            v.ok()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default()
                .into_iter()
                .filter_map(|x| Some((x["id"].as_str()?.to_string(), x[key].as_str()?.to_string())))
                .collect()
        };
        Names { subjects: pairs(api.call("GET", "/api/subjects", None), "name"), tasks: pairs(api.call("GET", "/api/tasks", None), "title") }
    }

    fn get(list: &[(String, String)], id: &Option<String>) -> String {
        id.as_ref().and_then(|id| list.iter().find(|(i, _)| i == id)).map(|(_, n)| n.clone()).unwrap_or_default()
    }
}

fn render(snap: &Snapshot, offset: i64, format: &str, names: &Names) -> String {
    let s = &snap.state;
    let now = now_ms() + offset;
    let count_up = s.open_ended; // Flowtime focus counts up
    let time = match s.status {
        Status::Stopped | Status::Waiting if !count_up => clock(s.duration_ms),
        _ if count_up => clock(s.elapsed(now)),
        _ => clock(s.remaining(now)),
    };
    let icon = match (s.status, s.phase) {
        (Status::Paused, _) => "⏸",
        (Status::Stopped, _) => "⏹",
        (Status::Waiting, _) => "⏳",
        (_, Phase::Pomodoro) => "🍅",
        _ => "☕",
    };
    let status = match s.status {
        Status::Stopped => "stopped",
        Status::Running => "running",
        Status::Paused => "paused",
        Status::Waiting => "waiting",
    };
    format
        .replace("{icon}", icon)
        .replace("{time}", &time)
        .replace("{phase}", s.phase.label())
        .replace("{status}", status)
        .replace("{task}", &Names::get(&names.tasks, &s.task_id))
        .replace("{subject}", &Names::get(&names.subjects, &s.subject_id))
        .replace("{done}", &s.session.pomodoros.to_string())
        .replace("{cycles}", &snap.cycles.to_string())
}

fn ws_url(cfg: &Config) -> String {
    let base = cfg.server.trim_end_matches('/');
    let base = base.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1);
    format!("{base}/api/ws?token={}", cfg.token)
}

/// Turn two consecutive snapshots into the events a WebSocket would deliver.
fn derive_events(prev: &Value, next: &Value) -> Vec<Value> {
    let (p, n) = (&prev["state"], &next["state"]);
    let mut events = Vec::new();
    let i = |v: &Value| v.as_i64().unwrap_or(0);
    let ended = p["status"] == "running"
        && !p["started_at"].is_null()
        && p["open_ended"] != true
        && i(&p["started_at"]) + i(&p["paused_ms"]) + i(&p["duration_ms"]) <= i(&next["server_time"]) + 1500;
    if p["block_id"] != n["block_id"] {
        if ended {
            events.push(json!({ "type": "finished", "phase": p["phase"], "next": n["phase"] }));
        }
        match n["status"].as_str() {
            Some("running") => events.push(json!({ "type": "started", "phase": n["phase"], "auto": n["auto_started"] })),
            Some("waiting") => events.push(json!({ "type": "waiting", "next": n["phase"] })),
            _ => {}
        }
    } else if p["status"] != n["status"] {
        match (p["status"].as_str(), n["status"].as_str()) {
            (_, Some("paused")) => events.push(json!({ "type": "paused", "phase": n["phase"] })),
            (Some("paused"), Some("running")) => events.push(json!({ "type": "resumed", "phase": n["phase"] })),
            (_, Some("running")) => events.push(json!({ "type": "started", "phase": n["phase"], "auto": n["auto_started"] })),
            (_, Some("stopped")) => events.push(json!({ "type": "stopped", "phase": p["phase"] })),
            _ => {}
        }
    }
    events
}

/// Serverless servers (Vercel) can't hold WebSockets: poll /api/sync instead,
/// faster while a block runs and exactly when it ends.
fn poll_forever(cfg: &Config, mut on_message: impl FnMut(&Value)) -> ! {
    let api = Api::new(Config { server: cfg.server.clone(), token: cfg.token.clone() });
    let mut prev: Option<Value> = None;
    loop {
        let mut wait = Duration::from_secs(10);
        match api.call("GET", "/api/sync", None) {
            Ok(r) => {
                let snap = r["snapshot"].clone();
                let events = prev.as_ref().map(|p| derive_events(p, &snap)).unwrap_or_default();
                let kind = if prev.is_none() { "hello" } else { "state" };
                on_message(&json!({ "type": kind, "snapshot": snap, "events": events, "server_time": r["server_time"] }));
                let s = &snap["state"];
                wait = Duration::from_secs(if s["status"] == "stopped" { 6 } else { 2 });
                if s["status"] == "running" {
                    let until = snap["end_at"].as_i64().unwrap_or(i64::MAX) - snap["server_time"].as_i64().unwrap_or(0) + 300;
                    if until > 0 && (until as u128) < wait.as_millis() {
                        wait = Duration::from_millis(until as u64);
                    }
                }
                prev = Some(snap);
            }
            Err(e) => eprintln!("time-cli: {e}, retrying…"),
        }
        std::thread::sleep(wait);
    }
}

/// Follow the live connection forever, reconnecting with backoff.
fn follow(cfg: &Config, mut on_message: impl FnMut(&Value)) -> ! {
    let realtime = ureq::get(&format!("{}/api/config", cfg.server.trim_end_matches('/')))
        .call()
        .ok()
        .and_then(|r| r.into_json::<Value>().ok())
        .and_then(|v| v["realtime"].as_str().map(String::from));
    if realtime.as_deref() == Some("poll") {
        poll_forever(cfg, on_message);
    }
    let mut delay = 1u64;
    loop {
        match tungstenite::connect(ws_url(cfg)) {
            Ok((mut socket, _)) => {
                delay = 1;
                loop {
                    match socket.read() {
                        Ok(tungstenite::Message::Text(text)) => {
                            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                                on_message(&v);
                            }
                        }
                        Ok(_) => {}
                        Err(e) => {
                            eprintln!("time-cli: connection lost ({e}), reconnecting…");
                            break;
                        }
                    }
                }
            }
            Err(e) => eprintln!("time-cli: cannot connect ({e}), retrying in {delay}s"),
        }
        std::thread::sleep(Duration::from_secs(delay));
        delay = (delay * 2).min(60);
    }
}

fn event_name(ev: &Value) -> String {
    let t = ev["type"].as_str().unwrap_or("");
    match t {
        "started" => "start",
        "paused" => "pause",
        "resumed" => "resume",
        "stopped" => "stop",
        "skipped" => "skip",
        "finished" => "finish",
        "changed" => "change",
        "session_reset" if ev["expired"].as_bool() == Some(true) => "expire",
        "session_reset" => "reset",
        other => other,
    }
    .to_string()
}

fn run(cli: Cli) -> Result<(), String> {
    let print_snapshot = |snap: &Snapshot| {
        let names = Names { subjects: vec![], tasks: vec![] };
        println!("{}", render(snap, snap.server_time - now_ms(), "{icon} {phase} {time} ({status})", &names));
    };
    match cli.command {
        Cmd::Login { server, token, username } => {
            let server = server.trim_end_matches('/').to_string();
            let token = match token {
                Some(t) => t,
                None => {
                    let username = match username {
                        Some(u) => u,
                        None => prompt("Username: ")?,
                    };
                    let password = prompt("Password (input is visible): ")?;
                    let host = std::env::var("HOSTNAME").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| "computer".into());
                    let res = ureq::post(&format!("{server}/api/auth/login"))
                        .send_json(json!({ "username": username, "password": password, "device_name": format!("{host} (CLI)"), "device_kind": "cli" }));
                    match res {
                        Ok(r) => r.into_json::<Value>().map_err(|e| e.to_string())?["token"].as_str().unwrap_or_default().to_string(),
                        Err(ureq::Error::Status(_, r)) => {
                            return Err(r.into_json::<Value>().ok().and_then(|v| v["error"].as_str().map(String::from)).unwrap_or_else(|| "login failed".into()))
                        }
                        Err(e) => return Err(e.to_string()),
                    }
                }
            };
            let api = Api::new(Config { server: server.clone(), token: token.clone() });
            let me = api.call("GET", "/api/me", None)?;
            save_config(&Config { server, token })?;
            println!("Logged in as {} — config saved to {}", me["user"]["username"].as_str().unwrap_or("?"), config_path().display());
        }
        Cmd::Logout => {
            let _ = std::fs::remove_file(config_path());
            println!("Logged out.");
        }
        Cmd::Status { format, json, watch } => {
            let cfg = load_config()?;
            let api = Api::new(Config { server: cfg.server.clone(), token: cfg.token.clone() });
            let format = format.unwrap_or_else(|| "{icon} {phase} {time}".into());
            let names = if format.contains("{task}") || format.contains("{subject}") { Names::load(&api) } else { Names { subjects: vec![], tasks: vec![] } };
            if !watch {
                let snap = api.snapshot()?;
                if json {
                    println!("{}", api.call("GET", "/api/timer", None)?);
                } else {
                    println!("{}", render(&snap, snap.server_time - now_ms(), &format, &names));
                }
                return Ok(());
            }
            // Live: a thread follows the WebSocket, the main loop prints each second.
            let shared = std::sync::Arc::new(std::sync::Mutex::new(api.snapshot().ok().map(|s| {
                let off = s.server_time - now_ms();
                (s, off)
            })));
            let writer = shared.clone();
            std::thread::spawn(move || {
                follow(&cfg, |msg| {
                    if let (Some("hello" | "state"), Ok(snap)) =
                        (msg["type"].as_str(), serde_json::from_value::<Snapshot>(msg["snapshot"].clone()))
                    {
                        let off = msg["server_time"].as_i64().unwrap_or(snap.server_time) - now_ms();
                        *writer.lock().expect("lock") = Some((snap, off));
                    }
                })
            });
            let mut last = String::new();
            let start = Instant::now();
            loop {
                let line = match &*shared.lock().expect("lock") {
                    Some((snap, off)) => render(snap, *off, &format, &names),
                    None => "time offline".into(),
                };
                if line != last {
                    // Exit quietly when the reader (a status bar, `head`) goes away.
                    let mut out = std::io::stdout();
                    if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
                        std::process::exit(0);
                    }
                    last = line;
                }
                let ms = 1000 - (start.elapsed().as_millis() % 1000) as u64;
                std::thread::sleep(Duration::from_millis(ms.max(50)));
            }
        }
        Cmd::Start { phase } => {
            let api = Api::new(load_config()?);
            let phase = match phase {
                Some(p) => Some(Phase::parse(&p).ok_or("phase must be pomodoro, short_break or long_break")?),
                None => None,
            };
            print_snapshot(&api.timer(json!({ "action": "start", "phase": phase }))?);
        }
        Cmd::Pause | Cmd::Resume | Cmd::Toggle | Cmd::Stop | Cmd::Skip | Cmd::Reset => {
            let action = match cli.command {
                Cmd::Pause => "pause",
                Cmd::Resume => "resume",
                Cmd::Toggle => "toggle",
                Cmd::Stop => "stop",
                Cmd::Skip => "skip",
                _ => "reset",
            };
            let api = Api::new(load_config()?);
            print_snapshot(&api.timer(json!({ "action": action }))?);
        }
        Cmd::Extend { minutes } => {
            let api = Api::new(load_config()?);
            print_snapshot(&api.timer(json!({ "action": "extend", "ms": (minutes * MINUTE as f64) as i64 }))?);
        }
        Cmd::Rewind { minutes } => {
            let api = Api::new(load_config()?);
            print_snapshot(&api.timer(json!({ "action": "rewind", "ms": (minutes * MINUTE as f64) as i64 }))?);
        }
        Cmd::Note { text } => {
            let api = Api::new(load_config()?);
            api.call("POST", "/api/distractions", Some(json!({ "text": text.join(" ") })))?;
            println!("Noted. Back to work!");
        }
        Cmd::Task { title, estimate } => {
            let api = Api::new(load_config()?);
            let t = api.call("POST", "/api/tasks", Some(json!({ "title": title.join(" "), "estimate": estimate })))?;
            println!("Added “{}” ({} pomodoro{})", t["title"].as_str().unwrap_or(""), estimate, if estimate == 1 { "" } else { "s" });
        }
        Cmd::Today => {
            let api = Api::new(load_config()?);
            let s = api.call("GET", "/api/stats/summary", None)?;
            let focus = s["today_focus_ms"].as_i64().unwrap_or(0);
            let goal = s["goal_ms"].as_i64().unwrap_or(0);
            let hm = |ms: i64| format!("{}h {:02}m", ms / 3_600_000, (ms % 3_600_000) / 60_000);
            println!("Today: {} focused{}", hm(focus), if goal > 0 { format!(" / {} goal ({}%)", hm(goal), focus * 100 / goal) } else { String::new() });
            println!("Pomodoros: {}   Streak: {} day(s) (best {})", s["today_pomodoros"], s["streak"]["current"], s["streak"]["best"]);
        }
        Cmd::Watch => {
            let cfg = load_config()?;
            follow(&cfg, |msg| {
                if msg["type"] == "state" {
                    for ev in msg["events"].as_array().into_iter().flatten() {
                        let mut out = std::io::stdout();
                        let line = json!({ "event": event_name(ev), "data": ev, "snapshot": msg["snapshot"] });
                        if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
                            std::process::exit(0);
                        }
                    }
                }
            });
        }
        Cmd::Hook { on, exec } => {
            let cfg = load_config()?;
            let wanted: Vec<String> = on.into_iter().map(|s| s.trim().to_string()).collect();
            eprintln!("time-cli: running `{exec}` on {}", wanted.join(", "));
            follow(&cfg, |msg| {
                if msg["type"] != "state" {
                    return;
                }
                let snap = &msg["snapshot"];
                for ev in msg["events"].as_array().into_iter().flatten() {
                    let name = event_name(ev);
                    if !wanted.iter().any(|w| w == "*" || *w == name) {
                        continue;
                    }
                    let status = std::process::Command::new("sh")
                        .arg("-c")
                        .arg(&exec)
                        .env("TIME_EVENT", &name)
                        .env("TIME_PHASE", ev["phase"].as_str().or(ev["next"].as_str()).or(snap["state"]["phase"].as_str()).unwrap_or(""))
                        .env("TIME_STATUS", snap["state"]["status"].as_str().unwrap_or(""))
                        .env("TIME_REMAINING", (snap["remaining_ms"].as_i64().unwrap_or(0) / 1000).to_string())
                        .env("TIME_JSON", json!({ "event": name, "data": ev, "snapshot": snap }).to_string())
                        .status();
                    if let Err(e) = status {
                        eprintln!("time-cli: hook failed: {e}");
                    }
                }
            });
        }
    }
    Ok(())
}

fn prompt(label: &str) -> Result<String, String> {
    eprint!("{label}");
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).map_err(|e| e.to_string())?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}

fn main() {
    if let Err(e) = run(Cli::parse()) {
        eprintln!("time-cli: {e}");
        std::process::exit(1);
    }
}
