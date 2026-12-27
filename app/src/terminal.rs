//! A real terminal in the project folder, for the person at this PC. Only the local page can reach it.
//! Its text stays in memory here: teammates, the AIs, the console and the project never see it.
//! shortcut: one terminal per project, add tabs when people ask for a second one.
use crate::util::*;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, mpsc};

const KEEP: usize = 256 * 1024;

struct Live { master: Box<dyn MasterPty + Send>, keys: mpsc::Sender<String>, killer: Box<dyn ChildKiller + Send + Sync> }
/// turn: which start this is, so a late word from an old one doesn't count. end: how much text there ever was.
#[derive(Default)]
struct Inner { live: Option<Live>, turn: u64, text: String, end: usize, told: bool }

/// tell: there is new text to read. It stays quiet until somebody read the last one, so a flood can't pile up.
pub struct Terminal { folder: PathBuf, tell: Box<dyn Fn() + Send + Sync>, inner: Mutex<Inner> }

fn size(cols: &Value, rows: &Value) -> PtySize {
    let n = |v: &Value, most: f64| v.as_f64().unwrap_or(0.0).clamp(2.0, most) as u16;
    PtySize { cols: n(cols, 1000.0), rows: n(rows, 500.0), ..Default::default() }
}

impl Terminal {
    pub fn new(folder: PathBuf, tell: Box<dyn Fn() + Send + Sync>) -> Arc<Terminal> { Arc::new(Terminal { folder, tell, inner: Mutex::default() }) }

    /// Starts it, or comes back to the one that runs. `old` is what a page that comes back shows first.
    pub fn open(self: &Arc<Self>, cols: &Value, rows: &Value) -> R<Value> {
        let mut i = lock(&self.inner);
        if let Some(l) = &i.live { let _ = l.master.resize(size(cols, rows)); return Ok(json!({ "old": i.text, "end": i.end })) }
        let bad = |e: &dyn std::fmt::Display| err(e.to_string());
        let pty = native_pty_system().openpty(size(cols, rows)).map_err(|e| bad(&e))?;
        let var = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let mac = cfg!(target_os = "macos");
        let mut c = if cfg!(windows) {
            let mut c = CommandBuilder::new(PathBuf::from(var("SystemRoot").unwrap_or("C:\\Windows".into())).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe"));
            c.arg("-NoLogo");
            c
        } else { CommandBuilder::new(var("SHELL").unwrap_or(if mac { "/bin/zsh" } else { "/bin/sh" }.into())) };
        // A Mac app starts without the settings a normal terminal has: -l reads them.
        if mac { c.arg("-l"); if var("LANG").is_none() { c.env("LANG", "en_US.UTF-8") } }
        c.env("TERM", "xterm-256color");
        c.cwd(&self.folder);
        let mut child = pty.slave.spawn_command(c).map_err(|e| bad(&e))?;
        drop(pty.slave);
        let (mut out, mut into) = (pty.master.try_clone_reader().map_err(|e| bad(&e))?, pty.master.take_writer().map_err(|e| bad(&e))?);
        let (keys, typed) = mpsc::channel::<String>();
        i.turn += 1;
        let turn = i.turn;
        i.text.clear();
        i.live = Some(Live { master: pty.master, keys, killer: child.clone_killer() });
        let end = i.end;
        drop(i);
        // A busy program may not take keys for a while, so they wait here and not in the page's line.
        std::thread::spawn(move || for t in typed { if into.write_all(t.as_bytes()).and_then(|()| into.flush()).is_err() { break } });
        let me = self.clone();
        std::thread::spawn(move || {
            let (mut buf, mut rest) = ([0; 16 * 1024], vec![]);
            while let Ok(n @ 1..) = out.read(&mut buf) { rest.extend_from_slice(&buf[..n]); let text = whole_text(&mut rest); me.add(turn, &text) }
        });
        let me = self.clone();
        std::thread::spawn(move || {
            let _ = child.wait();
            let old = { let mut i = lock(&me.inner); if i.turn == turn { i.live.take() } else { None } };
            // On Windows this lets the last text out.
            drop(old);
            me.nudge();
        });
        Ok(json!({ "old": "", "end": end }))
    }

    fn add(&self, turn: u64, text: &str) {
        {
            let mut i = lock(&self.inner);
            if i.turn != turn { return }
            i.text.push_str(text);
            i.end += text.len();
            if i.text.len() > KEEP * 5 / 4 {
                // Cut at a line, so no color code is cut in half.
                let from = i.text.ceil_char_boundary(i.text.len() - KEEP);
                let from = i.text[from..].find('\n').map_or(from, |n| from + n + 1);
                i.text.drain(..from);
            }
        }
        self.nudge();
    }
    fn nudge(&self) { if !std::mem::replace(&mut lock(&self.inner).told, true) { (self.tell)() } }

    pub fn read(&self, from: &Value) -> Value {
        let mut i = lock(&self.inner);
        i.told = false;
        let missing = i.end.saturating_sub(from.as_u64().unwrap_or(0) as usize);
        let at = i.text.ceil_char_boundary(i.text.len().saturating_sub(missing));
        json!({ "text": i.text[at..], "end": i.end, "on": i.live.is_some() })
    }
    pub fn keys(&self, text: &str) { if let Some(l) = &lock(&self.inner).live { let _ = l.keys.send(text.into()); } }
    pub fn size(&self, cols: &Value, rows: &Value) { if let Some(l) = &lock(&self.inner).live { let _ = l.master.resize(size(cols, rows)); } }
    pub fn close(&self) {
        let live = { let mut i = lock(&self.inner); i.turn += 1; i.live.take() };
        if let Some(mut l) = live { let _ = l.killer.kill(); }
    }
}

/// Takes all whole letters out. Half of one at the end waits for the rest.
fn whole_text(bytes: &mut Vec<u8>) -> String {
    let half = (1..=3.min(bytes.len())).find(|n| (0xc0..0xf8).contains(&bytes[bytes.len() - n])).filter(|n| {
        let first = bytes[bytes.len() - n];
        *n < if first >= 0xf0 { 4 } else if first >= 0xe0 { 3 } else { 2 }
    }).unwrap_or(0);
    let rest = bytes.split_off(bytes.len() - half);
    String::from_utf8_lossy(&std::mem::replace(bytes, rest)).into_owned()
}

#[test]
fn letters_cut_in_half_come_out_whole() {
    let (all, mut rest, mut out) = ("aé€😀z".as_bytes(), vec![], String::new());
    for b in all { rest.push(*b); out += &whole_text(&mut rest) }
    assert_eq!((out.as_str(), rest.len()), ("aé€😀z", 0));
    assert_eq!(whole_text(&mut vec![0xff, b'a']), "\u{fffd}a");
}
