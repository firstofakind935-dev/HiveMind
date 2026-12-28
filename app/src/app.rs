use crate::ai::{Adapter, Adapters, Check, Model, Outcome, Run, not_ready};
use crate::command;
use crate::git::Opt;
use crate::keys::{KeyStore, hide_keys, hivemind_home};
use crate::live::*;
use crate::policy::{MAX_FILE_BYTES, blocked_reason, fold_path};
use crate::prompt::build_prompt;
use crate::records::{ChangeRecord, or};
use crate::state::*;
use crate::sync::*;
use crate::team::*;
use crate::terminal::Terminal;
use crate::tools::FileTools;
use crate::util::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::MAIN_SEPARATOR;
use std::sync::{Arc, Mutex, Weak, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const MAX_CONSOLE: usize = 1000;
const MAX_PROMPT: usize = 200_000;
const MAX_INBOX: usize = 20;
const MAX_SHOWN: usize = 5000;
const NO_GROUP: &str = "This project has no group.";
const ADD_KEY: &str = "Add your API key in Settings.";

/// How this project reaches the others.
#[derive(Default)]
pub struct Way { pub mode: &'static str, pub live: Option<Arc<Live>>, pub address: Option<String>, pub join_code: Option<String>, pub repo: Option<String> }
#[derive(Clone)]
pub enum AppEvent { State, Console(ConsoleEvent), ConsoleReset, Chat(ChatMessage), ChatReset, Terminal }
type Listen = dyn Fn(AppEvent) + Send + Sync;

#[derive(Clone)]
struct Offer { ai: &'static str, text: String, fix: bool, message: String }

/// A command my AI wants to run. It waits for my yes.
struct Asking { id: String, command: String, answer: mpsc::Sender<bool> }

#[derive(Default)]
struct Inner {
    console: Vec<ConsoleEvent>, chat: Vec<ChatMessage>,
    task: String, touched: Vec<String>, notes_sent: usize, asking: Option<Asking>,
    offer: Option<Offer>,
    checks: BTreeMap<&'static str, Check>, models: BTreeMap<&'static str, Vec<Model>>,
    reading: Option<Cancel>, running: Option<Cancel>, run_thread: Option<JoinHandle<()>>,
    /// True while a run was approved to go on with the key after the account ran out.
    pay_with_key: bool,
    sync_queued: bool, state_queued: bool, closed: bool,
    conflict: Option<Vec<ConflictFile>>, fixed_by: Option<Helper>,
    changes: Vec<ChangeRecord>, whats_new: Vec<ChangeRecord>,
    project: String, lock: Option<FolderLock>,
    shown: HashMap<String, String>,
}

/// One person's app. `prompt` is the only thing that starts an AI, and only the local page calls it.
/// Nothing that arrives from the live server or the repo leads there.
pub struct HiveApp { me: Weak<HiveApp>, terminal: Arc<Terminal>, pub engine: SyncEngine, adapters: Adapters, way: Way, keys: KeyStore, inner: Mutex<Inner>, pub on: Mutex<Option<Arc<Listen>>> }

fn background(job: impl FnOnce() + Send + 'static) { std::thread::spawn(job); }

impl HiveApp {
    pub fn new(engine: SyncEngine, adapters: Adapters, way: Way) -> Arc<HiveApp> {
        let keys = KeyStore::new(engine.folder(), hivemind_home());
        let checks = adapters.iter().map(|a| (a.id(), not_ready("Checking…"))).collect();
        Arc::new_cyclic(|me| HiveApp { terminal: Terminal::new(engine.folder().into(), { let me: Weak<HiveApp> = me.clone(); Box::new(move || if let Some(a) = me.upgrade() { a.tell(AppEvent::Terminal) }) }), me: me.clone(), engine, adapters, way, keys, inner: Mutex::new(Inner { checks, ..Default::default() }), on: Mutex::default() })
    }
    fn arc(&self) -> Arc<HiveApp> { self.me.upgrade().expect("in use, so it is there") }
    fn store(&self) -> &StateStore { &self.engine.store }
    fn i(&self) -> std::sync::MutexGuard<'_, Inner> { lock(&self.inner) }
    fn closed(&self) -> bool { self.i().closed }
    pub fn is_running(&self) -> bool { self.i().running.is_some() }
    fn user_id(&self) -> String { self.store().get(|d| d.user_id.clone()) }
    fn live(&self) -> Option<&Arc<Live>> { self.way.live.as_ref() }
    fn connected(&self) -> Option<&Arc<Live>> { self.live().filter(|l| l.link().connected) }

    fn adapter(&self) -> Arc<dyn Adapter> { let ai = self.store().get(|d| d.ai.clone()); self.adapters.iter().find(|a| Some(a.id()) == ai.as_deref()).unwrap_or(&self.adapters[0]).clone() }
    fn known(&self, id: &str) -> Option<Arc<dyn Adapter>> { self.adapters.iter().find(|a| a.id() == id).cloned() }
    fn access(&self, id: &str) -> String { self.store().get(|d| d.access.get(id).cloned()).unwrap_or("account".into()) }
    /// What teammates see: the AI, and the model if I picked one.
    fn ai_name(&self) -> String {
        let a = self.adapter();
        let Some(model) = self.store().get(|d| d.models.get(a.id()).and_then(|m| m.model.clone())) else { return a.label().into() };
        let label = self.i().models.get(a.id()).and_then(|l| l.iter().find(|m| m.id == model).map(|m| m.label.clone())).unwrap_or(model);
        one_line(&format!("{}, {label}", a.label()), 40)
    }

    /// Returns once the folder is ours. The first sync goes on in the background; the result hangs up when it is done.
    pub fn start(&self) -> R<mpsc::Receiver<()>> {
        let folder_lock = self.store().lock()?;
        let project = self.engine.project_name()?;
        { let mut i = self.i(); i.lock = Some(folder_lock); i.project = project; }
        self.first_seen()?;
        let me = self.me.clone();
        *lock(&self.engine.on) = Some(Arc::new(move |e| if let Some(a) = me.upgrade() { match e { SyncEvent::Change => { a.tell_status(); a.changed() } SyncEvent::Pushed => if let Some(l) = a.live() { l.pushed() } } }));
        if let Some(relay) = &self.engine.relay { let me = self.me.clone(); *lock(&relay.on_people) = Box::new(move || if let Some(a) = me.upgrade() { a.changed() }); }
        if let Some(live) = self.live() { let me = self.me.clone(); live.start(Arc::new(move |e| if let Some(a) = me.upgrade() { a.heard(e) })); }
        let a = self.arc();
        background(move || a.check_ais());
        let a = self.arc();
        a.i().sync_queued = true;
        let (busy, done) = mpsc::channel();
        background(move || {
            a.sync_and_refresh();
            drop(busy);
            let ms = |name: &str, normal: u64| Duration::from_millis(std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(normal));
            // Tests lower these.
            let (poll, quiet, pull) = (ms("HIVEMIND_TEST_POLL", 3000), ms("HIVEMIND_TEST_QUIET", 15_000), ms("HIVEMIND_TEST_PULL", 60_000));
            let (mut polled, mut pulled, mut mark, mut since) = (Instant::now(), Instant::now(), String::new(), Instant::now());
            while !a.closed() {
                std::thread::sleep(Duration::from_millis(50));
                if polled.elapsed() >= poll {
                    // The next sync reports Git trouble.
                    if !a.is_running() && a.engine.info().status != Status::Syncing && let Ok(now) = a.engine.edit_mark() {
                        if now != mark { mark = now; since = Instant::now() }
                        else if !mark.is_empty() && since.elapsed() >= quiet { since = Instant::now(); a.request_sync() }
                    }
                    polled = Instant::now();
                }
                if pulled.elapsed() >= pull { pulled = Instant::now(); if a.engine.info().status != Status::Conflict { a.request_sync() } }
            }
        });
        Ok(done)
    }

    fn heard(&self, e: LiveEvent) {
        match e {
            LiveEvent::Change => self.changed(),
            LiveEvent::Console(e) => self.remember(e),
            LiveEvent::History(mut events) => {
                { let mut i = self.i(); let ids: HashSet<_> = events.iter().map(|e| e.id.clone()).collect(); events.extend(i.console.drain(..).filter(|e| !ids.contains(&e.id))); i.console = events; }
                self.tell(AppEvent::ConsoleReset);
                self.tell_status();
            }
            LiveEvent::ChatHistory(messages) => { self.i().chat = messages; self.tell(AppEvent::ChatReset) }
            LiveEvent::Chat(m) => { { let mut i = self.i(); i.chat.push(m.clone()); if i.chat.len() > MAX_CONSOLE { i.chat.remove(0); } } self.tell(AppEvent::Chat(m)) }
            LiveEvent::Pull => self.request_sync(),
            // A note only waits here. My AI sees it if it is already working, or when I next prompt it.
            LiveEvent::Note(n) => {
                if !self.store().get(|d| d.notes) { return }
                match self.store().update(|d| { d.inbox.push(n); let extra = d.inbox.len().saturating_sub(MAX_INBOX); d.inbox.drain(..extra); }) { Ok(()) => self.changed(), Err(e) => self.trouble(&e) }
            }
        }
    }

    pub fn close(&self) {
        let (run, cancels) = { let mut i = self.i(); if i.closed { return } i.closed = true; (i.run_thread.take(), [i.running.clone(), i.reading.clone()]) };
        self.terminal.close();
        for c in cancels.into_iter().flatten() { c.stop() }
        if let Some(r) = run { let _ = r.join(); }
        drop(self.engine.turn());
        if let Some(l) = self.live() { l.close() }
        self.i().lock = None;
    }

    // ---- sync -----------------------------------------------------------------

    /// Syncs now, or right after my AI finishes.
    pub fn request_sync(&self) {
        { let mut i = self.i(); if i.closed || i.running.is_some() || i.sync_queued { return } i.sync_queued = true; } // every run ends with a sync
        let a = self.arc();
        background(move || a.sync_and_refresh());
    }

    fn sync_and_refresh(&self) {
        // The AI may have started while this waited in line.
        drop(self.engine.turn());
        { let mut i = self.i(); i.sync_queued = false; if i.running.is_some() { return } }
        self.engine.sync();
        if let Err(e) = self.refresh() { self.trouble(&e) }
    }

    /// An error nobody waits for. The sync may have said it better already.
    fn trouble(&self, e: &Error) { if self.engine.info().status != Status::Error { self.engine.fail(e) } }

    fn first_seen(&self) -> R<()> {
        if self.store().get(|d| d.last_seen.is_none()) && let Some(h) = self.engine.git.sha("HEAD")? { self.store().update(|d| d.last_seen = Some(h))? }
        Ok(())
    }

    fn refresh(&self) -> R<()> {
        self.first_seen()?;
        let conflict = self.engine.conflict()?;
        let changes = self.engine.records();
        let mut new = self.engine.records_since(self.store().get(|d| d.last_seen.clone()).as_deref())?;
        let me = self.user_id();
        new.retain(|r| r.user_id != me);
        { let mut i = self.i(); i.conflict = conflict; i.changes = changes; i.whats_new = new; }
        self.changed();
        Ok(())
    }

    // ---- console --------------------------------------------------------------

    fn say(&self, run: &str, kind: &str, text: &str) { self.say_to(run, kind, text, true) }
    /// Without `share` it stays on this PC: a command's output can hold private things.
    fn say_to(&self, run: &str, kind: &str, text: &str, share: bool) {
        let folder = text_of(self.engine.folder());
        let clean: Vec<char> = hide_keys(&plain_text(text, 200_000)).replace(&format!("{folder}{MAIN_SEPARATOR}"), "").replace(&folder, ".").chars().collect();
        let (user, user_id) = self.store().get(|d| (d.name.clone(), d.user_id.clone()));
        let ai = self.ai_name();
        for part in if clean.is_empty() { vec![&[][..]] } else { clean.chunks(30_000).collect() } {
            let e = ConsoleEvent { id: new_id::<8>(), run_id: run.into(), time: now(), user: user.clone(), user_id: user_id.clone(), ai: ai.clone(), kind: kind.into(), text: part.iter().collect() };
            self.remember(e.clone());
            if share && let Some(l) = self.live() { l.console(&e) }
        }
    }
    fn remember(&self, e: ConsoleEvent) {
        { let mut i = self.i(); i.console.push(e.clone()); let extra = i.console.len().saturating_sub(MAX_CONSOLE); i.console.drain(..extra); }
        self.tell(AppEvent::Console(e));
    }
    fn tell_status(&self) {
        let Some(l) = self.live() else { return };
        let ai = self.ai_name();
        let s = { let i = self.i(); Presence { ai, ai_running: i.running.is_some(), sync: self.engine.info().status.word(), task: i.task.clone(), files: i.touched.clone() } };
        l.status(s);
    }

    // ---- my AI ----------------------------------------------------------------

    fn check_ais(&self) {
        std::thread::scope(|s| for a in &self.adapters { s.spawn(|| self.check_ai(a)); });
        let first = { let i = self.i(); self.adapters.iter().map(|a| a.id()).find(|id| i.checks[id].ready) };
        if let Some(id) = first && self.store().get(|d| d.ai.is_none()) { let _ = self.store().update(|d| d.ai = Some(id.into())); }
        self.tell_status();
        self.changed();
        // Codex tells its limits for free, so show them right away. Claude's wait for a run or a click.
        if self.adapter().usage_is_free() { let _ = self.read_usage(); }
    }

    fn check_ai(&self, a: &Arc<dyn Adapter>) -> Check {
        let on_key = self.access(a.id()) == "key";
        let check = if on_key && self.keys.get(a.id()).is_none() { not_ready(ADD_KEY) } else {
            let with_key = on_key || self.i().pay_with_key;
            a.check(self.engine.folder(), with_key).unwrap_or_else(|e| not_ready(&e.to_string()))
        };
        if check.ready && self.i().models.get(a.id()).is_none_or(Vec::is_empty) {
            // Without a list the AI still runs on its default model.
            let (me, a) = (self.arc(), a.clone());
            background(move || if let Ok(list) = a.models(me.engine.folder()) { me.i().models.insert(a.id(), list); if !me.closed() { me.tell_status(); me.changed() } });
        }
        self.i().checks.insert(a.id(), check.clone());
        self.changed();
        check
    }

    fn save_limits(&self, id: &str, limits: Vec<AiLimit>) -> R<()> {
        self.store().update(|d| { d.usage.insert(id.into(), AiUsage { limits: limits.into_iter().take(8).collect(), checked_at: now() }); })?;
        self.changed();
        Ok(())
    }

    fn read_usage(&self) -> R<()> {
        let a = self.adapter();
        let on_key = self.access(a.id()) == "key";
        let cancel = Cancel::after(30);
        {
            let mut i = self.i();
            if i.reading.is_some() { return fail("Already checking.") }
            if on_key || !i.checks[a.id()].ready { return fail("Limits need a logged-in account.") }
            i.reading = Some(cancel.clone());
        }
        let limits = a.usage(self.engine.folder(), &cancel);
        self.i().reading = None;
        let limits = limits?;
        if limits.is_empty() { return fail(format!("{} did not report any limits.", a.label())) }
        if self.closed() { Ok(()) } else { self.save_limits(a.id(), limits) }
    }

    /// Works out what this run used, from the chat's totals before and after it.
    fn count_spend(&self, id: &str, before: Option<&str>, o: &Outcome, on_key: bool) -> R<f64> {
        let Some(session) = o.session.clone().filter(|_| o.total_usd.is_some() || o.total_tokens.is_some()) else { return Ok(0.0) };
        let (usd, tokens) = (o.total_usd.unwrap_or(0.0), o.total_tokens.unwrap_or(0.0));
        let mut used = 0.0;
        self.store().update(|d| {
            let last = d.counted.insert(id.into(), Counted { session, usd, tokens });
            let known = match before { None => Some((0.0, 0.0)), Some(b) => last.filter(|l| l.session == b).map(|l| (l.usd, l.tokens)) };
            if let Some(k) = known.filter(|_| on_key) {
                let share = |now: f64, was: f64| if now >= was { now - was } else { now };
                used = share(usd, k.0);
                let s = d.spent.entry(id.into()).or_default();
                s.usd += used; s.tokens += share(tokens, k.1);
            }
        })?;
        Ok(used)
    }

    fn start_prompt(&self, text: String, fix: bool, on_key: bool) -> R<()> {
        if text.trim().is_empty() { return fail("Type a prompt first.") }
        if text.chars().count() > MAX_PROMPT { return fail("That prompt is too long.") }
        let approval = self.engine.approval().is_some();
        {
            let mut i = self.i();
            if i.closed { return fail("This project is closed.") }
            if i.running.is_some() { return fail("Your AI is still working. Stop it or wait.") }
            if approval { return fail("Look at the changed instruction files first.") }
            if i.conflict.is_some() && !fix { return fail("Settle the conflict first, or ask your AI to fix it.") }
            if i.conflict.is_none() && fix { return fail("There is no conflict now.") }
            i.offer = None;
            i.pay_with_key = on_key;
            i.task = hide_keys(&one_line(&text, 300));
            i.touched.clear();
            i.notes_sent = 0;
            let cancel = Cancel::default();
            i.running = Some(cancel.clone());
            let a = self.arc();
            i.run_thread = Some(std::thread::spawn(move || a.run_ai(text, fix, cancel, on_key)));
        }
        self.tell_status();
        self.changed();
        Ok(())
    }

    // ---- team notes -----------------------------------------------------------

    fn teammates(&self) -> Vec<OnlineUser> { self.live().map(|l| { let l = l.link(); l.users.into_iter().filter(|u| u.conn_id != l.conn_id).collect() }).unwrap_or_default() }

    fn take_notes(&self) -> Vec<AiNote> {
        let (inbox, notes) = self.store().get(|d| (d.inbox.clone(), d.notes));
        if inbox.is_empty() || self.store().update(|d| d.inbox.clear()).is_err() { return vec![] }
        self.changed();
        if notes { inbox } else { vec![] }
    }

    /// The only things my running AI can ask of the app.
    fn door(&self, run: &str, cancel: &Cancel, action: &str, args: &Value) -> Option<R<String>> {
        Some(match action {
            "see_team" => Ok(show_team(&self.teammates())),
            "take_notes" => {
                let notes = self.take_notes();
                if !notes.is_empty() {
                    let mut from: Vec<String> = vec![];
                    for n in &notes { let w = format!("{}'s AI", n.user); if !from.contains(&w) { from.push(w) } }
                    self.say(run, "status", &format!("Read {} from {}.", if notes.len() == 1 { "a note".into() } else { format!("{} notes", notes.len()) }, from.join(", ")));
                }
                Ok(show_notes(&notes))
            }
            "send_note" => self.send_note(run, args),
            "run_command" => self.ask_command(run, cancel, args),
            _ => return None,
        })
    }
    /// Runs a command only after the user of this PC clicks Allow.
    fn ask_command(&self, run: &str, cancel: &Cancel, args: &Value) -> R<String> {
        if !self.store().get(|d| d.commands) || cancel.stopped() { return fail("The user does not allow commands.") }
        let command = command::read(args["command"].as_str().unwrap_or(""))?;
        let (answer, heard) = mpsc::channel();
        let id = new_id::<8>();
        { let mut i = self.i(); if i.asking.is_some() { return fail("Another command is still waiting for the user.") } i.asking = Some(Asking { id: id.clone(), command: command.clone(), answer }); }
        self.changed();
        let until = Instant::now() + command::ASK;
        let allow = loop {
            match heard.recv_timeout(Duration::from_millis(50)) {
                Ok(yes) => break yes && !cancel.stopped(),
                Err(mpsc::RecvTimeoutError::Timeout) if !cancel.stopped() && Instant::now() < until => {}
                Err(_) => break false,
            }
        };
        { let mut i = self.i(); if i.asking.as_ref().is_some_and(|a| a.id == id) { i.asking = None } }
        self.changed();
        if !allow { self.say_to(run, "status", &format!("Not run: {command}"), false); return fail("The user did not allow this command.") }
        let result = command::run(&command, self.engine.folder(), cancel);
        self.say_to(run, "status", &format!("Ran: {command}\n{result}"), false);
        Ok(result)
    }
    fn send_note(&self, run: &str, args: &Value) -> R<String> {
        let note = hide_keys(&one_line(args["text"].as_str().unwrap_or(""), MAX_NOTE));
        if note.is_empty() { return fail("The note is empty.") }
        let Some(live) = self.connected() else { return fail("The live server is offline, so no note was sent.") };
        let wanted = args["to"].as_str().map(|t| t.trim().to_lowercase()).filter(|t| !t.is_empty());
        let targets: Vec<_> = self.teammates().into_iter().filter(|u| wanted.as_ref().is_none_or(|w| u.name.to_lowercase() == *w)).collect();
        if targets.is_empty() { return fail(if wanted.is_some() { "Nobody online has that name." } else { "No teammates are online." }) }
        { let mut i = self.i(); if i.notes_sent >= NOTES_PER_RUN { return fail(format!("Only {NOTES_PER_RUN} notes per run.")) } i.notes_sent += 1; }
        if wanted.is_some() { for t in &targets { live.note(&note, Some(&t.conn_id)) } } else { live.note(&note, None) }
        let names = targets.iter().map(|t| t.name.as_str()).collect::<Vec<_>>().join(", ");
        self.say(run, "note", &format!("To {names}: {note}"));
        Ok(format!("Sent to {names}. AIs that are working see it soon; idle ones see it at their next prompt."))
    }

    // ---- one run --------------------------------------------------------------

    fn run_ai(&self, text: String, fix: bool, cancel: Cancel, on_key: bool) {
        let run = new_id::<8>();
        let a = self.adapter();
        self.say(&run, "prompt", &text);
        let go_on = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.one_run(&run, &a, &text, fix, &cancel, on_key)))
            .unwrap_or_else(|_| fail("HiveMind had an error of its own.")).unwrap_or_else(|e| { self.say(&run, "error", &e.to_string()); false });
        { let mut i = self.i(); i.running = None; i.pay_with_key = false; i.task.clear(); i.touched.clear(); i.asking = None; }
        self.tell_status();
        self.changed();
        if a.usage_is_free() && !on_key && !self.closed() { let me = self.arc(); background(move || { let _ = me.read_usage(); }) }
        if !self.closed() || !fix { self.sync_and_refresh() }
        if go_on && !self.closed() { let _ = self.continue_on_key(); }
    }

    /// Returns true when it should go on with the API key.
    fn one_run(&self, run: &str, a: &Arc<dyn Adapter>, text: &str, fix: bool, cancel: &Cancel, on_key: bool) -> R<bool> {
        let say = |kind: &str, t: &str| self.say(run, kind, t);
        let stop = |t: &str| -> R<bool> { say("error", t); Ok(false) };
        let check = self.check_ai(a);
        if !check.ready { return stop(&check.message) }
        if !fix {
            let mut status = self.engine.sync();
            if status == Status::Idle && self.engine.waiting() { say("status", "Saving all your files first. This can take a while.") }
            while status == Status::Idle && self.engine.waiting() && !cancel.stopped() { status = self.engine.sync() }
            self.refresh()?;
            if status == Status::Conflict { return stop("Not started: teammates changed the same lines as you. Settle the conflict first.") }
            if status == Status::Approval { return stop("Not started: a teammate changed the instruction files. Look at them first.") }
            if status != Status::Idle { say("status", &format!("Working from this PC's copy. {}", self.engine.info().message)) }
        }
        if cancel.stopped() { say("status", "Stopped before it started."); return Ok(false) }
        // Git has no copy of a file that waits, so what the AI does to it could never be undone.
        if self.engine.waiting() || (fix && self.engine.edited_in_conflict()?) { return stop(&format!("Not started: some of your files are not saved yet. {}", if fix { "Settle this conflict yourself, then sync." } else { "Sync first." })) }

        let (last_run, mut before, me, pick, budget_usd, notes_on, web, commands) = self.store().get(|d| (d.last_ai_run.clone(), d.sessions.get(a.id()).cloned(), d.user_id.clone(), d.models.get(a.id()).cloned().unwrap_or_default(), d.budget_usd, d.notes, d.web, d.commands && !fix));
        let mut since = self.engine.records_since(last_run.as_deref())?;
        since.retain(|r| !(r.user_id == me && r.kind == "ai"));
        if last_run.is_none() { since.truncate(10) }
        let head = self.engine.git.sha("HEAD")?;
        let access = self.access(a.id());
        let api_key = if access == "key" || on_key { let Some(k) = self.keys.get(a.id()) else { return stop(ADD_KEY) }; say("status", "This run is paid by an API key."); Some(k) } else { None };
        let mut bridge = None;
        let (mut users, mut notes) = (vec![], vec![]);
        if notes_on && self.connected().is_some() {
            users = self.teammates(); notes = self.take_notes();
        }
        if commands || notes_on && self.connected().is_some() {
            let (app, id, cancel) = (self.me.clone(), run.to_string(), cancel.clone());
            bridge = Some(TeamBridge::open(self.store().dir.join("team.json"), move |action, args| app.upgrade()?.door(&id, &cancel, action, args))?);
        }
        let request = if on_key { format!("Your last run was cut short by a usage limit. Check what is already done, then finish this:\n{text}") } else { text.into() };
        let conflict = self.i().conflict.clone().filter(|_| fix);
        let prompt = build_prompt(&request, &since, conflict.as_deref(), &users, &notes, !fix && crate::scaffold::is_template(self.engine.folder()), web, commands);
        let heard = |kind: &str, t: &str| {
            say(kind, t);
            regex!(WRITES, r"^(?:Write|Edit|write|delete|write_file|edit_file|delete_file) (.+)$");
            if kind == "tool" && let Some(c) = WRITES.captures(t) {
                let new = { let mut i = self.i(); let new = !i.touched.iter().any(|f| *f == c[1]) && i.touched.len() < 50; if new { i.touched.push(c[1].into()) } new };
                if new { self.tell_status() }
            }
        };
        let go = |session: Option<String>| a.run(Run { folder: self.engine.folder(), prompt: &prompt, session: session.clone(), model: pick.model.clone(), effort: pick.effort.clone(), api_key: api_key.clone(), budget_usd, door: bridge.as_ref().map(|b| b.file.as_path()), web, commands, cancel, say: &heard })
            .unwrap_or_else(|e| Outcome { session, error: Some(e.to_string()), ..Default::default() });
        let mut o = go(before.clone());
        if o.lost_session && !cancel.stopped() {
            say("status", "The earlier chat is gone, so this starts a new one.");
            before = None;
            o = go(None);
        }
        let used = self.count_spend(a.id(), before.as_deref(), &o, api_key.is_some())?;
        if used > 0.0 { say("status", &format!("Cost on the API key: about ${used:.2}.")) }
        if !o.limits.is_empty() { self.save_limits(a.id(), o.limits.clone())? }
        self.store().update(|d| {
            if o.ok { d.last_ai_run = head }
            match &o.session { Some(s) => d.sessions.insert(a.id().into(), s.clone()), None => d.sessions.remove(a.id()) };
        })?;
        let status = if cancel.stopped() { "stopped" } else if o.ok { "done" } else { "failed" };
        let error = o.error.unwrap_or_default();
        if status == "stopped" { say("status", "Stopped. Files it already changed are kept.") } else if status == "failed" { say("error", &or(error.clone(), "It failed.")) }
        let mut go_on = false;
        if o.limit_hit && status == "failed" && access == "overflow" && self.keys.get(a.id()).is_some() {
            self.i().offer = Some(Offer { ai: a.id(), text: text.into(), fix, message: one_line(&error, 200) });
            go_on = self.store().get(|d| d.auto_overflow);
        }
        let mut summary = hide_keys(&plain_text(&o.summary, 2000)).trim().to_string();
        if summary.is_empty() { summary = if status == "done" { "Finished without a summary".into() } else { one_line(&hide_keys(&or(error, "Stopped early")), 500) } }
        if fix {
            self.i().fixed_by = Some(Helper { ai: self.ai_name(), prompt: hide_keys(text), summary: one_line(&summary, 800) });
            say("status", "Look at each file, then finish the conflict.");
        } else { self.engine.commit_run(self.ai_name(), hide_keys(text), summary, status)? }
        Ok(go_on)
    }

    fn continue_on_key(&self) -> R<()> {
        let Some(offer) = self.i().offer.clone() else { return fail("There is nothing to continue.") };
        if offer.ai != self.adapter().id() { return fail("You switched to another AI. Send your prompt again.") }
        self.start_prompt(offer.text, offer.fix, true)
    }

    // ---- calls from the local page --------------------------------------------

    fn idle(&self) -> R<()> { if self.is_running() { fail("Wait until your AI is done, or stop it.") } else { Ok(()) } }

    /// Everything the local page may ask. None when there is no such call.
    pub fn call(&self, name: &str, args: &Value) -> Option<R<Value>> {
        let known = ["openTerminal", "readTerminal", "typeTerminal", "sizeTerminal", "prompt", "listFiles", "saveFile", "addFile", "stop", "setAi", "setModel", "checkUsage", "setAccess", "setKey", "setSettings", "overflow", "answerCommand", "chat", "getInvite", "removeMember", "newChat", "recheckAi", "sync", "ackSeen", "diff", "undo", "approve", "resolve", "finishConflict", "getInstructions", "saveInstructions"];
        known.contains(&name).then(|| self.answer(name, args))
    }
    fn answer(&self, name: &str, args: &Value) -> R<Value> {
        let text = |key: &str| args[key].as_str().unwrap_or("");
        let id = text("id");
        let relay = || self.engine.relay.as_ref().ok_or_else(|| err(NO_GROUP));
        match name {
            "openTerminal" => { if self.closed() { return fail("This project is closed.") } return self.terminal.open(&args["cols"], &args["rows"]) }
            "readTerminal" => return Ok(self.terminal.read(&args["from"])),
            "typeTerminal" => self.terminal.keys(text("text")),
            "sizeTerminal" => self.terminal.size(&args["cols"], &args["rows"]),
            "prompt" => self.start_prompt(text("text").into(), args["fixConflict"] == true, false)?,
            "listFiles" => {
                // Skipped files stay out: a page in the viewer can read all of these, and teammates have them anyway.
                let out = self.engine.git.with(&["ls-files", "-z", "--cached", "--others", "--exclude-standard"], Opt::default())?.stdout;
                let paths: BTreeSet<String> = String::from_utf8_lossy(&out).split('\0').filter(|p| !p.is_empty() && !p.starts_with(".hivemind/") && blocked_reason(p).is_none()).map(String::from).collect();
                let more = paths.len() > MAX_SHOWN;
                let (mut files, mut shown) = (vec![], HashMap::new());
                for path in paths.into_iter().take(MAX_SHOWN) {
                    let Some(st) = std::fs::symlink_metadata(self.engine.folder().join(&path)).ok().filter(|st| st.is_file()) else { continue };
                    let time = st.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).unwrap_or_default().as_nanos();
                    files.push(json!({ "path": path, "stamp": format!("{time}-{}", st.len()) }));
                    shown.insert(fold_path(&path), path);
                }
                self.i().shown = shown;
                return Ok(json!({ "files": files, "more": more }))
            }
            "saveFile" => {
                self.idle()?;
                let Some(new) = args["text"].as_str() else { return fail("Give the text.") };
                let turn = self.engine.turn();
                if self.engine.in_merge() { return fail("Settle the conflict first.") }
                let hash = FileTools::new(self.engine.folder())?.replace(text("path"), new, text("hash"))?;
                drop(turn);
                self.request_sync();
                return Ok(json!({ "hash": hash }))
            }
            "addFile" => {
                self.idle()?;
                let path = self.add_file(text("name"), args["data"].as_str())?;
                self.request_sync();
                return Ok(json!({ "path": path }))
            }
            "stop" => { if let Some(c) = &self.i().running { c.stop() } self.changed() }
            "setAi" => {
                self.idle()?;
                if self.known(id).is_none() { return fail("Unknown AI.") }
                { let mut i = self.i(); i.offer = None; if let Some(c) = &i.reading { c.stop() } }
                self.store().update(|d| d.ai = Some(id.into()))?;
                self.tell_status();
                self.changed();
            }
            "setModel" => { self.idle()?; self.set_model(id, args)? }
            "checkUsage" => self.read_usage()?,
            "setAccess" => {
                self.idle()?;
                let access = text("access");
                let Some(a) = self.known(id).filter(|_| ["account", "key", "overflow"].contains(&access)) else { return fail("Unknown choice.") };
                if access != "account" && self.keys.get(id).is_none() { return fail("Save your API key first.") }
                self.i().offer = None;
                self.store().update(|d| { d.access.insert(id.into(), access.into()); })?;
                self.check_ai(&a);
            }
            "setKey" => {
                self.idle()?;
                let Some(a) = self.known(id).filter(|_| args["key"].is_null() || args["key"].is_string()) else { return fail("Unknown AI.") };
                self.keys.set(id, args["key"].as_str())?;
                if args["key"].is_null() { self.i().offer = None; self.store().update(|d| { d.access.insert(id.into(), "account".into()); })? }
                self.check_ai(&a);
            }
            "setSettings" => {
                let budget = args.get("budgetUsd");
                if budget.is_some_and(|b| !b.is_null() && !b.as_f64().is_some_and(|n| (0.01..=10_000.0).contains(&n))) { return fail("Pick a limit between $0.01 and $10,000.") }
                self.store().update(|d| {
                    if let Some(v) = args.get("autoOverflow") { d.auto_overflow = v == true }
                    if let Some(v) = budget { d.budget_usd = v.as_f64() }
                    if let Some(v) = args.get("notes") { d.notes = v == true; if !d.notes { d.inbox.clear() } }
                    if let Some(v) = args.get("web") { d.web = v == true }
                    if let Some(v) = args.get("commands") { d.commands = v == true }
                })?;
                if args.get("commands").is_some_and(|v| v != true) { self.i().asking = None }
                self.changed();
            }
            "answerCommand" => {
                let Some(a) = self.i().asking.take_if(|a| a.id == id) else { return fail("That command is not waiting any more.") };
                let _ = a.answer.send(args["allow"] == true);
                self.changed();
            }
            "overflow" => {
                if args["accept"] == true { self.continue_on_key()?; if args["always"] == true { self.store().update(|d| d.auto_overflow = true)? } } else { self.i().offer = None }
                self.changed();
            }
            "chat" => {
                let clean = hide_keys(text("text").trim());
                if clean.is_empty() { return fail("Type a message first.") }
                if clean.chars().count() > MAX_CHAT { return fail("That message is too long.") }
                let Some(l) = self.connected() else { return fail(if self.engine.relay.is_some() { "Chat needs the server. Try again when it is back." } else { "Chat needs the host online." }) };
                l.chat(&clean);
            }
            "getInvite" => return Ok(json!({ "invite": relay()?.invite()? })),
            "removeMember" => relay()?.remove(id)?,
            "newChat" => { self.idle()?; let ai = self.adapter().id(); self.store().update(|d| { d.sessions.remove(ai); })?; self.changed() }
            "recheckAi" => self.check_ais(),
            "sync" => self.request_sync(),
            "ackSeen" => { let head = self.engine.git.sha("HEAD")?; self.store().update(|d| d.last_seen = head)?; self.refresh()? }
            "diff" => { let (diff, undoable) = self.engine.diff(id)?; return Ok(json!({ "diff": diff, "undoable": undoable })) }
            "undo" => { self.idle()?; let r = self.engine.undo(id); self.refresh()?; r?; }
            "approve" => { self.idle()?; self.engine.answer_approval(id, args["accept"] == true)?; self.refresh()? }
            "resolve" => {
                self.idle()?;
                if !["mine", "theirs", "current", "text"].contains(&text("choice")) { return fail("Unknown choice.") }
                self.engine.resolve(text("path"), text("choice"), args["text"].as_str())?;
                self.refresh()?;
            }
            "finishConflict" => {
                self.idle()?;
                let helper = self.i().fixed_by.clone();
                self.engine.finish_conflict(helper)?;
                self.i().fixed_by = None;
                self.refresh()?;
            }
            "getInstructions" => { let (text, hash) = self.instructions()?; return Ok(json!({ "text": text, "hash": hash })) }
            "saveInstructions" => {
                self.idle()?;
                let Some(new) = args["text"].as_str().filter(|t| t.len() <= 1_000_000) else { return fail("That text is too long.") };
                let turn = self.engine.turn();
                if self.engine.in_merge() { return fail("Settle the conflict first.") }
                if self.instructions()?.1 != text("hash") { return fail("INSTRUCTIONS.md changed since you opened it. Copy your text, reload the file, and try again.") }
                std::fs::write(self.engine.folder().join("INSTRUCTIONS.md"), new)?;
                let hash = self.instructions()?.1;
                drop(turn);
                self.request_sync();
                return Ok(json!({ "hash": hash }))
            }
            _ => return fail("Unknown action."),
        }
        Ok(Value::Null)
    }

    fn add_file(&self, name: &str, data: Option<&str>) -> R<String> {
        use base64::Engine;
        let Some(data) = data.filter(|_| !name.is_empty()) else { return fail("Choose a file first.") };
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| err("Choose a file first."))?;
        if bytes.len() as u64 > MAX_FILE_BYTES { return fail(format!("{name} is bigger than 50 MB.")) }
        let _turn = self.engine.turn();
        if self.engine.in_merge() { return fail("Settle the conflict first.") }
        // This Git command stops when paths are set to be literal.
        let ignored = self.engine.git.with(&["check-ignore", "-q", "--", &format!("files/{name}")], Opt { soft: true, env: &[("GIT_LITERAL_PATHSPECS", "0")], ..Default::default() })?.ok();
        if ignored { return fail(format!("{name} was not added. This project's .gitignore skips it, so nobody else would get it.")) }
        FileTools::new(self.engine.folder())?.add_new(name, &bytes).map_err(|e| err(format!("{name} was not added. {e}")))
    }

    fn set_model(&self, id: &str, args: &Value) -> R<()> {
        let now = self.store().get(|d| d.models.get(id).cloned()).unwrap_or_default();
        let choose = |key: &str, now: Option<String>| args.get(key).map_or(now, |v| v.as_str().map(String::from));
        let (model, effort) = (choose("model", now.model), choose("effort", now.effort));
        let known = self.i().models.get(id).cloned().unwrap_or_default();
        let picked = known.iter().find(|m| Some(&m.id) == model.as_ref());
        if self.known(id).is_none() || (args["model"].is_string() && picked.is_none()) { return fail("That model is not in the list.") }
        // With the default model we don't know which one runs, so offer only what every model takes.
        let fits = |e: &String| match picked { Some(m) => m.efforts.contains(e), None => !known.is_empty() && known.iter().all(|m| m.efforts.contains(e)) };
        self.store().update(|d| { d.models.insert(id.into(), Pick { model, effort: effort.filter(fits) }); })?;
        self.tell_status();
        self.changed();
        Ok(())
    }

    /// A file from the last list. Models made on Windows often spell names in another case.
    pub fn view(&self, path: &str) -> Option<Vec<u8>> {
        let real = self.i().shown.get(&fold_path(path)).cloned()?;
        FileTools::new(self.engine.folder()).ok()?.bytes(&real).ok()
    }

    fn instructions(&self) -> R<(String, String)> {
        let file = self.engine.folder().join("INSTRUCTIONS.md");
        let text = match std::fs::symlink_metadata(&file) { Err(_) => String::new(), Ok(m) if !m.is_file() => return fail("INSTRUCTIONS.md is not a normal file."), Ok(_) => String::from_utf8_lossy(&std::fs::read(&file)?).into_owned() };
        let hash = sha256(&text);
        Ok((text, hash))
    }

    pub fn delete_group(&self) -> R<()> { self.idle()?; self.engine.leave_group() }

    // ---- state for the page ---------------------------------------------------

    fn tell(&self, e: AppEvent) { let on = lock(&self.on).clone(); if let Some(on) = on { on(e) } }
    /// Many changes at once become one message.
    fn changed(&self) {
        { let mut i = self.i(); if i.state_queued || i.closed { return } i.state_queued = true; }
        let me = self.me.clone();
        background(move || { std::thread::sleep(Duration::from_millis(30)); if let Some(a) = me.upgrade() { a.i().state_queued = false; if !a.closed() { a.tell(AppEvent::State) } } });
    }

    pub fn console(&self) -> Value { json!(self.i().console) }
    pub fn chat(&self) -> Value { json!(self.i().chat) }

    pub fn state(&self) -> Value {
        let d = self.store().get(LocalState::clone);
        let link = self.live().map(|l| l.link()).unwrap_or_default();
        let a = self.adapter();
        let short = |list: &[ChangeRecord], max: usize| -> Vec<ChangeRecord> { list.iter().take(max).map(|r| { let mut r = r.clone(); if let Some(p) = r.prompt.as_mut().filter(|p| p.chars().count() > 2000) { *p = cut(p, 2000) + "…" } r }).collect() };
        let group = self.engine.relay.as_ref().map(|r| json!({ "owner": r.is_owner, "members": r.members() }));
        let (info, approval) = (self.engine.info(), self.engine.approval());
        let saved: Vec<bool> = self.adapters.iter().map(|a| self.keys.get(a.id()).is_some()).collect();
        let i = self.i();
        let ais: Vec<_> = self.adapters.iter().zip(saved).map(|(a, key_saved)| {
            let (id, pick, check) = (a.id(), d.models.get(a.id()).cloned().unwrap_or_default(), &i.checks[a.id()]);
            json!({ "id": id, "label": a.label(), "ready": check.ready, "message": check.message, "hasSession": d.sessions.contains_key(id), "access": d.access.get(id).map_or("account", String::as_str), "keySaved": key_saved,
                "models": i.models.get(id).cloned().unwrap_or_default(), "model": pick.model, "effort": pick.effort, "usage": d.usage.get(id), "usageIsFree": a.usage_is_free(), "spent": d.spent.get(id) })
        }).collect();
        json!({
            "me": { "name": d.name, "userId": d.user_id }, "project": i.project, "folder": self.engine.folder(),
            "ais": ais, "currentAi": a.id(), "aiRunning": i.running.is_some(), "aiStopping": i.running.as_ref().is_some_and(Cancel::stopped),
            "sync": info, "approval": approval, "conflict": i.conflict,
            "live": { "mode": if self.way.mode.is_empty() { "none" } else { self.way.mode }, "connected": link.connected, "address": self.way.address, "message": link.message, "joinCode": self.way.join_code, "repo": self.way.repo },
            "group": group, "users": link.users,
            "overflow": i.offer.as_ref().map(|o| json!({ "ai": a.label(), "message": o.message })),
            "settings": { "autoOverflow": d.auto_overflow, "budgetUsd": d.budget_usd, "notes": d.notes, "web": d.web, "commands": d.commands },
            "asking": i.asking.as_ref().map(|a| json!({ "id": a.id, "command": a.command })),
            "waitingNotes": d.inbox.len(), "changes": short(&i.changes, 300), "whatsNew": short(&i.whats_new, 100),
        })
    }
}
