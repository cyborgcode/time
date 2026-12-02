//! Accounts, password hashing and bearer tokens (one token per device).

use std::collections::HashMap;
use std::sync::Mutex;

use argon2::password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::extract::{FromRef, FromRequestParts};
use axum::http::request::Parts;
use base64::Engine;
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};
use crate::AppState;

pub fn hash_password(password: &str) -> anyhow::Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| anyhow::anyhow!("hashing password: {e}"))
}

pub fn verify_password(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash).map(|h| Argon2::default().verify_password(password.as_bytes(), &h).is_ok()).unwrap_or(false)
}

pub fn new_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("time_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

pub fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

pub fn validate_credentials(username: &str, password: &str) -> AppResult<()> {
    let ok_name = (3..=32).contains(&username.chars().count())
        && username.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'));
    if !ok_name {
        return Err(AppError::bad("username must be 3-32 letters, digits, '.', '_' or '-'"));
    }
    if password.chars().count() < 8 {
        return Err(AppError::bad("password must be at least 8 characters"));
    }
    if password.len() > 256 {
        return Err(AppError::bad("password is too long"));
    }
    Ok(())
}

/// Slows down password guessing: 10 failures per username per 15 minutes.
#[derive(Default)]
pub struct LoginLimiter {
    failures: Mutex<HashMap<String, (u32, i64)>>,
}

impl LoginLimiter {
    const WINDOW: i64 = 15 * 60 * 1000;
    const MAX: u32 = 10;

    pub fn check(&self, key: &str, now: i64) -> AppResult<()> {
        let map = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((count, since)) = map.get(&key.to_lowercase()) {
            if now - since < Self::WINDOW && *count >= Self::MAX {
                return Err(AppError::TooManyRequests);
            }
        }
        Ok(())
    }

    pub fn fail(&self, key: &str, now: i64) {
        let mut map = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        let entry = map.entry(key.to_lowercase()).or_insert((0, now));
        if now - entry.1 >= Self::WINDOW {
            *entry = (0, now);
        }
        entry.0 += 1;
        if map.len() > 10_000 {
            map.retain(|_, (_, since)| now - *since < Self::WINDOW);
        }
    }

    pub fn succeed(&self, key: &str) {
        self.failures.lock().unwrap_or_else(|e| e.into_inner()).remove(&key.to_lowercase());
    }
}

// Verified tokens are remembered for a minute so most requests skip a
// database round trip. A revoked token can keep working on an already-warm
// server instance for at most that long.
const TOKEN_TTL_MS: i64 = 60_000;

static TOKENS: std::sync::OnceLock<Mutex<HashMap<String, (AuthUser, i64)>>> = std::sync::OnceLock::new();

fn cached_token(hash: &str, now: i64) -> Option<AuthUser> {
    let map = TOKENS.get()?.lock().unwrap_or_else(|e| e.into_inner());
    map.get(hash).filter(|(_, at)| now - at < TOKEN_TTL_MS).map(|(u, _)| u.clone())
}

fn cache_token(hash: String, user: &AuthUser, now: i64) {
    let mut map = TOKENS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    if map.len() > 10_000 {
        map.retain(|_, (_, at)| now - *at < TOKEN_TTL_MS);
    }
    map.insert(hash, (user.clone(), now));
}

/// Forget cached tokens of a user (sign-out, revocation) on this instance.
pub fn forget_tokens(user_id: &str) {
    if let Some(m) = TOKENS.get() {
        m.lock().unwrap_or_else(|e| e.into_inner()).retain(|_, (u, _)| u.user_id != user_id);
    }
}

/// The authenticated caller. Accepts `Authorization: Bearer <token>` or,
/// for WebSockets (browsers can't set headers there), `?token=<token>`.
#[derive(Clone, Debug)]
pub struct AuthUser {
    pub user_id: String,
    pub token_id: String,
}

impl<S> FromRequestParts<S> for AuthUser
where
    AppState: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let app = AppState::from_ref(state);
        let header = parts
            .headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
            .map(|s| s.trim().to_string());
        let query = parts.uri.query().and_then(|q| {
            q.split('&').find_map(|kv| kv.strip_prefix("token=")).map(|t| t.to_string())
        });
        let token = header.or(query).ok_or_else(|| AppError::Unauthorized("missing token".into()))?;
        let now = crate::now_ms();
        let hash = hash_token(&token);
        if let Some(user) = cached_token(&hash, now) {
            return Ok(user);
        }
        match app.db.token_lookup(&hash, now).await? {
            Some((user_id, token_id)) => {
                let user = AuthUser { user_id, token_id };
                cache_token(hash, &user, now);
                Ok(user)
            }
            None => Err(AppError::Unauthorized("invalid or revoked token".into())),
        }
    }
}
