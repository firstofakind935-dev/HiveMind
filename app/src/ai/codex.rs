//! Flags checked against `codex exec --help` 0.180.0. With the shell off, Codex reads and edits
//! through HiveMind's file tools. Its own patch tool stays blocked by the read-only sandbox.
use super::*;
use crate::records::or;

/// Features that run commands, reach outside the folder, or start other agents.
const OFF: [&str; 19] = [
    "shell_tool", "unified_exec", "view_image", "apps", "plugins", "remote_plugin", "hooks", "multi_agent", "goals", "sleep_tool", "tool_suggest",
    "skill_mcp_dependency_install", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "in_app_browser", "computer_use", "image_generation", "worktrees",
];
/// Older versions take the effort only as a config value.
static EFFORT_FLAG: AtomicBool = AtomicBool::new(true);
/// These start other agents or long goals, which HiveMind turns off.
const NO_EFFORT: [&str; 2] = ["ultra", "persistent"];
const HOW: &str = "Work on this project with the hivemind_files tools: list_files, read_file, search_files, write_file, edit_file, delete_file.
They are the only way to read or change files here. There is no built-in shell, and apply_patch is blocked.

";
const NO_SHELL_SWITCH: &str = "This Codex version can't run with its shell off.";

pub fn codex_args(r: &Run, features: &[String], session: Option<&str>, effort_flag: bool) -> Vec<String> {
    let toml = |s: &str| json!(s).to_string(); // JSON strings are valid TOML strings
    let server = |name: &str, args: &[String]| -> Vec<String> {
        [format!("command={}", toml(&me())), format!("args=[{}]", args.iter().map(|a| toml(a)).collect::<Vec<_>>().join(", ")), "required=true".into(), "default_tools_approval_mode=\"approve\"".into()]
            .into_iter().flat_map(|line| ["-c".into(), format!("mcp_servers.{name}.{line}")]).collect()
    };
    let mut a: Vec<String> = ["exec", "--json", "--sandbox", "read-only", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--web-search", if r.web { "live" } else { "disabled" }].map(String::from).into();
    for f in OFF.iter().filter(|f| features.iter().any(|x| x == *f)) { a.extend(["--disable".into(), f.to_string()]) }
    a.extend(["-c".into(), "approval_policy=\"never\"".into()]);
    if let Some(m) = &r.model { a.extend(["--model".into(), m.clone()]) }
    if let Some(e) = &r.effort { a.extend(if effort_flag { ["--effort".into(), e.clone()] } else { ["-c".into(), format!("model_reasoning_effort={}", toml(e))] }) }
    let door = r.door.map(text_of);
    let mut files = vec!["tools".into(), "files".into(), text_of(r.folder)];
    files.extend(door.clone());
    a.extend(server("hivemind_files", &files));
    if let Some(d) = door {
        let mut team = vec!["tools".into(), "team".into(), d];
        if r.commands { team.push("--commands".into()) }
        a.extend(server("hivemind_team", &team));
        // Codex gives up on a tool after a minute, but a user may need longer to say yes.
        if r.commands { a.extend(["-c".into(), "mcp_servers.hivemind_team.tool_timeout_sec=960".into()]) }
    }
    if let Some(s) = session { a.extend(["resume".into(), s.into()]) }
    a.push("-".into());
    a
}

fn text(v: &Value, max: usize) -> String { one_line(v.as_str().unwrap_or(""), max) }

pub fn read_models(answer: &Value) -> Vec<Model> {
    answer["data"].as_array().into_iter().flatten().filter(|m| m["hidden"] != true && m["model"].is_string()).map(|m| Model {
        id: text(&m["model"], 80), label: or(text(&m["displayName"], 60), &text(&m["model"], 60)),
        efforts: m["supportedReasoningEfforts"].as_array().into_iter().flatten().map(|e| text(&e["reasoningEffort"], 20)).filter(|e| !e.is_empty() && !NO_EFFORT.contains(&e.as_str())).collect(),
    }).collect()
}

/// Reads the answer to "account/rateLimits/read".
pub fn read_limits(o: &Value) -> Vec<AiLimit> {
    let main = &o["rateLimits"];
    let others = o["rateLimitsByLimitId"].as_object().into_iter().flatten().map(|(_, b)| b).filter(|b| !b.is_null() && b["limitId"] != main["limitId"]);
    let mut limits = vec![];
    for (first, b) in std::iter::once((true, main)).chain(others.map(|b| (false, b))) {
        for w in [&b["primary"], &b["secondary"]] {
            let Some(used) = w["usedPercent"].as_f64() else { continue };
            let mins = w["windowDurationMins"].as_f64().unwrap_or(0.0);
            let span = if mins == 10080.0 { "Week".into() } else if mins >= 2880.0 { format!("{} days", (mins / 1440.0).round()) } else if mins > 0.0 { format!("{} hours", (mins / 60.0).round().max(1.0)) } else { "Limit".into() };
            let name = if first { String::new() } else { text(if b["limitName"].is_null() { &b["limitId"] } else { &b["limitName"] }, 40) };
            limits.push(AiLimit { label: if name.is_empty() { span } else { format!("{name}, {}", span.to_lowercase()) }, used_percent: used.round(), resets_at: w["resetsAt"].as_f64().filter(|s| *s > 0.0 && *s < 1e11).and_then(iso) });
        }
    }
    limits
}

fn features(folder: &Path) -> R<Vec<String>> {
    Ok(ask("codex", &["features", "list"], folder)?.map(|s| s.1.lines().filter_map(|l| l.split_whitespace().next().map(String::from)).collect()).unwrap_or_default())
}

pub struct Codex;
impl Adapter for Codex {
    fn id(&self) -> &'static str { "codex" }
    fn label(&self) -> &'static str { "Codex" }

    fn check(&self, folder: &Path, with_key: bool) -> R<Check> {
        let Some((_, help, _)) = ask("codex", &["exec", "--help"], folder)? else { return Ok(not_ready("Codex is not installed. Run \"npm install -g @openai/codex\", then check again.")) };
        EFFORT_FLAG.store(help.contains("--effort"), Ordering::SeqCst);
        if !["--ignore-user-config", "--ignore-rules", "--web-search", "--disable"].iter().all(|f| help.contains(f)) || !features(folder)?.iter().any(|f| f == "shell_tool") { return Ok(not_ready("This Codex version can't run with its shell off. Update Codex, then check again.")) }
        if with_key { return Ok(ready()) }
        let Some((0, out, errs)) = ask("codex", &["login", "status"], folder)? else { return Ok(not_ready("Codex is logged out. Run \"codex login\" in a terminal, then check again.")) };
        if format!("{out} {errs}").to_lowercase().contains("api key") { return Ok(not_ready("Codex is logged in with an API key. Run \"codex logout\", then \"codex login\" with your ChatGPT account, or choose API key in Settings.")) }
        Ok(ready())
    }

    fn models(&self, folder: &Path) -> R<Vec<Model>> { Ok(read_models(&rpc("codex", &["app-server"], folder, "model/list", json!({ "limit": 100 }), &Cancel::after(20))?)) }
    fn usage_is_free(&self) -> bool { true }
    fn usage(&self, folder: &Path, cancel: &Cancel) -> R<Vec<AiLimit>> { Ok(read_limits(&rpc("codex", &["app-server"], folder, "account/rateLimits/read", json!({}), cancel)?)) }

    fn run(&self, r: Run) -> R<Outcome> {
        let known = features(r.folder)?;
        if !known.iter().any(|f| f == "shell_tool") { return Ok(Outcome { session: r.session, error: Some(NO_SHELL_SWITCH.into()), ..Default::default() }) }
        let mut o = Outcome { session: r.session.clone().filter(|s| is_uuid(s)), ..Default::default() };
        let mut finished = false;
        let args = codex_args(&r, &known, o.session.as_deref(), EFFORT_FLAG.load(Ordering::SeqCst));
        let done = stream("codex", &args.iter().map(String::as_str).collect::<Vec<_>>(), &r, &format!("{HOW}{}", r.prompt), r.api_key.as_deref().map(|k| ("CODEX_API_KEY", k)), |m| match m["type"].as_str().unwrap_or("") {
            "thread.started" => if let Some(id) = m["thread_id"].as_str() { o.session = Some(id.into()) },
            "item.completed" => {
                let item = &m["item"];
                match item["type"].as_str().unwrap_or("") {
                    "agent_message" => if let Some(t) = item["text"].as_str() { o.summary = t.into(); (r.say)("text", t) },
                    "mcp_tool_call" => { let a = &item["arguments"]; (r.say)("tool", &one_line(&format!("{} {}", item["tool"].as_str().unwrap_or(""), a["path"].as_str().or(a["text"].as_str()).unwrap_or("")), 300)) }
                    "web_search" => (r.say)("tool", &one_line(&format!("web_search {}", item["query"].as_str().unwrap_or("")), 300)),
                    "error" if item["severity"] != "warning" => if let Some(t) = item["message"].as_str() { (r.say)("error", t) },
                    _ => {}
                }
            }
            "turn.completed" => { finished = true; if let Some((i, t)) = m["usage"]["input_tokens"].as_f64().zip(m["usage"]["output_tokens"].as_f64()) { o.total_tokens = Some(i + t) } }
            "turn.failed" => o.error = Some(m["error"]["message"].as_str().unwrap_or("Codex failed").into()),
            "error" => if let Some(t) = m["message"].as_str() { o.error = Some(t.into()) },
            _ => {}
        })?;
        regex!(LOST, r"(?i)no (rollout|session|thread|conversation|saved)|not found");
        regex!(LIMIT, r"(?i)hit your usage limit|usage limit has been reached");
        o.ok = finished && done.code == 0;
        let error = o.error.take();
        let said = error.clone().unwrap_or_default();
        o.lost_session = r.session.is_some() && !o.ok && o.summary.is_empty() && LOST.is_match(&format!("{said} {}", done.err));
        o.limit_hit = !o.ok && r.api_key.is_none() && LIMIT.is_match(&said);
        if !o.ok { o.error = error.or_else(|| Some(or(one_line(&done.err, 500), &format!("Codex ended with code {}", done.code)))) }
        Ok(o)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn arguments_models_and_limits() {
        let cancel = Cancel::default();
        let r = Run { folder: Path::new("/a \"b\""), prompt: "", session: None, model: None, effort: Some("high".into()), api_key: Some("sk-secret".into()), budget_usd: None, door: Some(Path::new("/d")), web: false, commands: false, cancel: &cancel, say: &|_, _| {} };
        let a = codex_args(&r, &["shell_tool".into(), "new_thing".into()], Some("s1"), false).join(" ");
        assert!(a.contains("--sandbox read-only") && a.contains("--disable shell_tool") && !a.contains("new_thing") && !a.contains("unified_exec") && a.contains("model_reasoning_effort=\"high\""));
        assert!(a.contains(r#""/a \"b\"", "/d"]"#) && a.ends_with("resume s1 -") && !a.contains("sk-secret") && !a.contains("bypass"));
        let m = read_models(&json!({ "data": [{ "model": "a", "displayName": "A", "supportedReasoningEfforts": [{ "reasoningEffort": "low" }, { "reasoningEffort": "ultra" }] }, { "model": "b", "hidden": true }] }));
        assert_eq!((m.len(), m[0].label.as_str(), m[0].efforts.join(",")), (1, "A", "low".into()));
        let l = read_limits(&json!({ "rateLimits": { "limitId": "x", "primary": { "usedPercent": 12.4, "windowDurationMins": 300 }, "secondary": { "usedPercent": 5, "windowDurationMins": 10080 } }, "rateLimitsByLimitId": { "x": { "limitId": "x" }, "y": { "limitId": "y", "limitName": "Spark", "primary": { "usedPercent": 1, "windowDurationMins": 10080 } } } }));
        assert_eq!(l.iter().map(|l| l.label.as_str()).collect::<Vec<_>>(), ["5 hours", "Week", "Spark, week"]);
        assert_eq!(l[0].used_percent, 12.0);
    }
}
