//! Console text, chat, notes, who is online and "go pull". There is no message that asks anyone to run a prompt.
use crate::net::{self, Heard, Out, Outbox};
use crate::records::or;
use crate::relay::{OFFLINE, OUT, Relay};
use crate::state::AiNote;
use crate::util::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::{IpAddr, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

pub const DEFAULT_PORT: u16 = 4747;
pub const MAX_CHAT: usize = 4000;
const LIVE_VERSION: u32 = 1;
const HISTORY: usize = 400;
const CHAT_KEPT: usize = 500;
const FAILS_ALLOWED: u32 = 5;
const MAX_USERS: usize = 50;
const NOTES_PER_MINUTE: usize = 20;
const QUIET: Duration = Duration::from_secs(50);
const HOST_GONE: &str = "The host is offline. Sync still works through the repo.";

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleEvent { pub id: String, pub run_id: String, pub time: String, pub user: String, pub user_id: String, pub ai: String, pub kind: String, pub text: String }
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage { pub id: String, pub time: String, pub user: String, pub user_id: String, pub text: String }
#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OnlineUser { pub conn_id: String, pub name: String, pub user_id: String, pub ai: String, pub ai_running: bool, pub sync: String, pub task: String, pub files: Vec<String> }
#[derive(Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Presence { pub ai: String, pub ai_running: bool, pub sync: String, pub task: String, pub files: Vec<String> }

pub enum LiveEvent { Change, Console(ConsoleEvent), History(Vec<ConsoleEvent>), Chat(ChatMessage), ChatHistory(Vec<ChatMessage>), Note(AiNote), Pull }

// ---- everything that arrives is checked and cleaned --------------------------

fn text<'a>(o: &'a Value, key: &str) -> &'a str { o[key].as_str().unwrap_or("") }
fn parse(s: &str) -> Option<Value> { serde_json::from_str(s).ok().filter(Value::is_object) }
fn good_id(s: &str) -> bool { is_hex(s, 8..=40) }

pub fn read_event(o: &Value) -> Option<ConsoleEvent> {
    let kind = ["prompt", "text", "tool", "status", "error", "note"].into_iter().find(|k| o["kind"] == *k)?;
    if !good_id(text(o, "id")) || !good_id(text(o, "runId")) { return None }
    Some(ConsoleEvent { id: text(o, "id").into(), run_id: text(o, "runId").into(), time: clean_time(text(o, "time")).unwrap_or_else(now), kind: kind.into(), text: plain_text(o["text"].as_str()?, 32_000),
        ai: one_line(text(o, "ai"), 40), user: or(one_line(text(o, "user"), 60), "unknown"), user_id: cut(text(o, "userId"), 64) })
}
pub fn clean_chat(o: &Value) -> Option<ChatMessage> {
    if !good_id(text(o, "id")) { return None }
    Some(ChatMessage { id: text(o, "id").into(), time: clean_time(text(o, "time"))?, text: plain_text(o["text"].as_str()?, MAX_CHAT), user: or(one_line(text(o, "user"), 60), "unknown"), user_id: cut(text(o, "userId"), 64) })
}
fn read_note(o: &Value) -> Option<AiNote> { clean_chat(o).map(|c| AiNote { id: c.id, time: c.time, user: c.user, text: one_line(&c.text, 1000), ai: or(one_line(text(o, "ai"), 40), "AI") }) }
fn read_status(o: &Value) -> Presence {
    Presence { ai: one_line(text(o, "ai"), 40), ai_running: o["aiRunning"] == true, sync: ["idle", "syncing", "offline", "approval", "conflict", "blocked", "error"].into_iter().find(|s| o["sync"] == *s).unwrap_or("idle").into(),
        task: one_line(text(o, "task"), 300), files: o["files"].as_array().map(|a| a.iter().filter_map(Value::as_str).take(50).map(|f| one_line(f, 200)).collect()).unwrap_or_default() }
}
fn read_user(o: &Value) -> OnlineUser {
    let s = read_status(o);
    OnlineUser { conn_id: cut(text(o, "connId"), 40), name: or(one_line(text(o, "name"), 60), "unknown"), user_id: cut(text(o, "userId"), 64), ai: s.ai, ai_running: s.ai_running, sync: s.sync, task: s.task, files: s.files }
}
fn all<T>(list: &Value, max: usize, read: impl Fn(&Value) -> Option<T>) -> Vec<T> { list.as_array().map(|a| a[a.len().saturating_sub(max)..].iter().filter_map(read).collect()).unwrap_or_default() }

/// Never starts with "-", or a terminal would take it for an option.
pub fn new_join_code() -> String { loop { let code = b64(&random::<20>()); if !code.starts_with('-') { return code } } }
pub fn proof(code: &str, side: &str, mine: &str, theirs: &str) -> String {
    use ring::hmac;
    hex(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, code.as_bytes()), format!("hivemind:{LIVE_VERSION}:{side}:{mine}:{theirs}").as_bytes()).as_ref())
}

// ---- the live server in the host's app ----------------------------------------

struct Seat { user: OnlineUser, out: net::Sender }
#[derive(Default)]
struct Room { seats: Vec<Seat>, fails: HashMap<IpAddr, (u32, Instant)>, history: Vec<ConsoleEvent>, chat: Vec<ChatMessage> }
struct HubCore { code: String, chat_file: Option<PathBuf>, room: Mutex<Room> }
/// Relays console text, presence and "go pull" notes between the people of one project.
pub struct Hub { pub port: u16, core: Arc<HubCore>, _listener: net::Listener }

impl Hub {
    /// chat_file keeps the chat on the host's PC between runs.
    pub fn open(code: &str, chat_file: Option<PathBuf>, port: u16, bind: &str) -> std::io::Result<Hub> {
        let mut room = Room::default();
        if let Some(lines) = chat_file.as_ref().and_then(|f| std::fs::read_to_string(f).ok()) {
            let lines: Vec<_> = lines.lines().filter(|l| !l.is_empty()).collect();
            room.chat = lines[lines.len().saturating_sub(CHAT_KEPT)..].iter().filter_map(|l| clean_chat(&parse(l)?)).collect();
            if lines.len() > CHAT_KEPT * 2 { let _ = write_private(chat_file.as_ref().unwrap(), room.chat.iter().map(|c| json!(c).to_string() + "\n").collect::<String>().as_bytes()); }
        }
        let core = Arc::new(HubCore { code: code.into(), chat_file, room: Mutex::new(room) });
        let served = core.clone();
        let listener = net::Listener::open(bind, port, move |s| { served.clone().greet(s); })?;
        Ok(Hub { port: listener.port, core, _listener: listener })
    }
}
impl Drop for Hub { fn drop(&mut self) { for s in &lock(&self.core.room).seats { let _ = s.out.send(Out::Drop); } } }

impl HubCore {
    fn blocked(&self, ip: &IpAddr) -> bool { lock(&self.room).fails.get(ip).is_some_and(|(n, until)| *n >= FAILS_ALLOWED && *until > Instant::now()) }

    fn greet(self: Arc<Self>, mut stream: TcpStream) -> Option<()> {
        let ip = stream.peer_addr().ok()?.ip();
        let r = net::read_request(&mut stream)?;
        // Web pages always send Origin; the HiveMind app never does.
        if r.path != "/live" || !r.header("origin").is_empty() || !r.header("upgrade").eq_ignore_ascii_case("websocket") { net::respond(&mut stream, 404, &[], b""); return None }
        let ws = net::accept(stream, r, 256 * 1024)?;
        let (out, queue) = mpsc::channel();
        let send = |o: Value| { let _ = out.send(Out::Text(o.to_string())); };
        let refuse = |why: &str, code| { send(json!({ "type": "refused", "reason": why })); let _ = out.send(Out::Close(code)); };
        let nonce = new_id::<24>();
        let blocked = self.blocked(&ip);
        if blocked { refuse("Too many wrong codes. Wait a minute.", 4008) }
        else if lock(&self.room).seats.len() >= MAX_USERS { refuse("The project is full.", 4009) }
        else { send(json!({ "type": "challenge", "version": LIVE_VERSION, "nonce": nonce })) }
        // Somebody who never says hello does not get to stay.
        let me: Arc<Mutex<Option<String>>> = Arc::default();
        let (late, waiting) = (out.clone(), me.clone());
        std::thread::spawn(move || { std::thread::sleep(Duration::from_secs(8)); if lock(&waiting).is_none() { let _ = late.send(Out::Close(4001)); } });
        let (mut tokens, mut refilled, mut notes) = (300.0, Instant::now(), Vec::<Instant>::new());
        net::run(ws, queue, Duration::from_secs(45), true, |heard| {
            let known = lock(&me).clone();
            match (heard, known) {
                (Heard::Closed(_), Some(id)) => { lock(&self.room).seats.retain(|s| s.user.conn_id != id); self.presence(); }
                (Heard::Closed(_), None) => {}
                (Heard::Text(t), None) => {
                    let m = parse(&t).unwrap_or_default();
                    let theirs = text(&m, "nonce");
                    let name = one_line(text(&m, "name"), 40);
                    let good = m["type"] == "hello" && is_hex(theirs, 48..=48) && same_text(text(&m, "proof"), &proof(&self.code, "client", theirs, &nonce));
                    // Checked again here, so many sockets opened at once can't get extra tries.
                    if !good || name.is_empty() || self.blocked(&ip) {
                        let mut room = lock(&self.room);
                        let now = Instant::now();
                        room.fails.retain(|_, f| f.1 > now);
                        let f = room.fails.entry(ip).or_insert((0, now));
                        *f = (f.0 + 1, now + Duration::from_secs(60));
                        refuse("Wrong join code.", 4003);
                        return true;
                    }
                    let mut room = lock(&self.room);
                    room.fails.remove(&ip);
                    let mut shown = name.clone();
                    for i in 2.. { if !room.seats.iter().any(|s| s.user.name.to_lowercase() == shown.to_lowercase()) { break } shown = format!("{name} ({i})"); }
                    let id = new_id::<6>();
                    send(json!({ "type": "welcome", "proof": proof(&self.code, "server", &nonce, theirs), "connId": id, "name": shown, "history": room.history, "chat": room.chat }));
                    room.seats.push(Seat { user: OnlineUser { conn_id: id.clone(), name: shown, user_id: cut(text(&m, "userId"), 64), sync: "idle".into(), ..Default::default() }, out: out.clone() });
                    drop(room);
                    *lock(&me) = Some(id);
                    self.presence();
                }
                (Heard::Text(t), Some(id)) => {
                    tokens = f64::min(300.0, tokens + refilled.elapsed().as_secs_f64() * 60.0);
                    refilled = Instant::now();
                    if tokens < 1.0 { return true }
                    tokens -= 1.0;
                    if let Some(m) = parse(&t) { self.handle(&id, &m, &mut notes); }
                }
            }
            true
        });
        Some(())
    }

    /// The whole list of things a member can do. Anything else is dropped.
    fn handle(&self, id: &str, m: &Value, notes: &mut Vec<Instant>) -> Option<()> {
        let from = lock(&self.room).seats.iter().find(|s| s.user.conn_id == id)?.user.clone();
        match text(m, "type") {
            "console" => {
                // The name comes from the connection, so nobody can speak as someone else.
                let event = ConsoleEvent { user: from.name, user_id: from.user_id, ..read_event(&m["event"])? };
                let mut room = lock(&self.room);
                room.history.push(event.clone());
                if room.history.len() > HISTORY { room.history.remove(0); }
                drop(room);
                self.broadcast(json!({ "type": "console", "event": event }), Some(id), None);
            }
            "status" => {
                let s = read_status(m);
                if let Some(u) = lock(&self.room).seats.iter_mut().map(|s| &mut s.user).find(|u| u.conn_id == id) {
                    (u.ai, u.ai_running, u.sync) = (s.ai, s.ai_running, s.sync);
                    (u.task, u.files) = if u.ai_running { (s.task, s.files) } else { Default::default() };
                }
                self.presence();
            }
            "chat" => {
                let said = plain_text(text(m, "text"), MAX_CHAT).trim().to_string();
                if said.is_empty() { return None }
                let message = ChatMessage { id: new_id::<8>(), time: now(), user: from.name, user_id: from.user_id, text: said };
                let mut room = lock(&self.room);
                room.chat.push(message.clone());
                if room.chat.len() > CHAT_KEPT { room.chat.remove(0); }
                if let Some(file) = &self.chat_file {
                    let mut o = std::fs::OpenOptions::new();
                    o.append(true).create(true);
                    #[cfg(unix)] std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
                    // Disk full: the chat still works live.
                    let _ = o.open(file).and_then(|mut f| std::io::Write::write_all(&mut f, (json!(message).to_string() + "\n").as_bytes()));
                }
                drop(room);
                self.broadcast(json!({ "type": "chat", "message": message }), None, None);
            }
            "note" => {
                // Waits in the other app until its AI looks, or its owner prompts. It starts nothing.
                let said = one_line(text(m, "text"), 1000);
                notes.retain(|t| t.elapsed() < Duration::from_secs(60));
                if said.is_empty() || notes.len() >= NOTES_PER_MINUTE { return None }
                notes.push(Instant::now());
                let note = AiNote { id: new_id::<8>(), time: now(), user: from.name, ai: from.ai, text: said };
                self.broadcast(json!({ "type": "note", "note": note }), Some(id), m["to"].as_str());
            }
            "pushed" => self.broadcast(json!({ "type": "pull" }), Some(id), None),
            _ => {}
        }
        Some(())
    }
    fn presence(&self) { let users: Vec<_> = lock(&self.room).seats.iter().map(|s| s.user.clone()).collect(); self.broadcast(json!({ "type": "presence", "users": users }), None, None); }
    fn broadcast(&self, o: Value, except: Option<&str>, only: Option<&str>) {
        let line = o.to_string();
        for s in lock(&self.room).seats.iter().filter(|s| except != Some(&s.user.conn_id) && only.is_none_or(|x| x == s.user.conn_id)) { let _ = s.out.send(Out::Text(line.clone())); }
    }
}

// ---- my app's connection --------------------------------------------------------

pub fn live_url(address: &str) -> R<String> {
    let bad = || err("That server address is not valid.");
    let t = address.trim();
    let mut url = url::Url::parse(&if t.to_lowercase().starts_with("ws://") || t.to_lowercase().starts_with("wss://") { t.to_string() } else { format!("ws://{t}") }).map_err(|_| bad())?;
    if !matches!(url.scheme(), "ws" | "wss") || url.host_str().is_none_or(str::is_empty) || !url.username().is_empty() || url.password().is_some() { return Err(bad()) }
    if url.port().is_none() && url.scheme() == "ws" && !t.trim_end_matches('/').ends_with(":80") { let _ = url.set_port(Some(DEFAULT_PORT)); }
    url.set_path("/live"); url.set_query(None); url.set_fragment(None);
    Ok(url.into())
}

enum Way { /** The hub in the host's app. */ Host { url: String, code: String, name: String, user_id: String }, /** The HiveMind server. Every text is locked with the group's key. */ Server(Arc<Relay>) }
#[derive(Clone, Default)]
pub struct Link { pub connected: bool, pub message: String, pub refused: bool, pub users: Vec<OnlineUser>, pub conn_id: String }
type Listen = dyn Fn(LiveEvent) + Send + Sync;
pub struct Live { way: Way, link: Mutex<Link>, out: Outbox, closed: AtomicBool, listen: Mutex<Option<Arc<Listen>>>, last_status: Mutex<Option<Presence>> }

impl Live {
    fn new(way: Way) -> Arc<Live> { Arc::new(Live { way, link: Mutex::new(Link { message: "Connecting…".into(), ..Default::default() }), out: Outbox::default(), closed: false.into(), listen: Mutex::default(), last_status: Mutex::default() }) }
    pub fn host(url: String, code: &str, name: &str, user_id: &str) -> Arc<Live> { Self::new(Way::Host { url, code: code.into(), name: name.into(), user_id: user_id.into() }) }
    pub fn server(relay: Arc<Relay>) -> Arc<Live> { Self::new(Way::Server(relay)) }

    pub fn link(&self) -> Link { lock(&self.link).clone() }
    fn set(&self, change: impl FnOnce(&mut Link)) { change(&mut lock(&self.link)) }
    fn tell(&self, e: LiveEvent) { let l = lock(&self.listen).clone(); if let Some(l) = l && !self.closed.load(Ordering::SeqCst) { l(e) } }

    pub fn start(self: &Arc<Self>, listen: Arc<Listen>) {
        *lock(&self.listen) = Some(listen);
        let me = self.clone();
        std::thread::spawn(move || {
            let mut wait = 1000;
            while !me.closed.load(Ordering::SeqCst) {
                let was = match &me.way { Way::Host { url, code, name, user_id } => me.join_host(url, code, name, user_id), Way::Server(relay) => me.join_server(relay) };
                if was.0 { wait = 1000 }
                me.tell(LiveEvent::Change);
                if was.1 && matches!(me.way, Way::Server(_)) { me.tell(LiveEvent::Pull) } // the sync says it too
                let rest = match (&me.way, was.1) { (Way::Host { .. }, true) => 65_000, (_, true) => 300_000, _ => wait };
                wait = (wait * 2).min(30_000);
                for _ in 0..rest / 100 { if me.closed.load(Ordering::SeqCst) { return } std::thread::sleep(Duration::from_millis(100)); }
            }
        });
    }
    pub fn close(&self) { self.closed.store(true, Ordering::SeqCst); *lock(&self.listen) = None; self.out.send(Out::Drop); }

    /// Returns if it was connected, and if it was turned away.
    fn join_host(&self, url: &str, code: &str, name: &str, user_id: &str) -> (bool, bool) {
        let Ok(ws) = net::connect(url, &[], 16 * 1024 * 1024) else { self.set(|l| if !l.refused { l.message = HOST_GONE.into() }); return (false, self.link().refused) };
        let queue = self.out.open();
        let (nonce, mut theirs, mut was) = (new_id::<24>(), String::new(), false);
        net::run(ws, queue, QUIET, false, |heard| {
            let Heard::Text(t) = heard else { return false };
            if self.closed.load(Ordering::SeqCst) { return false }
            let Some(m) = parse(&t) else { return true };
            match (text(&m, "type"), was) {
                ("refused", _) => self.set(|l| { l.message = one_line(m["reason"].as_str().unwrap_or("Refused."), 200); l.refused = true }),
                ("challenge", false) if theirs.is_empty() => {
                    theirs = text(&m, "nonce").into();
                    self.out.send(Out::Text(json!({ "type": "hello", "nonce": nonce, "proof": proof(code, "client", &nonce, &theirs), "name": name, "userId": user_id }).to_string()));
                }
                ("welcome", false) if !theirs.is_empty() => {
                    if !same_text(text(&m, "proof"), &proof(code, "server", &theirs, &nonce)) { self.set(|l| { l.message = "That is not your host's server.".into(); l.refused = true }); return false }
                    was = true;
                    *lock(&self.last_status) = None;
                    self.set(|l| { l.connected = true; l.refused = false; l.message.clear(); l.conn_id = text(&m, "connId").into() });
                    self.tell(LiveEvent::History(all(&m["history"], HISTORY, read_event)));
                    self.tell(LiveEvent::ChatHistory(all(&m["chat"], CHAT_KEPT, clean_chat)));
                    self.tell(LiveEvent::Change);
                    self.tell(LiveEvent::Pull);
                }
                ("console", true) => if let Some(e) = read_event(&m["event"]) { self.tell(LiveEvent::Console(e)) },
                ("presence", true) => { self.set(|l| l.users = all(&m["users"], 100, |u| Some(read_user(u)))); self.tell(LiveEvent::Change) }
                ("chat", true) => if let Some(c) = clean_chat(&m["message"]) { self.tell(LiveEvent::Chat(c)) },
                ("note", true) => if let Some(n) = read_note(&m["note"]) { self.tell(LiveEvent::Note(n)) },
                ("pull", true) => self.tell(LiveEvent::Pull),
                _ => {}
            }
            true
        });
        self.out.shut();
        self.set(|l| { l.connected = false; l.users.clear(); if was { l.message = HOST_GONE.into() } else if !l.refused && l.message.starts_with("Conn") { l.message = HOST_GONE.into() } });
        (was, self.link().refused)
    }

    fn join_server(&self, relay: &Relay) -> (bool, bool) {
        let end = |was, out: bool| { self.out.shut(); self.set(|l| { l.connected = false; l.users.clear(); l.refused = out; l.message = if out { OUT } else { OFFLINE }.into() }); (was, out) };
        let server = match relay.server() { Ok(s) => s, Err(e) => { self.set(|l| l.message = e.to_string()); return (false, false) } };
        let url = format!("{}/v1/groups/{}/live", server.replacen("http", "ws", 1), relay.group);
        let ws = match net::connect(&url, &[("authorization", &relay.auth)], 64 * 1024 * 1024) { Ok(ws) => ws, Err(net::Refused::Status(401)) => return end(false, true), Err(_) => return end(false, false) };
        let queue = self.out.open();
        let (mut was, mut out, mut peers) = (false, false, vec![]);
        net::run(ws, queue, QUIET, false, |heard| {
            match heard {
                Heard::Closed(code) => out = code == 4003,
                Heard::Text(_) if self.closed.load(Ordering::SeqCst) => return false,
                // A message that can't be opened is skipped.
                Heard::Text(t) => if let Some(m) = parse(&t) { let _ = self.from_server(relay, &m, &mut peers, &mut was); },
            }
            true
        });
        end(was, out)
    }

    fn from_server(&self, relay: &Relay, m: &Value, peers: &mut Vec<Value>, was: &mut bool) -> R<()> {
        let open = |kind: &str, m: &Value| -> R<Value> {
            let sealed = un64(text(m, "data"))?;
            if !relay.knows(&sealed)? { relay.refresh()? }
            let mut o = parse(&String::from_utf8_lossy(&relay.unseal(&format!("live:{kind}:{}", text(m, "member")), &sealed)?)).ok_or_else(|| err("not an object"))?;
            // Who said it comes from the server's login check, never from the text.
            o["user"] = relay.name_of(text(m, "member")).into();
            o["userId"] = m["member"].clone();
            Ok(o)
        };
        let presence = |peers: &[Value]| {
            let users = peers.iter().map(|p| {
                let mut o = p["status"].as_str().and_then(|s| open("status", &json!({ "member": p["member"], "data": s })).ok()).unwrap_or(json!({}));
                o["connId"] = p["conn"].clone(); o["name"] = relay.name_of(text(p, "member")).into(); o["userId"] = p["member"].clone();
                read_user(&o)
            }).collect();
            self.set(|l| l.users = users);
            self.tell(LiveEvent::Change);
        };
        match text(m, "type") {
            "welcome" => {
                relay.refresh()?;
                let history = all(&m["console"], 500, |o| read_event(&open("console", o).ok()?));
                let chat = all(&m["chat"], 500, |o| clean_chat(&open("chat", o).ok()?));
                *was = true;
                *lock(&self.last_status) = None;
                self.set(|l| { l.connected = true; l.refused = false; l.message.clear(); l.conn_id = text(m, "conn").into() });
                self.tell(LiveEvent::History(history));
                self.tell(LiveEvent::ChatHistory(chat));
                self.tell(LiveEvent::Change);
                self.tell(LiveEvent::Pull);
            }
            "members" => { relay.refresh()?; presence(peers) }
            "peers" => {
                *peers = m["peers"].as_array().map(|a| a.iter().take(200).cloned().collect()).unwrap_or_default();
                if peers.iter().any(|p| !relay.has(text(p, "member"))) { relay.refresh()? }
                presence(peers);
            }
            "pull" => self.tell(LiveEvent::Pull),
            "console" => if let Some(e) = read_event(&open("console", m)?) { self.tell(LiveEvent::Console(e)) },
            "chat" => if let Some(c) = clean_chat(&open("chat", m)?) { self.tell(LiveEvent::Chat(c)) },
            "note" => if let Some(n) = read_note(&open("note", m)?) { self.tell(LiveEvent::Note(n)) },
            _ => {}
        }
        Ok(())
    }

    fn send(&self, kind: &str, plain: Value, locked: Value, to: Option<&str>) {
        if !lock(&self.link).connected { return }
        let mut o = match &self.way {
            Way::Host { .. } => plain,
            Way::Server(relay) => match relay.seal(&format!("live:{kind}:{}", relay.member), locked.to_string().as_bytes()) { Ok(b) => json!({ "data": b64(&b) }), Err(_) => return },
        };
        o["type"] = kind.into();
        if let Some(to) = to { o["to"] = to.into() }
        self.out.send(Out::Text(o.to_string()));
    }
    pub fn console(&self, e: &ConsoleEvent) { self.send("console", json!({ "event": e }), json!(e), None) }
    pub fn status(&self, s: Presence) {
        if !lock(&self.link).connected || lock(&self.last_status).replace(s.clone()).as_ref() == Some(&s) { return }
        self.send("status", json!(s), json!(s), None)
    }
    pub fn chat(&self, said: &str) { let t = plain_text(said, MAX_CHAT).trim().to_string(); if !t.is_empty() { self.send("chat", json!({ "text": t }), json!({ "id": new_id::<8>(), "time": now(), "text": t }), None) } }
    pub fn note(&self, said: &str, to: Option<&str>) {
        let link = self.link();
        let ai = link.users.iter().find(|u| u.conn_id == link.conn_id).map_or(String::new(), |u| u.ai.clone());
        self.send("note", json!({ "text": said }), json!({ "id": new_id::<8>(), "time": now(), "text": one_line(said, 1000), "ai": ai }), to)
    }
    /// The HiveMind server tells the others itself.
    pub fn pushed(&self) { if let Way::Host { .. } = self.way { self.send("pushed", json!({}), Value::Null, None) } }
}

/// Tries the host once, to see if the code is right.
pub fn probe(url: &str, code: &str, name: &str) -> &'static str {
    let live = Live::host(url.into(), code, name, &new_id::<8>());
    let (tell, told) = mpsc::channel();
    let tell = Mutex::new(tell);
    let me = Arc::downgrade(&live);
    live.start(Arc::new(move |e| if let (LiveEvent::Change, Some(l)) = (e, me.upgrade()) { let l = l.link(); let _ = lock(&tell).send(if l.connected { "ok" } else if l.refused { "refused" } else { "offline" }); }));
    let r = told.recv_timeout(Duration::from_secs(8)).unwrap_or("offline");
    live.close();
    r
}
