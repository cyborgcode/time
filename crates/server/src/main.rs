//! Kairos sync server.
//!
//! Configuration (environment variables):
//!   KAIROS_BIND            address to listen on            (default 0.0.0.0:8080)
//!   KAIROS_DATA_DIR        database, keys and backups      (default ./data)
//!   TURSO_DATABASE_URL / TURSO_AUTH_TOKEN   use Turso instead of a local file
//!   KAIROS_WEB_DIR         PWA files to serve              (default ./web)
//!   KAIROS_SIGNUP          first | open | closed           (default first: only the first account)
//!   KAIROS_VAPID_SUBJECT   contact for push services       (default mailto:admin@localhost)
//!   KAIROS_WEBHOOKS_ALLOW_PRIVATE  1 to allow webhooks to LAN addresses (self-hosting)
//!   KAIROS_BACKUPS         number of daily backups to keep (default 7, 0 disables)

use std::net::SocketAddr;
use std::path::PathBuf;

use anyhow::Context;
use axum::http::{header, HeaderValue};
use kairos_server::{build_state, env_or, Config, Storage};
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::TraceLayer;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "kairos_server=info,tower_http=warn".into()),
        )
        .init();

    let bind: SocketAddr = env_or("KAIROS_BIND", "0.0.0.0:8080").parse().context("KAIROS_BIND")?;
    let web_dir = PathBuf::from(env_or("KAIROS_WEB_DIR", "./web"));
    let keep_backups: usize = env_or("KAIROS_BACKUPS", "7").parse().unwrap_or(7);
    let config = Config::from_env()?;
    let state = build_state(&config).await?;

    if state.hub.mode() == kairos_server::Mode::Persistent {
        state.hub.load_all().await.map_err(|e| anyhow::anyhow!("loading timers: {e:?}"))?;
        tokio::spawn(state.hub.clone().run_scheduler());
    }
    if let (Storage::Local(dir), true) = (&config.storage, keep_backups > 0) {
        tokio::spawn(backup_loop(state.db.clone(), dir.join("backups"), keep_backups));
    }
    let data_label = match &config.storage {
        Storage::Local(dir) => dir.display().to_string(),
        Storage::Remote { url, .. } => url.clone(),
    };

    let index = web_dir.join("index.html");
    let static_files = ServeDir::new(&web_dir).append_index_html_on_directories(true).fallback(ServeFile::new(index));

    let app = kairos_server::api_router(state)
        .fallback_service(static_files)
        .layer(SetResponseHeaderLayer::if_not_present(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")))
        .layer(SetResponseHeaderLayer::if_not_present(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer")))
        .layer(SetResponseHeaderLayer::if_not_present(header::CACHE_CONTROL, HeaderValue::from_static("no-cache")))
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http());

    let listener = tokio::net::TcpListener::bind(bind).await.with_context(|| format!("binding {bind}"))?;
    tracing::info!("Kairos listening on http://{bind} (web: {}, data: {data_label})", web_dir.display());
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
async fn backup_loop(db: kairos_server::db::Db, dir: PathBuf, keep: usize) {
    // First backup a minute after start, then daily.
    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    loop {
        if let Err(e) = backup_once(&db, &dir, keep).await {
            tracing::warn!("backup failed: {e:#}");
        }
        tokio::time::sleep(std::time::Duration::from_secs(24 * 3600)).await;
    }
}

async fn backup_once(db: &kairos_server::db::Db, dir: &std::path::Path, keep: usize) -> anyhow::Result<()> {
    std::fs::create_dir_all(dir)?;
    let name = format!("kairos-{}.db", chrono::Utc::now().format("%Y-%m-%d"));
    let path = dir.join(&name);
    if path.exists() {
        std::fs::remove_file(&path)?;
    }
    db.backup_to(&path).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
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
