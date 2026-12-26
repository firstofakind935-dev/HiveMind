use crate::ai::Adapters;
use crate::app::{HiveApp, Way};
use crate::live::*;
use crate::relay::Relay;
use crate::state::Joined;
use crate::sync::{Role, SyncEngine};
use crate::util::*;
use serde_json::Value;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub enum Start {
    /// any_port: take another port when this one is busy.
    Host { repo: String, bind: String, port: u16, new_code: bool, any_port: bool },
    Join { repo: String, address: String, code: String },
    Open { home: Option<PathBuf> },
    /// Through a HiveMind server. The group exists already, and this person is in it.
    Relay { relay: Arc<Relay>, role: Role },
}

/// notes are for the terminal.
pub struct Session { pub app: Arc<HiveApp>, pub notes: Vec<String>, hub: Option<Hub> }
impl Session { pub fn close(self) { self.app.close(); drop(self.hub) } }

fn wrap(h: &str) -> String { if h.contains(':') { format!("[{h}]") } else { h.into() } }

/// Opens one project, with the live server when this PC hosts. The caller still has to start the app.
pub fn open_session(folder: &Path, name: &str, start: Start, adapters: Adapters) -> R<Session> {
    let through = |engine: SyncEngine, relay: Arc<Relay>| {
        let way = Way { mode: "relay", live: Some(Live::server(relay)), address: Some("HiveMind server".into()), ..Default::default() };
        Session { app: HiveApp::new(engine, adapters.clone(), way), notes: vec!["\nConnected through the HiveMind server".into()], hub: None }
    };
    match start {
        Start::Relay { relay, role } => Ok(through(SyncEngine::open(folder, name, role, None, Some(relay.clone()))?, relay)),
        Start::Open { home } => {
            if let Some((group, member)) = saved_relay(folder) {
                let relay = Arc::new(Relay::open(&group, &member, home.as_deref())?);
                let engine = SyncEngine::open(folder, name, Role::Open, None, Some(relay.clone()))?;
                // A new name can wait until the server is back.
                let (r, name) = (relay.clone(), engine.store.get(|d| d.name.clone()));
                std::thread::spawn(move || r.refresh().and_then(|_| r.set_name(&name)));
                return Ok(through(engine, relay));
            }
            let engine = SyncEngine::open(folder, name, Role::Open, None, None)?;
            let (joined, hosted, me, id) = engine.store.get(|d| (d.joined.clone(), d.host_code.is_some(), d.name.clone(), d.user_id.clone()));
            let mut notes = vec![];
            let way = match joined {
                Some(j) => Way { mode: "guest", live: Some(Live::host(live_url(&j.address)?, &j.code, &me, &id)), address: Some(j.address), ..Default::default() },
                None => { if hosted { notes.push("Opened without the live server. Use \"hivemind host\" to start it.".into()) } Way::default() }
            };
            Ok(Session { app: HiveApp::new(engine, adapters, way), notes, hub: None })
        }
        Start::Join { repo, address, code } => {
            let url = live_url(&address)?;
            let mut notes = vec![];
            match probe(&url, &code, name) {
                "refused" => return fail("The host refused that join code. Check it, or wait a minute after several tries."),
                "offline" => notes.push("The host is offline. Joining through the repo; the live console starts when they are back.".into()),
                _ => {}
            }
            let engine = SyncEngine::open(folder, name, Role::Join, Some(&repo), None)?;
            engine.store.update(|d| d.joined = Some(Joined { address: address.clone(), code: code.clone() }))?;
            let (me, id) = engine.store.get(|d| (d.name.clone(), d.user_id.clone()));
            let way = Way { mode: "guest", live: Some(Live::host(url, &code, &me, &id)), address: Some(address), ..Default::default() };
            Ok(Session { app: HiveApp::new(engine, adapters, way), notes, hub: None })
        }
        Start::Host { repo, bind, port: wanted, new_code, any_port } => {
            let engine = SyncEngine::open(folder, name, Role::Host, Some(&repo), None)?;
            let code = engine.store.get(|d| d.host_code.clone()).filter(|_| !new_code).unwrap_or_else(new_join_code);
            engine.store.update(|d| { d.host_code = Some(code.clone()); d.joined = None })?;
            let chat = engine.store.dir.join("chat.jsonl");
            let open = |port| Hub::open(&code, Some(chat.clone()), port, &bind);
            let hub = open(wanted).or_else(|e| if any_port && matches!(e.kind(), ErrorKind::AddrInUse | ErrorKind::PermissionDenied) { open(0) } else { Err(e) }).map_err(|e| match e.kind() {
                ErrorKind::AddrInUse => err(format!("Port {wanted} is in use. Close the other HiveMind, or pick another port with --port.")),
                ErrorKind::AddrNotAvailable => err(format!("This PC doesn't have the address {bind}.")),
                _ => e.into(),
            })?;
            let any = bind == "0.0.0.0" || bind == "::";
            let shown: Vec<_> = if any { lan_addresses().iter().map(|a| format!("{a}:{}", hub.port)).collect() } else { vec![format!("{}:{}", wrap(&bind), hub.port)] };
            let first = shown.first().cloned().unwrap_or(format!("127.0.0.1:{}", hub.port));
            let solo = ["127.0.0.1", "localhost", "::1"].contains(&bind.as_str());
            let notes = vec![format!("\nLive server on {}", shown.join(", ")),
                if solo { "Only this PC can reach it. Add --bind <your LAN or Tailscale IP> so others can join." } else { "Keep it on your LAN or Tailscale. Do not open this port to the internet." }.into(),
                format!("\nOthers join with:\n  hivemind join {first} --code {code} --repo {repo} --folder <new folder> --name <their name>\n")];
            let url = live_url(&format!("{}:{}", if any { "127.0.0.1".into() } else { wrap(&bind) }, hub.port))?;
            let (me, id) = engine.store.get(|d| (d.name.clone(), d.user_id.clone()));
            let way = Way { mode: "host", live: Some(Live::host(url, &code, &me, &id)), address: Some(first), join_code: (!solo).then_some(code), repo: Some(repo) };
            Ok(Session { app: HiveApp::new(engine, adapters, way), notes, hub: Some(hub) })
        }
    }
}

/// Reads which group a folder belongs to, without opening it.
fn saved_relay(folder: &Path) -> Option<(String, String)> {
    let v: Value = serde_json::from_slice(&std::fs::read(folder.join(".git/hivemind/state.json")).ok()?).ok()?;
    let id = |key: &str| v["relay"][key].as_str().filter(|s| is_hex(s, 16..=64)).map(String::from);
    id("group").zip(id("member"))
}

pub fn lan_addresses() -> Vec<String> {
    if_addrs::get_if_addrs().unwrap_or_default().into_iter().filter(|i| !i.is_loopback()).filter_map(|i| match i.ip() { std::net::IpAddr::V4(ip) => Some(ip.to_string()), _ => None }).collect()
}
/// Tailscale gives out 100.64.0.0/10.
pub fn is_tailscale(ip: &str) -> bool { ip.parse::<std::net::Ipv4Addr>().is_ok_and(|i| i.octets()[0] == 100 && (64..128).contains(&i.octets()[1])) }
