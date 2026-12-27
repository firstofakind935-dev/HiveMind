use crate::util::*;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, mpsc};
use std::time::Duration;

/// Settings that keep a repo from running programs or changing how HiveMind reads it.
const SAFE_CONFIG: [&str; 15] = [
    "core.hooksPath=/dev/null", "core.fsmonitor=false", "core.quotePath=false", "core.longpaths=true",
    "commit.gpgSign=false", "merge.directoryRenames=false", "merge.autoStash=false", "merge.verifySignatures=false",
    "rerere.enabled=false", "submodule.recurse=false", "fetch.recurseSubmodules=false", "push.followTags=false",
    "gc.auto=0", "advice.detachedHead=false", "color.ui=false",
];

pub struct GitResult { pub code: i32, pub stdout: Vec<u8>, pub stderr: String }
impl GitResult {
    pub fn ok(&self) -> bool { self.code == 0 }
    pub fn text(&self) -> String { String::from_utf8_lossy(&self.stdout).trim().to_string() }
}
#[derive(Default)]
pub struct Opt<'a> { pub input: &'a [u8], pub soft: bool, pub seconds: u64, pub env: &'a [(&'a str, &'a str)] }
/// Hands the result back even when Git says no.
pub const SOFT: Opt = Opt { input: b"", soft: true, seconds: 0, env: &[] };
pub fn input(data: &[u8]) -> Opt<'_> { Opt { input: data, ..Default::default() } }

pub struct Git { pub folder: PathBuf, identity: Option<(String, String)>, program: Mutex<Option<Program>> }

impl Git {
    pub fn new(folder: impl Into<PathBuf>, identity: Option<(String, String)>) -> Self { Git { folder: folder.into(), identity, program: Mutex::new(None) } }

    pub fn with(&self, args: &[&str], o: Opt) -> R<GitResult> {
        #[cfg(feature = "bridge")] if std::env::var("HIVEMIND_TEST_GIT_FAILS").is_ok_and(|step| args[0] == step && (step == "commit" || args.contains(&"--") || args.iter().any(|a| a.starts_with("--pathspec")))) { return fail("busy") }
        let program = lock(&self.program).get_or_insert_with(|| find_program("git", Some(&self.folder)).unwrap_or(Program { file: PathBuf::new(), args: vec![] })).clone();
        if program.file.as_os_str().is_empty() { *lock(&self.program) = None; return fail("Git is not installed. Get it from https://git-scm.com and start HiveMind again.") }
        let mut c = program.command();
        for s in SAFE_CONFIG { c.args(["-c", s]); }
        if let Some((name, email)) = &self.identity { c.args(["-c", &format!("user.name={name}"), "-c", &format!("user.email={email}")]); }
        c.args(args).current_dir(&self.folder)
            .envs([("LC_ALL", "C"), ("LANGUAGE", "C"), ("GIT_TERMINAL_PROMPT", "0"), ("GIT_ALLOW_PROTOCOL", "file:https:http:ssh"),
                ("GIT_EDITOR", "true"), ("GIT_MERGE_AUTOEDIT", "no"), ("GIT_LITERAL_PATHSPECS", "1")])
            .envs(o.env.iter().copied()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        // These would point git at another repo or program.
        for k in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_EXTERNAL_DIFF"] { c.env_remove(k); }
        let mut child = c.spawn().map_err(|e| err(format!("Could not run git: {e}")))?;
        let (mut stdin, mut out, mut errs) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
        let (done, wait) = mpsc::channel();
        let (code, stdout, stderr) = std::thread::scope(|s| {
            // git may close early; its exit code says why
            s.spawn(move || { let _ = stdin.write_all(o.input); });
            let stderr = s.spawn(move || { let mut b = vec![]; let _ = errs.read_to_end(&mut b); b });
            let stdout = s.spawn(move || { let mut b = vec![]; let _ = out.read_to_end(&mut b); let _ = done.send(()); b });
            let late = wait.recv_timeout(Duration::from_secs(if o.seconds == 0 { 120 } else { o.seconds })) == Err(mpsc::RecvTimeoutError::Timeout);
            if late { let _ = child.kill(); }
            let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
            let (stdout, stderr) = (stdout.join().unwrap_or_default(), stderr.join().unwrap_or_default());
            if late { (124, stdout, "git timed out".into()) } else { (code, stdout, scrub(String::from_utf8_lossy(&stderr).trim())) }
        });
        let result = GitResult { code, stdout, stderr };
        if result.ok() || o.soft { return Ok(result) }
        let said = if result.stderr.is_empty() { scrub(&result.text()) } else { result.stderr };
        fail(format!("git {} failed: {}", args[0], if said.is_empty() { format!("code {code}") } else { said }))
    }

    pub fn run(&self, args: &[&str]) -> R<GitResult> { self.with(args, Opt::default()) }
    pub fn soft(&self, args: &[&str]) -> R<GitResult> { self.with(args, SOFT) }
    pub fn text(&self, args: &[&str]) -> R<String> { Ok(self.run(args)?.text()) }
    pub fn soft_text(&self, args: &[&str]) -> R<String> { Ok(self.soft(args)?.text()) }
    pub fn ok(&self, args: &[&str]) -> R<bool> { Ok(self.soft(args)?.ok()) }
    /// Splits NUL-separated output, the only form that is safe for odd file names.
    pub fn list(&self, args: &[&str]) -> R<Vec<String>> { Ok(self.run(args)?.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect()) }

    /// None means "ask git": linked worktrees and other storage formats.
    fn read_ref(&self, name: &str, depth: u8) -> Option<Option<String>> {
        let dir = self.folder.join(".git");
        if depth > 3 || !dir.is_dir() || dir.join("reftable").exists() { return None }
        if let Ok(text) = std::fs::read_to_string(dir.join(name)) {
            let text = text.trim();
            if is_hex(text, 40..=40) { return Some(Some(text.into())) }
            let next = text.strip_prefix("ref: ").filter(|n| n.starts_with("refs/") && !n.contains(char::is_whitespace))?;
            return self.read_ref(next, depth + 1);
        }
        if name == "HEAD" { return None }
        let packed = std::fs::read_to_string(dir.join("packed-refs")).unwrap_or_default();
        Some(packed.lines().find(|l| l.strip_suffix(name).is_some_and(|l| l.ends_with(' '))).and_then(|l| l.get(..40)).map(String::from))
    }

    /// Commit id for a ref, or None. Reads the ref file when it can, since starting git is slow on Windows.
    pub fn sha(&self, name: &str) -> R<Option<String>> {
        if (name == "HEAD" || name.starts_with("refs/")) && let Some(quick) = self.read_ref(name, 0) { return Ok(quick) }
        let r = self.soft(&["rev-parse", "--verify", "--quiet", &format!("{name}^{{commit}}")])?;
        Ok(r.ok().then(|| r.text()))
    }
}

pub fn nul(paths: &[String]) -> Vec<u8> { paths.join("\0").into_bytes() }
pub fn has_git(folder: &Path) -> bool { folder.join(".git").exists() }
