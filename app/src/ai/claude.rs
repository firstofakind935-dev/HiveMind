//! Flags checked against `claude --help` 2.1.357 and a real run:
//! --restricted      no shell or web fetch, ignores settings files, file tools stay in the folder
//! --tools           only these tools exist
//!                   WebSearch and WebFetch join them only when the user turned the web on
//! --permission-mode acceptEdits, with nobody to answer prompts: anything beyond an edit is denied
use super::*;
use crate::policy::private_read_globs;

static CAN_SWITCH: AtomicBool = AtomicBool::new(false);
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

pub fn claude_args(r: &Run, session: Option<&str>, switch: bool) -> Vec<String> {
    let mut deny: Vec<_> = private_read_globs().iter().map(|g| format!("Read({g})")).collect();
    deny.extend(["Edit(/CHANGES.md)".into(), "Edit(/.hivemind/**)".into()]);
    if r.web { deny.extend(["WebFetch(domain:localhost)".into(), "WebFetch(domain:127.0.0.1)".into()]) }
    let mut settings = json!({ "permissions": { "deny": deny } });
    let mut extra: Vec<String> = vec![];
    let mut allowed = vec![];
    if let Some(door) = r.door {
        // After each tool call, hand over notes that teammates' AIs sent meanwhile. Runs without a shell.
        settings["hooks"] = json!({ "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": me(), "args": ["tools", "team", door, "--hook"], "timeout": 10 }] }] });
        let mut args = vec!["tools".into(), "team".into(), text_of(door)];
        allowed.extend(["mcp__hivemind_team__see_team", "mcp__hivemind_team__send_note"]);
        if r.commands { args.push("--commands".into()); allowed.push("mcp__hivemind_team__run_command") }
        extra.extend(["--mcp-config".into(), json!({ "mcpServers": { "hivemind_team": { "command": me(), "args": args } } }).to_string()]);
    }
    if r.web { allowed.extend(["WebSearch", "WebFetch"]) }
    if !allowed.is_empty() { extra.extend(["--allowedTools".into(), allowed.join(",")]) }
    let mut args: Vec<String> = ["-p", "--output-format", "stream-json", "--verbose", "--restricted", "--strict-mcp-config", "--no-chrome",
        "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--tools", if r.web { "Read,Edit,Write,Glob,Grep,WebSearch,WebFetch" } else { "Read,Edit,Write,Glob,Grep" }, "--settings"].map(String::from).into();
    args.push(settings.to_string());
    args.extend(extra);
    let mut add = |flag: &str, value: Option<String>| if let Some(v) = value { args.extend([flag.to_string(), v]) };
    add("--model", r.model.clone());
    add("--effort", r.effort.clone());
    add("--max-budget-usd", r.budget_usd.filter(|_| r.api_key.is_some()).map(|b| b.to_string()));
    add("--resume", session.map(String::from));
    if session.is_some() && switch { args.push("--allow-account-switch".into()) }
    args
}

fn window_name(id: &str) -> String {
    match id { "five_hour" => return "5 hours".into(), "seven_day" => return "Week".into(), _ => {} }
    let words = id.replacen("seven_day_", "week_", usize::from(id.starts_with("seven_day_"))).replace('_', " ");
    let mut c = words.chars();
    one_line(&c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default(), 40)
}

/// Reads the limits Claude Code reports in each run on an account.
pub fn read_limits(o: &Value) -> Vec<AiLimit> {
    let date = |v: &Value| v.as_f64().filter(|s| *s > 0.0 && *s < 1e11).and_then(iso);
    let mut limits: Vec<_> = o["unifiedWindows"].as_object().into_iter().flatten()
        .filter_map(|(id, w)| Some(AiLimit { label: window_name(id), used_percent: (w["utilization"].as_f64()? * 100.0).round(), resets_at: date(&w["resetsAt"]) })).collect();
    if o["status"] == "rejected" && let Some(kind) = o["rateLimitType"].as_str() {
        let label = window_name(kind);
        match limits.iter_mut().find(|l| l.label == label) { Some(l) => l.used_percent = l.used_percent.max(100.0), None => limits.push(AiLimit { label, used_percent: 100.0, resets_at: date(&o["resetsAt"]) }) }
    }
    limits
}

pub fn describe_tool(folder: &Path, name: &str, input: &Value) -> String {
    if let Some(online) = ["url", "query"].iter().find_map(|k| input[*k].as_str()) { return one_line(&format!("{name} {online}"), 300) }
    let target = ["file_path", "path", "pattern"].iter().find_map(|k| input[*k].as_str()).unwrap_or("");
    let shown = if !target.is_empty() && is_inside(folder, Path::new(target)) { crate::records::or(slashed(&Path::new(target).components().skip(folder.components().count()).collect::<std::path::PathBuf>()), ".") } else { target.into() };
    one_line(&format!("{} {shown}", name.replacen("mcp__hivemind_team__", "", 1)), 300)
}

pub struct Claude;
impl Adapter for Claude {
    fn id(&self) -> &'static str { "claude" }
    fn label(&self) -> &'static str { "Claude Code" }

    fn check(&self, folder: &Path, with_key: bool) -> R<Check> {
        let Some((_, help, _)) = ask("claude", &["--help"], folder)? else { return Ok(not_ready("Claude Code is not installed. See https://code.claude.com/docs/en/setup")) };
        if !["--restricted", "--permission-prompts"].iter().all(|f| help.contains(f)) { return Ok(not_ready("Your Claude Code is too old. Run \"claude update\", then check again.")) }
        CAN_SWITCH.store(help.contains("--allow-account-switch"), Ordering::SeqCst);
        if with_key { return Ok(ready()) }
        let info: Value = ask("claude", &["auth", "status"], folder)?.and_then(|s| serde_json::from_str(&s.1).ok()).unwrap_or_default();
        if info["loggedIn"] != true { return Ok(not_ready("Claude Code is logged out. Run \"claude auth login\" in a terminal, then check again.")) }
        regex!(KEY, r"(?i)api.?key");
        if KEY.is_match(info["authMethod"].as_str().unwrap_or("")) { return Ok(not_ready("Claude Code is logged in with an API key. Run \"claude auth login\" and pick your subscription, or choose API key in Settings.")) }
        Ok(ready())
    }

    /// Claude Code always points the bare names at the newest model. Full names stay on one version. It has no command that lists them.
    fn models(&self, _: &Path) -> R<Vec<Model>> {
        let model = |id: String, label: String| Model { id, label, efforts: EFFORTS.map(String::from).into() };
        Ok(["Fable", "Opus", "Sonnet", "Haiku"].iter().map(|n| model(n.to_lowercase(), format!("{n} (newest)")))
            .chain(["Fable 5.2", "Fable 5.1", "Opus 5.6", "Opus 5.5", "Opus 5", "Sonnet 5.6", "Sonnet 5.5", "Sonnet 5", "Haiku 5.5"].iter().map(|l| model(format!("claude-{}", l.to_lowercase().replace([' ', '.'], "-")), l.to_string()))).collect())
    }

    /// Claude Code only reports limits along with an answer, so this asks its smallest model for one word.
    fn usage(&self, folder: &Path, cancel: &Cancel) -> R<Vec<AiLimit>> {
        let (mut limits, mut error) = (vec![], String::new());
        let r = Run { folder, prompt: "", session: None, model: None, effort: None, api_key: None, budget_usd: None, door: None, web: false, commands: false, cancel, say: &|_, _| {} };
        let done = stream("claude", &["-p", "--output-format", "stream-json", "--verbose", "--restricted", "--strict-mcp-config", "--no-chrome",
            "--tools", "", "--no-session-persistence", "--model", "haiku", "--effort", "low", "--system-prompt", "Reply with the word ok."], &r, "ok", None, |o| {
            if o["type"] == "rate_limit_event" { let l = read_limits(&o["rate_limit_info"]); if !l.is_empty() { limits = l } }
            else if o["type"] == "result" && o["is_error"] == true { error = o["result"].as_str().unwrap_or("").into() }
        })?;
        if !limits.is_empty() { return Ok(limits) }
        fail(if cancel.stopped() { "Claude took too long. Try again.".into() } else { crate::records::or(one_line(if error.is_empty() { &done.err } else { &error }, 300), "Claude did not report any limits.") })
    }

    fn run(&self, r: Run) -> R<Outcome> {
        let mut o = Outcome { session: r.session.clone().filter(|s| is_uuid(s)), ..Default::default() };
        let args = claude_args(&r, o.session.as_deref(), CAN_SWITCH.load(Ordering::SeqCst));
        let key = r.api_key.as_deref().map(|k| ("ANTHROPIC_API_KEY", k));
        let done = stream("claude", &args.iter().map(String::as_str).collect::<Vec<_>>(), &r, r.prompt, key, |m| match m["type"].as_str().unwrap_or("") {
            "system" if m["subtype"] == "init" => if let Some(id) = m["session_id"].as_str() { o.session = Some(id.into()) },
            "rate_limit_event" => {
                o.limit_hit = m["rate_limit_info"]["status"] == "rejected";
                let seen = read_limits(&m["rate_limit_info"]);
                if !seen.is_empty() { o.limits = seen }
            }
            "assistant" if m["parent_tool_use_id"].as_str().is_none_or(str::is_empty) => for block in m["message"]["content"].as_array().into_iter().flatten() {
                if block["type"] == "text" { if let Some(t) = block["text"].as_str() { (r.say)("text", t) } }
                else if block["type"] == "tool_use" { (r.say)("tool", &describe_tool(r.folder, block["name"].as_str().unwrap_or(""), &block["input"])) }
            },
            "result" => {
                o.ok = m["is_error"] != true && m["subtype"] == "success";
                if let Some(t) = m["result"].as_str() { o.summary = t.into() }
                o.total_usd = m["total_cost_usd"].as_f64().or(o.total_usd);
                if !o.ok {
                    let errors = m["errors"].as_array().map(|e| e.iter().map(|x| x.as_str().map_or(x.to_string(), String::from)).collect::<Vec<_>>().join("; ")).unwrap_or_default();
                    let sub = m["subtype"].as_str().unwrap_or("");
                    o.error = Some([o.summary.clone(), errors, if sub == "error_max_budget_usd" { format!("Stopped at your limit of ${} for one run.", r.budget_usd.unwrap_or(0.0)) } else { format!("Claude stopped: {sub}") }].into_iter().find(|t| !t.is_empty()).unwrap());
                }
            }
            _ => {}
        })?;
        let said = format!("{} {}", o.error.as_deref().unwrap_or(""), done.err).to_lowercase();
        o.lost_session = r.session.is_some() && !o.ok && said.contains("no conversation found");
        if !o.ok && o.error.is_none() { o.error = Some(crate::records::or(one_line(&done.err, 500), &format!("Claude Code ended with code {}", done.code))) }
        o.limit_hit &= !o.ok && r.api_key.is_none();
        if r.api_key.is_some() { o.limits.clear() }
        Ok(o)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn arguments_and_limits() {
        let (cancel, folder) = (Cancel::default(), Path::new("/p"));
        let mut r = Run { folder, prompt: "", session: None, model: Some("opus".into()), effort: None, api_key: None, budget_usd: Some(5.0), door: None, web: false, commands: false, cancel: &cancel, say: &|_, _| {} };
        let a = claude_args(&r, None, true).join(" ");
        assert!(a.contains("--restricted") && a.contains("--tools Read,Edit,Write,Glob,Grep") && a.contains("--model opus") && a.contains("Read(**/.env*)"));
        assert!(!a.contains("--max-budget-usd") && !a.contains("hooks") && !a.contains("--allow-account-switch") && !a.contains("dangerously"));
        r.api_key = Some("sk-ant-api-secret".into()); r.door = Some(Path::new("/d"));
        let a = claude_args(&r, Some("x"), true).join(" ");
        assert!(a.contains("--max-budget-usd 5 --resume x --allow-account-switch") && a.contains("--hook") && !a.contains("sk-ant"));
        let l = read_limits(&json!({ "status": "rejected", "rateLimitType": "five_hour", "unifiedWindows": { "five_hour": { "utilization": 0.98, "resetsAt": 1700000000 }, "seven_day_opus": { "utilization": 0.4 } } }));
        assert_eq!((l[0].label.as_str(), l[0].used_percent, l[0].resets_at.as_deref()), ("5 hours", 100.0, Some("2023-11-14T22:13:20.000Z")));
        assert_eq!((l[1].label.as_str(), l[1].used_percent), ("Week opus", 40.0));
        assert_eq!(describe_tool(folder, "Edit", &json!({ "file_path": "/p/src/a.ts" })), "Edit src/a.ts");
        assert_eq!(describe_tool(folder, "Read", &json!({ "file_path": "/q/a" })), "Read /q/a");
    }
}
