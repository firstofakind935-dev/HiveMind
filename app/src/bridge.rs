//! Lets the tests of regular HiveMind drive this engine: JSON lines over stdin and stdout, one object per program.
//! test/queen has the other side. Only in builds with the "bridge" feature.
use crate::ai::*;
use crate::app::{HiveApp, Way};
use crate::live::*;
use crate::relay::*;
use crate::session::*;
use crate::setup::*;
use crate::state::*;
use crate::sync::*;
use crate::tools::Tools;
use crate::ui::UiServer;
use crate::util::*;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};

static OUT: Mutex<()> = Mutex::new(());
static NEXT: AtomicU64 = AtomicU64::new(1);
static ASKED: Mutex<Option<HashMap<u64, mpsc::Sender<Value>>>> = Mutex::new(None);
fn put(v: Value) { let _one = lock(&OUT); let mut o = std::io::stdout(); let _ = writeln!(o, "{v}"); let _ = o.flush(); }
/// Asks the test something. Answers arrive one by one.
fn ask_test(what: Value) -> (u64, mpsc::Receiver<Value>) {
    let (n, (tell, told)) = (NEXT.fetch_add(1, Ordering::SeqCst), mpsc::channel());
    lock(&ASKED).get_or_insert_default().insert(n, tell);
    put(json!({ "ask": n, "what": what }));
    (n, told)
}

/// The test's own AI.
struct TheirAi;
impl Adapter for TheirAi {
    fn id(&self) -> &'static str { "fake" }
    fn label(&self) -> &'static str { "Fake AI" }
    fn check(&self, _: &Path, _: bool) -> R<Check> { Ok(ready()) }
    fn models(&self, _: &Path) -> R<Vec<Model>> { Ok([("fast", "Fast", vec!["low", "high"]), ("smart", "Smart", vec!["low", "high", "max"])].map(|(id, label, e)| Model { id: id.into(), label: label.into(), efforts: e.into_iter().map(String::from).collect() }).into()) }
    fn usage(&self, _: &Path, _: &Cancel) -> R<Vec<AiLimit>> { Ok(vec![AiLimit { label: "5 hours".into(), used_percent: 10.0, resets_at: None }]) }
    fn run(&self, r: Run) -> R<Outcome> {
        let (n, told) = ask_test(json!({ "run": { "folder": r.folder, "prompt": r.prompt, "session": r.session, "model": r.model, "effort": r.effort, "apiKey": r.api_key, "budgetUsd": r.budget_usd, "teamFile": r.door, "web": r.web, "commands": r.commands } }));
        let mut stopping = false;
        loop {
            if r.cancel.stopped() && !stopping { stopping = true; put(json!({ "cancel": n })) }
            let Ok(m) = told.recv_timeout(std::time::Duration::from_millis(20)) else { continue };
            if let Some(kind) = m["kind"].as_str() { (r.say)(kind, m["text"].as_str().unwrap_or("")); continue }
            let o = &m["outcome"];
            let text = |k: &str| o[k].as_str().map(String::from);
            return Ok(Outcome { ok: o["ok"] == true, summary: text("summary").unwrap_or_default(), session: text("session"), error: text("error"), lost_session: o["lostSession"] == true, limit_hit: o["limitHit"] == true,
                total_usd: o["totalUsd"].as_f64(), total_tokens: o["totalTokens"].as_f64(), limits: serde_json::from_value(o["limits"].clone()).unwrap_or_default() })
        }
    }
}

#[derive(Default)]
struct Held { engine: Option<Arc<SyncEngine>>, relay: Option<Arc<Relay>>, live: Option<Arc<Live>>, app: Option<Arc<HiveApp>>, session: Option<Session>, setup: Option<Arc<Setup>>, hub: Option<Hub>, ui: Option<Arc<UiServer>>, lock: Option<FolderLock>, turn: Option<mpsc::Sender<()>> }
static HELD: Mutex<Option<Held>> = Mutex::new(None);
fn held<T>(f: impl FnOnce(&mut Held) -> T) -> T { f(lock(&HELD).get_or_insert_default()) }

fn app() -> R<Arc<HiveApp>> { held(|h| h.setup.as_ref().and_then(|s| s.app()).or(h.app.clone())).ok_or_else(|| err("no app")) }
fn engine<T>(f: impl FnOnce(&SyncEngine) -> T) -> R<T> {
    if let Ok(a) = app() { return Ok(f(&a.engine)) }
    let e = held(|h| h.engine.clone()).ok_or_else(|| err("no engine"))?;
    Ok(f(&e))
}
fn relay() -> R<Arc<Relay>> { if let Some(r) = held(|h| h.relay.clone()) { return Ok(r) } engine(|e| e.relay.clone())?.ok_or_else(|| err("no relay")) }

pub fn run() -> R<()> {
    for line in std::io::stdin().lock().lines() {
        let m: Value = serde_json::from_str(&line?)?;
        if let Some(n) = m["answer"].as_u64() { if let Some(t) = lock(&ASKED).get_or_insert_default().get(&n) { let _ = t.send(m); } continue }
        // In order, as in ui.rs.
        let now = m["args"]["name"] == "setModel";
        let job = move || {
            let result = std::panic::catch_unwind(|| act(m["do"].as_str().unwrap_or(""), &m["args"])).unwrap_or_else(|_| fail("panic"));
            put(match result { Ok(v) => json!({ "id": m["id"], "result": v }), Err(e) => json!({ "id": m["id"], "error": e.to_string() }) });
        };
        if now { job() } else { std::thread::spawn(job); }
    }
    std::process::exit(0)
}

fn act(what: &str, a: &Value) -> R<Value> {
    let text = |k: &str| a[k].as_str().unwrap_or("").to_string();
    let some = |k: &str| a[k].as_str().map(String::from);
    let path = |k: &str| PathBuf::from(text(k));
    let role = || match a["role"].as_str() { Some("host") => Role::Host, Some("join") => Role::Join, _ => Role::Open };
    let list = |k: &str| a[k].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>();
    let mine = || vec![Arc::new(TheirAi) as Arc<dyn Adapter>];
    let known = |r: Option<R<Value>>| r.unwrap_or_else(|| fail("Unknown action."));
    Ok(match what {
        // Only between steps of a test, when nothing else runs.
        "env" => { for (k, v) in a.as_object().into_iter().flatten() { unsafe { std::env::set_var(k, v.as_str().unwrap_or("")) } } Value::Null }
        // ---- engine
        "open" => { let r = held(|h| h.relay.clone()); let e = SyncEngine::open(&path("folder"), &text("name"), role(), some("repo").as_deref(), r)?; let v = json!({ "folder": e.folder(), "dir": e.store.dir }); held(|h| h.engine = Some(Arc::new(e))); v }
        "sync" => json!(engine(|e| e.sync())?), "info" => json!(engine(|e| e.info())?), "approval" => json!(engine(|e| e.approval())?), "waiting" => json!(engine(|e| e.waiting())?),
        "where" => engine(|e| json!({ "folder": e.folder(), "dir": e.store.dir }))?,
        "conflict" => json!(engine(|e| e.conflict())??), "records" => json!(engine(|e| e.records())?), "recordsSince" => json!(engine(|e| e.records_since(some("commit").as_deref()))??),
        "diff" => { let (diff, undoable) = engine(|e| e.diff(&text("id")))??; json!({ "diff": diff, "undoable": undoable }) }
        "undo" => json!(engine(|e| e.undo(&text("id")))??),
        "answerApproval" => json!(engine(|e| e.answer_approval(&text("id"), a["accept"] == true))??),
        "resolve" => { engine(|e| e.resolve(&text("path"), &text("choice"), some("text").as_deref()))??; Value::Null }
        "finishConflict" => json!(engine(|e| e.finish_conflict(None))??),
        "commitRun" => { let before = engine(|e| e.records())?; engine(|e| e.commit_run(text("ai"), text("prompt"), text("summary"), &text("status")))??; json!(engine(|e| e.records())?.into_iter().find(|r| !before.iter().any(|b| b.id == r.id))) }
        "hold" => {
            let (hold, held_now) = mpsc::channel(); let (go, going) = mpsc::channel::<()>();
            std::thread::spawn(move || engine(|e| { let _turn = e.turn(); let _ = hold.send(()); let _ = going.recv(); }));
            let _ = held_now.recv(); held(|h| h.turn = Some(go)); Value::Null
        }
        "release" => { held(|h| h.turn = None); Value::Null }
        "data" => json!(engine(|e| e.store.get(LocalState::clone))?),
        "update" => { engine(|e| e.store.update(|d| { let mut v = json!(d); for (k, x) in a.as_object().into_iter().flatten() { v[k] = x.clone() } *d = serde_json::from_value(v).unwrap(); }))??; Value::Null }
        "lock" => { let l = engine(|e| e.store.lock())??; held(|h| h.lock = Some(l)); Value::Null }
        "unlock" => { held(|h| h.lock = None); Value::Null }
        // ---- relay
        "relayCreate" | "relayJoin" | "relayOpen" => {
            let i = |k: &str| a["invite"][k].as_str().unwrap_or("").to_string();
            let r = Arc::new(match what { "relayCreate" => Relay::create(&text("server"), &text("adminCode"), &text("member"), &text("name"), &path("home"))?,
                "relayJoin" => Relay::join(&Invite { server: i("server"), group: i("group"), epoch: a["invite"]["epoch"].as_u64().unwrap_or(0) as u32, key: i("key"), owner: i("owner") }, &text("member"), &text("name"), &path("home"))?, _ => Relay::open(&text("group"), &text("member"), Some(&path("home")))? });
            held(|h| h.relay = Some(r)); act("relay", a)?
        }
        "relay" => { let r = relay()?; json!({ "group": r.group, "member": r.member, "auth": format!("Bearer {}", r.auth.trim_start_matches("Bearer ")), "isOwner": r.is_owner, "members": r.members() }) }
        "maxSend" => { relay()?.max_send.store(a["n"].as_u64().unwrap_or(0), Ordering::SeqCst); Value::Null }
        "erase" => { relay()?.erase()?; Value::Null }
        "unseal" => { relay()?.unseal(&text("label"), &un64(&text("box"))?)?; Value::Null }
        // ---- app
        "session" => {
            let r = held(|h| h.relay.clone());
            let start = match r { Some(relay) => Start::Relay { relay, role: role() }, None => Start::Open { home: some("home").map(PathBuf::from) } };
            let s = open_session(&path("folder"), &text("name"), start, mine())?;
            held(|h| { h.app = Some(s.app.clone()); h.session = Some(s) }); act("where", a)?
        }
        "app" => {
            let e = held(|h| h.engine.take()).ok_or_else(|| err("no engine"))?;
            let e = Arc::try_unwrap(e).map_err(|_| err("engine in use"))?;
            let l = &a["live"];
            let live = l["url"].as_str().map(|u| { let (n, id) = e.store.get(|d| (d.name.clone(), d.user_id.clone())); Live::host(u.into(), l["code"].as_str().unwrap_or(""), &n, &id) });
            held(|h| h.live = live.clone());
            let mode = match l["mode"].as_str() { Some("host") => "host", Some(_) => "guest", None => "none" };
            held(|h| h.app = Some(HiveApp::new(e, mine(), Way { mode, live, address: l["address"].as_str().map(String::from), ..Default::default() }))); Value::Null
        }
        "start" => { let done = app()?.start()?; let _ = done.recv(); Value::Null }
        "state" => app()?.state(), "console" => app()?.console(), "chat" => app()?.chat(),
        "hasApp" => json!(app().is_ok()),
        "call" => known(app()?.call(&text("name"), &a["args"]))?,
        "note" => { if let Some(l) = held(|h| h.live.clone()) { l.note(&text("text"), some("to").as_deref()) } Value::Null }
        "close" => {
            let (s, app, setup, hub, ui) = held(|h| (h.session.take(), h.app.take(), h.setup.take(), h.hub.take(), h.ui.take()));
            if let Some(s) = s { s.close() } else if let Some(a) = app { a.close() }
            if let Some(s) = setup { s.close() } if let Some(u) = ui { u.close() } drop(hub); Value::Null
        }
        // ---- start page, live server, page
        "setup" => {
            let pick = |_: &Cancel| Ok(ask_test(json!({ "pick": true })).1.recv().ok().and_then(|m| m["path"].as_str().map(PathBuf::from)));
            held(|h| h.setup = Some(Setup::new(Options { adapters: mine(), home: path("home"), pick: Box::new(pick), quit: Box::new(|_| ()), updater: None, browse: None }))); Value::Null
        }
        "setupState" => held(|h| h.setup.clone()).ok_or_else(|| err("no setup"))?.state(),
        "setupCall" => known(held(|h| h.setup.clone()).ok_or_else(|| err("no setup"))?.call(&text("name"), &a["args"]))?,
        "hub" => { let h = Hub::open(&text("code"), some("file").map(PathBuf::from), a["port"].as_u64().unwrap_or(0) as u16, &text("bind"))?; let port = h.port; held(|x| x.hub = Some(h)); json!(port) }
        "ui" => { let s = held(|h| h.setup.clone()); let (u, url) = UiServer::open(s, held(|h| h.app.clone()), a["port"].as_u64().unwrap_or(0) as u16, Box::new(|| ()))?; held(|h| h.ui = Some(u)); json!(url) }
        "checkFolder" => json!(check_folder(&path("folder"), &some("home").map_or_else(home_dir, PathBuf::from), &crate::keys::hivemind_home())?),
        "readInvite" => { let (address, code, repo) = read_invite(&text("text"))?; json!({ "address": address, "code": code, "repo": repo }) }
        // ---- small parts
        "tool" => crate::tools::FileTools::new(&path("folder"))?.call(&text("name"), &a["args"])?.into(),
        "blockedReason" => json!(crate::policy::blocked_reason(&text("path"))), "isProtected" => json!(crate::policy::is_protected(&text("path"))), "privateGlobs" => json!(crate::policy::private_read_globs()),
        "checkRepoUrl" => { check_repo_url(&text("url"))?; Value::Null }
        "scrub" => json!(scrub(&text("text"))), "showHidden" => json!(show_hidden(&text("text"))),
        "parseRecord" => json!(crate::records::parse_record(&text("name"), &text("text"))),
        "buildPrompt" => {
            let changes: Vec<crate::records::ChangeRecord> = serde_json::from_value(a["changes"].clone())?;
            json!(crate::prompt::build_prompt(&text("request"), &changes, None, &[], &[], false, false, false))
        }
        // ---- the AIs
        "stop" => { lock(&STOP).get_or_insert_default().stop(); Value::Null }
        "aiCheck" | "aiModels" | "aiUsage" | "aiRun" | "aiArgs" | "aiLimits" => ais(what, a, &list("features"))?,
        _ => return fail(format!("The bridge does not know \"{what}\".")),
    })
}

static STOP: Mutex<Option<Cancel>> = Mutex::new(None);
fn ais(what: &str, a: &Value, features: &[String]) -> R<Value> {
    let some = |k: &str| a[k].as_str().map(String::from);
    let folder = PathBuf::from(a["folder"].as_str().unwrap_or("/p"));
    let is_claude = a["ai"] == "claude";
    let ai = all().into_iter().find(|x| x.id() == a["ai"]).ok_or_else(|| err("no such AI"))?;
    let cancel = lock(&STOP).get_or_insert_default().clone();
    let (events, prompt, door) = (Mutex::new(vec![]), a["prompt"].as_str().unwrap_or(""), some("teamFile").map(PathBuf::from));
    let say = |kind: &str, text: &str| lock(&events).push(json!([kind, text]));
    let run = Run { folder: &folder, prompt, session: some("session"), model: some("model"), effort: some("effort"), api_key: some("apiKey"), budget_usd: a["budgetUsd"].as_f64(), door: door.as_deref(), web: a["web"] == true, commands: a["commands"] == true, cancel: &cancel, say: &say };
    Ok(match what {
        "aiCheck" => { let c = ai.check(&folder, a["withKey"] == true)?; json!({ "ready": c.ready, "message": c.message }) }
        "aiModels" => json!(ai.models(&folder)?),
        "aiUsage" => json!(ai.usage(&folder, &cancel)?),
        "aiArgs" => json!(if is_claude { crate::ai::claude::claude_args(&run, a["session"].as_str(), a["switchAccount"] == true) } else { crate::ai::codex::codex_args(&run, features, a["session"].as_str(), a["effortFlag"] != false) }),
        "aiLimits" => json!(if is_claude { crate::ai::claude::read_limits(&a["info"]) } else { crate::ai::codex::read_limits(&a["info"]) }),
        _ => {
            let o = ai.run(run)?;
            let mut out = json!({ "ok": o.ok, "summary": o.summary, "session": o.session, "error": o.error, "lostSession": o.lost_session, "limitHit": o.limit_hit, "events": *lock(&events) });
            if let Some(u) = o.total_usd { out["totalUsd"] = json!(u) } if let Some(t) = o.total_tokens { out["totalTokens"] = json!(t) } if !o.limits.is_empty() { out["limits"] = json!(o.limits) }
            out
        }
    })
}
