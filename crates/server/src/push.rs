//! Web Push (RFC 8030 / 8291 / 8292). This is what makes the phone buzz when
//! a block ends even though the PWA is closed: the server keeps time and the
//! browser vendor's push service wakes the service worker.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::Serialize;
use web_push_native::jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair};
use web_push_native::WebPushBuilder;

use crate::db::Db;

pub struct Push {
    key: ES256KeyPair,
    pub public_key: String,
    subject: String,
    http: reqwest::Client,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct Notification {
    pub title: String,
    pub body: String,
    /// Notifications with the same tag replace each other.
    pub tag: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<NotificationAction>,
    pub require_interaction: bool,
    pub silent: bool,
    /// Event kind, so the service worker can decide what to play / show.
    pub kind: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct NotificationAction {
    pub action: String,
    pub title: String,
}

impl NotificationAction {
    pub fn new(action: &str, title: &str) -> Self {
        NotificationAction { action: action.into(), title: title.into() }
    }
}

impl Push {
    /// Load the VAPID key from the database, generating it on first run.
    pub async fn init(db: &Db, subject: String, http: reqwest::Client) -> anyhow::Result<Push> {
        let b64 = match db.meta_get("vapid_private_key").await.map_err(|e| anyhow::anyhow!("{e:?}"))? {
            Some(b64) => b64,
            // Concurrent cold starts: the first stored key wins.
            None => db
                .meta_init("vapid_private_key", &URL_SAFE_NO_PAD.encode(ES256KeyPair::generate().to_bytes()))
                .await
                .map_err(|e| anyhow::anyhow!("{e:?}"))?,
        };
        let key = ES256KeyPair::from_bytes(&URL_SAFE_NO_PAD.decode(&b64)?).map_err(|e| anyhow::anyhow!("invalid stored VAPID key: {e}"))?;
        let public_key = URL_SAFE_NO_PAD.encode(key.public_key().public_key().to_bytes_uncompressed());
        Ok(Push { key, public_key, subject, http })
    }

    /// A stable secret derived from the private key (used to sign wake-up URLs).
    pub fn derived_secret(&self) -> String {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest([b"kairos-tick:".as_slice(), &self.key.to_bytes()].concat()))[..32].to_string()
    }

    /// Send to every subscription of a user. Dead subscriptions are removed.
    pub async fn send_to_user(&self, db: &Db, user_id: &str, n: &Notification) {
        let subs = match db.push_subscriptions(user_id).await {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!("loading push subscriptions: {e:?}");
                return;
            }
        };
        let payload = match serde_json::to_vec(n) {
            Ok(p) => p,
            Err(_) => return,
        };
        for (endpoint, json) in subs {
            match self.send_one(&json, &payload, n.require_interaction).await {
                Ok(status) if status == 404 || status == 410 => {
                    tracing::info!("push subscription gone ({status}), removing");
                    let _ = db.delete_push(&endpoint).await;
                }
                Ok(status) if !(200..300).contains(&status) => {
                    tracing::warn!("push service answered {status}");
                }
                Ok(_) => {}
                Err(e) => tracing::warn!("push failed: {e:#}"),
            }
        }
    }

    async fn send_one(&self, subscription_json: &str, payload: &[u8], urgent: bool) -> anyhow::Result<u16> {
        let builder: WebPushBuilder = serde_json::from_str(subscription_json)?;
        let request = builder
            .with_valid_duration(std::time::Duration::from_secs(10 * 60))
            .with_vapid(&self.key, &self.subject)
            .build(payload.to_vec())
            .map_err(|e| anyhow::anyhow!("building push request: {e}"))?;
        let (parts, body) = request.into_parts();
        let mut req = self.http.post(parts.uri.to_string()).body(body);
        for (name, value) in parts.headers.iter() {
            req = req.header(name.as_str(), value.as_bytes());
        }
        req = req.header("Urgency", if urgent { "high" } else { "normal" });
        let resp = req.timeout(std::time::Duration::from_secs(15)).send().await?;
        Ok(resp.status().as_u16())
    }
}
