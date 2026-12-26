//! HiveMind Queen Bee is this program. Regular HiveMind downloads it, puts it in <home>/queen, and hands over to it
//! at every start while <home>/queen/edition.json says so (src/queen.ts and installer/window.cjs in the same repo).
//! This part updates Queen Bee and goes back to regular HiveMind.
use crate::net;
use crate::util::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const FEED: &str = "https://raw.githubusercontent.com/firstofakind935-dev/HiveMind/main/queen.json";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const FILE: &str = if cfg!(windows) { "HiveMind Queen Bee.exe" } else { "hivemind-queen-bee" };
const PLATFORM: &str = if cfg!(windows) { "win32-x64" } else if cfg!(target_os = "macos") { "darwin-arm64" } else { "linux-x64" };

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Edition { /** Open Queen Bee in place of regular HiveMind. */ on: bool, version: String, /** Used when `version` does not start. */ previous: Option<String>, /** How to start regular HiveMind. */ regular: Vec<String> }
fn edition(home: &Path) -> Edition { std::fs::read(home.join("queen/edition.json")).ok().and_then(|t| serde_json::from_slice(&t).ok()).unwrap_or_default() }
fn save(home: &Path, e: &Edition) -> R<()> { private_dir(&home.join("queen"))?; write_private(&home.join("queen/edition.json"), serde_json::to_string(e)?.as_bytes()) }

fn parts(v: &str) -> Option<[u32; 3]> { let p: Vec<u32> = v.split('.').map(|n| if n.len() <= 6 { n.parse().ok() } else { None }).collect::<Option<_>>()?; p.try_into().ok() }
pub fn newer(a: &str, b: &str) -> bool { parts(a) > parts(b) }

#[derive(Clone, Default)]
struct Found { version: String, url: String, sha256: String }
#[derive(Default)]
struct Look { status: &'static str, problem: String, found: Option<Found> }
pub struct Updater { home: PathBuf, look: Mutex<Look>, one: Mutex<()>, pub on: Mutex<Option<Arc<dyn Fn() + Send + Sync>>> }

impl Updater {
    pub fn new(home: PathBuf) -> Self { Updater { home, look: Mutex::new(Look { status: "idle", ..Default::default() }), one: Mutex::default(), on: Mutex::default() } }
    pub fn state(&self) -> Value { let l = lock(&self.look); json!({ "version": VERSION, "status": l.status, "found": l.found.as_ref().map(|f| &f.version), "problem": l.problem }) }
    /// For the button that goes back.
    pub fn queen(&self) -> Value { json!({ "on": true, "ready": !edition(&self.home).regular.is_empty(), "version": VERSION }) }
    fn set(&self, status: &'static str, problem: &str) { { let mut l = lock(&self.look); l.status = status; l.problem = problem.into(); } let on = lock(&self.on).clone(); if let Some(on) = on { on() } }

    /// A quiet check never complains.
    pub fn check(&self, quiet: bool) {
        let _one = lock(&self.one);
        let before = lock(&self.look).status;
        if !quiet { self.set("checking", "") }
        match feed() {
            Ok(f) if newer(&f.version, VERSION) => { lock(&self.look).found = Some(f); self.set("new", "") }
            Ok(_) => { lock(&self.look).found = None; self.set(if quiet { "idle" } else { "latest" }, "") }
            Err(e) => { let known = quiet || lock(&self.look).found.is_some(); self.set(if known { before } else { "idle" }, if quiet { "" } else { &e.text }) }
        }
    }

    /// Puts the new version next to the running one. It counts from the next start.
    pub fn install(&self) -> R<()> {
        let _one = lock(&self.one);
        let Some(f) = lock(&self.look).found.clone() else { return fail("There is no update to install.") };
        let broke = || err("The download broke. Check your internet, then try again.");
        let data = net::download(&f.url, 600).ok_or_else(broke)?;
        if sha256(&data) != f.sha256 { return Err(broke()) }
        let versions = self.home.join("queen/versions");
        let dir = versions.join(&f.version);
        std::fs::create_dir_all(&dir)?;
        let temp = dir.join("download");
        std::fs::write(&temp, &data)?;
        #[cfg(unix)] std::fs::set_permissions(&temp, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
        // Virus scanners on Windows hold new files for a moment.
        for i in 0.. { match std::fs::rename(&temp, dir.join(FILE)) { Ok(()) => break, Err(e) if i >= 20 => return Err(e.into()), Err(_) => std::thread::sleep(std::time::Duration::from_millis(250)) } }
        let old = edition(&self.home);
        save(&self.home, &Edition { on: true, version: f.version.clone(), previous: Some(VERSION.into()), regular: old.regular })?;
        for e in std::fs::read_dir(&versions)?.flatten() { if ![f.version.as_str(), VERSION].iter().any(|v| e.file_name() == *v) { let _ = std::fs::remove_dir_all(e.path()); } }
        Ok(())
    }

    /// From the next start on, it is regular HiveMind again.
    pub fn go_back(&self) -> R<()> {
        let e = edition(&self.home);
        if e.regular.is_empty() { return fail("Regular HiveMind is not on this PC.") }
        save(&self.home, &Edition { on: false, ..e })
    }
}

fn feed() -> R<Found> {
    let url = std::env::var("HIVEMIND_QUEEN_FEED").unwrap_or(FEED.into());
    let Some(data) = net::download(&url, 20) else { return fail("GitHub could not be reached. Check your internet, then check again.") };
    let v: Value = serde_json::from_slice(&data)?;
    let file = &v["files"][PLATFORM];
    let get = |v: &Value| v.as_str().unwrap_or("").to_string();
    let f = Found { version: get(&v["version"]), url: get(&file["url"]), sha256: get(&file["sha256"]) };
    // No file for this system means there is nothing newer for it.
    if file.is_null() { return Ok(Found { version: "0.0.0".into(), ..f }) }
    if parts(&f.version).is_none() || !is_hex(&f.sha256, 64..=64) { return fail("The update did not work: its description is damaged.") }
    Ok(f)
}

/// Starts HiveMind again after this program ends. Regular HiveMind decides which one opens, and falls back when one is broken.
pub fn start_again(home: &Path) {
    let e = edition(home);
    let mut c = match e.regular.split_first() {
        Some((file, args)) => { let mut c = std::process::Command::new(file); c.args(args); c }
        None => std::process::Command::new(home.join("queen/versions").join(&e.version).join(FILE)),
    };
    quiet(&mut c);
    let _ = c.current_dir(home_dir()).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compares_versions() {
        assert!(newer("1.10.0", "1.9.9") && !newer("1.0.0", "1.0.0") && !newer("x", "1.0.0") && !newer("1.0", "0.9.0") && !newer("99999999.0.0", "1.0.0"));
    }
}
