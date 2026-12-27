use crate::ai::Adapters;
use crate::app::HiveApp;
use crate::git::*;
use crate::live::DEFAULT_PORT;
use crate::policy::{MAX_FILE_BYTES, blocked_reason};
use crate::queen::Updater;
use crate::relay::*;
use crate::session::*;
use crate::state::StateStore;
use crate::sync::{Role, check_repo_url, same_repo};
use crate::util::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const OPEN_FIRST: &str = "Leave the open project first.";
regex!(CLOUD, r"(?i)^(onedrive|dropbox|google drive|googledrive|my drive|icloud ?drive|mobile documents|cloudstorage|box)\b");
const BIG_FOLDERS: [&str; 11] = ["desktop", "documents", "downloads", "pictures", "music", "videos", "movies", "library", "appdata", "applications", "public"];

/// What stands in the way of using this folder. Fails when it must not be used at all.
pub fn check_folder(folder: &Path, home: &Path, own: &Path) -> R<Vec<String>> {
    if !folder.is_dir() { return fail("That folder does not exist.") }
    if folder.parent().is_none() || is_inside(folder, home) { return fail("That is too big: your AI could reach all your files. Pick or make a folder just for this project.") }
    let up = folder.parent().unwrap_or(folder);
    let name = base_name(folder);
    if BIG_FOLDERS.contains(&name.to_lowercase().as_str()) && (same_path(up, home) || CLOUD.is_match(&base_name(up))) || CLOUD.is_match(&name) && same_path(up, home) { return fail(format!("That is your whole {name} folder. Pick or make a folder inside it.")) }
    for key in ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)"] { if std::env::var_os(key).is_some_and(|d| !d.is_empty() && is_inside(Path::new(&d), folder)) { return fail("That folder belongs to Windows or a program. Pick your own project folder.") } }
    if ["HEAD", "objects", "refs"].iter().all(|f| folder.join(f).exists()) { return fail("That folder only holds Git history, not your files. Pick the folder with your project files, or make a new one.") }
    if is_inside(own, folder) { return fail("That folder belongs to HiveMind itself. Pick your own project folder.") }
    let parts: Vec<_> = folder.iter().map(|p| p.to_string_lossy()).collect();
    if parts.iter().any(|p| p == ".git") { return fail("That folder is inside Git's own files. Pick your project folder.") }
    if let Some(d) = up.ancestors().find(|d| StateStore::exists(&d.join(".git"))) { return fail(format!("That folder is inside another HiveMind project: {}", d.display())) }
    Ok(parts.iter().find(|p| CLOUD.is_match(p)).map(|c| format!("This folder is inside {c}. It syncs files by itself and can damage the project's history. A folder outside it is safer.")).into_iter().collect())
}

/// Reads the "hivemind join …" line that a host sends. Gives the address, the code and the repo.
pub fn read_invite(text: &str) -> R<(String, String, String)> {
    regex!(WORD, r#""([^"]*)"|(\S+)"#);
    regex!(BLANK, r"^(<|--(code|repo|folder|name)$)");
    let words: Vec<String> = WORD.captures_iter(text).map(|c| c.get(1).or(c.get(2)).map_or("", |m| m.as_str()).into()).collect();
    let after = |flag: &str| words.iter().position(|w| w == flag).and_then(|i| words.get(i + 1)).filter(|w| !w.is_empty() && !BLANK.is_match(w)).cloned();
    match (after("join"), after("--code"), after("--repo")) {
        (Some(a), Some(c), Some(r)) if !a.starts_with('-') && !r.starts_with('-') => { check_repo_url(&r)?; Ok((a, c, r)) }
        _ => fail("That key is not complete. Press \"Copy key\" in the project and paste all of it here."),
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Project { folder: PathBuf, #[serde(default)] bind: Option<String> }
#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Saved { name: String, projects: Vec<Project> }
#[derive(Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Plan { mode: String, name: String, via: Option<String>, server: Option<String>, admin_code: Option<String>, repo: Option<String>, invite: Option<String>, bind: Option<String> }
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Server { address: String, admin_code: String }
struct Question { folder: PathBuf, lines: Vec<String>, plan: Plan }

pub enum SetupEvent { Setup, App(Option<Arc<HiveApp>>) }
type Picker = dyn Fn(&Cancel) -> R<Option<PathBuf>> + Send + Sync;
/// quit(true) also starts HiveMind again.
pub struct Options { pub adapters: Adapters, pub home: PathBuf, pub pick: Box<Picker>, pub quit: Box<dyn Fn(bool) + Send + Sync>, pub updater: Option<Arc<Updater>>, /** Drives the browser in the window. */ pub browse: Option<Box<dyn Fn(Value) + Send + Sync>> }

#[derive(Default)]
struct Inner { saved: Saved, session: Option<Session>, busy: Option<String>, problem: String, ask: Option<Question>, picking: Option<Cancel> }

/// The start page: pick a folder, and this does the rest. Only the local page can call it.
pub struct Setup { o: Options, inner: Mutex<Inner>, /** What the browser in the window shows. */ browser: Mutex<Value>, pub on: Mutex<Option<Arc<dyn Fn(SetupEvent) + Send + Sync>>> }

pub fn no_page() -> Value { json!({ "url": "", "title": "", "loading": false, "back": false, "forward": false, "problem": "" }) }

/// Only one thing goes on at a time, and the page shows what.
struct Busy<'a>(&'a Setup);
impl Busy<'_> { fn step(&self, text: &str) { self.0.i().busy = Some(text.into()); self.0.changed() } }
impl Drop for Busy<'_> { fn drop(&mut self) { self.0.i().busy = None; self.0.changed() } }

impl Setup {
    pub fn new(o: Options) -> Arc<Setup> {
        let mut saved: Saved = std::fs::read(o.home.join("projects.json")).ok().and_then(|t| serde_json::from_slice(&t).ok()).unwrap_or_default();
        if saved.name.is_empty() { saved.name = clean_name(&std::env::var(if cfg!(windows) { "USERNAME" } else { "USER" }).unwrap_or_default()) }
        let browser = Mutex::new(if o.browse.is_some() { no_page() } else { Value::Null });
        let s = Arc::new(Setup { o, browser, inner: Mutex::new(Inner { saved, ..Default::default() }), on: Mutex::default() });
        if let Some(u) = &s.o.updater { let me = Arc::downgrade(&s); *lock(&u.on) = Some(Arc::new(move || if let Some(s) = me.upgrade() { s.changed() })); }
        s
    }
    fn i(&self) -> std::sync::MutexGuard<'_, Inner> { lock(&self.inner) }
    fn tell(&self, e: SetupEvent) { let on = lock(&self.on).clone(); if let Some(on) = on { on(e) } }
    fn changed(&self) { self.tell(SetupEvent::Setup) }
    pub fn app(&self) -> Option<Arc<HiveApp>> { self.i().session.as_ref().map(|s| s.app.clone()) }
    fn save(&self) -> R<()> { private_dir(&self.o.home)?; let text = serde_json::to_string_pretty(&self.i().saved)?; write_private(&self.o.home.join("projects.json"), text.as_bytes()) }

    pub fn state(&self) -> Value {
        let git_missing = find_program("git", None).is_none();
        let mut addresses: Vec<_> = lan_addresses().into_iter().map(|ip| (!is_tailscale(&ip), ip)).collect();
        addresses.sort_by_key(|a| a.0);
        let (server, i) = (self.server(), self.i());
        json!({
            "open": i.session.is_some(), "busy": i.busy, "problem": i.problem, "ask": i.ask.as_ref().map(|a| json!({ "folder": a.folder, "lines": a.lines })), "name": i.saved.name, "gitMissing": git_missing,
            "projects": i.saved.projects.iter().map(|p| json!({ "folder": p.folder, "name": base_name(&p.folder), "missing": !has_git(&p.folder) })).collect::<Vec<_>>(),
            "addresses": addresses.iter().map(|(other, ip)| json!({ "ip": ip, "tailscale": !other })).collect::<Vec<_>>(),
            "server": server.map(|s| s.address), "update": self.o.updater.as_ref().map(|u| u.state()), "queen": self.o.updater.as_ref().map(|u| u.queen()), "browser": *lock(&self.browser),
        })
    }
    /// The window says what its browser shows now.
    #[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
    pub fn browsed(&self, now: Value) { *lock(&self.browser) = now; self.changed() }
    /// Kept apart from the project list, and readable only by this user.
    fn server(&self) -> Option<Server> { serde_json::from_slice(&std::fs::read(self.o.home.join("server.json")).ok()?).ok() }

    /// None when there is no such call.
    pub fn call(&self, name: &str, args: &Value) -> Option<R<Value>> {
        let known = ["chooseFolder", "cancelChoose", "typeFolder", "answer", "openProject", "forget", "leave", "deleteGroup", "checkUpdate", "installUpdate", "switchEdition", "browse", "quit"];
        known.contains(&name).then(|| self.answer(name, args).map(|()| Value::Null))
    }
    fn answer(&self, name: &str, args: &Value) -> R<()> {
        let folder = || PathBuf::from(args["folder"].as_str().unwrap_or(""));
        let updater = || self.o.updater.as_ref().ok_or_else(|| err("Updates only work in the desktop app."));
        match name {
            "chooseFolder" => {
                let busy = self.claim("Choose a folder in the window that opened")?;
                let plan = self.read_plan(args)?;
                let cancel = Cancel::default();
                self.i().picking = Some(cancel.clone());
                let picked = (self.o.pick)(&cancel);
                self.i().picking = None;
                if cancel.stopped() { return Ok(()) }
                if let Some(f) = picked? { self.begin(&busy, &f, plan, false)? }
            }
            "cancelChoose" => if let Some(c) = &self.i().picking { c.stop() },
            "typeFolder" => {
                let busy = self.claim("Checking the folder")?;
                let typed = args["path"].as_str().unwrap_or("").trim();
                let typed = typed.strip_prefix('"').and_then(|t| t.strip_suffix('"')).unwrap_or(typed);
                let path = match typed.strip_prefix('~') { Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => home_dir().join(rest.trim_start_matches(['/', '\\'])), _ => PathBuf::from(typed) };
                if !path.is_absolute() { return fail("Type the whole path, such as C:\\Projects\\shop.") }
                let plan = self.read_plan(args)?;
                std::fs::create_dir_all(&path)?;
                self.begin(&busy, &path, plan, false)?;
            }
            "answer" => {
                let busy = self.claim("Checking the folder")?;
                let ask = self.i().ask.take();
                if let Some(a) = ask.filter(|_| args["yes"] == true) { self.begin(&busy, &a.folder, a.plan, true)? }
            }
            "openProject" => {
                let busy = self.claim("Checking the folder")?;
                if !self.i().saved.projects.iter().any(|p| p.folder == folder()) { return fail("That project is not in the list.") }
                self.begin(&busy, &folder(), Plan { mode: "solo".into(), ..Default::default() }, true)?;
            }
            "forget" => { self.i().saved.projects.retain(|p| p.folder != folder()); self.save()?; self.changed() }
            "leave" => {
                if self.app().is_some_and(|a| a.is_running()) { return fail("Your AI is still working. Stop it or wait.") }
                self.close_session();
            }
            "deleteGroup" => { let Some(a) = self.app() else { return fail("Open the project first.") }; a.delete_group()?; self.close_session() }
            "checkUpdate" => { self.free()?; updater()?.check(false) }
            "installUpdate" => { let _busy = self.claim("Updating HiveMind. It restarts by itself")?; updater()?.install()?; (self.o.quit)(true) }
            "switchEdition" => { let _busy = self.claim("Going back to regular HiveMind")?; updater()?.go_back()?; (self.o.quit)(true) }
            "browse" => if let Some(b) = &self.o.browse { b(args.clone()) },
            "quit" => (self.o.quit)(false),
            _ => {}
        }
        Ok(())
    }

    fn free(&self) -> R<()> {
        let mut i = self.i();
        if i.busy.is_some() { return fail("One moment, HiveMind is still busy.") }
        if i.session.is_some() { return fail(OPEN_FIRST) }
        i.problem.clear();
        Ok(())
    }
    fn claim(&self, text: &str) -> R<Busy<'_>> {
        {
            let mut i = self.i();
            if i.busy.is_some() { return fail("One moment, HiveMind is still busy.") }
            if i.session.is_some() { return fail(OPEN_FIRST) }
            i.problem.clear();
            i.busy = Some(text.into());
        }
        self.changed();
        Ok(Busy(self))
    }

    fn read_plan(&self, args: &Value) -> R<Plan> {
        let mut p: Plan = serde_json::from_value(args.clone()).map_err(|_| err("Unknown choice."))?;
        if !["solo", "share", "join"].contains(&p.mode.as_str()) { return fail("Unknown choice.") }
        p.name = clean_name(&p.name);
        if p.name.is_empty() { return fail("Type your name first.") }
        if p.name != self.i().saved.name { self.i().saved.name = p.name.clone(); self.save()? }
        let clean = |t: &Option<String>| t.as_deref().unwrap_or("").trim().to_string();
        let (repo, address, code) = (clean(&p.repo), clean(&p.server), clean(&p.admin_code));
        if p.mode == "share" && p.via.as_deref() == Some("server") {
            // Without an address it is the server everybody shares.
            let server = if address.is_empty() { String::new() } else { server_address(&address)? };
            let code = if server.is_empty() { String::new() } else if code.is_empty() { self.server().filter(|s| s.address == server).map(|s| s.admin_code).unwrap_or_default() } else { code };
            p.server = Some(server); p.admin_code = Some(code);
        } else if p.mode == "share" {
            if repo.is_empty() { return fail("Paste the address of a new, empty, private GitHub repo first.") }
            check_repo_url(&repo)?;
        }
        p.repo = Some(repo);
        if p.mode == "join" { let text = p.invite.as_deref().unwrap_or(""); if is_relay_invite(text) { read_relay_invite(text)?; } else { read_invite(text)?; } }
        Ok(p)
    }

    /// From a folder to a running project. Each step can be repeated safely if an earlier try stopped halfway.
    fn begin(&self, busy: &Busy, path: &Path, plan: Plan, agreed: bool) -> R<()> {
        busy.step("Checking the folder");
        let folder = dunce::canonicalize(path)?;
        let mut warnings = check_folder(&folder, &home_dir(), &self.o.home)?;
        let (name, make) = self.plan_for(&folder, &plan, &mut warnings)?;
        if !warnings.is_empty() && !agreed { self.i().ask = Some(Question { folder: folder.clone(), lines: warnings, plan: plan.clone() }); return Ok(()) }
        busy.step(if plan.mode == "join" { "Getting the project" } else { "Setting up the project" });
        let start = make()?;
        let bind = match &start { Start::Host { bind, .. } if bind != "127.0.0.1" => Some(bind.clone()), _ => None };
        let session = open_session(&folder, &name, start, self.o.adapters.clone())?;
        { let mut i = self.i(); i.saved.projects.retain(|p| p.folder != folder); i.saved.projects.insert(0, Project { folder, bind }); i.saved.projects.truncate(30); }
        self.save()?;
        busy.step("Opening it");
        // A folder that is open elsewhere fails here. The first sync goes on in the background.
        if let Err(e) = session.app.start() { session.close(); return Err(e) }
        let app = session.app.clone();
        self.i().session = Some(session);
        self.tell(SetupEvent::App(Some(app)));
        Ok(())
    }

    /// The person's name, and the steps that change something. Those run only after a yes.
    #[allow(clippy::type_complexity)]
    fn plan_for<'a>(&'a self, folder: &'a Path, plan: &'a Plan, warnings: &mut Vec<String>) -> R<(String, Box<dyn FnOnce() -> R<Start> + 'a>)> {
        let git = Git::new(folder, None);
        let has = has_git(folder);
        let git_dir = if has { PathBuf::from(git.text(&["rev-parse", "--absolute-git-dir"])?) } else { PathBuf::new() };
        let origin = if has { let r = git.soft(&["remote", "get-url", "origin"])?; if r.ok() { r.text() } else { String::new() } } else { String::new() };
        let known = if has && StateStore::exists(&git_dir) { Some(StateStore::open(&git_dir, "", "", None)?.get(|d| d.clone())) } else { None };
        let mut name = plan.name.clone();
        if name.is_empty() { name = known.as_ref().map(|k| k.name.clone()).unwrap_or_default() }
        if name.is_empty() { name = self.i().saved.name.clone() }
        let other_repo = || fail(format!("This folder already uses another repo: {}", scrub(&origin)));

        if known.as_ref().is_some_and(|k| k.relay.is_some() || k.joined.is_some() && plan.mode != "share") { return Ok((name, Box::new(|| Ok(Start::Open { home: Some(self.o.home.clone()) })))) }
        if plan.mode == "join" {
            if std::fs::read_dir(folder)?.next().is_some() { return fail("Pick an empty folder. You can make a new one in the folder window.") }
            let text = plan.invite.as_deref().unwrap_or("");
            if is_relay_invite(text) {
                let (invite, me) = (read_relay_invite(text)?, name.clone());
                return Ok((name, Box::new(move || Ok(Start::Relay { role: Role::Join, relay: Arc::new(Relay::join(&invite, &new_id::<8>(), &me, &self.o.home)?) }))))
            }
            let (address, code, repo) = read_invite(text)?;
            return Ok((name, Box::new(move || Ok(Start::Join { repo, address, code }))))
        }
        let mine = !origin.is_empty() && Path::new(&origin).is_absolute();
        let host = |repo, bind, any_port| Start::Host { repo, bind, port: DEFAULT_PORT, new_code: false, any_port };
        if plan.mode == "share" && plan.via.as_deref() == Some("server") {
            if !origin.is_empty() && !mine { return other_repo() }
            let drop = if has { self.too_long(&git, folder, known.as_ref().map(|k| k.branch.as_str()).filter(|b| !b.is_empty()), warnings)? } else { None };
            let (me, id) = (name.clone(), known.map(|k| k.user_id).unwrap_or_else(new_id::<8>));
            return Ok((name, Box::new(move || {
                let (server, code) = (plan.server.clone().unwrap_or_default(), plan.admin_code.clone().unwrap_or_default());
                let relay = Relay::create(&server, &code, &id, &me, &self.o.home)?;
                if !server.is_empty() { private_dir(&self.o.home)?; write_private(&self.o.home.join("server.json"), serde_json::to_string(&Server { address: server, admin_code: code })?.as_bytes())? }
                if let Some(drop) = drop { start_fresh(&Git::new(folder, Some((me, format!("{}@hivemind.invalid", relay.member)))), &drop)? }
                // The history on this PC stays as a copy. Everything goes to the group with the first sync.
                if !origin.is_empty() { point_to(&git, &relay.url())? }
                Ok(Start::Relay { role: Role::Host, relay: Arc::new(relay) })
            })))
        }
        if plan.mode == "share" {
            let repo = plan.repo.clone().unwrap_or_default();
            let bind = pick_address(plan.bind.as_deref())?;
            if origin.is_empty() || same_repo(&origin, &repo) { return Ok((name, Box::new(move || Ok(host(repo, bind, false))))) }
            if !mine { return other_repo() }
            return Ok((name, Box::new(move || { move_to(&git, &repo)?; Ok(host(repo, bind, false)) })))
        }
        // Opening a shared project again keeps its address, so old invites go on working.
        let bind = self.i().saved.projects.iter().find(|p| p.folder == folder).and_then(|p| p.bind.clone());
        let any_port = bind.is_none();
        let bind = match bind { Some(b) => pick_address(Some(&b))?, None => "127.0.0.1".into() };
        if origin.is_empty() { return Ok((name, Box::new(move || Ok(host(self.new_history(folder)?, bind, any_port))))) }
        if known.is_none() && !mine { warnings.push(format!("This folder already uses the Git repo {}. HiveMind will send every change there by itself.", scrub(&origin))) }
        Ok((name, Box::new(move || Ok(host(origin, bind, any_port)))))
    }

    /// Too much history for one send? Then says which files a fresh start leaves out. Checked before there is a group, and before anything in the folder changes.
    fn too_long(&self, git: &Git, folder: &Path, branch: Option<&str>, warnings: &mut Vec<String>) -> R<Option<Vec<String>>> {
        let max = std::env::var("HIVEMIND_TEST_MAX_SEND").ok().and_then(|n| n.parse().ok()).unwrap_or(MAX_SEND);
        if git.sha("HEAD")?.is_none() { return Ok(None) }
        // The quick count can be far too low: Git may store a file as a difference to one that is not sent. So measure what would really go.
        let quick: u64 = git.text(&["rev-list", "--disk-usage", "--objects", "HEAD"])?.parse().unwrap_or(0);
        if quick <= max && git.with(&["pack-objects", "--revs", "--stdout", "--delta-base-offset", "-q"], Opt { seconds: 600, ..input(b"HEAD\n") })?.stdout.len() as u64 <= max { return Ok(None) }
        let at = git.soft_text(&["symbolic-ref", "--quiet", "--short", "HEAD"])?;
        if at.is_empty() || branch.is_some_and(|b| b != at) { return fail(format!("This folder is on another Git branch. Switch to \"{}\" and try again.", branch.unwrap_or("main"))) }
        if git.sha("MERGE_HEAD")?.is_some() { return fail("Settle the conflict first.") }
        // A sync finds all files again, except those that .gitignore skips but Git has. And Windows can't tell which files are programs.
        let ignored: HashSet<_> = git.list(&["ls-files", "-z", "-c", "-i", "--exclude-standard"])?.into_iter().collect();
        let mut files: Vec<_> = git.list(&["ls-files", "-z", "-s"])?.iter().filter_map(|l| Some((l.get(..6)?.to_string(), l.split_once('\t')?.1.to_string()))).collect();
        files.sort_by_key(|(_, p)| !ignored.contains(p));
        let (mut size, mut drop) = (0, vec![]);
        for (mode, path) in files {
            let st = std::fs::symlink_metadata(folder.join(&path)).ok(); // none: gone, or its folder is a file now
            let bytes = st.as_ref().map_or(0, |s| s.len());
            let can_sync = st.is_some_and(|s| s.is_file()) && mode.starts_with("100") && blocked_reason(&path).is_none();
            let fits = can_sync && bytes <= MAX_FILE_BYTES;
            if fits && (ignored.contains(&path) || mode == "100755" && size + bytes <= max) { size += bytes; continue }
            if can_sync && !fits && ignored.contains(&path) { warnings.push(format!("{path} is bigger than 50 MB, so friends don't get it.")) }
            drop.push(path);
        }
        if size > max { return fail("This project has too many big files that .gitignore skips but Git has. Take them out of Git, then try again.") }
        warnings.push("This project has too much history to share. Friends get the files as they are now. The old versions stay on this PC.".into());
        Ok(Some(drop))
    }

    /// A private history store on this PC, in place of GitHub.
    fn new_history(&self, folder: &Path) -> R<String> {
        let words: Vec<_> = base_name(folder).to_lowercase().split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).map(String::from).collect();
        let slug = crate::records::or(cut(&words.join("-"), 40), "project");
        let bare = self.o.home.join("history").join(format!("{slug}-{}.git", new_id::<3>()));
        private_dir(&bare)?;
        Git::new(&bare, None).run(&["init", "-q", "--bare", "-b", "main"])?;
        Ok(text_of(&bare))
    }

    fn close_session(&self) {
        let session = { let mut i = self.i(); let s = i.session.take(); if s.is_some() { i.busy = Some("Closing the project".into()) } s };
        let Some(s) = session else { return };
        let busy = Busy(self);
        self.tell(SetupEvent::App(None));
        s.close();
        drop(busy);
    }
    pub fn close(&self) { if let Some(c) = &self.i().picking { c.stop() } self.close_session() }
}

fn pick_address(wanted: Option<&str>) -> R<String> {
    let all = lan_addresses();
    let found = all.iter().find(|a| Some(a.as_str()) == wanted).or_else(|| all.iter().find(|a| is_tailscale(a))).or(all.first());
    found.cloned().ok_or_else(|| err("This PC has no network right now, so friends can't reach it. Connect first, or pick \"Just me\"."))
}

/// Takes a project that lived on this PC to an empty online repo. The local history store stays as a copy.
fn move_to(git: &Git, repo: &str) -> R<()> {
    let seen = git.soft(&["ls-remote", "--heads", repo])?;
    if !seen.ok() { return fail(format!("Can't reach that repo. Check the address and your Git login. {}", one_line(&seen.stderr, 200))) }
    if !seen.text().is_empty() { return fail("That repo already has files. Make a new, empty one.") }
    point_to(git, repo)
}

/// The next sync saves all files as one new start. The old history stays under refs/hivemind/old.
fn start_fresh(git: &Git, drop: &[String]) -> R<()> {
    if !drop.is_empty() { git.with(&["update-index", "--force-remove", "-z", "--stdin"], input(&nul(drop)))?; }
    let start = git.text(&["commit-tree", &git.text(&["write-tree"])?, "-m", "Start"])?;
    git.run(&["update-ref", &format!("refs/hivemind/old/{}", now_ms()), "HEAD"])?;
    git.run(&["update-ref", "HEAD", &start]).map(std::mem::drop)
}

fn point_to(git: &Git, repo: &str) -> R<()> {
    git.run(&["remote", "set-url", "origin", repo])?;
    for name in git.text(&["for-each-ref", "--format=%(refname)", "refs/remotes/origin"])?.lines().filter(|l| !l.is_empty()) { git.run(&["update-ref", "-d", name])?; }
    Ok(())
}
