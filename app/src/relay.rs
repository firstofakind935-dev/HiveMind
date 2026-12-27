use crate::git::{Git, input};
use crate::keys::hivemind_home;
use crate::lock::*;
use crate::net;
use crate::records::or;
use crate::state::StateStore;
use crate::util::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

/// Kept in the user's own folder, never in the project.
#[derive(Clone, Serialize, Deserialize)]
struct Secrets { /** Empty: the shared server, wherever it is now. */ server: String, group: String, member: String, token: String, pair: Pair, owner: String, epoch: u32, keys: BTreeMap<u32, String> }
#[derive(Clone, Debug, PartialEq)]
pub struct Invite { pub server: String, pub group: String, pub epoch: u32, pub key: String, pub owner: String }
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Info { epoch: u32, rev: u64, last_seq: u64, #[serde(rename = "box")] sealed: Option<String>, members: Vec<Member>, old_keys: Vec<OldKey> }
#[derive(Clone, Deserialize)]
struct Member { id: String, card: String, removed: bool, acked: u64 }
#[derive(Clone, Deserialize)]
struct OldKey { epoch: u32, blob: String }
#[derive(Clone)]
pub struct Person { pub id: String, pub name: String, public: String, owner: bool, removed: bool, acked: u64 }

pub const OUT: &str = "You are not in this group any more. Your files stay on this PC. Ask for a new key to join again.";
pub const OFFLINE: &str = "Can't reach the HiveMind server. Your work is saved here and will be sent later.";
const NO_ANSWER: &str = "No HiveMind server answered. Try again in a moment.";
const BAD_ADDRESS: &str = "That server address is not valid. It looks like https://something.up.railway.app";
const PREFIX: &str = "hive-key:";
const ADDRESS_FILE: &str = "https://raw.githubusercontent.com/firstofakind935-dev/HiveMind/main/server/address.txt";
/// The server takes 250 MB at once. This leaves room for what Git adds.
pub const MAX_SEND: u64 = 240 * 1024 * 1024;

fn relay_fail<T>(text: impl Into<String>, last: bool, reason: &str) -> R<T> { Err(Error { text: text.into(), relay: Some(RelayFault { last, reason: reason.into() }) }) }
fn reason(e: &Error) -> &str { e.relay.as_ref().map_or("", |f| &f.reason) }

/// https only. Plain http is for tests on this PC.
pub fn server_address(text: &str) -> R<String> {
    let text = text.trim();
    let full = if text.to_lowercase().starts_with("http://") || text.to_lowercase().starts_with("https://") { text.into() } else { format!("https://{text}") };
    let url = url::Url::parse(&full).map_err(|_| err(BAD_ADDRESS))?;
    let host = url.host_str().unwrap_or("");
    let here = matches!(host, "127.0.0.1" | "localhost" | "[::1]");
    if !url.username().is_empty() || url.password().is_some() || !(url.scheme() == "https" || here && url.scheme() == "http") || !here && !host.contains('.') { return fail(BAD_ADDRESS) }
    Ok(url.origin().ascii_serialization())
}

/// The server everybody shares. Its address is in the HiveMind repo, so it can move without a new version.
fn shared_server(home: &Path) -> R<String> {
    if let Ok(s) = std::env::var("HIVEMIND_SERVER") { return server_address(&s) }
    let file = home.join("shared-server.txt");
    let read = |text: &str| text.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with('#')).and_then(|l| server_address(l).ok());
    let mut reached = false;
    if let Some(mut a) = net::ask("GET", ADDRESS_FILE, &[], b"", 8).filter(net::Answer::ok) && let Some(text) = a.bytes() {
        reached = true;
        if let Some(found) = read(&String::from_utf8_lossy(&text)) { private_dir(home)?; std::fs::write(&file, &found)?; return Ok(found) }
    }
    // The last known address may still work.
    if let Some(last) = std::fs::read_to_string(&file).ok().and_then(|t| read(&t)) { return Ok(last) }
    relay_fail(if reached { "The shared HiveMind server is not set up yet. Try again later." } else { OFFLINE }, false, "")
}

pub fn is_relay_invite(text: &str) -> bool { text.contains(PREFIX) }
fn check(b: &[u8]) -> Vec<u8> { ring::digest::digest(&ring::digest::SHA256, b).as_ref()[..4].to_vec() }
pub fn read_relay_invite(text: &str) -> R<Invite> {
    // Chat apps break long lines, so spaces inside the key don't matter. The length and a checksum find the end.
    let read = || -> Option<Invite> {
        let word: String = text.split_once(PREFIX)?.1.chars().filter(|c| !c.is_whitespace()).take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')).collect();
        // Words that follow the key may leave an odd number of letters at the end.
        let b = (0..4).find_map(|n| un64(word.get(..word.len().checked_sub(n)?)?).ok())?;
        let size = 84 + *b.get(83)? as usize;
        if b[0] != 1 || b.len() < size + 4 || b[size..size + 4] != check(&b[..size])[..] { return None }
        let server = std::str::from_utf8(&b[84..size]).ok()?;
        Some(Invite { server: if server.is_empty() { String::new() } else { server_address(server).ok()? }, group: hex(&b[3..19]), epoch: u16::from_be_bytes([b[1], b[2]]).into(), key: b64(&b[19..51]), owner: b64(&b[51..83]) })
    };
    read().ok_or_else(|| err("That key is not complete. Press \"Copy key\" again and paste all of it."))
}
pub fn write_relay_invite(i: &Invite) -> R<String> {
    let mut b = vec![1];
    b.extend((i.epoch as u16).to_be_bytes());
    b.extend(unhex(&i.group)); b.extend(un64(&i.key)?); b.extend(un64(&i.owner)?);
    b.push(i.server.len() as u8); b.extend(i.server.as_bytes());
    let sum = check(&b);
    b.extend(sum);
    Ok(format!("{PREFIX}{}", b64(&b)))
}

#[derive(Default)]
struct Seen { people: Vec<Person>, info: Option<Info>, acked: Option<u64> }

/// One person's link to their group on the HiveMind server. The server only gets locked data.
pub struct Relay {
    secrets: Mutex<Secrets>,
    home: PathBuf,
    address: Mutex<String>,
    seen: Mutex<Seen>,
    refreshing: Mutex<()>,
    /// Tests lower this.
    pub max_send: AtomicU64,
    /// Called when names or members changed.
    pub on_people: Mutex<Box<dyn Fn() + Send>>,
    pub group: String,
    pub member: String,
    pub is_owner: bool,
    pub auth: String,
}

impl Relay {
    fn new(s: Secrets, home: &Path) -> Self {
        let max = std::env::var("HIVEMIND_TEST_MAX_SEND").ok().and_then(|n| n.parse().ok()).unwrap_or(MAX_SEND);
        Relay { group: s.group.clone(), member: s.member.clone(), is_owner: s.owner == s.pair.public, auth: format!("Bearer {}.{}", s.member, s.token),
            secrets: Mutex::new(s), home: home.into(), address: Mutex::default(), seen: Mutex::default(), refreshing: Mutex::default(), max_send: max.into(), on_people: Mutex::new(Box::new(|| {})) }
    }
    fn s(&self) -> Secrets { lock(&self.secrets).clone() }
    fn file(home: &Path, group: &str, member: &str) -> PathBuf { home.join("groups").join(format!("{group}.{member}.json")) }
    fn save(&self) -> R<()> {
        private_dir(&self.home.join("groups"))?;
        write_private(&Self::file(&self.home, &self.group, &self.member), serde_json::to_string_pretty(&*lock(&self.secrets))?.as_bytes())
    }

    /// Only a label for Git, which never uses it.
    pub fn url(&self) -> String { format!("https://hivemind.invalid/group/{}", self.group) }
    /// Where the group lives. The shared server may have moved since last time.
    pub fn server(&self) -> R<String> {
        let known = lock(&self.address).clone();
        if !known.is_empty() { return Ok(known) }
        let own = self.s().server;
        let found = if own.is_empty() { shared_server(&self.home)? } else { own };
        *lock(&self.address) = found.clone();
        Ok(found)
    }

    pub fn create(server: &str, admin_code: &str, member: &str, name: &str, home: &Path) -> R<Relay> {
        let (pair, key) = (new_pair(), random::<32>());
        let server = if server.is_empty() { String::new() } else { server_address(server)? };
        let r = Relay::new(Secrets { server, group: new_id::<16>(), member: member.into(), token: b64(&random::<32>()), owner: pair.public.clone(), pair, epoch: 1, keys: [(1, b64(&key))].into() }, home);
        r.save()?;
        let body = json!({ "id": r.group, "joinHash": sha256(join_token(&key, &r.group)), "member": r.as_member(name)? });
        let code = admin_code.trim();
        // An empty header is left out.
        r.call("POST", "/v1/groups", Some(&body), &[("authorization", ""), ("x-admin-code", code)])?;
        Ok(r)
    }
    pub fn join(i: &Invite, member: &str, name: &str, home: &Path) -> R<Relay> {
        let r = Relay::new(Secrets { server: i.server.clone(), group: i.group.clone(), member: member.into(), token: b64(&random::<32>()), pair: new_pair(), owner: i.owner.clone(), epoch: i.epoch, keys: [(i.epoch, i.key.clone())].into() }, home);
        r.save()?;
        let token = format!("Bearer {}", join_token(&to_key(&un64(&i.key)?)?, &r.group));
        r.call("POST", &format!("/v1/groups/{}/join", r.group), Some(&r.as_member(name)?), &[("authorization", &token)])?;
        Ok(r)
    }
    pub fn open(group: &str, member: &str, home: Option<&Path>) -> R<Relay> {
        let home = home.map(Path::to_path_buf).unwrap_or_else(hivemind_home);
        std::fs::read(Self::file(&home, group, member)).ok().and_then(|t| serde_json::from_slice(&t).ok()).map(|s| Relay::new(s, &home))
            .ok_or_else(|| err("The key for this group is not on this PC. Ask for the key again and use an empty folder."))
    }

    // ---- talking to the server ------------------------------------------------

    fn fetch(&self, method: &str, path: &str, kind: &str, body: &[u8], extra: &[(&str, &str)], seconds: u64) -> R<net::Answer> {
        let server = self.server()?;
        let mut headers = vec![("authorization", self.auth.as_str())];
        if !kind.is_empty() { headers.push(("content-type", kind)) }
        for (k, v) in extra { headers.retain(|h| h.0 != *k); if !v.is_empty() { headers.push((k, v)) } }
        let Some(mut res) = net::ask(method, &format!("{server}{path}"), &headers, body, seconds) else { lock(&self.address).clear(); return relay_fail(OFFLINE, false, "") };
        if res.ok() { return Ok(res) }
        let reason = res.json().and_then(|b| b["error"].as_str().map(String::from)).unwrap_or_default();
        // Without a reason in our own words, something else answered: a proxy, or a server that is starting.
        let said = match reason.as_str() {
            "not a member" => OUT,
            "wrong invite" => "This key does not work any more. Ask for a new one.",
            "wrong admin code" => "This is a private server. Its admin code is missing or wrong.",
            "too big" => "This change is too big for the server.",
            "full" => "The HiveMind server is full. Your work is saved here.",
            "group storage full" => "This group used all its space on the server. Your work is saved here. The person who made the group can delete it in Settings and make a new one.",
            "enough sent today" => "You sent a lot today. Your work is saved here and will be sent tomorrow.",
            "enough groups today" => "You made a lot of groups today. Try again tomorrow.",
            "group is full" => "This group is full.",
            "too many groups" => "The server has too many groups.",
            "slow down" => "Too many wrong codes. Wait a minute.",
            "not the owner" => "Only the person who made the group can do that.",
            "" => return relay_fail(format!("No HiveMind server answered at {server}. Try again in a moment."), false, ""),
            other => return relay_fail(format!("The server said: {}", one_line(other, 100)), false, other),
        };
        relay_fail(said, reason != "slow down", &reason)
    }
    fn call(&self, method: &str, path: &str, body: Option<&Value>, extra: &[(&str, &str)]) -> R<Value> {
        let text = body.map(Value::to_string).unwrap_or_default();
        self.fetch(method, path, if body.is_some() { "application/json" } else { "" }, text.as_bytes(), extra, 20)?.json().map_or_else(|| relay_fail(NO_ANSWER, false, ""), Ok)
    }
    fn at(&self, rest: &str) -> String { format!("/v1/groups/{}{rest}", self.group) }

    // ---- keys and people ------------------------------------------------------

    fn as_member(&self, name: &str) -> R<Value> { Ok(json!({ "id": self.member, "tokenHash": sha256(self.s().token), "card": self.card(name)? })) }
    fn card(&self, name: &str) -> R<String> {
        let about = json!({ "name": name, "pub": self.s().pair.public });
        Ok(b64(&self.seal(&format!("card:{}", self.member), about.to_string().as_bytes())?))
    }

    pub fn seal(&self, label: &str, data: &[u8]) -> R<Vec<u8>> {
        let (epoch, key) = { let s = lock(&self.secrets); (s.epoch, s.keys[&s.epoch].clone()) };
        Ok(seal(&to_key(&un64(&key)?)?, epoch, &format!("{}:{label}", self.group), data))
    }
    pub fn knows(&self, sealed: &[u8]) -> R<bool> { Ok(lock(&self.secrets).keys.contains_key(&epoch_of(sealed)?)) }
    pub fn unseal(&self, label: &str, sealed: &[u8]) -> R<Vec<u8>> {
        let Some(key) = lock(&self.secrets).keys.get(&epoch_of(sealed)?).cloned() else { return relay_fail("A new key is on its way. Sync again in a moment.", false, "") };
        unseal(&to_key(&un64(&key)?)?, &format!("{}:{label}", self.group), sealed)
    }

    /// Gets who is in the group, and the new key if the owner changed it.
    pub fn refresh(&self) -> R<()> {
        let one = lock(&self.refreshing);
        let info: Info = serde_json::from_value(self.call("GET", &self.at(""), None, &[])?).or_else(|_| relay_fail(NO_ANSWER, false, ""))?;
        let s = self.s();
        let mut learned = false;
        if info.epoch > s.epoch {
            let Some(sealed) = &info.sealed else { return relay_fail("The new key for this group is missing. Ask the owner.", true, "") };
            let key = take_over(&s.pair, &s.owner, &format!("{}:key:{}:{}", self.group, info.epoch, self.member), &un64(sealed)?)?;
            let mut s = lock(&self.secrets);
            s.keys.insert(info.epoch, b64(&key));
            s.epoch = info.epoch;
            learned = true;
        }
        // Each key opens the one before it, so new members can read the whole history.
        for e in (1..self.s().epoch).rev() {
            if lock(&self.secrets).keys.contains_key(&e) { continue }
            let Some(old) = info.old_keys.iter().find(|k| k.epoch == e) else { break };
            let key = self.unseal(&format!("old:{e}"), &un64(&old.blob)?)?;
            lock(&self.secrets).keys.insert(e, b64(&key));
            learned = true;
        }
        if learned { self.save()? }
        let owner = s.owner;
        let mut used = HashSet::new();
        let people = info.members.iter().map(|m| {
            // A card that was not made with our key is never trusted.
            let card: Value = un64(&m.card).and_then(|c| self.unseal(&format!("card:{}", m.id), &c)).ok().and_then(|c| serde_json::from_slice(&c).ok()).unwrap_or_default();
            let public = card["pub"].as_str().filter(|p| p.len() == 43 && un64(p).is_ok_and(|k| k.len() == 32)).unwrap_or("").to_string();
            let base = or(one_line(card["name"].as_str().unwrap_or(""), 40), "unknown");
            let mut name = base.clone();
            for i in 2.. { if used.insert(name.to_lowercase()) { break } name = format!("{base} ({i})"); }
            Person { id: m.id.clone(), name, owner: !public.is_empty() && public == owner, public, removed: m.removed, acked: m.acked }
        }).collect();
        { let mut seen = lock(&self.seen); seen.people = people; seen.info = Some(info); }
        drop(one);
        lock(&self.on_people)();
        Ok(())
    }

    pub fn has(&self, member: &str) -> bool { lock(&self.seen).people.iter().any(|p| p.id == member) }
    pub fn name_of(&self, member: &str) -> String { lock(&self.seen).people.iter().find(|p| p.id == member).map_or("unknown".into(), |p| p.name.clone()) }
    pub fn members(&self) -> Value {
        let seen = lock(&self.seen);
        let last = seen.info.as_ref().map_or(0, |i| i.last_seq);
        seen.people.iter().filter(|p| !p.removed).map(|p| json!({ "id": p.id, "name": p.name, "me": p.id == self.member, "owner": p.owner, "waiting": last.saturating_sub(p.acked) })).collect()
    }

    pub fn set_name(&self, name: &str) -> R<()> {
        regex!(NUMBER, r" \([0-9]+\)$");
        if NUMBER.replace(&self.name_of(&self.member), "") == name { return Ok(()) }
        self.call("PUT", &self.at("/me"), Some(&json!({ "card": self.card(name)? })), &[])?;
        self.refresh()
    }

    pub fn invite(&self) -> R<String> {
        self.refresh()?;
        let s = self.s();
        write_relay_invite(&Invite { server: s.server, group: s.group, epoch: s.epoch, key: s.keys[&s.epoch].clone(), owner: s.owner })
    }

    /// Gives everyone but this person a new key. What they already have stays with them.
    pub fn remove(&self, member: &str) -> R<()> {
        if !self.is_owner { return fail("Only the person who made the group can remove someone.") }
        if member == self.member { return fail("You can't remove yourself.") }
        for attempt in 0.. {
            self.refresh()?;
            let (now, rev) = { let seen = lock(&self.seen); (seen.people.iter().filter(|p| !p.removed).cloned().collect::<Vec<_>>(), seen.info.as_ref().map_or(0, |i| i.rev)) };
            if !now.iter().any(|p| p.id == member) { return Ok(()) }
            // Anyone whose card our key can't open never had the key, so they don't get the new one.
            let stays = |p: &Person| p.id != member && !p.public.is_empty();
            let s = self.s();
            let (key, epoch) = (random::<32>(), s.epoch + 1);
            let mut boxes = serde_json::Map::new();
            for p in now.iter().filter(|p| stays(p)) { boxes.insert(p.id.clone(), b64(&hand_over(&s.pair, &p.public, epoch, &format!("{}:key:{epoch}:{}", self.group, p.id), &key)?).into()); }
            let old = b64(&seal(&key, epoch, &format!("{}:old:{}", self.group, s.epoch), &un64(&s.keys[&s.epoch])?));
            let out: Vec<_> = now.iter().filter(|p| !stays(p)).map(|p| &p.id).collect();
            let body = json!({ "epoch": epoch, "rev": rev, "remove": out, "boxes": boxes, "oldKey": old, "joinHash": sha256(join_token(&key, &self.group)) });
            match self.call("POST", &self.at("/rotate"), Some(&body), &[]) {
                Err(e) if reason(&e) == "changed" && attempt < 4 => continue,
                Err(e) => return Err(e),
                Ok(_) => {}
            }
            { let mut s = lock(&self.secrets); s.keys.insert(epoch, b64(&key)); s.epoch = epoch; }
            self.save()?;
            return self.refresh();
        }
        unreachable!()
    }

    /// Takes the whole group off the server. Everyone keeps their files.
    pub fn erase(&self) -> R<()> {
        if !self.is_owner { return fail("Only the person who made the group can delete it.") }
        // "not a member" means an earlier try got through.
        match self.call("DELETE", &self.at(""), None, &[]) { Err(e) if reason(&e) != "not a member" => Err(e), _ => Ok(()) }
    }

    // ---- changes --------------------------------------------------------------

    fn place(store: &StateStore) -> (u64, Option<String>) { store.get(|d| d.relay.as_ref().map_or((0, None), |r| (r.seq, r.tip.clone()))) }
    fn keep(store: &StateStore, seq: u64, tip: &str) -> R<()> { store.update(|d| if let Some(r) = &mut d.relay { r.seq = seq; r.tip = Some(tip.into()) }) }

    /// Gets everything new and moves `to` to the newest commit. Nothing touches the project's files here.
    pub fn pull(&self, git: &Git, store: &StateStore, to: &str) -> R<()> {
        if lock(&self.seen).info.is_none() { self.refresh()? }
        loop {
            let (seq, _) = Self::place(store);
            let mut res = self.fetch("GET", &self.at(&format!("/packs?after={seq}")), "", b"", &[], 600)?;
            let Some(last) = res.headers.get("x-last-seq").and_then(|v| v.to_str().ok()?.parse::<u64>().ok()) else { return relay_fail(NO_ANSWER, false, "") };
            if last < seq { return relay_fail("The server lost some changes. Everyone still has the whole project on their PC. Make a new group to go on.", true, "") }
            let Some(data) = res.bytes() else { return relay_fail("The connection broke. Trying again soon.", false, "") };
            let mut rest = &data[..];
            while !rest.is_empty() {
                let number = |i: usize| rest.get(i..i + 4).map(|b| u32::from_be_bytes(b.try_into().unwrap()));
                let Some((n, sealed)) = number(0).zip(number(4).and_then(|size| rest.get(8..8 + size as usize))) else { return relay_fail("The connection broke. Trying again soon.", false, "") };
                self.take_in(git, store, to, n.into(), sealed)?;
                rest = &rest[8 + sealed.len()..];
            }
            if Self::place(store).0 >= last || data.is_empty() { break }
        }
        let (seq, _) = Self::place(store);
        if lock(&self.seen).acked.is_none_or(|a| seq > a) { self.call("POST", &self.at(&format!("/ack?seq={seq}")), None, &[])?; lock(&self.seen).acked = Some(seq); }
        Ok(())
    }

    fn take_in(&self, git: &Git, store: &StateStore, to: &str, seq: u64, sealed: &[u8]) -> R<()> {
        const BAD: &str = "A change does not fit on the one before it.";
        let (at, before) = Self::place(store);
        if seq != at + 1 { return relay_fail("The server sent changes in the wrong order.", true, "") }
        if !self.knows(sealed)? { self.refresh()? }
        let data = self.unseal(&format!("pack:{seq}"), sealed)?;
        let size = data.get(..4).map_or(usize::MAX, |b| u32::from_be_bytes(b.try_into().unwrap()) as usize);
        let Some((about, pack)) = data.get(4..).filter(|d| d.len() >= size).map(|d| d.split_at(size)) else { return relay_fail(BAD, true, "") };
        let about: Value = serde_json::from_slice(about)?;
        let tip = about["tip"].as_str().unwrap_or("");
        if about["prev"].as_str() != before.as_deref() || !is_hex(tip, 40..=40) { return relay_fail(BAD, true, "") }
        if !pack.is_empty() {
            // Small packs become loose objects, like a normal fetch does, so packs don't pile up.
            let small = pack.get(8..12).is_some_and(|n| u32::from_be_bytes(n.try_into().unwrap()) < 100);
            git.with(if small { &["unpack-objects", "-q"] } else { &["index-pack", "--stdin", "--fix-thin"] }, crate::git::Opt { seconds: 600, ..input(pack) })?;
        }
        let there = git.ok(&["cat-file", "-e", &format!("{tip}^{{commit}}")])?;
        if !there || before.is_some_and(|b| !git.ok(&["merge-base", "--is-ancestor", &b, tip]).unwrap_or(false)) { return relay_fail("A change would drop earlier work, so it was refused.", true, "") }
        git.run(&["update-ref", to, tip])?;
        Self::keep(store, seq, tip)
    }

    /// Sends what is new. false means someone was faster: pull first.
    pub fn push(&self, git: &Git, store: &StateStore, to: &str, head: &str) -> R<bool> {
        #[cfg(feature = "bridge")] if std::env::var_os("HIVEMIND_TEST_OFFLINE").is_some_and(|v| !v.is_empty()) { return fail("offline") }
        let (seq, tip) = Self::place(store);
        let want = format!("{head}\n{}", tip.as_ref().map(|t| format!("^{t}\n")).unwrap_or_default());
        let pack = git.with(&["pack-objects", "--revs", "--stdout", "--thin", "--delta-base-offset", "-q"], crate::git::Opt { seconds: 600, ..input(want.as_bytes()) })?.stdout;
        let about = json!({ "prev": tip, "tip": head }).to_string();
        let epoch = lock(&self.secrets).epoch;
        let sealed = self.seal(&format!("pack:{}", seq + 1), &[&(about.len() as u32).to_be_bytes()[..], about.as_bytes(), &pack].concat())?;
        match self.fetch("POST", &self.at(&format!("/packs?after={seq}&epoch={epoch}")), "application/octet-stream", &sealed, &[], 600) {
            Err(e) if reason(&e) == "behind" => return Ok(false),
            Err(e) if reason(&e) == "new key" => { self.refresh()?; return Ok(false) }
            Err(e) => return Err(e),
            Ok(_) => {}
        }
        git.run(&["update-ref", to, head])?;
        Self::keep(store, seq + 1, head)?;
        let mut seen = lock(&self.seen);
        seen.acked = seen.acked.max(Some(seq + 1));
        Ok(true)
    }
    pub fn max(&self) -> u64 { self.max_send.load(Ordering::Relaxed) }
}
