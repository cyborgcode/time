//! Outgoing webhooks: POST a JSON payload to user-configured URLs on timer
//! events (the cloud equivalent of Focus Timer's "custom actions").
//! Each request is signed: `X-Kairos-Signature: sha256=<hex hmac of body>`.

use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;

use crate::db::Webhook;

pub fn matches(hook: &Webhook, event: &str) -> bool {
    hook.enabled && hook.events.iter().any(|e| e == "*" || e == event)
}

pub fn sign(secret: &str, body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac accepts any key length");
    mac.update(body);
    format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
}

/// Reject obviously internal targets so a shared server can't be used to probe
/// its own network. (Self-hosters can opt out with KAIROS_WEBHOOKS_ALLOW_PRIVATE=1.)
pub fn validate_url(url: &str, allow_private: bool) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("invalid url: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("url must be http(s)".into());
    }
    let host = parsed.host_str().ok_or("url needs a host")?.to_lowercase();
    if !allow_private {
        let private = host == "localhost"
            || host.ends_with(".local")
            || host.ends_with(".internal")
            || host
                .trim_matches(|c| c == '[' || c == ']')
                .parse::<std::net::IpAddr>()
                .map(|ip| match ip {
                    std::net::IpAddr::V4(v4) => {
                        v4.is_private() || v4.is_loopback() || v4.is_link_local() || v4.is_unspecified()
                    }
                    std::net::IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified() || (v6.segments()[0] & 0xfe00) == 0xfc00,
                })
                .unwrap_or(false);
        if private {
            return Err("private / local addresses are not allowed on this server".into());
        }
    }
    Ok(())
}

pub fn constant_time_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub async fn deliver(http: &reqwest::Client, hook: &Webhook, payload: &Value) -> anyhow::Result<u16> {
    let body = serde_json::to_vec(payload)?;
    let resp = http
        .post(&hook.url)
        .header("Content-Type", "application/json")
        .header("User-Agent", concat!("kairos-webhook/", env!("CARGO_PKG_VERSION")))
        .header("X-Kairos-Event", payload.get("event").and_then(|v| v.as_str()).unwrap_or(""))
        .header("X-Kairos-Signature", sign(&hook.secret, &body))
        .body(body)
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await?;
    Ok(resp.status().as_u16())
}
