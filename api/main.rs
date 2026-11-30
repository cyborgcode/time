//! Kairos on Vercel: the whole API as one Rust function.
//!
//! `vercel.json` rewrites every `/api/*` request here and Vercel serves the
//! PWA in `web/` as static files. State lives in Turso; devices poll
//! `/api/sync`; Upstash QStash (optional) wakes the function at the end of each
//! block so phones get notified even when every device is closed.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use axum::extract::Request;
use axum::http::{StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::Router;
use vercel_runtime::axum::StreamingUtils;
use vercel_runtime::{run, AppState, Error, ResponseBody};

#[tokio::main]
async fn main() -> Result<(), Error> {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "kairos_server=info".into()),
        )
        .try_init();

    let app = match build().await {
        Ok(app) => app,
        // Misconfigured project: explain what's missing instead of crashing.
        Err(e) => {
            let message = format!("Kairos is not configured yet: {e:#}");
            eprintln!("{message}");
            Router::new().fallback(move || {
                let message = message.clone();
                async move { (StatusCode::SERVICE_UNAVAILABLE, axum::Json(serde_json::json!({ "error": message }))) }
            })
        }
    }
    .layer(middleware::from_fn(restore_path));

    run(KairosService { router: app }).await
}

/// Like vercel_runtime's axum adapter, but it keeps the per-request handle to
/// `wait_until`, so bookkeeping (block records, push, webhooks) can finish
/// after the reply is sent.
#[derive(Clone)]
struct KairosService {
    router: Router,
}

impl tower::Service<(AppState, vercel_runtime::Request)> for KairosService {
    type Response = hyper_response::Response;
    type Error = Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, (state, req): (AppState, vercel_runtime::Request)) -> Self::Future {
        let router = self.router.clone();
        Box::pin(async move {
            let (parts, body) = req.into_parts();
            let bytes = http_body_util::BodyExt::collect(body).await.map_err(|e| Box::new(e) as Error)?.to_bytes();
            let req = axum::http::Request::from_parts(parts, axum::body::Body::from(bytes));
            let background: kairos_server::Background = Arc::new(move |work| state.wait_until(work));
            let response = kairos_server::BACKGROUND
                .scope(background, tower::ServiceExt::oneshot(router, req))
                .await
                .unwrap_or_else(|never| match never {});
            StreamingUtils::process_response(response).await
        })
    }
}

mod hyper_response {
    pub type Response = vercel_runtime::Response<super::ResponseBody>;
}

async fn build() -> anyhow_like::Result<Router> {
    let config = kairos_server::Config::from_env().map_err(anyhow_like::wrap)?;
    let state = kairos_server::build_state(&config).await.map_err(anyhow_like::wrap)?;
    Ok(kairos_server::api_router(state))
}

/// `vercel.json` rewrites `/api/<path>` to `/api/main?__path=<path>`; put the
/// original path back so the router sees `/api/<path>` either way.
async fn restore_path(mut req: Request, next: Next) -> Response {
    let uri = req.uri().clone();
    if uri.path() == "/api/main" || uri.path() == "/api/main/" {
        let mut path = None;
        let rest: Vec<&str> = uri
            .query()
            .unwrap_or("")
            .split('&')
            .filter(|kv| match kv.strip_prefix("__path=") {
                Some(p) => {
                    path = Some(p.to_string());
                    false
                }
                None => !kv.is_empty(),
            })
            .collect();
        if let Some(p) = path {
            let p = p.replace("%2F", "/").replace("%2f", "/");
            let new = if rest.is_empty() { format!("/api/{p}") } else { format!("/api/{p}?{}", rest.join("&")) };
            match new.parse::<Uri>() {
                Ok(u) => *req.uri_mut() = u,
                Err(_) => return (StatusCode::BAD_REQUEST, "bad path").into_response(),
            }
        }
    }
    next.run(req).await
}

/// Tiny error shim so this file doesn't need its own anyhow dependency.
mod anyhow_like {
    pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
    pub fn wrap(e: impl std::fmt::Display) -> Box<dyn std::error::Error + Send + Sync> {
        e.to_string().into()
    }
}
