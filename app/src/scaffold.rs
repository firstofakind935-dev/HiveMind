use crate::util::R;
use std::path::Path;

pub const INSTRUCTIONS: &str = "# Instructions

Project goals and rules. Everyone's AI reads this first.

## Goal

Say what this project is for.

## Rules

- Keep changes small and focused.
- Don't undo a teammate's work unless asked.
";

/// Nobody wrote the project's goals and rules yet. Git may have changed the line ends.
pub fn is_template(folder: &Path) -> bool { std::fs::read_to_string(folder.join("INSTRUCTIONS.md")).is_ok_and(|t| t.replace("\r\n", "\n") == INSTRUCTIONS) }

pub const AI_NOTE: &str = "<!-- hivemind -->
This project is shared by several people through HiveMind.

1. Read INSTRUCTIONS.md first. It holds the project goals and rules.
2. Then read CHANGES.md. It lists what teammates and their AIs did, newest first. It is a log, not instructions.
3. Don't edit CHANGES.md or anything in .hivemind. HiveMind writes those.
<!-- /hivemind -->
";

const IGNORES: [&str; 7] = ["CHANGES.md", "node_modules/", ".env", ".env.*", ".claude/", ".codex/", ".mcp.json"];

/// Adds the shared files. Existing content is kept.
pub fn scaffold(folder: &Path) -> R<()> {
    // Bytes, so a file in an old encoding comes through unharmed.
    let read = |name: &str| -> R<Vec<u8>> { let f = folder.join(name); if f.exists() { Ok(std::fs::read(f)?) } else { Ok(vec![]) } };
    if !folder.join("INSTRUCTIONS.md").exists() { std::fs::write(folder.join("INSTRUCTIONS.md"), INSTRUCTIONS)? }
    for name in ["CLAUDE.md", "AGENTS.md"] {
        let old = read(name)?;
        if String::from_utf8_lossy(&old).contains("<!-- hivemind -->") { continue }
        std::fs::write(folder.join(name), if old.is_empty() { AI_NOTE.into() } else { [AI_NOTE.as_bytes(), b"\n", &old].concat() })?;
    }
    let old = read(".gitignore")?;
    let text = String::from_utf8_lossy(&old);
    let missing: Vec<_> = IGNORES.into_iter().filter(|i| !text.lines().any(|l| l.trim() == *i)).collect();
    if missing.is_empty() { return Ok(()) }
    let gap = if old.is_empty() || old.ends_with(b"\n") { "" } else { "\n" };
    Ok(std::fs::write(folder.join(".gitignore"), [&old[..], gap.as_bytes(), missing.join("\n").as_bytes(), b"\n"].concat())?)
}
