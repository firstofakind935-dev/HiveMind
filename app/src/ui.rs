use crate::app::{AppEvent, HiveApp};
use crate::net::{self, Heard, Out};
use crate::setup::{Setup, SetupEvent};
use crate::util::*;
use serde_json::{Value, json};
use std::net::TcpStream;
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::Duration;

include!(concat!(env!("OUT_DIR"), "/page.rs")); // PAGE: every file of dist/ui

/// The page on this PC. Listens on 127.0.0.1 only. A socket needs the right Host and Origin,
/// then the random token as its first message, before it can do anything.
pub struct UiServer { token: String, /** The secret address of the project's files. It opens nothing else. */ view: String, port: OnceLock<u16>, setup: Option<Arc<Setup>>, app: Mutex<Option<Arc<HiveApp>>>, open: Mutex<Vec<(String, net::Sender)>>, listener: Mutex<Option<net::Listener>>, /** Another start of HiveMind wants to see the window. */ show: Box<dyn Fn() + Send + Sync> }

impl UiServer {
    /// Shows one project, or the start page that opens projects. Returns the link too.
    pub fn open(setup: Option<Arc<Setup>>, app: Option<Arc<HiveApp>>, preferred: u16, show: Box<dyn Fn() + Send + Sync>) -> R<(Arc<UiServer>, String)> {
        let ui = Arc::new(UiServer { token: b64(&random::<32>()), view: format!("/view/{}/", b64(&random::<32>())), port: OnceLock::new(), setup, app: Mutex::default(), open: Mutex::default(), listener: Mutex::default(), show });
        let listen = |port| { let me = ui.clone(); net::Listener::open("127.0.0.1", port, move |s| { me.clone().serve(s); }) };
        let listener = listen(preferred).or_else(|_| listen(0))?;
        let port = listener.port;
        let _ = ui.port.set(port);
        *lock(&ui.listener) = Some(listener);
        if let Some(s) = &ui.setup {
            let me = Arc::downgrade(&ui);
            *lock(&s.on) = Some(Arc::new(move |e| if let Some(ui) = me.upgrade() { match e {
                SetupEvent::Setup => if let Some(s) = &ui.setup { ui.to_all(json!({ "type": "setup", "setup": s.state() })) },
                SetupEvent::App(app) => ui.shows(app),
            } }));
        }
        ui.shows(app);
        // The token sits after #, so browsers never send it in a request.
        let url = format!("http://127.0.0.1:{port}/#{}", ui.token);
        Ok((ui, url))
    }

    fn shows(self: &Arc<Self>, app: Option<Arc<HiveApp>>) {
        if let Some(a) = &app {
            let (me, from) = (Arc::downgrade(self), Arc::downgrade(a));
            *lock(&a.on) = Some(Arc::new(move |e| if let Some((ui, a)) = me.upgrade().zip(from.upgrade()) { ui.to_all(match e {
                AppEvent::State => json!({ "type": "state", "state": a.state() }),
                AppEvent::Console(e) => json!({ "type": "console", "event": e }),
                AppEvent::Chat(m) => json!({ "type": "chat", "message": m }),
                AppEvent::ChatReset => json!({ "type": "chatAll", "messages": a.chat() }),
                AppEvent::Terminal => json!({ "type": "terminal" }),
                AppEvent::ConsoleReset => json!({ "type": "consoleAll", "events": a.console() }),
            }) }));
        }
        let old = std::mem::replace(&mut *lock(&self.app), app);
        if let Some(a) = old { *lock(&a.on) = None }
        for (_, out) in lock(&self.open).clone() { self.greet(&out) }
    }

    fn greet(&self, out: &net::Sender) {
        let send = |o: Value| { let _ = out.send(Out::Text(o.to_string())); };
        let app = lock(&self.app).clone();
        if let Some(s) = &self.setup { let mut s = s.state(); s["open"] = app.is_some().into(); send(json!({ "type": "setup", "setup": s })) }
        let Some(a) = app else { return };
        send(json!({ "type": "view", "at": self.view }));
        send(json!({ "type": "consoleAll", "events": a.console() }));
        send(json!({ "type": "chatAll", "messages": a.chat() }));
        send(json!({ "type": "state", "state": a.state() }));
    }
    fn to_all(&self, o: Value) { let text = o.to_string(); for (_, out) in &*lock(&self.open) { let _ = out.send(Out::Text(text.clone())); } }

    fn serve(self: Arc<Self>, mut s: TcpStream) -> Option<()> {
        let r = net::read_request(&mut s)?;
        let at = format!("127.0.0.1:{}", self.port.wait());
        let policy = format!("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src ws://{at} http://{at}/view/ data: blob:; frame-src http://localhost:{}/view/; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", self.port.wait());
        let mut headers = vec![("Content-Security-Policy", policy.as_str()), ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer"), ("Cache-Control", "no-store"), ("Cross-Origin-Resource-Policy", "same-origin")];
        // Stops other sites from reaching us through a DNS name that points here.
        // Pages from the project run under another name for this PC, so the browser gives them a process of their own and a stuck one can't freeze the app.
        let host = r.header("host");
        let boxed = host == format!("localhost:{}", self.port.wait()) && r.path.starts_with(&self.view);
        if !boxed && host != at || r.method != "GET" { net::respond(&mut s, 403, &headers, b"Forbidden"); return None }
        if r.path == "/ui" && r.header("upgrade").eq_ignore_ascii_case("websocket") {
            if r.header("origin") != format!("http://{at}") { net::respond(&mut s, 401, &headers, b""); return None }
            return self.connect(s, r)
        }
        if r.path == "/show" && same_text(r.header("x-hivemind-token"), &self.token) { (self.show)(); net::respond(&mut s, 200, &headers, b"ok"); return None }
        let path = r.path.split(['?', '#']).next().unwrap_or("/");
        if let Some(path) = path.strip_prefix(&self.view) {
            // Teammates' files: a page in here gets no origin, no internet and no way to the rest of the app.
            let policy = format!("sandbox allow-scripts allow-pointer-lock; default-src http://{host}{} data: blob: 'unsafe-inline' 'unsafe-eval'; base-uri 'none'; form-action 'none'; frame-ancestors http://{at}", self.view);
            let mut headers = vec![("Content-Security-Policy", policy.as_str()), ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer"), ("Cache-Control", "no-store"), ("Access-Control-Allow-Origin", "*"), ("Cross-Origin-Resource-Policy", "cross-origin"), ("X-DNS-Prefetch-Control", "off")];
            let path = percent_decoded(path);
            let app = lock(&self.app).clone();
            let Some(data) = path.as_ref().zip(app).and_then(|(p, a)| a.view(p)) else { net::respond(&mut s, 404, &headers, b"Not found"); return None };
            let tag = format!("\"{}\"", sha256(&data));
            headers.extend([("Access-Control-Expose-Headers", "ETag"), ("ETag", tag.as_str()), ("Content-Type", view_type(path.as_deref().unwrap_or("")))]);
            net::respond(&mut s, 200, &headers, &data);
            return None
        }
        let path = if path == "/" { "/index.html" } else { path };
        match PAGE.iter().find(|(name, ..)| *name == path) {
            Some((_, kind, data)) => { headers.push(("Content-Type", kind)); net::respond(&mut s, 200, &headers, data) }
            None => net::respond(&mut s, 404, &headers, b"Not found"),
        }
        Some(())
    }

    fn connect(self: Arc<Self>, s: TcpStream, r: net::Request) -> Option<()> {
        let ws = net::accept(s, r, 70 << 20)?; // a 50 MB file as base64
        let (out, queue) = mpsc::channel();
        let id = new_id::<8>();
        let known = Arc::new(OnceLock::new());
        let (late, waiting) = (out.clone(), known.clone());
        std::thread::spawn(move || { std::thread::sleep(Duration::from_secs(5)); if waiting.get().is_none() { let _ = late.send(Out::Close(4001)); } });
        net::run(ws, queue, Duration::MAX, false, |heard| {
            let Heard::Text(t) = heard else { lock(&self.open).retain(|(i, _)| *i != id); return false };
            let m: Value = serde_json::from_str(&t).unwrap_or_default();
            if known.get().is_none() {
                if m["type"] != "token" || !same_text(m["token"].as_str().unwrap_or(""), &self.token) { let _ = out.send(Out::Close(4003)); return true }
                let _ = known.set(());
                lock(&self.open).push((id.clone(), out.clone()));
                self.greet(&out);
            } else if m["type"] == "call" && m["id"].is_number() && m["name"].is_string() {
                let (me, out) = (self.clone(), out.clone());
                // Quick picks and typed letters have to stay in order. The rest may take long, so it gets a thread.
                let now = ["setModel", "typeTerminal", "sizeTerminal", "browse"].iter().any(|n| m["name"] == *n);
                let job = move || {
                    let (name, none) = (m["name"].as_str().unwrap_or(""), json!({}));
                    let args = m.get("args").filter(|a| a.is_object()).unwrap_or(&none);
                    let app = lock(&me.app).clone();
                    let result = me.setup.as_ref().and_then(|s| s.call(name, args)).or_else(|| app.and_then(|a| a.call(name, args))).unwrap_or_else(|| fail("Unknown action."));
                    let _ = out.send(Out::Text(match result { Ok(v) => json!({ "type": "reply", "id": m["id"], "result": v }), Err(e) => json!({ "type": "reply", "id": m["id"], "error": e.to_string() }) }.to_string()));
                };
                if now { job() } else { std::thread::spawn(job); }
            }
            true
        });
        Some(())
    }

    pub fn close(&self) { for (_, out) in lock(&self.open).drain(..) { let _ = out.send(Out::Drop); } let l = lock(&self.listener).take(); drop(l) }
}

fn percent_decoded(text: &str) -> Option<String> {
    let mut parts = text.split('%');
    let mut out = parts.next()?.as_bytes().to_vec();
    for p in parts { out.push(u8::from_str_radix(p.get(..2)?, 16).ok()?); out.extend_from_slice(&p.as_bytes()[2..]); }
    String::from_utf8(out).ok()
}

/// What the viewer may hand out. Anything else is only bytes.
fn view_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "gltf" => "model/gltf+json",
        "wasm" => "application/wasm",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "css" => "text/css",
        "svg" => "image/svg+xml",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}
