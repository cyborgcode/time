//! Kairos sync server.
//!
//! Configuration (environment variables):
//!   KAIROS_BIND            address to listen on            (default 0.0.0.0:8080)
//!   KAIROS_DATA_DIR        database, keys and backups      (default ./data)
//!   KAIROS_WEB_DIR         PWA files to serve              (default ./web)
//!   KAIROS_SIGNUP          first | open | closed           (default first: only the first account)
//!   KAIROS_VAPID_SUBJECT   contact for push services       (default mailto:admin@localhost)
//!   KAIROS_WEBHOOKS_ALLOW_PRIVATE  1 to allow webhooks to LAN addresses (self-hosting)
//!   KAIROS_BACKUPS         number of daily backups to keep (default 7, 0 disables)

mod api;
mod auth;
mod db;
mod error;
mod hub;
mod push;
mod webhook;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use axum::http::{header, HeaderValue};
use axum::Router;
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::TraceLayer;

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
}

fn env(key: &str, default: &str) -> String {
    std::env::var(key).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| default.to_string())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "kairos_server=info,tower_http=warn".into()),
        )
        .init();

    let bind: SocketAddr = env("KAIROS_BIND", "0.0.0.0:8080").parse().context("KAIROS_BIND")?;
    let data_dir = PathBuf::from(env("KAIROS_DATA_DIR", "./data"));
    let web_dir = PathBuf::from(env("KAIROS_WEB_DIR", "./web"));
    let signup = match env("KAIROS_SIGNUP", "first").as_str() {
        "open" => Signup::Open,
        "closed" => Signup::Closed,
        _ => Signup::First,
    };
    let subject = env("KAIROS_VAPID_SUBJECT", "mailto:admin@localhost");
    let allow_private = env("KAIROS_WEBHOOKS_ALLOW_PRIVATE", "0") == "1";
    let keep_backups: usize = env("KAIROS_BACKUPS", "7").parse().unwrap_or(7);

    std::fs::create_dir_all(&data_dir).with_context(|| format!("creating {}", data_dir.display()))?;
    let db = db::Db::open(&data_dir.join("kairos.db"))?;
    let http = reqwest::Client::builder().user_agent(concat!("kairos/", env!("CARGO_PKG_VERSION"))).build()?;
    let push = Arc::new(push::Push::init(&db, subject, http.clone())?);
    let hub = hub::Hub::new(db.clone(), push.clone(), http.clone(), allow_private);
    hub.load_all().map_err(|e| anyhow::anyhow!("loading timers: {e:?}"))?;
    tokio::spawn(hub.clone().run_scheduler());
    if keep_backups > 0 {
        tokio::spawn(backup_loop(db.clone(), data_dir.join("backups"), keep_backups));
    }

    let state = AppState {
        db,
        hub,
        push,
        http,
        limiter: Arc::new(auth::LoginLimiter::default()),
        signup,
    };

    let index = web_dir.join("index.html");
    let static_files = ServeDir::new(&web_dir).append_index_html_on_directories(true).fallback(ServeFile::new(index));

    let app = Router::new()
        .merge(api::router())
        .fallback_service(static_files)
        .layer(SetResponseHeaderLayer::if_not_present(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")))
        .layer(SetResponseHeaderLayer::if_not_present(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer")))
        .layer(SetResponseHeaderLayer::if_not_present(header::CACHE_CONTROL, HeaderValue::from_static("no-cache")))
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(bind).await.with_context(|| format!("binding {bind}"))?;
    tracing::info!("Kairos listening on http://{bind} (web: {}, data: {})", web_dir.display(), data_dir.display());
    axum::serve(listener, app).with_graceful_shutdown(shutdown()).await?;
    Ok(())
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
    tracing::info!("shutting down");
}

/// One consistent snapshot of the database per day, keeping the newest `keep`.
async fn backup_loop(db: db::Db, dir: PathBuf, keep: usize) {
    // First backup a minute after start, then daily.
    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    loop {
        if let Err(e) = backup_once(&db, &dir, keep) {
            tracing::warn!("backup failed: {e:#}");
        }
        tokio::time::sleep(std::time::Duration::from_secs(24 * 3600)).await;
    }
}

fn backup_once(db: &db::Db, dir: &std::path::Path, keep: usize) -> anyhow::Result<()> {
    std::fs::create_dir_all(dir)?;
    let name = format!("kairos-{}.db", chrono::Utc::now().format("%Y-%m-%d"));
    let path = dir.join(&name);
    if path.exists() {
        std::fs::remove_file(&path)?;
    }
    db.backup_to(&path).map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let mut backups: Vec<_> = std::fs::read_dir(dir)?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("kairos-") && n.ends_with(".db")))
        .collect();
    backups.sort();
    while backups.len() > keep {
        let old = backups.remove(0);
        let _ = std::fs::remove_file(old);
    }
    tracing::info!("backup written: {name}");
    Ok(())
}
