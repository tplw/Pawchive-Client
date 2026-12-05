use crate::shared::models::Attachment;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(10 * 60);
const MAX_ENTRIES: usize = 512;

struct Entry {
    attachments: Vec<Attachment>,
    at: Instant,
}

/// Resolved attachment metadata from feed enrichment. Opening the same post
/// before the provider cache expires can reuse this list instead of resolving
/// the links a second time.
#[derive(Default)]
pub struct PostMediaCache {
    entries: Mutex<HashMap<(String, String, String), Entry>>,
}

impl PostMediaCache {
    pub fn get(&self, service: &str, creator_id: &str, post_id: &str) -> Option<Vec<Attachment>> {
        let Ok(mut entries) = self.entries.lock() else {
            return None;
        };
        entries.retain(|_, entry| entry.at.elapsed() < TTL);
        entries
            .get(&(
                service.to_string(),
                creator_id.to_string(),
                post_id.to_string(),
            ))
            .map(|entry| entry.attachments.clone())
    }

    pub fn insert(
        &self,
        service: &str,
        creator_id: &str,
        post_id: &str,
        attachments: Vec<Attachment>,
    ) {
        let Ok(mut entries) = self.entries.lock() else {
            return;
        };
        entries.retain(|_, entry| entry.at.elapsed() < TTL);
        while entries.len() >= MAX_ENTRIES {
            let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, entry)| entry.at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            entries.remove(&oldest);
        }
        entries.insert(
            (
                service.to_string(),
                creator_id.to_string(),
                post_id.to_string(),
            ),
            Entry {
                attachments,
                at: Instant::now(),
            },
        );
    }

    /// Loopback thumbnail URLs become invalid when the media server rebinds.
    pub fn clear(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::models::MediaKind;

    fn attachment(name: &str) -> Attachment {
        Attachment {
            name: name.into(),
            kind: MediaKind::Audio,
            ..Default::default()
        }
    }

    #[test]
    fn caches_resolved_attachments_per_post() {
        let cache = PostMediaCache::default();
        assert!(cache.get("patreon", "42", "1").is_none());

        cache.insert("patreon", "42", "1", vec![attachment("song.mp3")]);

        let cached = cache.get("patreon", "42", "1").unwrap();
        assert_eq!(cached[0].name, "song.mp3");
        assert!(cache.get("patreon", "42", "2").is_none());

        cache.clear();
        assert!(cache.get("patreon", "42", "1").is_none());
    }
}
