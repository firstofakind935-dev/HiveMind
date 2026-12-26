use crate::git::*;
use crate::policy::*;
use crate::records::*;
use crate::relay::Relay;
use crate::scaffold::{AI_NOTE, INSTRUCTIONS, scaffold};
use crate::state::{RelayPlace, StateStore};
use crate::util::*;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, UNIX_EPOCH};

const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SHOW_LIMIT: usize = 200_000;
const NOT_SET_UP: &str = "This folder is not set up yet. Use \"hivemind host\" or \"hivemind join\" first.";
const NO_CONFLICT: &str = "There is no conflict now.";
const SETTLE_FIRST: &str = "Settle the conflict first.";
const ALL_FILES: [&str; 6] = ["ls-files", "-z", "-m", "-d", "-o", "--exclude-standard"];
regex!(MARKERS, r"(?m)^(<{7}|>{7}) ");

#[derive(Clone, Copy, PartialEq, Debug, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Status { #[default] Idle, Syncing, Offline, Approval, Conflict, Blocked, Error }
impl Status { pub fn word(self) -> String { serde_json::to_value(self).unwrap().as_str().unwrap().into() } }

#[derive(Clone, Serialize)]
pub struct Skipped { pub path: String, pub reason: String }
#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncInfo { pub status: Status, pub message: String, pub unpushed: u64, pub last_sync: Option<String>, pub skipped: Vec<Skipped> }
#[derive(Clone, Serialize)]
pub struct ApprovalFile { path: String, author: String, diff: String }
#[derive(Clone, Serialize)]
pub struct Approval { pub id: String, pub initial: bool, pub files: Vec<ApprovalFile>, #[serde(skip)] keys: Vec<String> }
/// No text on a side means that side deleted the file.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile { pub path: String, pub resolved: bool, pub binary: bool, pub mine: Option<String>, pub theirs: Option<String>, pub current: Option<String>, pub has_markers: bool }
#[derive(Clone)]
pub struct Helper { pub ai: String, pub prompt: String, pub summary: String }

struct Entry { mode: String, blob: String, path: String }
#[derive(Clone, Copy, PartialEq)]
pub enum Role { Host, Join, Open }
pub enum SyncEvent { Change, Pushed }

pub fn check_repo_url(url: &str) -> R<()> {
    if url.starts_with('-') || url.contains("::") || url.contains(|c: char| c < ' ') { return fail("That repo address is not valid.") }
    if url.to_lowercase().starts_with("http:") { return fail("Use an https or ssh repo address, not http.") }
    regex!(LOGIN, r"^\w+://([^/@]+)@");
    regex!(TOKEN, r"^(gh[a-z]_|github_pat_|glpat-)");
    if let Some(user) = LOGIN.captures(url).map(|c| c[1].to_string()) && (user.contains(':') || user.len() > 39 || TOKEN.is_match(&user)) {
        return fail("The repo address contains a password or token. Leave it out and log in to Git instead.")
    }
    Ok(())
}

/// Keeps one folder in step with the shared repo. All steps run one at a time.
/// Never force pushes, and never merges anything it has not checked.
pub struct SyncEngine {
    pub git: Git, pub store: StateStore, pub relay: Option<Arc<Relay>>,
    info: Mutex<SyncInfo>,
    approval: Mutex<Option<Approval>>,
    /// Held by the one job that runs. It holds the last tree that was fine.
    turn: Mutex<Option<String>>,
    pub on: Mutex<Option<Arc<dyn Fn(SyncEvent) + Send + Sync>>>,
}
pub type Turn<'a> = MutexGuard<'a, Option<String>>;

impl SyncEngine {
    pub fn folder(&self) -> &Path { &self.git.folder }
    pub fn info(&self) -> SyncInfo { lock(&self.info).clone() }
    pub fn approval(&self) -> Option<Approval> { lock(&self.approval).clone() }
    fn remote_ref(&self) -> String { format!("refs/remotes/origin/{}", self.store.get(|d| d.branch.clone())) }
    fn head(&self) -> R<Option<String>> { self.git.sha("HEAD") }
    fn remote(&self) -> R<Option<String>> { self.git.sha(&self.remote_ref()) }

    // ---- setup ----------------------------------------------------------------

    pub fn open(folder: &Path, name: &str, role: Role, repo: Option<&str>, relay: Option<Arc<Relay>>) -> R<SyncEngine> {
        let wanted = std::path::absolute(folder)?;
        if role == Role::Open && !has_git(&wanted) { return fail(NOT_SET_UP) }
        let repo = relay.as_ref().map(|r| r.url()).or(repo.map(String::from));
        if role != Role::Open {
            let Some(repo) = &repo else { return fail("--repo is needed.") };
            if relay.is_none() { check_repo_url(repo)? }
            std::fs::create_dir_all(&wanted)?;
        }
        let folder = dunce::canonicalize(&wanted)?;
        let mut git = Git::new(&folder, None);
        let repo = repo.unwrap_or_default();
        if !has_git(&folder) {
            if role == Role::Join && std::fs::read_dir(&folder)?.next().is_some() { return fail("The folder is not empty. Join with a new, empty folder.") }
            git.run(&["init", "-q"])?;
            git.run(&["remote", "add", "origin", &repo])?;
        }
        let git_dir = PathBuf::from(git.text(&["rev-parse", "--absolute-git-dir"])?);
        if role != Role::Open {
            let origin = git.soft(&["remote", "get-url", "origin"])?;
            if !origin.ok() { git.run(&["remote", "add", "origin", &repo])?; }
            else if !same_repo(&origin.text(), &repo) { return fail("This folder already uses a different Git repo.") }
        }
        let known = StateStore::exists(&git_dir);
        if role == Role::Open && !known { return fail(NOT_SET_UP) }
        let branch = if known { String::new() } else if relay.is_some() { local_branch(&git)?.unwrap_or("main".into()) } else { pick_branch(&git)? };
        let store = StateStore::open(&git_dir, name, &branch, relay.as_ref().map(|r| r.member.as_str()))?;
        if let Some(r) = &relay && store.get(|d| d.relay.as_ref().map(|r| r.group.clone())).as_ref() != Some(&r.group) {
            store.update(|d| { d.relay = Some(RelayPlace { group: r.group.clone(), member: r.member.clone(), seq: 0, tip: None }); d.joined = None; d.host_code = None })?;
        }
        let name = clean_name(&if name.is_empty() { store.get(|d| d.name.clone()) } else { name.into() });
        if name.is_empty() { return fail("--name is needed.") }
        let email = git.soft_text(&["config", "user.email"])?;
        let email = if email.is_empty() { format!("{}@hivemind.invalid", store.get(|d| d.user_id.clone())) } else { email };
        git = Git::new(&folder, Some((name.clone(), email)));
        let engine = SyncEngine { git, store, relay, info: Mutex::default(), approval: Mutex::default(), turn: Mutex::default(), on: Mutex::default() };
        engine.prepare(role, &name, known)?;
        Ok(engine)
    }

    fn prepare(&self, role: Role, name: &str, known: bool) -> R<()> {
        let git = &self.git;
        let branch = self.store.get(|d| d.branch.clone());
        let mut defaults = vec![];
        for (path, text) in [("INSTRUCTIONS.md", INSTRUCTIONS), ("CLAUDE.md", AI_NOTE), ("AGENTS.md", AI_NOTE)] {
            defaults.push(format!("{path}:{}", git.with(&["hash-object", "--stdin"], input(text.as_bytes()))?.text()));
        }
        if self.head()?.is_some() {
            if git.soft_text(&["symbolic-ref", "--quiet", "--short", "HEAD"])? != branch { return fail(format!("This folder is on another Git branch. Switch to \"{branch}\" and try again.")) }
        } else {
            git.run(&["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")])?;
            if role != Role::Open {
                if !self.fetch()? { let said = self.info().message; return fail(if self.relay.is_some() { said } else { format!("Can't reach the repo. {said}") }) }
                let has_remote = self.remote()?.is_some();
                if !has_remote && role == Role::Join { return fail("The repo is still empty. The host has to run \"hivemind host\" first.") }
                if has_remote && role == Role::Host && std::fs::read_dir(self.folder())?.flatten().any(|f| f.file_name() != ".git") { return fail("Both the folder and the repo already have files. Use an empty folder, or an empty repo.") }
            }
        }
        self.store.update(|d| { d.name = name.into(); for x in defaults { if !d.trusted.contains(&x) { d.trusted.push(x) } } })?;
        if !known {
            let info = self.git_dir().join("info");
            std::fs::create_dir_all(&info)?;
            let mut f = std::fs::OpenOptions::new().append(true).create(true).open(info.join("exclude"))?;
            std::io::Write::write_all(&mut f, b"\n/CHANGES.md\nnode_modules/\n.env\n.env.*\n.claude/\n.codex/\n.mcp.json\n")?;
        }
        if role == Role::Host && (self.head()?.is_some() || self.remote()?.is_none()) { scaffold(self.folder())? }
        self.set_status(Status::Idle, "");
        Ok(())
    }

    fn git_dir(&self) -> &Path { self.store.dir.parent().unwrap_or(&self.store.dir) }

    // ---- one at a time, and status --------------------------------------------

    /// Waits for the job that runs. The next one starts when the result is dropped.
    pub fn turn(&self) -> Turn<'_> { lock(&self.turn) }

    pub fn fail(&self, e: &Error) { self.set_status(Status::Error, &e.to_string()) }
    fn say(&self, message: impl Into<String>) { lock(&self.info).message = message.into() }
    fn set_status(&self, status: Status, message: &str) {
        { let mut i = lock(&self.info); i.status = status; i.message = message.into(); }
        self.tell(SyncEvent::Change);
    }
    fn tell(&self, e: SyncEvent) { let on = lock(&self.on).clone(); if let Some(on) = on { on(e) } }

    // ---- main loop ------------------------------------------------------------

    /// Saves my edits, pulls, merges, pushes. Returns the outcome; problems land in `info`.
    pub fn sync(&self) -> Status { self.sync_now(&mut self.turn()) }

    fn sync_now(&self, turn: &mut Turn) -> Status {
        let work = |turn: &mut Turn| -> R<Status> {
            if !self.folder().exists() { return fail("The project folder is gone. Did it move, or get a new name? Put it back, or wait a minute and open it again from its new place.") }
            if self.in_merge() { self.set_status(Status::Conflict, "Two people changed the same lines."); return Ok(Status::Conflict) }
            self.set_status(Status::Syncing, "");
            if let Err(e) = self.commit_manual() { self.set_waiting(true)?; return Err(e) }
            let result = self.exchange(turn)?;
            if self.head()?.is_some() { build_changes_file(self.folder(), &self.records())? }
            self.count_unpushed()?;
            let said = self.info().message;
            if result == Status::Idle { lock(&self.info).last_sync = Some(now()) }
            self.set_status(result, if result == Status::Idle { "" } else { &said });
            Ok(result)
        };
        work(turn).unwrap_or_else(|e| { let _ = self.count_unpushed(); self.fail(&e); Status::Error })
    }

    fn exchange(&self, turn: &mut Turn) -> R<Status> {
        for attempt in 0..8 {
            std::thread::sleep(Duration::from_millis(u64::from(random::<1>()[0]) * attempt));
            if !self.fetch()? { return Ok(self.info().status) }
            let merged = self.integrate(turn)?;
            if merged != Status::Idle { return Ok(merged) }
            let Some(head) = self.head()? else { return Ok(Status::Idle) };
            if self.remote()?.as_ref() == Some(&head) { return Ok(Status::Idle) }
            if let Some(bad) = self.outgoing_problem()? { self.say(bad); return Ok(Status::Blocked) }
            if let Some(relay) = &self.relay {
                match relay.push(&self.git, &self.store, &self.remote_ref(), &head) { Ok(false) => continue, Ok(true) => {} Err(e) => return self.explain_relay(e) }
                self.tell(SyncEvent::Pushed);
                return Ok(Status::Idle);
            }
            let push = self.git.soft(&["push", "--porcelain", "origin", &format!("{head}:refs/heads/{}", self.store.get(|d| d.branch.clone()))])?;
            if push.ok() {
                self.git.run(&["update-ref", &self.remote_ref(), &head])?;
                self.tell(SyncEvent::Pushed);
                return Ok(Status::Idle);
            }
            regex!(RACED, r"(?i)\[rejected\]|non-fast-forward|fetch first|cannot lock ref|failed to update ref|incorrect old value");
            let said = format!("{}\n{}", push.text(), push.stderr);
            if !RACED.is_match(&said) { return Ok(self.explain(if push.stderr.is_empty() { &said } else { &push.stderr })) }
        }
        self.say("The repo is busy. Your work is saved here and will be sent soon.");
        Ok(Status::Offline)
    }

    fn explain(&self, stderr: &str) -> Status {
        regex!(TELLING, r"(?i)fatal|error|denied");
        regex!(LOGIN, r"(?i)authentication failed|could not read (username|password)|permission denied|terminal prompts disabled|repository not found|access denied|\b403\b|host key verification");
        regex!(REFUSED, r"(?i)remote rejected|protected branch|pre-receive|hook declined");
        let detail = one_line(stderr.lines().find(|l| TELLING.is_match(l)).unwrap_or(stderr), 300);
        let (status, said) = if LOGIN.is_match(stderr) { (Status::Error, "Git could not log in to the repo. Log in to Git on this PC, then sync again.") }
            else if REFUSED.is_match(stderr) { (Status::Error, "The repo refused the push. Your work is saved here.") }
            else { (Status::Offline, "Can't reach the repo. Your work is saved here and will be sent later.") };
        let mut i = lock(&self.info);
        i.message = format!("{said} ({detail})");
        i.status = status;
        status
    }
    fn explain_relay(&self, e: Error) -> R<Status> {
        let Some(fault) = &e.relay else { return Err(e) };
        let mut i = lock(&self.info);
        i.status = if fault.last { Status::Error } else { Status::Offline };
        i.message = e.to_string();
        Ok(i.status)
    }

    /// false: `info` says why not.
    fn fetch(&self) -> R<bool> {
        let to = self.remote_ref();
        if let Some(relay) = &self.relay { return match relay.pull(&self.git, &self.store, &to) { Ok(()) => Ok(true), Err(e) => self.explain_relay(e).map(|_| false) } }
        let r = self.git.soft(&["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin", &format!("+refs/heads/{}:{to}", self.store.get(|d| d.branch.clone()))])?;
        if r.ok() || r.stderr.to_lowercase().contains("couldn't find remote ref") { return Ok(true) }
        self.explain(&r.stderr);
        Ok(false)
    }

    fn count_unpushed(&self) -> R<()> {
        let (head, remote) = (self.head()?, self.remote()?);
        let n = if head.is_none() || head == remote { 0 } else { self.git.text(&["rev-list", "--count", &if remote.is_some() { format!("{}..HEAD", self.remote_ref()) } else { "HEAD".into() }])?.parse().unwrap_or(0) };
        lock(&self.info).unpushed = n;
        Ok(())
    }

    // ---- saving local work ----------------------------------------------------

    /// Some of my files are not saved yet, so Git has no copy of them. Kept in the state, because a restart must not forget it.
    pub fn waiting(&self) -> bool { self.store.get(|d| d.waiting) }
    fn set_waiting(&self, waiting: bool) -> R<()> { if waiting == self.waiting() { Ok(()) } else { self.store.update(|d| d.waiting = waiting) } }

    /// Stages every file that may sync. Returns the staged paths.
    fn stage(&self, run: bool) -> R<Vec<String>> {
        let candidates: HashSet<String> = self.git.list(&ALL_FILES)?.into_iter().collect();
        let known: HashSet<String> = if candidates.is_empty() { HashSet::new() } else { self.git.list(&["ls-files", "-z"])?.into_iter().collect() };
        let mut tracked: HashMap<String, String> = known.iter().map(|p| (fold_path(p), p.clone())).collect();
        // The server takes only so much at once, so the rest waits for the next sync.
        // Files the team already has go first, then small ones, so code and text rarely wait.
        // shortcut: files staged or saved by hand with Git are not held back, so more than 250 MB of those still gets stuck.
        // Small steps, so one also gets through on a slow line before the time is up. What an AI did stays together if it can.
        let mut left = match &self.relay {
            Some(r) if !candidates.is_empty() => r.max().min(if run { u64::MAX } else { 64 << 20 }) as i64 - self.unsent_bytes()? as i64,
            _ => i64::MAX,
        };
        let mut files: Vec<_> = candidates.into_iter().map(|p| (!known.contains(&p), self.size_of(&p), p)).collect();
        files.sort();
        let (mut skipped, mut add, mut waiting) = (vec![], vec![], false);
        for (_, size, path) in files {
            let problem = self.local_problem(&path, &tracked);
            let waits = problem.is_none() && size > 0 && size as i64 > left;
            waiting |= waits;
            if problem.is_some() || waits { skipped.push(Skipped { path, reason: problem.unwrap_or("waits until the changes before it are sent".into()) }) }
            else { tracked.insert(fold_path(&path), path.clone()); add.push(path); left -= size as i64; }
        }
        skipped.truncate(100);
        lock(&self.info).skipped = skipped;
        if !add.is_empty() { self.git.with(&["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], input(&nul(&add)))?; }
        self.set_waiting(waiting)?;
        // The user may have staged something by hand.
        let head = self.head()?;
        let staged = self.staged(head.as_deref().unwrap_or(EMPTY_TREE))?;
        let (bad, good): (Vec<_>, Vec<_>) = staged.into_iter().partition(|e| e.mode != "000000" && entry_problem(&e.mode, &e.path).is_some());
        if !bad.is_empty() {
            let paths = nul(&bad.into_iter().map(|e| e.path).collect::<Vec<_>>());
            let undo: &[&str] = if head.is_some() { &["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"] } else { &["rm", "-q", "--cached", "--pathspec-from-file=-", "--pathspec-file-nul"] };
            self.git.with(undo, input(&paths))?;
        }
        Ok(good.into_iter().map(|e| e.path).collect())
    }
    fn staged(&self, against: &str) -> R<Vec<Entry>> { Ok(parse_raw(self.git.list(&["diff-index", "--cached", "--raw", "-z", "--no-renames", "--abbrev=40", against])?)) }

    fn size_of(&self, path: &str) -> u64 { std::fs::symlink_metadata(self.folder().join(path)).map_or(0, |m| m.len()) }

    fn local_problem(&self, path: &str, tracked: &HashMap<String, String>) -> Option<String> {
        if path.ends_with('/') { return Some("it is a separate Git repo".into()) }
        if let Some(reason) = blocked_reason(path) { return Some(reason.into()) }
        // Deleted files may sync.
        let Ok(st) = std::fs::symlink_metadata(self.folder().join(path)) else { return None };
        if st.is_symlink() { return Some("links never sync".into()) }
        if !st.is_file() { return Some("not a normal file".into()) }
        if st.len() > MAX_FILE_BYTES { return Some("bigger than 50 MB".into()) }
        tracked.get(&fold_path(path)).filter(|same| *same != path && self.folder().join(same).exists()).map(|same| format!("same name as {same} apart from capitals"))
    }

    /// The full size of everything the others don't have yet. Git may store less, as a difference to something that is not sent.
    fn unsent_bytes(&self) -> R<u64> {
        if self.head()?.is_none() { return Ok(0) }
        let mut args = vec!["rev-list".to_string(), "--objects".into(), "--no-object-names".into(), "HEAD".into()];
        args.extend(self.remote()?.map(|r| format!("^{r}")));
        let ids = self.git.text(&args.iter().map(String::as_str).collect::<Vec<_>>())?;
        if ids.is_empty() { return Ok(0) }
        Ok(self.git.with(&["cat-file", "--batch-check=%(objectsize)"], input(format!("{ids}\n").as_bytes()))?.text().lines().filter_map(|l| l.parse::<u64>().ok()).sum())
    }

    fn by_me(&self, kind: &str, summary: String, files: Vec<String>) -> ChangeRecord {
        let (user, user_id) = self.store.get(|d| (d.name.clone(), d.user_id.clone()));
        ChangeRecord { user, user_id, kind: kind.into(), status: "done".into(), summary, files, ..Default::default() }
    }

    fn commit_manual(&self) -> R<()> {
        // A folder that is still waiting for its first pull has nothing of its own yet.
        if self.head()?.is_none() && self.remote()?.is_some() { return Ok(()) }
        let staged = self.stage(false)?;
        let mut files: Vec<_> = staged.iter().filter(|p| !in_records(p)).cloned().collect();
        if files.is_empty() {
            if !staged.is_empty() { self.git.run(&["commit", "-q", "-m", "Save change records"])?; }
            return Ok(())
        }
        let what = if files.len() == 1 { files[0].clone() } else { format!("{} files", files.len()) };
        files.truncate(1000);
        self.commit_with(stamped(self.by_me("manual", format!("Edited {what} by hand"), files))).map(drop)
    }

    fn commit_with(&self, r: ChangeRecord) -> R<ChangeRecord> {
        let save = || -> R<()> {
            write_record(self.folder(), &r)?;
            self.git.run(&["add", "--", &record_path(&r.id)])?;
            let author = match &r.ai { Some(ai) => format!("{}/{ai}", r.user), None => r.user.clone() };
            let message = format!("[{author}] {}\n", or(one_line(&r.summary, 90), &r.kind));
            self.git.with(&["commit", "-q", "-F", "-", "--cleanup=verbatim"], input(message.as_bytes())).map(drop)
        };
        if let Err(e) = save() {
            // The next sync saves the files with a new record. Two records in one commit can't be undone.
            let _ = std::fs::remove_file(self.folder().join(record_path(&r.id)));
            return Err(e)
        }
        build_changes_file(self.folder(), &self.records())?;
        Ok(r)
    }

    /// Saves what an AI run did, as one commit with its record.
    pub fn commit_run(&self, ai: String, prompt: String, summary: String, status: &str) -> R<()> {
        let _turn = self.turn();
        let mut files: Vec<_> = self.stage(true)?.into_iter().filter(|p| !in_records(p)).collect();
        if files.is_empty() && status == "failed" { return Ok(()) }
        files.truncate(1000);
        self.commit_with(stamped(ChangeRecord { ai: Some(ai), prompt: Some(prompt), status: status.into(), ..self.by_me("ai", summary, files) })).map(drop)
    }

    // ---- taking in other people's work ----------------------------------------

    fn tree(&self, commit: &str) -> R<Vec<Entry>> {
        Ok(self.git.list(&["ls-tree", "-r", "-z", "--full-tree", commit])?.iter().filter_map(|l| {
            let (head, path) = l.split_once('\t')?;
            let mut parts = head.split(' ');
            Some(Entry { mode: parts.next()?.into(), blob: parts.nth(1)?.into(), path: path.into() })
        }).collect())
    }

    fn incoming_problem(&self, turn: &mut Turn, remote: &str) -> R<Option<String>> {
        if turn.as_deref() == Some(remote) { return Ok(None) }
        let problems = tree_problems(&self.tree(remote)?);
        if problems.is_empty() { **turn = Some(remote.into()); return Ok(None) }
        let list = problems.iter().take(5).map(|p| format!("{} ({})", show_hidden(&p.path), p.reason)).collect::<Vec<_>>().join(", ");
        let more = if problems.len() > 5 { format!(" and {} more", problems.len() - 5) } else { String::new() };
        Ok(Some(format!("Pull refused. The shared repo has files that must not sync: {list}{more}. Someone has to remove them from the repo.")))
    }

    fn outgoing_problem(&self) -> R<Option<String>> {
        // Look at every commit, not only the last one: history gets pushed too.
        let range = self.remote()?.map_or("HEAD".into(), |r| format!("{r}..HEAD"));
        let lines = self.git.list(&["log", "-m", "--raw", "-z", "--no-renames", "--abbrev=40", "--format=", &range])?;
        let bad = parse_raw(lines).into_iter().filter(|e| e.mode != "000000").find_map(|e| Some(Skipped { reason: entry_problem(&e.mode, &e.path)?.into(), path: e.path }));
        let first = match bad { Some(b) => Some(b), None => tree_problems(&self.tree("HEAD")?).into_iter().next() };
        Ok(first.map(|b| format!("Push stopped. A saved commit holds something that must not sync: {} ({}). Take it out of your Git history, then sync again.", show_hidden(&b.path), b.reason)))
    }

    fn merge_base(&self, a: &str, b: &str) -> R<Option<String>> { Ok(self.git.soft_text(&["merge-base", a, b])?.lines().next().filter(|l| !l.is_empty()).map(String::from)) }

    fn integrate(&self, turn: &mut Turn) -> R<Status> {
        let (remote, head) = (self.remote()?, self.head()?);
        let nothing_new = match (&remote, &head) { (None, _) => true, (Some(r), Some(h)) => r == h || self.git.ok(&["merge-base", "--is-ancestor", r, h])?, _ => false };
        if nothing_new { *lock(&self.approval) = None; return Ok(Status::Idle) }
        let remote = remote.unwrap_or_default();
        if let Some(problem) = self.incoming_problem(turn, &remote)? { *lock(&self.approval) = None; self.say(problem); return Ok(Status::Blocked) }

        let rejected = self.review_protected(head.as_deref(), &remote)?;
        if self.approval().is_some() { self.say("Instruction files changed. Look at them before they come in."); return Ok(Status::Approval) }

        if let Some(p) = self.untracked_in_way(head.as_deref(), &remote)? {
            self.say(format!("{p} is on your PC but not synced yet, and a teammate changed or added a file with that name. Rename yours, then sync again."));
            return Ok(Status::Blocked)
        }
        let Some(head) = head else { self.git.run(&["reset", "-q", "--hard", &remote])?; return Ok(Status::Idle) };
        let message = format!("Merge teammates' work into {}'s copy", self.store.get(|d| d.name.clone()));
        let mut args = vec!["merge", "--no-edit", "--no-stat", "-q"];
        if !rejected.is_empty() { args.extend(["--no-ff", "--no-commit"]) }
        args.extend(["-m", &message, &remote]);
        let merge = self.git.soft(&args)?;
        if !rejected.is_empty() && self.in_merge() {
            self.keep_mine(&head, &rejected)?;
            if self.unmerged()?.is_empty() { self.git.run(&["commit", "-q", "--no-edit"])?; return Ok(Status::Idle) }
        } else if merge.ok() { return Ok(Status::Idle) }
        let files: Vec<_> = self.unmerged()?.into_keys().collect();
        if files.is_empty() {
            if self.in_merge() { self.git.soft(&["merge", "--abort"])?; }
            return fail(format!("Could not merge: {}", one_line(&if merge.stderr.is_empty() { merge.text() } else { merge.stderr }, 300)))
        }
        let stamp = now().replace([':', '.'], "-");
        self.git.run(&["update-ref", &format!("refs/hivemind/backup/{stamp}-mine"), &head])?;
        self.git.run(&["update-ref", &format!("refs/hivemind/backup/{stamp}-theirs"), &remote])?;
        self.store.update(|d| d.conflict_files = files)?;
        self.say("Two people changed the same lines.");
        Ok(Status::Conflict)
    }

    /// Puts instruction files that need a yes in `approval`. Returns those the user said no to.
    fn review_protected(&self, head: Option<&str>, remote: &str) -> R<Vec<String>> {
        let pick = |c: Option<&str>| -> R<BTreeMap<String, String>> { Ok(match c { Some(c) => self.tree(c)?.into_iter().filter(|e| is_protected(&e.path)).map(|e| (e.path, e.blob)).collect(), None => BTreeMap::new() }) };
        let base_sha = match head { Some(h) => self.merge_base(h, remote)?, None => None };
        let (base, mine, theirs) = (pick(base_sha.as_deref())?, pick(head)?, pick(Some(remote))?);
        let trusted = self.store.get(|d| d.trusted.clone());
        let (mut files, mut keys, mut rejected) = (vec![], vec![], vec![]);
        let gone = "gone".to_string();
        for path in base.keys().chain(theirs.keys().filter(|p| !base.contains_key(*p))) {
            let now = theirs.get(path).unwrap_or(&gone);
            if now == base.get(path).unwrap_or(&gone) || now == mine.get(path).unwrap_or(&gone) { continue }
            let key = format!("{path}:{now}");
            if trusted.contains(&format!("no:{key}")) { rejected.push(path.clone()); continue }
            if trusted.contains(&key) { continue }
            let diff = self.git.text(&["diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", base_sha.as_deref().unwrap_or(EMPTY_TREE), remote, "--", path])?;
            let author = self.git.soft_text(&["log", "-1", "--format=%an", remote, "--", path])?;
            files.push(ApprovalFile { path: show_hidden(path), author: or(one_line(&author, 60), "unknown"), diff: show_hidden(&diff) });
            keys.push(key);
        }
        // Set once at the end, so an open question stays on screen while this looks again.
        *lock(&self.approval) = (!files.is_empty()).then(|| Approval { id: cut(&sha256(keys.join("\n")), 24), initial: head.is_none(), files, keys });
        Ok(rejected)
    }

    /// Answers for exactly the versions shown. A newer version asks again.
    pub fn answer_approval(&self, id: &str, accept: bool) -> R<Status> {
        let mut turn = self.turn();
        let Some(a) = self.approval().filter(|a| a.id == id) else { return fail("These files changed again. Look at the new version.") };
        if !accept && a.initial { return fail("You need these files to get the project.") }
        self.store.update(|d| {
            for k in &a.keys {
                let no = format!("no:{k}");
                let (add, drop) = if accept { (k, &no) } else { (&no, k) };
                d.trusted.retain(|t| t != drop);
                d.trusted.push(add.clone());
            }
            let extra = d.trusted.len().saturating_sub(500);
            d.trusted.drain(..extra);
        })?;
        Ok(self.sync_now(&mut turn))
    }

    fn keep_mine(&self, head: &str, paths: &[String]) -> R<()> {
        for p in paths {
            if self.git.ok(&["cat-file", "-e", &format!("{head}:{p}")])? { self.git.run(&["checkout", "-q", head, "--", p])?; }
            else { self.git.run(&["rm", "-q", "-f", "--ignore-unmatch", "--", p])?; }
        }
        Ok(())
    }

    /// Git would silently replace ignored files, and refuses to merge over a file that still waits to be saved. So look first.
    fn untracked_in_way(&self, head: Option<&str>, remote: &str) -> R<Option<String>> {
        let mine: HashSet<String> = if head.is_some() { self.git.list(&["ls-files", "-z"])?.iter().map(|p| fold_path(p)).collect() } else { HashSet::new() };
        let base = match head { Some(h) => self.merge_base(h, remote)?, None => None }.unwrap_or(EMPTY_TREE.into());
        let unsaved = if head.is_some() { self.git.list(&["ls-files", "-z", "-m"])? } else { vec![] };
        if !unsaved.is_empty() {
            let theirs: HashSet<_> = self.git.list(&["diff-tree", "-r", "-z", "--name-only", "--no-renames", &base, remote])?.into_iter().collect();
            if let Some(both) = unsaved.into_iter().find(|p| theirs.contains(p)) { return Ok(Some(both)) }
        }
        for path in self.git.list(&["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--diff-filter=A", &base, remote])? {
            if mine.contains(&fold_path(&path)) { continue }
            for end in path.match_indices('/').map(|(i, _)| i).chain([path.len()]) {
                let part = &path[..end];
                let Ok(st) = std::fs::symlink_metadata(self.folder().join(part)) else { break };
                if end < path.len() && st.is_dir() { continue }
                // A tracked file turning into a folder is git's business.
                if !mine.contains(&fold_path(part)) { return Ok(Some(part.into())) }
                break
            }
        }
        Ok(None)
    }

    /// Deletes the group, and makes this a project of its own again.
    pub fn leave_group(&self) -> R<()> {
        let _turn = self.turn();
        if self.in_merge() { return fail(SETTLE_FIRST) }
        let Some(relay) = &self.relay else { return fail("This project has no group.") };
        relay.erase()?;
        self.store.update(|d| d.relay = None)?;
        self.git.run(&["remote", "remove", "origin"])?;
        self.git.run(&["update-ref", "-d", &self.remote_ref()]).map(drop)
    }

    // ---- conflicts ------------------------------------------------------------

    pub fn project_name(&self) -> R<String> {
        let url = self.git.soft_text(&["remote", "get-url", "origin"])?;
        let own = one_line(&base_name(self.folder()), 60);
        if self.relay.is_some() || Path::new(&url).is_absolute() { return Ok(own) } // history on this PC: its name means nothing to the user
        Ok(or(one_line(normal_url(&url).rsplit(['/', ':']).next().unwrap_or(""), 60), &own))
    }

    pub fn in_merge(&self) -> bool { self.git_dir().join("MERGE_HEAD").exists() }

    /// A sync saves nothing during a conflict, so Git has no copy of what I changed in other files since then.
    pub fn edited_in_conflict(&self) -> R<bool> {
        let open = self.unmerged()?;
        Ok(self.git.list(&ALL_FILES)?.iter().any(|p| !open.contains_key(p) && self.local_problem(p, &HashMap::new()).is_none()))
    }

    /// Path to stage number to blob.
    fn unmerged(&self) -> R<BTreeMap<String, HashMap<u8, String>>> {
        let mut map = BTreeMap::<String, HashMap<u8, String>>::new();
        for line in self.git.list(&["ls-files", "-u", "-z"])? {
            let Some((head, path)) = line.split_once('\t') else { continue };
            let parts: Vec<_> = head.split(' ').collect();
            if let [_, blob, stage] = parts[..] { map.entry(path.into()).or_default().insert(stage.parse().unwrap_or(0), blob.into()); }
        }
        Ok(map)
    }

    pub fn conflict(&self) -> R<Option<Vec<ConflictFile>>> {
        if !self.in_merge() { return Ok(None) }
        let open = self.unmerged()?;
        let mut paths = self.store.get(|d| d.conflict_files.clone());
        paths.extend(open.keys().filter(|p| !paths.contains(p)).cloned().collect::<Vec<_>>());
        paths.into_iter().map(|path| {
            let stages = open.get(&path);
            let side = |name: &str, stage: u8| -> R<Option<Vec<u8>>> {
                let spec = match stages { Some(s) => match s.get(&stage) { Some(b) => b.clone(), None => return Ok(None) }, None => format!("{name}:{path}") };
                let r = self.git.soft(&["cat-file", "blob", &spec])?;
                Ok(r.ok().then_some(r.stdout))
            };
            let (mine, theirs) = (side("HEAD", 2)?, side("MERGE_HEAD", 3)?);
            let current = std::fs::read(self.folder().join(&path)).ok();
            let binary = [&mine, &theirs].into_iter().flatten().any(|b| b.iter().take(8000).any(|c| *c == 0));
            let show = |b: &Option<Vec<u8>>| b.as_ref().map(|b| if binary { format!("Binary file, {} bytes", b.len()) } else { cut(&String::from_utf8_lossy(b), SHOW_LIMIT) });
            Ok(ConflictFile { resolved: stages.is_none(), binary, mine: show(&mine), theirs: show(&theirs), current: show(&current),
                has_markers: !binary && current.as_ref().is_some_and(|c| MARKERS.is_match(&String::from_utf8_lossy(c))), path })
        }).collect::<R<Vec<_>>>().map(Some)
    }

    /// choice: mine, theirs, current or text
    pub fn resolve(&self, path: &str, choice: &str, text: Option<&str>) -> R<()> {
        let turn = self.turn();
        if !self.in_merge() { return fail(NO_CONFLICT) }
        let Some(stages) = self.unmerged()?.remove(path) else { return fail("That file is already settled.") };
        let file = self.folder().join(path);
        let keep = if choice == "mine" || choice == "theirs" {
            let there = stages.contains_key(&if choice == "mine" { 2 } else { 3 });
            if there { self.git.run(&["checkout", "-q", if choice == "mine" { "--ours" } else { "--theirs" }, "--", path])?; }
            there
        } else {
            if choice == "text" {
                let Some(text) = text else { return fail("No text given.") };
                if let Some(dir) = file.parent() { std::fs::create_dir_all(dir)? }
                std::fs::write(&file, text)?;
            }
            let there = file.exists();
            if there && MARKERS.is_match(&String::from_utf8_lossy(&std::fs::read(&file)?)) { return fail("The file still has conflict marks (<<<<<<< or >>>>>>>).") }
            there
        };
        if keep { self.git.run(&["add", "-f", "--", path])?; } else { self.git.run(&["rm", "-q", "-f", "--", path])?; }
        drop(turn);
        self.tell(SyncEvent::Change);
        Ok(())
    }

    pub fn finish_conflict(&self, helper: Option<Helper>) -> R<Status> {
        let mut turn = self.turn();
        if !self.in_merge() { return fail(NO_CONFLICT) }
        if !self.unmerged()?.is_empty() { return fail("Settle every file first.") }
        self.stage(false)?;
        self.git.run(&["commit", "-q", "--no-edit"])?;
        let files = self.store.get(|d| d.conflict_files.clone());
        let mut summary = format!("Settled a conflict in {}", or(files.join(", "), "the merge"));
        if let Some(h) = &helper { summary += &format!(". {}", h.summary) }
        let (ai, prompt) = helper.map(|h| (h.ai, h.prompt)).unzip();
        self.commit_with(stamped(ChangeRecord { ai, prompt, ..self.by_me("conflict", summary, files) }))?;
        self.store.update(|d| d.conflict_files.clear())?;
        Ok(self.sync_now(&mut turn))
    }

    // ---- change list ----------------------------------------------------------

    pub fn records(&self) -> Vec<ChangeRecord> { read_records(self.folder(), None) }

    /// Records that arrived after a commit.
    pub fn records_since(&self, commit: Option<&str>) -> R<Vec<ChangeRecord>> {
        let head = self.head()?;
        let Some(commit) = commit else { return Ok(self.records()) };
        if head.as_deref() == Some(commit) { return Ok(vec![]) }
        if head.is_none() || self.git.sha(commit)?.is_none() { return Ok(self.records()) }
        let names = self.git.list(&["diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", commit, "HEAD", "--", RECORD_DIR])?;
        Ok(read_records(self.folder(), Some(&names.iter().filter_map(|n| Some(n.strip_prefix(RECORD_DIR)?.trim_start_matches('/').strip_suffix(".json")?.to_string())).collect())))
    }

    fn record_commit(&self, id: &str) -> R<Option<(String, Vec<String>)>> {
        let path = record_path(id);
        if blocked_reason(&path).is_some() { return Ok(None) }
        let commit = self.git.soft_text(&["log", "--no-merges", "--diff-filter=A", "-1", "--format=%H", "HEAD", "--", &path])?;
        if commit.is_empty() { return Ok(None) }
        let all = self.git.list(&["diff-tree", "--root", "-r", "-z", "--name-only", "--no-commit-id", "--no-renames", &commit])?;
        let count = all.len();
        let files: Vec<_> = all.into_iter().filter(|p| !in_records(p)).collect();
        // A fresh start saves old records together with the whole project. Undoing one of them would take everything away.
        Ok((count - files.len() <= 1 && !files.is_empty()).then_some((commit, files)))
    }

    /// The change, and if it can be undone.
    pub fn diff(&self, id: &str) -> R<(String, bool)> {
        let Some((commit, files)) = self.record_commit(id)? else { return Ok((String::new(), false)) };
        let (mut out, mut size) = (vec![], 0);
        for path in &files {
            if size > 1_000_000 { out.push(format!("\n… {} more files not shown", files.len() - out.len())); break }
            let part = self.git.text(&["show", "--format=", "--no-ext-diff", "--no-textconv", "--no-renames", &commit, "--", path])?;
            size += part.len();
            out.push(if part.len() > 200_000 { cut(&part, 200_000) + "\n… cut" } else { part });
        }
        Ok((show_hidden(&out.join("\n")), true))
    }

    pub fn undo(&self, id: &str) -> R<Status> {
        let mut turn = self.turn();
        if self.in_merge() { return fail(SETTLE_FIRST) }
        let Some(((commit, _), original)) = self.record_commit(id)?.zip(self.records().into_iter().find(|r| r.id == id)) else { return fail("This change has nothing to undo.") };
        self.commit_manual()?;
        let cancel = |why: &str| -> R<Status> { self.git.run(&["reset", "-q", "--merge", "HEAD"])?; fail(why) };
        if !self.git.ok(&["revert", "--no-commit", &commit])? { return cancel("Later work changed the same lines, so this can't be undone by itself. Nothing was changed.") }
        self.git.run(&["checkout", "-q", "HEAD", "--", RECORD_DIR])?;
        let staged = self.staged("HEAD")?;
        if staged.is_empty() { return cancel("This change is already undone.") }
        if staged.iter().any(|e| e.mode != "000000" && entry_problem(&e.mode, &e.path).is_some()) { return cancel("Undo would bring back a file that must not sync.") }
        let size: u64 = staged.iter().map(|e| self.size_of(&e.path)).sum();
        if let Some(r) = &self.relay && size + self.unsent_bytes()? > r.max() { return cancel("This would bring back more than the server takes at once. Nothing was changed.") }
        let summary = format!("Undid {}'s change: {}", original.user, one_line(&original.summary, 200));
        self.commit_with(stamped(self.by_me("undo", summary, staged.into_iter().map(|e| e.path).collect())))?;
        Ok(self.sync_now(&mut turn))
    }

    /// A cheap mark that changes when files on disk change. Empty when all is saved.
    pub fn edit_mark(&self) -> R<String> {
        if self.head()?.is_none() || self.in_merge() { return Ok(String::new()) }
        let mut mark = String::new();
        for p in self.git.list(&ALL_FILES)?.iter().filter(|p| !p.ends_with('/') && blocked_reason(p).is_none()) {
            match std::fs::symlink_metadata(self.folder().join(p)) {
                Ok(st) if !st.is_file() || st.len() > MAX_FILE_BYTES => {}
                Ok(st) => mark += &format!("{p}\0{}\0{}\n", st.len(), st.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |t| t.as_nanos())),
                Err(_) => mark += &format!("{p}\0gone\n"),
            }
        }
        Ok(if mark.is_empty() { mark } else { sha256(mark) })
    }
}

fn entry_problem(mode: &str, path: &str) -> Option<&'static str> {
    match mode { "120000" => Some("links never sync"), "160000" => Some("it is a separate Git repo"), "100644" | "100755" => blocked_reason(path), _ => Some("not a normal file") }
}

fn tree_problems(entries: &[Entry]) -> Vec<Skipped> {
    let mut problems = vec![];
    let mut seen = HashMap::<String, &str>::new();
    for e in entries {
        if let Some(reason) = entry_problem(&e.mode, &e.path) { problems.push(Skipped { path: e.path.clone(), reason: reason.into() }); continue }
        // Folders count as well: "Src/a" and "src" can't both exist on Windows or a Mac.
        for end in e.path.match_indices('/').map(|(i, _)| i).chain([e.path.len()]) {
            let real = &e.path[..end];
            let other = *seen.entry(fold_path(real)).or_insert(real);
            if other != real { problems.push(Skipped { path: e.path.clone(), reason: format!("same name as {other} apart from capitals") }); break }
        }
    }
    problems
}

/// Reads `--raw -z` output: ":oldmode newmode oldblob newblob status", then the path.
fn parse_raw(parts: Vec<String>) -> Vec<Entry> {
    regex!(HEAD, r"^\n*:+(?:[0-9]{6} )*?([0-9]{6}) (?:[0-9a-f]{40} )*?([0-9a-f]{40}) [A-Z]");
    let mut entries = vec![];
    let mut parts = parts.into_iter();
    while let Some(p) = parts.next() {
        if let Some(c) = HEAD.captures(&p) && let Some(path) = parts.next() { entries.push(Entry { mode: c[1].into(), blob: c[2].into(), path }) }
    }
    entries
}

fn normal_url(url: &str) -> String { let u = url.trim().replace('\\', "/"); let u = u.trim_end_matches('/'); u.strip_suffix(".git").unwrap_or(u).into() }
pub fn same_repo(a: &str, b: &str) -> bool { normal_url(a) == normal_url(b) }

fn local_branch(git: &Git) -> R<Option<String>> {
    let local = git.soft_text(&["symbolic-ref", "--quiet", "--short", "HEAD"])?;
    Ok((!local.is_empty() && git.sha("HEAD")?.is_some()).then_some(local))
}
fn pick_branch(git: &Git) -> R<String> {
    if let Some(local) = local_branch(git)? { return Ok(local) }
    regex!(REMOTE, r"(?m)^ref: refs/heads/(\S+)\s+HEAD");
    Ok(REMOTE.captures(&git.soft_text(&["ls-remote", "--symref", "origin", "HEAD"])?).map_or("main".into(), |c| c[1].into()))
}
