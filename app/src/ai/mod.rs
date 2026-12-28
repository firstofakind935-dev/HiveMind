use crate::state::AiLimit;
use crate::util::*;
use serde::Serialize;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub mod claude;
pub mod codex;
mod fake;

#[derive(Clone, Default)]
pub struct Check { pub ready: bool, pub message: String }
pub fn ready() -> Check { Check { ready: true, message: String::new() } }
pub fn not_ready(why: &str) -> Check { Check { ready: false, message: why.into() } }

#[derive(Clone, Serialize)]
pub struct Model { pub id: String, pub label: String, pub efforts: Vec<String> }

pub struct Run<'a> {
    pub folder: &'a Path,
    pub prompt: &'a str,
    /// Continues an earlier chat when set.
    pub session: Option<String>,
    /// None means the AI's own default.
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Set only when this run should be paid by the user's API key.
    pub api_key: Option<String>,
    /// Most this run may spend on the key, where the AI supports it.
    pub budget_usd: Option<f64>,
    /// Lets the AI's team tools reach the app. None turns them off.
    pub door: Option<&'a Path>,
    /// The user lets this AI read the web.
    pub web: bool,
    /// The user lets this AI ask to run commands. Each one needs their yes in the app.
    pub commands: bool,
    pub cancel: &'a Cancel,
    /// kind: text, tool or error
    pub say: &'a (dyn Fn(&str, &str) + Sync),
}
#[derive(Default)]
pub struct Outcome { pub ok: bool, pub summary: String, pub session: Option<String>, pub error: Option<String>, pub lost_session: bool, pub limit_hit: bool, /** Totals for the whole chat, not this run. */ pub total_usd: Option<f64>, pub total_tokens: Option<f64>, pub limits: Vec<AiLimit> }

/// One per AI. Add a new AI by writing one of these and listing it in `all`.
pub trait Adapter: Send + Sync {
    fn id(&self) -> &'static str;
    fn label(&self) -> &'static str;
    /// Installed, new enough, and logged in with a subscription? With a key, no login is needed.
    fn check(&self, folder: &Path, with_key: bool) -> R<Check>;
    /// The models a user can pick. Must not cost anything.
    fn models(&self, folder: &Path) -> R<Vec<Model>>;
    /// Is reading the account's limits free? If not, only a click may do it.
    fn usage_is_free(&self) -> bool { false }
    fn usage(&self, folder: &Path, cancel: &Cancel) -> R<Vec<AiLimit>>;
    fn run(&self, r: Run) -> R<Outcome>;
}
pub type Adapters = Vec<Arc<dyn Adapter>>;
pub fn all() -> Adapters {
    let mut list: Adapters = vec![Arc::new(claude::Claude), Arc::new(codex::Codex)];
    if std::env::var("HIVEMIND_FAKE_AI").is_ok_and(|v| v == "1") { list.insert(0, Arc::new(fake::Fake)) }
    list
}

pub fn is_uuid(s: &str) -> bool { s.len() == 36 && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') }
/// This program, which also holds the tools an AI gets.
fn me() -> String { std::env::current_exe().map(|p| text_of(&p)).unwrap_or_default() }

// ---- running another program ---------------------------------------------------

const API_KEYS: [&str; 4] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"];

pub fn no_api_keys(c: &mut Command) { for (k, _) in std::env::vars_os() { if API_KEYS.iter().any(|x| k.eq_ignore_ascii_case(x)) { c.env_remove(k); } } }
/// Keys lying around in the environment never reach the AI. Only one the user chose for it does.
fn command(name: &str, args: &[&str], folder: &Path, key: Option<(&str, &str)>) -> Option<Command> {
    let mut c = find_program(name, Some(folder))?.command();
    no_api_keys(&mut c);
    c.args(args).current_dir(folder).envs(key).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)] std::os::unix::process::CommandExt::process_group(&mut c, 0);
    Some(c)
}

pub struct Said { pub code: i32, pub err: String }
/// Runs a program to its end, feeding it through stdin and handing back each line. None when it is not installed.
fn talk(name: &str, args: &[&str], folder: &Path, stdin: &str, cancel: &Cancel, key: Option<(&str, &str)>, mut line: impl FnMut(&str)) -> R<Option<Said>> {
    let Some(mut c) = command(name, args, folder, key) else { return Ok(None) };
    if cancel.stopped() { return Ok(Some(Said { code: 130, err: String::new() })) }
    let mut child = c.spawn()?;
    let (mut to, from, mut errs) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let done = AtomicBool::new(false);
    let pid = child.id();
    Ok(Some(std::thread::scope(|s| {
        // It may exit early; the exit code tells.
        s.spawn(move || { let _ = to.write_all(stdin.as_bytes()); });
        let errs = s.spawn(move || { let mut all = vec![]; let mut part = [0; 4096]; while let Ok(n) = errs.read(&mut part) { if n == 0 { break } all.extend_from_slice(&part[..n]); let extra = all.len().saturating_sub(20_000); all.drain(..extra); } String::from_utf8_lossy(&all).into_owned() });
        let done = &done;
        s.spawn(move || while !done.load(Ordering::SeqCst) { if cancel.stopped() { kill_tree(pid, || done.load(Ordering::SeqCst)); break } std::thread::sleep(Duration::from_millis(30)) });
        let mut lines = BufReader::new(from);
        let mut buf = vec![];
        while lines.read_until(b'\n', &mut buf).is_ok_and(|n| n > 0) { line(String::from_utf8_lossy(&buf).trim_end_matches(['\n', '\r'])); buf.clear(); }
        let err = errs.join().unwrap_or_default();
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
        done.store(true, Ordering::SeqCst);
        Said { code, err }
    })))
}

/// Runs a short command such as "claude auth status". Arguments are always fixed text. Gives the code, the output and the errors.
fn ask(name: &str, args: &[&str], folder: &Path) -> R<Option<(i32, String, String)>> {
    let mut out = String::new();
    Ok(talk(name, args, folder, "", &Cancel::after(20), None, |l| { out += l; out.push('\n') })?.map(|s| (s.code, out, s.err)))
}
/// Runs an AI and hands back each JSON line.
fn stream(name: &str, args: &[&str], r: &Run, prompt: &str, key: Option<(&str, &str)>, mut each: impl FnMut(&Value)) -> R<Said> {
    talk(name, args, r.folder, prompt, r.cancel, key, |l| if let Ok(o @ Value::Object(_)) = serde_json::from_str(l) { each(&o) })?.ok_or_else(|| err(format!("{name} is not installed.")))
}

/// Asks a JSON-RPC server that talks over stdio, such as "codex app-server", one thing and closes it again.
fn rpc(name: &str, args: &[&str], folder: &Path, method: &str, params: Value, cancel: &Cancel) -> R<Value> {
    let Some(mut c) = command(name, args, folder, None) else { return fail(format!("{name} is not installed.")) };
    let mut child = c.stderr(Stdio::null()).spawn()?;
    let (mut to, mut from) = (child.stdin.take().unwrap(), BufReader::new(child.stdout.take().unwrap()));
    let pid = child.id();
    let done = AtomicBool::new(false);
    let result = std::thread::scope(|s| {
        s.spawn(|| while !done.load(Ordering::SeqCst) { if cancel.stopped() { kill_tree(pid, || done.load(Ordering::SeqCst)); break } std::thread::sleep(Duration::from_millis(30)) });
        let closed = || err(if cancel.stopped() { format!("{name} took too long.") } else { format!("{name} closed early.") });
        let mut call = |id: u32, before: &str, method: &str, params: Value| -> R<Value> {
            to.write_all(format!("{before}{}\n", json!({ "id": id, "method": method, "params": params })).as_bytes()).map_err(|_| closed())?;
            let mut line = String::new();
            while from.read_line(&mut line).is_ok_and(|n| n > 0) {
                let m: Value = serde_json::from_str(&line).unwrap_or_default();
                line.clear();
                if m["id"] != id || m.get("method").is_some() { continue }
                if let Some(e) = m.get("error").filter(|e| !e.is_null()) { return fail(e["message"].as_str().unwrap_or("It said no.")) }
                return Ok(m["result"].clone())
            }
            Err(closed())
        };
        let result = call(1, "", "initialize", json!({ "clientInfo": { "name": "hivemind", "title": "HiveMind", "version": "1" } }))
            .and_then(|_| call(2, "{\"method\":\"initialized\"}\n", method, params));
        done.store(true, Ordering::SeqCst);
        result
    });
    drop(to);
    std::thread::spawn(move || {
        for _ in 0..30 { if matches!(child.try_wait(), Ok(Some(_))) { return } std::thread::sleep(Duration::from_millis(100)) }
        kill_tree(pid, || false);
        let _ = child.wait();
    });
    result
}

/// Ends a program and everything it started. `gone` says if it ended by itself meanwhile.
pub fn kill_tree(pid: u32, gone: impl Fn() -> bool) {
    #[cfg(windows)] {
        let _ = &gone;
        let root = std::env::var("SystemRoot").unwrap_or("C:\\Windows".into());
        let mut c = Command::new(Path::new(&root).join("System32").join("taskkill.exe"));
        quiet(&mut c);
        let _ = c.args(["/pid", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    #[cfg(unix)] unsafe {
        libc::kill(-(pid as i32), libc::SIGTERM);
        for _ in 0..80 { if gone() { break } std::thread::sleep(Duration::from_millis(50)) }
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
}
