//! Which paths may move between computers. Used on commit, push and pull, and by the file tools.
//! Comparisons ignore case and invisible characters, because Windows and macOS do.
use crate::util::regex;
use unicode_normalization::UnicodeNormalization;

const BLOCKED_DIRS: [&str; 8] = [".claude", ".codex", ".agents", ".git", ".ssh", ".aws", ".gnupg", "node_modules"];
const BLOCKED_NAMES: [&str; 17] = [
    ".mcp.json", ".claude.json", "claude.local.md", "agents.override.md", ".gitmodules", ".lfsconfig",
    ".netrc", "_netrc", ".npmrc", ".pypirc", ".git-credentials",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ecdsa_sk", "id_ed25519_sk",
];
const KEY_ENDINGS: [&str; 8] = ["pem", "key", "p12", "pfx", "ppk", "jks", "keystore", "kdbx"];
regex!(BLOCKED_ENV, r"^\.env($|[^a-z0-9]|rc$)|\.env$");
// Windows short names such as CLAUDE~1 can point at a blocked folder.
regex!(SHORT_NAME, r"^[^~]{1,6}~[0-9]+(\.|$)");
regex!(WINDOWS_RESERVED, r"^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)");
regex!(RECORD_NAME, r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9-]+Z-[a-z0-9-]{1,40}-[a-f0-9]{8,32}\.json$");

pub const RECORD_DIR: &str = ".hivemind/changes";
pub const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;

fn invisible(c: char) -> bool {
    matches!(c, '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}' | '\u{180b}'..='\u{180f}' | '\u{200b}'..='\u{200f}'
        | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{fe00}'..='\u{fe0f}' | '\u{feff}')
}
fn bad_char(c: char) -> bool { matches!(c, '\0'..='\x1f' | '\x7f' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*' | '\u{fffd}') }

fn fold_segment(s: &str) -> String {
    let plain: String = s.nfkc().filter(|c| !invisible(*c)).collect();
    plain.to_lowercase().nfkc().collect::<String>().trim_end_matches(['.', ' ']).to_string()
}
pub fn fold_path(path: &str) -> String { path.split('/').map(fold_segment).collect::<Vec<_>>().join("/") }
pub fn is_record_name(name: &str) -> bool { RECORD_NAME.is_match(name) }
pub fn in_records(path: &str) -> bool { path.strip_prefix(RECORD_DIR).is_some_and(|p| p.starts_with('/')) }

/// Returns why a project-relative, forward-slash path may not sync, or None when it may.
pub fn blocked_reason(path: &str) -> Option<&'static str> {
    if path.is_empty() || path.starts_with('/') || path.encode_utf16().count() > 1000 { return Some("path is outside the folder") }
    for raw in path.split('/') {
        if matches!(raw, "" | "." | "..") { return Some("path is outside the folder") }
        if raw.contains(bad_char) || raw.ends_with(['.', ' ']) { return Some("name does not work on every computer") }
        let s = fold_segment(raw);
        if s.is_empty() || WINDOWS_RESERVED.is_match(&s) { return Some("name does not work on every computer") }
        if SHORT_NAME.is_match(&s) { return Some("Windows short names can hide a blocked folder") }
        if BLOCKED_DIRS.contains(&s.as_str()) { return Some(if s == "node_modules" { "node_modules never syncs" } else { "private settings never sync" }) }
        if BLOCKED_NAMES.contains(&s.as_str()) { return Some("private settings and keys never sync") }
        if BLOCKED_ENV.is_match(&s) { return Some(".env files never sync") }
        if s.rsplit_once('.').is_some_and(|(_, end)| KEY_ENDINGS.contains(&end)) { return Some("key files never sync") }
    }
    let folded = fold_path(path);
    if folded == "changes.md" { return Some("CHANGES.md is built on each computer") }
    if (folded == ".hivemind" || folded.starts_with(".hivemind/")) && !(in_records(path) && is_record_name(&path[RECORD_DIR.len() + 1..])) { return Some("only change records belong in .hivemind") }
    None
}

/// Files that steer an AI. Changes from other people need a yes first.
pub fn is_protected(path: &str) -> bool {
    let folded = fold_path(path);
    folded == "instructions.md" || matches!(folded.rsplit('/').next(), Some("claude.md" | "agents.md"))
}

/// Read rules for Claude Code, so secrets on this PC don't end up in the shared console. Made from the lists above.
pub fn private_read_globs() -> Vec<String> {
    let mut all = vec!["**/.env*".to_string(), "**/*.env".into()];
    all.extend(KEY_ENDINGS.iter().map(|e| format!("**/*.{e}")));
    all.extend(BLOCKED_NAMES.iter().map(|n| format!("**/{n}")));
    all.extend(BLOCKED_DIRS.iter().filter(|d| **d != "node_modules").map(|d| format!("**/{d}/**")));
    all
}
