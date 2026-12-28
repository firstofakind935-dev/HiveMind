#![cfg_attr(windows, windows_subsystem = "windows")]
mod ai; mod app; mod command; mod git; mod keys; mod live; mod lock; mod net; mod policy; mod prompt; mod queen; mod records; mod relay;
mod scaffold; mod session; mod setup; mod state; mod sync; mod team; mod terminal; mod tools; mod ui; mod util;
#[cfg(feature = "bridge")] mod bridge;
#[cfg(any(windows, target_os = "macos"))] mod window;

use crate::live::DEFAULT_PORT;
use crate::queen::{Updater, start_again};
use crate::session::{Start, open_session};
use crate::setup::{Options, Setup};
use crate::ui::UiServer;
use crate::util::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

const HELP: &str = "HiveMind Queen Bee: several people, one project, each with their own AI.

  hivemind                Opens a window where you pick a folder. It does the rest.

  hivemind host --folder <path> --repo <private-git-url> --name <name>
  hivemind join <server-address> --code <code> --repo <private-git-url> --folder <path> --name <name>
  hivemind open --folder <path>

Host options
  --bind <ip>     Let others connect through this address (LAN or Tailscale). Default 127.0.0.1
  --port <n>      Live server port. Default 4747
  --new-code      Make a new join code. The old one stops working

All commands
  --ui-port <n>   Port for the page on this PC. Default 4750
  --no-browser    Don't open the page by itself
";

fn main() {
    // A window program has no terminal of its own. Use the one it was started from, if any.
    #[cfg(windows)] unsafe {
        use windows_sys::Win32::System::Console::*;
        if GetStdHandle(STD_OUTPUT_HANDLE).is_null() { AttachConsole(ATTACH_PARENT_PROCESS); }
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(e) = run(&args) {
        say(&format!("HiveMind: {e}"));
        #[cfg(any(windows, target_os = "macos"))] if args.is_empty() || args[0] == "start" && !args.iter().any(|a| a == "--handover") { window::problem(&e.to_string()) }
        std::process::exit(1);
    }
}

/// The reader of our output may be gone, so this never fails.
fn say(text: &str) { use std::io::Write; let mut o = std::io::stdout(); let _ = writeln!(o, "{text}"); let _ = o.flush(); }

#[derive(Default)]
struct Args { words: Vec<String>, values: std::collections::HashMap<String, String> }
fn parse(args: &[String]) -> R<Args> {
    const VALUES: [&str; 7] = ["folder", "repo", "name", "code", "bind", "port", "ui-port"];
    const FLAGS: [&str; 4] = ["new-code", "no-browser", "help", "handover"];
    let mut out = Args::default();
    let mut rest = args.iter();
    while let Some(a) = rest.next() {
        let Some(key) = a.strip_prefix("--").or((a == "-h").then_some("help")) else { out.words.push(a.clone()); continue };
        let (key, inline) = key.split_once('=').map_or((key, None), |(k, v)| (k, Some(v.to_string())));
        if VALUES.contains(&key) { let Some(v) = inline.or_else(|| rest.next().cloned()) else { return fail(format!("--{key} needs a value. Run \"hivemind --help\".")) }; out.values.insert(key.into(), v); }
        else if FLAGS.contains(&key) && inline.is_none() { out.values.insert(key.into(), String::new()); }
        else { return fail(format!("Unknown option \"{a}\". Run \"hivemind --help\".")) }
    }
    Ok(out)
}

fn run(args: &[String]) -> R<()> {
    if args.first().is_some_and(|a| a == "tools") { return tools::run(&args[1..]) }
    #[cfg(feature = "bridge")] if args.first().is_some_and(|a| a == "bridge") { return bridge::run() }
    let a = parse(args)?;
    let has = |key: &str| a.values.contains_key(key);
    let need = |key: &str| a.values.get(key).filter(|v| !v.is_empty()).cloned().ok_or_else(|| err(format!("--{key} is needed. Run \"hivemind --help\".")));
    let port = |key: &str, normal: u16| a.values.get(key).map_or(Ok(normal), |t| t.parse().map_err(|_| err(format!("\"{t}\" is not a port number."))));
    if has("help") { say(HELP); return Ok(()) }
    let command = a.words.first().map_or("start", String::as_str);
    if !["start", "host", "join", "open"].contains(&command) { return fail(format!("Unknown command \"{command}\". Run \"hivemind --help\".")) }
    if a.words.len() > if command == "join" { 2 } else { 1 } { return fail("Too many words. Put quotes around paths and names with spaces.") }
    let (ui_port, browser) = (port("ui-port", 4750)?, !has("no-browser"));
    widen_path();
    if command == "start" { return start_page(ui_port, browser, has("handover")) }

    let folder = PathBuf::from(need("folder")?);
    let (name, start) = match command {
        "host" => (need("name")?, Start::Host { repo: need("repo")?, bind: a.values.get("bind").cloned().unwrap_or("127.0.0.1".into()), port: port("port", DEFAULT_PORT)?, new_code: has("new-code"), any_port: false }),
        "join" => (need("name")?, Start::Join { address: a.words.get(1).cloned().ok_or_else(|| err("The server address is missing. Run \"hivemind --help\"."))?, repo: need("repo")?, code: need("code")? }),
        _ => (a.values.get("name").cloned().unwrap_or_default(), Start::Open { home: None }),
    };
    let session = open_session(&folder, &name, start, ai::all())?;
    for n in &session.notes { say(n) }
    let (ui, url) = UiServer::open(None, Some(session.app.clone()), ui_port, Box::new(|| {}))?;
    say(&format!("Your page (keep this link private):\n  {url}\n\nPress Ctrl+C to quit."));
    if let Err(e) = session.app.start() { session.close(); return Err(e) }
    if browser { open_page(&url) }
    let stop = stop_signal();
    while !stop.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(100)) }
    say("\nClosing…");
    session.close();
    ui.close();
    Ok(())
}

/// The second time, it ends at once.
fn stop_signal() -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    let s = stop.clone();
    let _ = ctrlc::set_handler(move || if s.swap(true, Ordering::SeqCst) { std::process::exit(1) });
    stop
}

/// What the page can ask of the window around it.
pub trait Shell: Send + Sync {
    fn show(&self);
    fn pick(&self, cancel: &Cancel) -> R<Option<PathBuf>>;
    fn quit(&self);
    /// The browser in the window. None: there is no window.
    fn browse(&self) -> Option<Box<dyn Fn(Value) + Send + Sync>> { None }
}

/// Everything behind the window: the start page and what it opened.
pub struct Behind { setup: Arc<Setup>, ui: Arc<UiServer>, pub url: String, home: PathBuf, again: Arc<AtomicBool> }
impl Behind {
    fn open(ui_port: u16, shell: Arc<dyn Shell>) -> R<Behind> {
        let home = keys::hivemind_home();
        let updater = Arc::new(Updater::new(home.clone()));
        let again = Arc::new(AtomicBool::new(false));
        let browse = shell.browse();
        let (s1, s2, s3, a) = (shell.clone(), shell.clone(), shell, again.clone());
        let setup = Setup::new(Options { browse, adapters: ai::all(), home: home.clone(), updater: Some(updater.clone()), pick: Box::new(move |c| s1.pick(c)),
            // A short wait, so the page still gets its answer.
            quit: Box::new(move |start| { if start { a.store(true, Ordering::SeqCst) } let s = s2.clone(); std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(100)); s.quit() }); }) });
        let (ui, url) = UiServer::open(Some(setup.clone()), None, ui_port, Box::new(move || s3.show()))?;
        private_dir(&home)?;
        write_private(&home.join("running.json"), json!({ "url": url }).to_string().as_bytes())?;
        std::thread::spawn(move || loop { updater.check(true); std::thread::sleep(Duration::from_secs(6 * 3600)) });
        Ok(Behind { setup, ui, url, home, again })
    }
    /// Saves and stops the AI first.
    pub fn close(&self) {
        let _ = std::fs::remove_file(self.home.join("running.json"));
        self.setup.close();
        self.ui.close();
        if self.again.load(Ordering::SeqCst) { start_again(&self.home) }
    }
}

/// The page of a HiveMind that runs already, and if that one could show itself.
fn running(home: &Path) -> Option<(String, bool)> {
    let v: Value = serde_json::from_slice(&std::fs::read(home.join("running.json")).ok()?).ok()?;
    regex!(OURS, r"^(http://127\.0\.0\.1:[0-9]+/)#([\w-]+)$");
    let c = OURS.captures(v["url"].as_str()?)?;
    let mut page = net::ask("GET", &c[1], &[], b"", 2).filter(net::Answer::ok)?;
    String::from_utf8_lossy(&page.bytes()?).contains("<title>HiveMind").then_some(())?;
    let shown = net::ask("GET", &format!("{}show", &c[1]), &[("x-hivemind-token", &c[2])], b"", 2).is_some_and(|a| a.ok());
    Some((c[0].to_string(), shown))
}

/// The start page. A second start shows the page that is already open.
/// handover: regular HiveMind waits for the word "up" before it ends.
fn start_page(ui_port: u16, browser: bool, handover: bool) -> R<()> {
    if let Some((url, shown)) = running(&keys::hivemind_home()) {
        if handover { say("up") } else { say("HiveMind is already running.") }
        if !shown && browser { open_page(&url) }
        return Ok(())
    }
    #[cfg(any(windows, target_os = "macos"))] if browser { return window::run(ui_port, handover) }
    let shell = Arc::new(Browser { stop: stop_signal(), url: OnceLock::new(), browser });
    let behind = Behind::open(ui_port, shell.clone())?;
    let _ = shell.url.set(behind.url.clone());
    say(if handover { "up" } else { "HiveMind Queen Bee is running." });
    say(&format!("\nYour page (keep this link private):\n  {}\n\nPress Ctrl+C to quit.", behind.url));
    shell.show();
    while !shell.stop.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(100)) }
    say("\nClosing…");
    behind.close();
    Ok(())
}

/// Without a window of our own, the page opens in the browser.
struct Browser { stop: Arc<AtomicBool>, url: OnceLock<String>, browser: bool }
impl Shell for Browser {
    fn show(&self) { if let Some(u) = self.url.get().filter(|_| self.browser) { open_page(u) } }
    fn quit(&self) { self.stop.store(true, Ordering::SeqCst) }
    fn pick(&self, cancel: &Cancel) -> R<Option<PathBuf>> {
        const FAILED: &str = "The folder window did not open. Type the folder's path instead.";
        let Some(p) = find_program("zenity", None) else { return fail(FAILED) };
        let mut c = p.command().args(["--file-selection", "--directory", "--title=Choose a project folder"]).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn()?;
        while c.try_wait()?.is_none() { if cancel.stopped() { let _ = c.kill(); } std::thread::sleep(Duration::from_millis(50)) }
        let o = c.wait_with_output()?;
        let path = String::from_utf8_lossy(&o.stdout).trim_end_matches(['\n', '\r']).to_string();
        if !path.is_empty() { Ok(Some(path.into())) } else if matches!(o.status.code(), Some(0 | 1)) { Ok(None) } else { fail(FAILED) }
    }
}

/// Programs installed a moment ago may be missing from the PATH a shortcut starts with.
fn widen_path() {
    #[cfg(windows)] {
        let var = |k: &str| PathBuf::from(std::env::var_os(k).unwrap_or_default());
        let mut all: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
        all.extend([var("ProgramFiles").join("Git").join("cmd"), var("LOCALAPPDATA").join("Programs").join("Git").join("cmd"), var("USERPROFILE").join(".local").join("bin"), var("APPDATA").join("npm")]);
        // Safe: nothing else runs yet.
        if let Ok(p) = std::env::join_paths(all) { unsafe { std::env::set_var("PATH", p) } }
    }
}

pub fn open_page(url: &str) {
    #[cfg(windows)] let mut c = { let root = std::env::var("SystemRoot").unwrap_or("C:\\Windows".into()); let mut c = std::process::Command::new(Path::new(&root).join("System32").join("rundll32.exe")); c.args(["url.dll,FileProtocolHandler", url]); c };
    #[cfg(target_os = "macos")] let mut c = { let mut c = std::process::Command::new("/usr/bin/open"); c.arg(url); c };
    #[cfg(not(any(windows, target_os = "macos")))] let mut c = { let mut c = std::process::Command::new("xdg-open"); c.arg(url); c };
    let nul = std::process::Stdio::null;
    // When this fails, the link is printed above.
    if let Ok(mut child) = c.stdin(nul()).stdout(nul()).stderr(nul()).spawn() { std::thread::spawn(move || child.wait()); }
}
