use crate::util::*;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

/// HiveMind's own folder on this PC, outside every project.
pub fn hivemind_home() -> PathBuf {
    match std::env::var_os("HIVEMIND_HOME") { Some(h) => resolve(&std::env::current_dir().unwrap_or_default(), h), None => home_dir().join(".hivemind") }
}

/// Catches keys that were pasted somewhere they shouldn't be.
pub fn hide_keys(text: &str) -> String { regex!(KEY, r"\bsk-[\w-]{16,}"); KEY.replace_all(text, "[key removed]").into_owned() }

fn shape(id: &str, key: &str) -> Result<(), &'static str> {
    let rest = |start: &str, len: std::ops::RangeInclusive<usize>| key.strip_prefix(start).is_some_and(|r| len.contains(&r.len()) && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
    let (ok, hint) = match id {
        "claude" => (rest("sk-ant-api", 10..=400), "A Claude API key starts with \"sk-ant-api\". Get one at platform.claude.com."),
        "codex" => (rest("sk-", 16..=400) && !key.starts_with("sk-ant-"), "An OpenAI API key starts with \"sk-\". Get one at platform.openai.com."),
        "fake" => (rest("sk-fake-", 4..=400), "A Fake AI key starts with \"sk-fake-\"."),
        _ => (false, "This AI takes no key."),
    };
    if ok { Ok(()) } else { Err(hint) }
}

/// API keys for this PC, in the user's own folder. They go to the user's own AI and nowhere else.
/// The page only learns whether a key exists.
pub struct KeyStore(Option<PathBuf>);
impl KeyStore {
    pub fn new(project: &Path, dir: PathBuf) -> Self { KeyStore((!is_inside(project, &dir)).then_some(dir)) }
    fn read(&self) -> Map<String, Value> {
        let text = self.0.as_ref().and_then(|d| std::fs::read(d.join("keys.json")).ok()).unwrap_or_default();
        serde_json::from_slice(&text).unwrap_or_default()
    }
    pub fn get(&self, id: &str) -> Option<String> { self.read().get(id)?.as_str().filter(|k| shape(id, k).is_ok()).map(String::from) }
    /// None removes the key.
    pub fn set(&self, id: &str, key: Option<&str>) -> R<()> {
        let mut all = self.read();
        match key.map(str::trim) {
            Some(k) => { shape(id, k).map_err(err)?; all.insert(id.into(), k.into()); }
            None => { all.remove(id); }
        }
        let Some(dir) = &self.0 else { return fail("This project holds your whole user folder, so a key can't be kept safely. Use a smaller folder.") };
        private_dir(dir)?;
        write_private(&dir.join("keys.json"), serde_json::to_string(&all)?.as_bytes())
    }
}
