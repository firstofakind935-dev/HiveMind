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
pub struct UiServer { token: String, port: OnceLock<u16>, setup: Option<Arc<Setup>>, app: Mutex<Option<Arc<HiveApp>>>, open: Mutex<Vec<(String, net::Sender)>>, listener: Mutex<Option<net::Listener>>, /** Another start of HiveMind wants to see the window. */ show: Box<dyn Fn() + Send + Sync> }

impl UiServer {
    /// Shows one project, or the start page that opens projects. Returns the link too.
    pub fn open(setup: Option<Arc<Setup>>, app: Option<Arc<HiveApp>>, preferred: u16, show: Box<dyn Fn() + Send + Sync>) -> R<(Arc<UiServer>, String)> {
        let ui = Arc::new(UiServer { token: b64(&random::<32>()), port: OnceLock::new(), setup, app: Mutex::default(), open: Mutex::default(), listener: Mutex::default(), show });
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
        send(json!({ "type": "consoleAll", "events": a.console() }));
        send(json!({ "type": "chatAll", "messages": a.chat() }));
        send(json!({ "type": "state", "state": a.state() }));
    }
    fn to_all(&self, o: Value) { let text = o.to_string(); for (_, out) in &*lock(&self.open) { let _ = out.send(Out::Text(text.clone())); } }

    fn serve(self: Arc<Self>, mut s: TcpStream) -> Option<()> {
        let r = net::read_request(&mut s)?;
        let at = format!("127.0.0.1:{}", self.port.wait());
        let policy = format!("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src ws://{at}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        let mut headers = vec![("Content-Security-Policy", policy.as_str()), ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer"), ("Cache-Control", "no-store"), ("Cross-Origin-Resource-Policy", "same-origin")];
        // Stops other sites from reaching us through a DNS name that points here.
        if r.header("host") != at || r.method != "GET" { net::respond(&mut s, 403, &headers, b"Forbidden"); return None }
        if r.path == "/ui" && r.header("upgrade").eq_ignore_ascii_case("websocket") {
            if r.header("origin") != format!("http://{at}") { net::respond(&mut s, 401, &headers, b""); return None }
            return self.connect(s, r)
        }
        if r.path == "/show" && same_text(r.header("x-hivemind-token"), &self.token) { (self.show)(); net::respond(&mut s, 200, &headers, b"ok"); return None }
        let path = r.path.split(['?', '#']).next().unwrap_or("/");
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
                // Two quick picks have to stay in order. The rest may take long, so it gets a thread.
                let now = m["name"] == "setModel";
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
