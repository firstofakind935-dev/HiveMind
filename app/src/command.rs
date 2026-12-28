//! Commands an AI asks for. The app runs one only after the user of this PC said yes to it.
use crate::ai::{kill_tree, no_api_keys};
use crate::keys::hide_keys;
use crate::records::or;
use crate::util::*;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_OUTPUT: usize = 20_000;
/// An AI's tool call waits this long for its user, and then this long for the command.
pub const ASK: Duration = Duration::from_secs(600);
const RUN: Duration = Duration::from_secs(300);

/// What the user reads must be all that runs, so nothing may hide in it.
pub fn read(value: &str) -> R<String> {
    let command = value.trim();
    if command.is_empty() { return fail("Give the command.") }
    if command.chars().count() > 2000 { return fail("That command is too long. Put it in a script file.") }
    if command.contains(['\r', '\n', '\t']) || show_hidden(command) != command { return fail("Use one line without hidden characters.") }
    Ok(command.into())
}

fn shell(command: &str) -> Command {
    #[cfg(windows)] {
        let mut c = Command::new(std::env::var("ComSpec").unwrap_or("cmd.exe".into()));
        std::os::windows::process::CommandExt::raw_arg(&mut c, format!("/d /s /c \"{command}\""));
        quiet(&mut c);
        c
    }
    #[cfg(unix)] {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", command]);
        std::os::unix::process::CommandExt::process_group(&mut c, 0);
        c
    }
}

/// Runs a command the user said yes to: cmd on Windows, sh elsewhere. No API keys in its environment.
pub fn run(command: &str, folder: &Path, cancel: &Cancel) -> String {
    let mut c = shell(command);
    no_api_keys(&mut c);
    let mut child = match c.current_dir(folder).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() { Ok(c) => c, Err(e) => return format!("It did not start: {e}") };
    let out: Arc<Mutex<(Vec<u8>, bool)>> = Arc::default();
    let pipes: [Box<dyn Read + Send>; 2] = [Box::new(child.stdout.take().unwrap()), Box::new(child.stderr.take().unwrap())];
    let readers = pipes.map(|mut from| {
        let out = out.clone();
        std::thread::spawn(move || {
            let mut part = [0; 8192];
            while let Ok(n) = from.read(&mut part) {
                if n == 0 { break }
                let mut o = lock(&out);
                o.0.extend_from_slice(&part[..n]);
                let extra = o.0.len().saturating_sub(MAX_OUTPUT);
                if extra > 0 { o.0.drain(..extra); o.1 = true }
            }
        })
    });
    let (pid, start) = (child.id(), Instant::now());
    let child = Mutex::new(child);
    let ended = || lock(&child).try_wait().ok().flatten();
    let how = loop {
        if let Some(s) = ended() { break s.code().map_or("Exit code unknown".into(), |c| format!("Exit code {c}")) }
        let why = if cancel.stopped() { "Stopped by the user.".to_string() } else if start.elapsed() > RUN { format!("Stopped after {} minutes.", RUN.as_secs() / 60) } else { std::thread::sleep(Duration::from_millis(30)); continue };
        kill_tree(pid, || ended().is_some());
        let _ = lock(&child).wait();
        break why
    };
    // Something it left running can hold the output open, so don't wait for that.
    // shortcut: on Windows a program left running stays, use a job object when that bothers people.
    for _ in 0..30 { if readers.iter().all(|r| r.is_finished()) { break } std::thread::sleep(Duration::from_millis(10)) }
    #[cfg(unix)] kill_tree(pid, || true);
    let (bytes, cut) = lock(&out).clone();
    format!("{how}\n{}{}", if cut { "(only the end is shown)\n" } else { "" }, or(hide_keys(&plain_text(&String::from_utf8_lossy(&bytes), MAX_OUTPUT)).trim().to_string(), "(no output)"))
}
