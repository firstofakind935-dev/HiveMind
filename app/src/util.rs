use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

use ring::rand::{SecureRandom, SystemRandom};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Every problem is a sentence the user can read. Relay problems also say if trying again can help.
#[derive(Debug, Clone)]
pub struct Error { pub text: String, pub relay: Option<RelayFault> }
/// last: trying again won't help until the user does something.
#[derive(Debug, Clone)]
pub struct RelayFault { pub last: bool, pub reason: String }
pub type R<T> = Result<T, Error>;

impl std::fmt::Display for Error { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str(&scrub(&self.text)) } }
impl std::error::Error for Error {}
impl From<std::io::Error> for Error { fn from(e: std::io::Error) -> Self { err(e.to_string()) } }
impl From<serde_json::Error> for Error { fn from(e: serde_json::Error) -> Self { err(e.to_string()) } }
pub fn err(text: impl Into<String>) -> Error { Error { text: text.into(), relay: None } }
pub fn fail<T>(text: impl Into<String>) -> R<T> { Err(err(text)) }

/// A thread that crashed must not take the others with it.
pub fn lock<T: ?Sized>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

/// Stops something when asked, or when its time is up.
#[derive(Clone, Default)]
pub struct Cancel { flag: Arc<AtomicBool>, until: Option<Instant> }
impl Cancel {
    pub fn after(seconds: u64) -> Self { Cancel { until: Some(Instant::now() + Duration::from_secs(seconds)), ..Default::default() } }
    pub fn stop(&self) { self.flag.store(true, Ordering::SeqCst) }
    pub fn stopped(&self) -> bool { self.flag.load(Ordering::SeqCst) || self.until.is_some_and(|t| Instant::now() > t) }
}

macro_rules! regex { ($name:ident, $text:expr) => { static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new($text).unwrap()); } }
pub(crate) use regex;

pub fn random<const N: usize>() -> [u8; N] { let mut b = [0; N]; SystemRandom::new().fill(&mut b).expect("the system gives random numbers"); b }
pub fn hex(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{b:02x}")).collect() }
pub fn unhex(s: &str) -> Vec<u8> { s.as_bytes().chunks(2).filter_map(|c| u8::from_str_radix(std::str::from_utf8(c).ok()?, 16).ok()).collect() }
pub fn new_id<const N: usize>() -> String { hex(&random::<N>()) }
pub fn b64(b: &[u8]) -> String { URL_SAFE_NO_PAD.encode(b) }
pub fn un64(s: &str) -> R<Vec<u8>> { URL_SAFE_NO_PAD.decode(s.trim_end_matches('=')).map_err(|_| err("That is not valid.")) }
pub fn sha256(data: impl AsRef<[u8]>) -> String { hex(ring::digest::digest(&ring::digest::SHA256, data.as_ref()).as_ref()) }
pub fn is_hex(s: &str, len: std::ops::RangeInclusive<usize>) -> bool { len.contains(&s.len()) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) }
pub fn same_text(a: &str, b: &str) -> bool { a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |n, (x, y)| n | (x ^ y)) == 0 }

const ISO: &str = "%Y-%m-%dT%H:%M:%S%.3fZ";
pub fn now() -> String { chrono::Utc::now().format(ISO).to_string() }
pub fn now_ms() -> i64 { chrono::Utc::now().timestamp_millis() }
pub fn iso(seconds: f64) -> Option<String> { chrono::DateTime::from_timestamp_millis((seconds * 1000.0) as i64).map(|t| t.format(ISO).to_string()) }
/// The same moment in our own form, or None when it is not a time.
pub fn clean_time(text: &str) -> Option<String> { chrono::DateTime::parse_from_rfc3339(text).ok().map(|t| t.to_utc().format(ISO).to_string()) }

/// Removes logins that a tool may have printed inside a URL.
pub fn scrub(text: &str) -> String { regex!(LOGIN, r"(\w+://)[^/\s@]+@"); LOGIN.replace_all(text, "$1").into_owned() }
pub fn cut(text: &str, max: usize) -> String { text.chars().take(max).collect() }

/// Drops terminal codes and control characters.
pub fn plain_text(text: &str, max: usize) -> String {
    regex!(CODES, r"\x1b\[[0-9;?]*[ -/]*[@-~]");
    CODES.replace_all(text, "").chars()
        .filter(|c| !matches!(c, '\0'..='\x08' | '\x0b'..='\x1f' | '\x7f'..='\u{9f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')).take(max).collect()
}

/// Makes invisible characters visible, for diffs the user must judge.
pub fn show_hidden(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\r' => {}
            '\0'..='\x08' | '\x0b'..='\x1f' | '\x7f'..='\u{9f}' | '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}' | '\u{fe00}'..='\u{fe0f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}' => out.push_str(&format!("\\u{{{:x}}}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

pub fn one_line(text: &str, max: usize) -> String {
    let plain = plain_text(text, 100_000);
    let line = plain.split(|c: char| c.is_whitespace() || c == '\u{feff}').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    if line.chars().count() > max { cut(&line, max - 1) + "…" } else { line }
}
/// A name people see: no brackets, because Git uses them around the email address.
pub fn clean_name(text: &str) -> String { one_line(text, 40).replace(['<', '>'], "") }

/// Works out "." and ".." without looking at the disk.
pub fn resolve(base: &Path, path: impl AsRef<Path>) -> PathBuf {
    let mut out = PathBuf::new();
    for part in base.join(path).components() {
        match part { Component::CurDir => {} Component::ParentDir => { out.pop(); } p => out.push(p) }
    }
    out
}
/// Windows and Macs ignore capitals in paths.
fn folded(p: &Path) -> PathBuf { if cfg!(target_os = "linux") { p.into() } else { PathBuf::from(p.to_string_lossy().to_lowercase()) } }
pub fn same_path(a: &Path, b: &Path) -> bool { folded(a) == folded(b) }
pub fn is_inside(root: &Path, target: &Path) -> bool { folded(target).starts_with(folded(root)) }
pub fn slashed(p: &Path) -> String { p.to_string_lossy().replace('\\', "/") }
pub fn text_of(p: &Path) -> String { p.to_string_lossy().into_owned() }
pub fn base_name(p: &Path) -> String { p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default() }
pub fn home_dir() -> PathBuf { std::env::home_dir().unwrap_or_else(|| "/".into()) }

/// Writes next to the file and swaps, so a crash never leaves half of it. Only this user can read it.
pub fn write_private(file: &Path, data: &[u8]) -> R<()> {
    let temp = PathBuf::from(format!("{}.{}.tmp", file.display(), std::process::id()));
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)] std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    std::io::Write::write_all(&mut o.open(&temp)?, data)?;
    Ok(std::fs::rename(&temp, file)?)
}
pub fn private_dir(dir: &Path) -> R<()> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)] std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    Ok(b.create(dir)?)
}

/// A program and what has to come before its own arguments.
#[derive(Clone, Debug, PartialEq)]
pub struct Program { pub file: PathBuf, pub args: Vec<String> }
impl Program {
    pub fn command(&self) -> Command {
        let mut c = Command::new(&self.file);
        c.args(&self.args);
        quiet(&mut c);
        c
    }
}
/// Without this, Windows opens a black window for each program we run.
pub fn quiet(_c: &mut Command) { #[cfg(windows)] std::os::windows::process::CommandExt::creation_flags(_c, 0x0800_0000); }

/// Finds a program on PATH without a shell. Never looks in the project folder, so a synced file
/// named git.exe or claude.cmd can't be picked up. npm's .cmd launchers are unwrapped on Windows.
pub fn find_program(name: &str, project: Option<&Path>) -> Option<Program> { find_in(&std::env::var_os("PATH")?, name, project) }
pub fn find_in(path: &std::ffi::OsStr, name: &str, project: Option<&Path>) -> Option<Program> {
    for dir in std::env::split_paths(path) {
        if !dir.is_absolute() || project.is_some_and(|p| is_inside(&resolve(p, ""), &resolve(&dir, "")) || std::fs::canonicalize(&dir).ok().zip(std::fs::canonicalize(p).ok()).is_some_and(|(d, p)| d.starts_with(p))) { continue }
        #[cfg(unix)] {
            let file = dir.join(name);
            if std::fs::metadata(&file).is_ok_and(|m| m.is_file() && std::os::unix::fs::PermissionsExt::mode(&m.permissions()) & 0o111 != 0) { return Some(Program { file, args: vec![] }) }
        }
        #[cfg(windows)] {
            let exe = dir.join(format!("{name}.exe"));
            if exe.exists() { return Some(Program { file: exe, args: vec![] }) }
            let cmd = dir.join(format!("{name}.cmd"));
            if cmd.exists() && let Some(found) = unwrap_npm_launcher(&cmd, || find_in(path, "node", project).map(|p| p.file)) { return Some(found) }
        }
    }
    None
}
#[cfg_attr(not(windows), allow(dead_code))]
pub fn unwrap_npm_launcher(cmd: &Path, node: impl Fn() -> Option<PathBuf>) -> Option<Program> {
    regex!(TARGET, r#"(?i)"%(?:~dp0|dp0%)\\([^"%]+\.(?:js|cjs|mjs|exe))""#);
    let text = std::fs::read_to_string(cmd).ok()?;
    let target = TARGET.captures_iter(&text).map(|c| c[1].to_string()).filter(|t| !t.eq_ignore_ascii_case("node.exe")).last()?;
    let dir = cmd.parent()?;
    let full = target.split('\\').fold(dir.to_path_buf(), |p, part| p.join(part));
    if !full.exists() { return None }
    if target.to_lowercase().ends_with(".exe") { return Some(Program { file: full, args: vec![] }) }
    let own = dir.join("node.exe");
    Some(Program { file: if own.exists() { own } else { node()? }, args: vec![text_of(&full)] })
}
