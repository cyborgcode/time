//! time sync server as a library: the self-hosted binary (`main.rs`) and the
//! Vercel function (`/api/main.rs`) both build their app from here.
//!
//! Configuration comes from environment variables:
//!
//! | variable | meaning |
//! |---|---|
//! | `TIME_DATA_DIR` | SQLite database, keys and backups (self-hosted, default `./data`) |
//! | `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` | use a Turso / libSQL database instead (required on Vercel) |
//! | `TIME_MODE` | `serverless` or `persistent` (default: `serverless` on Vercel) |
//! | `TIME_SIGNUP` | `first` (default) / `open` / `closed` |
//! | `TIME_VAPID_SUBJECT` | contact for push services |
//! | `QSTASH_TOKEN`, `QSTASH_URL` | Upstash QStash for exact wake-ups in serverless mode |
//! | `TIME_PUBLIC_URL` | public address (defaults to Vercel's production URL) |
//! | `CRON_SECRET` / `TIME_CRON_SECRET` | protects `/api/cron/tick` |
//! | `TIME_WEBHOOKS_ALLOW_PRIVATE` | `1` lets webhooks reach LAN addresses |

pub mod api;
mod auth;
pub mod db;
mod demo;
mod error;
pub mod hub;
mod push;
mod webhook;

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::Router;

/// Hands a future to the host to finish after the response is sent (Vercel's
/// `waitUntil`). Installed per request by the Vercel function.
pub type Background = Arc<dyn Fn(Pin<Box<dyn Future<Output = ()> + Send>>) + Send + Sync>;

tokio::task_local! {
    pub static BACKGROUND: Background;
}

/// Run bookkeeping (block records, push, webhooks…) after replying when the
/// host supports it, so buttons don't wait for it; otherwise run it now.
pub(crate) async fn after_response(fut: impl Future<Output = ()> + Send + 'static) {
    match BACKGROUND.try_with(|spawn| spawn.clone()) {
        Ok(spawn) => spawn(Box::pin(fut)),
        Err(_) => fut.await,
    }
}

pub use hub::Mode;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Signup {
    First,
    Open,
    Closed,
}

#[derive(Clone)]
pub struct AppState {
    pub db: db::Db,
    pub hub: Arc<hub::Hub>,
    pub push: Arc<push::Push>,
    pub http: reqwest::Client,
    pub limiter: Arc<auth::LoginLimiter>,
    pub signup: Signup,
    pub cron_secret: String,
}

pub fn env(key: &str) -> Option<String> {
    std::env::var(key).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

pub fn env_or(key: &str, default: &str) -> String {
    env(key).unwrap_or_else(|| default.to_string())
}

/// Where the data lives.
pub enum Storage {
    #[cfg(feature = "sqlite")]
    Local(std::path::PathBuf),
    Remote { url: String, token: String },
}

pub struct Config {
    pub storage: Storage,
    pub mode: Mode,
    pub signup: Signup,
    pub vapid_subject: String,
    pub allow_private_webhooks: bool,
}

impl Config {
    pub fn from_env() -> anyhow::Result<Config> {
        let on_vercel = env("VERCEL").is_some();
        let remote = env("TURSO_DATABASE_URL").or_else(|| env("LIBSQL_URL")).or_else(|| env("TIME_DATABASE_URL"));
        let storage = match remote {
            Some(url) => Storage::Remote {
                url,
                token: env("TURSO_AUTH_TOKEN").or_else(|| env("LIBSQL_AUTH_TOKEN")).or_else(|| env("TIME_DATABASE_TOKEN")).unwrap_or_default(),
            },
            None => {
                #[cfg(feature = "sqlite")]
                {
                    Storage::Local(std::path::PathBuf::from(env_or("TIME_DATA_DIR", "./data")))
                }
                #[cfg(not(feature = "sqlite"))]
                {
                    anyhow::bail!(
                        "No database configured. Create a free Turso database and set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN \
                         in the project's environment variables (see README → Deploy to Vercel)."
                    )
                }
            }
        };
        let mode = match env("TIME_MODE").as_deref() {
            Some("serverless") => Mode::Serverless,
            Some("persistent") => Mode::Persistent,
            _ if on_vercel => Mode::Serverless,
            _ => Mode::Persistent,
        };
        let signup = match env_or("TIME_SIGNUP", "first").as_str() {
            "open" => Signup::Open,
            "closed" => Signup::Closed,
            _ => Signup::First,
        };
        Ok(Config {
            storage,
            mode,
            signup,
            // Push services need a contact; Apple rejects placeholder addresses,
            // so fall back to the site's own https URL when we know it.
            vapid_subject: env("TIME_VAPID_SUBJECT")
                .or_else(|| env("TIME_PUBLIC_URL"))
                .or_else(|| env("VERCEL_PROJECT_PRODUCTION_URL").map(|h| format!("https://{h}")))
                .unwrap_or_else(|| "mailto:admin@localhost".into()),
            allow_private_webhooks: env_or("TIME_WEBHOOKS_ALLOW_PRIVATE", "0") == "1",
        })
    }
}

/// Open the database and build the shared application state.
pub async fn build_state(config: &Config) -> anyhow::Result<AppState> {
    let http = reqwest::Client::builder().user_agent(concat!("time/", env!("CARGO_PKG_VERSION"))).build()?;
    let db = match &config.storage {
        #[cfg(feature = "sqlite")]
        Storage::Local(dir) => {
            std::fs::create_dir_all(dir)?;
            // The app used to be called Kairos: adopt its database file once.
            let path = dir.join("time.db");
            if !path.exists() {
                for ext in ["", "-wal", "-shm"] {
                    let old = dir.join(format!("kairos.db{ext}"));
                    if old.exists() {
                        std::fs::rename(&old, dir.join(format!("time.db{ext}")))?;
                    }
                }
            }
            db::Db::open_local(&path).await?
        }
        Storage::Remote { url, token } => db::Db::open_remote(url, token, http.clone()).await?,
    };
    let push = Arc::new(push::Push::init(&db, config.vapid_subject.clone(), http.clone()).await?);
    let cron_secret = env("TIME_CRON_SECRET").or_else(|| env("CRON_SECRET")).unwrap_or_else(|| push.derived_secret());

    let waker = match (config.mode, env("QSTASH_TOKEN")) {
        (Mode::Serverless, Some(token)) => {
            let base = env("TIME_PUBLIC_URL").or_else(|| env("VERCEL_PROJECT_PRODUCTION_URL").map(|h| format!("https://{h}")));
            match base {
                Some(callback_base) => Some(hub::Waker {
                    qstash_url: env_or("QSTASH_URL", "https://qstash.upstash.io"),
                    token,
                    callback_base,
                    secret: cron_secret.clone(),
                }),
                None => {
                    tracing::warn!("QSTASH_TOKEN is set but the public URL is unknown; set TIME_PUBLIC_URL");
                    None
                }
            }
        }
        _ => None,
    };

    let hub = hub::Hub::new(db.clone(), push.clone(), http.clone(), config.allow_private_webhooks, config.mode, waker);
    Ok(AppState {
        db,
        hub,
        push,
        http,
        limiter: Arc::new(auth::LoginLimiter::default()),
        signup: config.signup,
        cron_secret,
    })
}

/// The API routes (static files are added by the self-hosted binary; Vercel
/// serves them itself).
pub fn api_router(state: AppState) -> Router {
    api::router().with_state(state)
}
