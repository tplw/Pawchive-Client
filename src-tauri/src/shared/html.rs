use regex::Regex;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// Cached `name="value"` matcher for the small server-rendered card pages.
pub(crate) fn attribute_regex(name: &str) -> Regex {
    static CACHE: OnceLock<Mutex<HashMap<String, Regex>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut cache) = cache.lock() else {
        return Regex::new(&format!(r#"{name}="([^"]*)""#)).expect("valid attribute regex");
    };
    if let Some(regex) = cache.get(name) {
        return regex.clone();
    }
    let regex = Regex::new(&format!(r#"{name}="([^"]*)""#)).expect("valid attribute regex");
    cache.insert(name.to_string(), regex.clone());
    regex
}
