use crate::util::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, mpsc};
use std::time::{Duration, SystemTime};

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AiLimit { pub label: String, pub used_percent: f64, pub resets_at: Option<String> }
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AiUsage { pub limits: Vec<AiLimit>, pub checked_at: String }
#[derive(Clone, Copy, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct KeySpend { pub usd: f64, pub tokens: f64 }
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Counted { pub session: String, pub usd: f64, pub tokens: f64 }
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Pick { pub model: Option<String>, pub effort: Option<String> }
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct AiNote { pub id: String, pub time: String, pub user: String, pub ai: String, pub text: String }
#[derive(Clone, Serialize, Deserialize)]
pub struct Joined { pub address: String, pub code: String }
/// The group on a HiveMind server, and the last change taken from it. The keys are in the user's own folder.
#[derive(Clone, Serialize, Deserialize)]
pub struct RelayPlace { pub group: String, pub member: String, pub seq: u64, pub tip: Option<String> }

/// Kept in .git/hivemind, so it can never sync. Version 0.6 wrote the same file.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalState {
    pub user_id: String, pub name: String, pub branch: String,
    /// Newest commit the user has been shown.
    pub last_seen: Option<String>,
    /// Commit the user's AI last started from.
    pub last_ai_run: Option<String>,
    /// Accepted instruction files, as path:blob.
    pub trusted: Vec<String>,
    pub conflict_files: Vec<String>,
    /// Some of my files are not saved in Git yet.
    pub waiting: bool,
    pub sessions: BTreeMap<String, String>,
    pub ai: Option<String>,
    /// account, key or overflow
    pub access: BTreeMap<String, String>,
    pub models: BTreeMap<String, Pick>,
    pub usage: BTreeMap<String, AiUsage>,
    pub spent: BTreeMap<String, KeySpend>,
    /// The AIs report totals for a whole chat. This is the last total, to work out one run's share.
    pub counted: BTreeMap<String, Counted>,
    pub auto_overflow: bool,
    /// Most one run may spend on an API key, where the AI supports a limit.
    pub budget_usd: Option<f64>,
    pub notes: bool,
    /// What my own AI may do besides working on files. Off until I turn it on.
    pub web: bool,
    pub commands: bool,
    pub inbox: Vec<AiNote>,
    pub host_code: Option<String>,
    pub joined: Option<Joined>,
    pub relay: Option<RelayPlace>,
}
impl Default for LocalState {
    fn default() -> Self {
        LocalState { user_id: String::new(), name: String::new(), branch: String::new(), last_seen: None, last_ai_run: None, trusted: vec![], conflict_files: vec![], waiting: false,
            sessions: BTreeMap::new(), ai: None, access: BTreeMap::new(), models: BTreeMap::new(), usage: BTreeMap::new(), spent: BTreeMap::new(), counted: BTreeMap::new(),
            auto_overflow: false, budget_usd: Some(5.0), notes: true, web: false, commands: false, inbox: vec![], host_code: None, joined: None, relay: None }
    }
}

pub struct StateStore { pub dir: PathBuf, data: Mutex<LocalState> }

impl StateStore {
    pub fn exists(git_dir: &Path) -> bool { git_dir.join("hivemind").join("state.json").is_file() }

    pub fn open(git_dir: &Path, name: &str, branch: &str, user_id: Option<&str>) -> R<Self> {
        let dir = git_dir.join("hivemind");
        private_dir(&dir)?;
        let data = match std::fs::read(dir.join("state.json")) {
            // Starting over here would forget the group, so say it instead.
            Ok(saved) => serde_json::from_slice(&saved).map_err(|e| err(format!("HiveMind can't read its notes about this project ({}): {e}", dir.join("state.json").display())))?,
            Err(_) => LocalState { user_id: user_id.map(String::from).unwrap_or_else(new_id::<8>), name: name.into(), branch: branch.into(), ..Default::default() },
        };
        Ok(StateStore { dir, data: Mutex::new(data) })
    }

    pub fn get<T>(&self, read: impl FnOnce(&LocalState) -> T) -> T { read(&lock(&self.data)) }
    pub fn update(&self, change: impl FnOnce(&mut LocalState)) -> R<()> {
        let mut d = lock(&self.data);
        change(&mut d);
        write_private(&self.dir.join("state.json"), serde_json::to_string_pretty(&*d)?.as_bytes())
    }

    /// One app per folder, until the result is dropped.
    pub fn lock(&self) -> R<FolderLock> {
        const OPEN: &str = "HiveMind is already open for this folder.";
        let file = self.dir.join("lock");
        for _ in 0..2 {
            match std::fs::OpenOptions::new().write(true).create_new(true).open(&file) {
                Ok(mut f) => {
                    write!(f, "{}", std::process::id())?;
                    drop(f);
                    let (stop, stopped) = mpsc::channel::<()>();
                    let beat = file.clone();
                    // A crash leaves the file behind, and another program may get our number. So we also show that we are alive.
                    std::thread::spawn(move || while stopped.recv_timeout(Duration::from_secs(10)) == Err(mpsc::RecvTimeoutError::Timeout) {
                        if let Ok(f) = std::fs::OpenOptions::new().append(true).open(&beat) { let _ = f.set_modified(SystemTime::now()); }
                    });
                    return Ok(FolderLock { file, _stop: stop });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let pid = std::fs::read_to_string(&file)?.trim().parse().unwrap_or(0);
                    let age = std::fs::metadata(&file)?.modified()?;
                    let far = SystemTime::now().duration_since(age).unwrap_or_else(|e| e.duration()) > Duration::from_secs(60);
                    if is_alive(pid) && !far { return fail(OPEN) }
                    let _ = std::fs::remove_file(&file);
                }
                Err(e) => return Err(e.into()),
            }
        }
        fail(OPEN)
    }
}

pub struct FolderLock { file: PathBuf, _stop: mpsc::Sender<()> }
impl Drop for FolderLock { fn drop(&mut self) { let _ = std::fs::remove_file(&self.file); } }

#[cfg(unix)]
fn is_alive(pid: i32) -> bool { pid > 0 && (unsafe { libc::kill(pid, 0) } == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)) }
#[cfg(windows)]
fn is_alive(pid: i32) -> bool {
    use windows_sys::Win32::{Foundation::*, System::Threading::*};
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
        if h.is_null() { return pid > 0 && GetLastError() == ERROR_ACCESS_DENIED }
        let mut code = 0;
        let alive = GetExitCodeProcess(h, &mut code) != 0 && code == STILL_ACTIVE as u32;
        CloseHandle(h);
        alive
    }
}
