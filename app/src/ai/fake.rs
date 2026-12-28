//! A pretend AI for tests and for trying the app. It obeys lines in the user's request:
//!   write <file> <text>   delete <file>   wait <ms>   fail   limit   note <text>   team   run <command>
//! "limit" acts like an account that ran out, unless an API key pays.
use super::*;
use crate::team::ask_app;

fn limits(used: f64) -> Vec<AiLimit> { vec![AiLimit { label: "5 hours".into(), used_percent: used, resets_at: iso(now_ms() as f64 / 1000.0 + 10_800.0) }, AiLimit { label: "Week".into(), used_percent: 40.0, resets_at: None }] }

pub struct Fake;
impl Adapter for Fake {
    fn id(&self) -> &'static str { "fake" }
    fn label(&self) -> &'static str { "Fake AI" }
    fn check(&self, _: &Path, _: bool) -> R<Check> { Ok(ready()) }
    fn models(&self, _: &Path) -> R<Vec<Model>> { Ok([("fast", "Fast", vec!["low", "high"]), ("smart", "Smart", vec!["low", "high", "max"])].map(|(id, label, e)| Model { id: id.into(), label: label.into(), efforts: e.into_iter().map(String::from).collect() }).into()) }
    fn usage(&self, _: &Path, _: &Cancel) -> R<Vec<AiLimit>> { Ok(limits(10.0)) }
    fn run(&self, r: Run) -> R<Outcome> {
        let session = r.session.clone().or_else(|| Some(new_id::<8>()));
        let bad = |why: &str, limit_hit| Ok(Outcome { session: session.clone(), error: Some(why.into()), limit_hit, ..Default::default() });
        let request = r.prompt.rsplit_once("<request>").map_or("", |(_, t)| t.rsplit_once("</request>").map_or(t, |(t, _)| t));
        (r.say)("text", "Working on it.");
        let mut count = 0;
        for line in request.lines().map(str::trim) {
            if r.cancel.stopped() { break }
            let (verb, rest) = line.split_once(' ').unwrap_or((line, ""));
            match verb {
                "fail" => return bad("Told to fail", false),
                "limit" if r.api_key.is_none() => return bad("You've hit your limit", true),
                "note" => if let Some(d) = r.door { (r.say)("text", &ask_app(d, "send_note", &json!({ "text": rest }))?) },
                "team" => if let Some(d) = r.door { (r.say)("text", &ask_app(d, "see_team", &json!({}))?) },
                "run" => if let Some(d) = r.door { (r.say)("text", &ask_app(d, "run_command", &json!({ "command": rest })).unwrap_or_else(|e| e.to_string())) },
                "wait" => for _ in 0..rest.parse::<u64>().unwrap_or(0) / 10 { if r.cancel.stopped() { break } std::thread::sleep(Duration::from_millis(10)) },
                "write" | "delete" => {
                    let (path, text) = rest.split_once(' ').unwrap_or((rest, ""));
                    let file = resolve(r.folder, path);
                    if !is_inside(r.folder, &file) { return bad("Outside the folder", false) }
                    (r.say)("tool", &format!("{verb} {path}"));
                    if verb == "delete" { let _ = std::fs::remove_file(&file); } else { std::fs::create_dir_all(file.parent().unwrap())?; std::fs::write(&file, text.replace("\\n", "\n") + "\n")?; }
                    count += 1;
                }
                _ => {}
            }
        }
        let notes = r.door.and_then(|d| ask_app(d, "take_notes", &json!({})).ok()).unwrap_or_default();
        if !notes.is_empty() { (r.say)("text", &notes) }
        let summary = format!("Changed {count} file{}.", if count == 1 { "" } else { "s" });
        (r.say)("text", &summary);
        Ok(Outcome { ok: true, summary, session, limits: if r.api_key.is_some() { vec![] } else { limits(20.0) }, total_usd: Some(0.25), ..Default::default() })
    }
}
