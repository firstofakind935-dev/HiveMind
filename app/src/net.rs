//! The little networking the app needs: one HTTP client, a tiny HTTP server for this PC, and WebSockets.
use crate::util::*;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, mpsc};
use std::time::{Duration, Instant};
use tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tungstenite::{Message, WebSocket};

// ---- asking other servers ----------------------------------------------------

static AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| agent(ureq::Proxy::try_from_env()));
/// This PC is never behind a proxy.
static LOCAL: LazyLock<ureq::Agent> = LazyLock::new(|| agent(None));
fn agent(proxy: Option<ureq::Proxy>) -> ureq::Agent {
    use ureq::tls::{RootCerts, TlsConfig};
    ureq::Agent::new_with_config(ureq::Agent::config_builder().proxy(proxy).http_status_as_error(false).max_redirects(0)
        .tls_config(TlsConfig::builder().root_certs(RootCerts::PlatformVerifier).build()).build())
}
pub struct Answer { pub status: u16, pub headers: ureq::http::HeaderMap, body: ureq::Body }
impl Answer {
    pub fn ok(&self) -> bool { (200..300).contains(&self.status) }
    /// None when the connection broke.
    pub fn bytes(&mut self) -> Option<Vec<u8>> { self.body.with_config().limit(4 << 30).read_to_vec().ok() }
    pub fn json(&mut self) -> Option<serde_json::Value> { serde_json::from_slice(&self.bytes()?).ok() }
}
/// None when nobody answered in time.
pub fn ask(method: &str, url: &str, headers: &[(&str, &str)], body: &[u8], seconds: u64) -> Option<Answer> {
    let mut b = ureq::http::Request::builder().method(method).uri(url);
    for (k, v) in headers { b = b.header(*k, *v); }
    let agent = if url.starts_with("http://") { &LOCAL } else { &AGENT };
    let limit = Some(Duration::from_secs(seconds));
    let res = if matches!(method, "GET" | "DELETE") { agent.run(agent.configure_request(b.body(()).ok()?).timeout_global(limit).build()) }
        else { agent.run(agent.configure_request(b.body(body).ok()?).timeout_global(limit).build()) };
    let (parts, body) = res.ok()?.into_parts();
    Some(Answer { status: parts.status.as_u16(), headers: parts.headers, body })
}

/// Gets a file. GitHub sends downloads on to another address, and that has to be https too.
pub fn download(url: &str, seconds: u64) -> Option<Vec<u8>> {
    let local = url.starts_with("http://127.0.0.1:"); // for tests
    let agent = if local { &LOCAL } else { &AGENT };
    let mut res = agent.get(url).config().max_redirects(5).https_only(!local).timeout_global(Some(Duration::from_secs(seconds))).build().call().ok().filter(|r| r.status() == 200)?;
    res.body_mut().with_config().limit(200 << 20).read_to_vec().ok()
}

// ---- answering on this PC ----------------------------------------------------

pub struct Request { pub method: String, pub path: String, pub headers: HashMap<String, String>, raw: Vec<u8>, rest: Vec<u8> }
impl Request { pub fn header(&self, name: &str) -> &str { self.headers.get(name).map_or("", String::as_str) } }

/// Reads the head of one request. The first bytes of the body may come along.
pub fn read_request(stream: &mut TcpStream) -> Option<Request> {
    stream.set_read_timeout(Some(Duration::from_secs(10))).ok()?;
    let mut raw = vec![];
    let mut part = [0; 4096];
    let end = loop {
        let n = match stream.read(&mut part) { Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue, n => n.ok().filter(|n| *n > 0)? };
        raw.extend_from_slice(&part[..n]);
        if let Some(i) = raw.windows(4).position(|w| w == b"\r\n\r\n") { break i + 4 }
        if raw.len() > 32 * 1024 { return None }
    };
    let rest = raw.split_off(end);
    let text = String::from_utf8(raw.clone()).ok()?;
    let mut lines = text.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let (method, path) = (first.next()?.to_string(), first.next()?.to_string());
    let mut headers = HashMap::new();
    // The same header twice is somebody playing tricks.
    for l in lines.take_while(|l| !l.is_empty()) { let (k, v) = l.split_once(':')?; if headers.insert(k.to_ascii_lowercase(), v.trim().to_string()).is_some() { return None } }
    Some(Request { method, path, headers, raw, rest })
}
pub fn read_body(stream: &mut TcpStream, r: &Request, max: usize) -> Option<Vec<u8>> {
    let size: usize = r.header("content-length").parse().unwrap_or(0);
    if size > max || r.rest.len() > size { return None }
    let mut body = r.rest.clone();
    stream.take((size - body.len()) as u64).read_to_end(&mut body).ok()?;
    (body.len() == size).then_some(body)
}
pub fn respond(stream: &mut TcpStream, status: u16, headers: &[(&str, &str)], body: &[u8]) {
    let mut head = format!("HTTP/1.1 {status} {}\r\nContent-Length: {}\r\nConnection: close\r\n", if status == 200 { "OK" } else { "No" }, body.len());
    for (k, v) in headers { head += &format!("{k}: {v}\r\n"); }
    let _ = stream.write_all(&[head.as_bytes(), b"\r\n", body].concat());
}

/// Runs `serve` in a thread of its own for each connection, until this is dropped.
pub struct Listener { pub port: u16, wake: SocketAddr, closed: Arc<AtomicBool>, thread: Option<std::thread::JoinHandle<()>> }
impl Listener {
    pub fn open(bind: &str, port: u16, serve: impl Fn(TcpStream) + Send + Sync + 'static) -> std::io::Result<Self> {
        let socket = TcpListener::bind((bind, port))?;
        let at = socket.local_addr()?;
        let closed = Arc::new(AtomicBool::new(false));
        let (stop, serve) = (closed.clone(), Arc::new(serve));
        let thread = std::thread::spawn(move || for s in socket.incoming() {
            if stop.load(Ordering::SeqCst) { break }
            // Out of sockets: a short rest keeps this from spinning.
            let Ok(s) = s else { std::thread::sleep(Duration::from_millis(50)); continue };
            let _ = s.set_nodelay(true);
            let serve = serve.clone();
            std::thread::spawn(move || serve(s));
        });
        let wake = if at.ip().is_unspecified() { SocketAddr::from(([127, 0, 0, 1], at.port())) } else { at };
        Ok(Listener { port: at.port(), wake, closed, thread: Some(thread) })
    }
}
impl Drop for Listener {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
        if TcpStream::connect_timeout(&self.wake, Duration::from_secs(2)).is_ok() && let Some(t) = self.thread.take() { let _ = t.join(); }
    }
}

// ---- WebSockets --------------------------------------------------------------

pub enum Out { Text(String), Close(u16), Drop }
pub type Sender = mpsc::Sender<Out>;
pub enum Heard { Text(String), Closed(u16) }

fn config(max: usize) -> WebSocketConfig { WebSocketConfig::default().max_message_size(Some(max)).max_frame_size(Some(max)) }

/// Any stream we can read from in short turns, so that one thread can both listen and send.
pub trait Turns: Read + Write { fn turn(&self) -> std::io::Result<()>; }
// shortcut: each open connection looks for something to send 40 times a second, go async when one PC holds hundreds.
fn turn(s: &TcpStream) -> std::io::Result<()> { s.set_read_timeout(Some(Duration::from_millis(25)))?; s.set_write_timeout(Some(Duration::from_secs(20))) }
impl Turns for TcpStream { fn turn(&self) -> std::io::Result<()> { turn(self) } }
impl Turns for rustls::StreamOwned<rustls::ClientConnection, TcpStream> { fn turn(&self) -> std::io::Result<()> { turn(&self.sock) } }
impl<A: Turns, B: Turns> Turns for Either<A, B> { fn turn(&self) -> std::io::Result<()> { match self { Either::A(a) => a.turn(), Either::B(b) => b.turn() } } }
pub enum Either<A, B> { A(A), B(B) }
impl<A: Read, B: Read> Read for Either<A, B> { fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> { match self { Either::A(s) => s.read(b), Either::B(s) => s.read(b) } } }
impl<A: Write, B: Write> Write for Either<A, B> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> { match self { Either::A(s) => s.write(b), Either::B(s) => s.write(b) } }
    fn flush(&mut self) -> std::io::Result<()> { match self { Either::A(s) => s.flush(), Either::B(s) => s.flush() } }
}

/// Bytes that were read already, then the rest of the stream.
struct Replay { seen: std::io::Cursor<Vec<u8>>, stream: TcpStream }
impl Read for Replay { fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> { let n = self.seen.read(b)?; if n > 0 { Ok(n) } else { self.stream.read(b) } } }
impl Write for Replay { fn write(&mut self, b: &[u8]) -> std::io::Result<usize> { self.stream.write(b) } fn flush(&mut self) -> std::io::Result<()> { self.stream.flush() } }
impl Turns for Replay { fn turn(&self) -> std::io::Result<()> { turn(&self.stream) } }

/// Turns a request that was read already into a WebSocket.
pub fn accept(stream: TcpStream, r: Request, max: usize) -> Option<WebSocket<impl Turns>> {
    tungstenite::accept_with_config(Replay { seen: std::io::Cursor::new([r.raw, r.rest].concat()), stream }, Some(config(max))).ok()
}

pub enum Refused { Status(u16), Unreachable }
pub fn connect(address: &str, headers: &[(&str, &str)], max: usize) -> Result<WebSocket<impl Turns + use<>>, Refused> {
    use tungstenite::client::IntoClientRequest;
    let gone = |_| Refused::Unreachable;
    let url = url::Url::parse(address).map_err(|_| Refused::Unreachable)?;
    let host = url.host_str().ok_or(Refused::Unreachable)?.trim_matches(['[', ']']).to_string();
    let wait = Duration::from_secs(8);
    let port = url.port_or_known_default().unwrap_or(80);
    let proxy = if url.scheme() == "wss" { ureq::Proxy::try_from_env().filter(|_| !matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1")) } else { None };
    let (to, at) = proxy.as_ref().map_or((host.as_str(), port), |p| (p.host(), p.port()));
    let all: Vec<_> = (to, at).to_socket_addrs().map_err(gone)?.collect();
    let mut tcp = all.iter().find_map(|a| TcpStream::connect_timeout(a, wait).ok()).ok_or(Refused::Unreachable)?;
    tcp.set_nodelay(true).map_err(gone)?; tcp.set_read_timeout(Some(wait)).map_err(gone)?; tcp.set_write_timeout(Some(wait)).map_err(gone)?;
    if let Some(p) = &proxy {
        use base64::Engine;
        let login = p.username().map(|u| format!("Proxy-Authorization: Basic {}\r\n", base64::engine::general_purpose::STANDARD.encode(format!("{u}:{}", p.password().unwrap_or(""))))).unwrap_or_default();
        tcp.write_all(format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n{login}\r\n").as_bytes()).map_err(gone)?;
        // One byte at a time, so nothing that belongs to the next step gets lost.
        let mut said = vec![];
        while !said.ends_with(b"\r\n\r\n") { let mut b = [0]; tcp.read_exact(&mut b).map_err(gone)?; said.push(b[0]); if said.len() > 8192 { return Err(Refused::Unreachable) } }
        if said.get(9..12) != Some(b"200") { return Err(Refused::Unreachable) }
    }
    let stream = if url.scheme() == "wss" {
        use rustls_platform_verifier::BuilderVerifierExt;
        // Named, because rustls crashes when it finds two and has to choose.
        let tls = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider())).with_safe_default_protocol_versions()
            .and_then(|b| b.with_platform_verifier()).map_err(|_| Refused::Unreachable)?.with_no_client_auth();
        let name = rustls::pki_types::ServerName::try_from(host).map_err(|_| Refused::Unreachable)?;
        Either::A(rustls::StreamOwned::new(rustls::ClientConnection::new(Arc::new(tls), name).map_err(|_| Refused::Unreachable)?, tcp))
    } else { Either::B(tcp) };
    let mut req = address.into_client_request().map_err(|_| Refused::Unreachable)?;
    for (k, v) in headers { req.headers_mut().insert(tungstenite::http::HeaderName::from_bytes(k.as_bytes()).unwrap(), v.parse().map_err(|_| Refused::Unreachable)?); }
    match tungstenite::client::client_with_config(req, stream, Some(config(max))) {
        Ok((ws, _)) => Ok(ws),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))) => Err(Refused::Status(r.status().as_u16())),
        Err(_) => Err(Refused::Unreachable),
    }
}

/// The system may stop a wait at any moment. That says nothing about the connection.
fn interrupted(e: &tungstenite::Error) -> bool { matches!(e, tungstenite::Error::Io(e) if e.kind() == std::io::ErrorKind::Interrupted) }
/// Runs a connection until it ends. `hear` returns false to end it. Without a sign of life for `quiet`, it ends too.
/// With `ping`, this side asks for that sign.
pub fn run<S: Turns>(mut ws: WebSocket<S>, out: mpsc::Receiver<Out>, quiet: Duration, ping: bool, mut hear: impl FnMut(Heard) -> bool) {
    if ws.get_ref().turn().is_err() { hear(Heard::Closed(1006)); return }
    let (mut heard, mut asked) = (Instant::now(), Instant::now());
    let mut code = 1006;
    'open: loop {
        for o in out.try_iter() {
            let mut sent = match o {
                Out::Text(t) => ws.send(Message::text(t)),
                Out::Close(c) => { let _ = ws.close(Some(CloseFrame { code: c.into(), reason: "".into() })); let _ = ws.flush(); std::thread::sleep(Duration::from_millis(50)); break 'open }
                Out::Drop => break 'open,
            };
            // The rest is still in line, so go on with it.
            while sent.as_ref().is_err_and(interrupted) { sent = ws.flush() }
            if sent.is_err() { break 'open }
        }
        if ping && asked.elapsed() > Duration::from_secs(20) { asked = Instant::now(); if ws.send(Message::Ping(vec![].into())).is_err_and(|e| !interrupted(&e)) { break } }
        match ws.read() {
            Ok(m) => {
                heard = Instant::now();
                match m {
                    Message::Text(t) => if !hear(Heard::Text(t.to_string())) { break },
                    Message::Close(f) => { code = f.map_or(1005, |f| f.code.into()); let _ = ws.flush(); break }
                    _ => {}
                }
            }
            Err(e) if interrupted(&e) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => if heard.elapsed() > quiet { break },
            Err(_) => break,
        }
    }
    hear(Heard::Closed(code));
}

/// Where to send for a connection that comes and goes.
#[derive(Default)]
pub struct Outbox(Mutex<Option<Sender>>);
impl Outbox {
    pub fn open(&self) -> mpsc::Receiver<Out> { let (s, r) = mpsc::channel(); *lock(&self.0) = Some(s); r }
    pub fn shut(&self) { *lock(&self.0) = None }
    pub fn send(&self, o: Out) { if let Some(s) = &*lock(&self.0) { let _ = s.send(o); } }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tungstenite::protocol::Role;

    /// A stream that the system interrupts at every other step.
    struct Shaky { from: std::io::Cursor<Vec<u8>>, to: Arc<Mutex<Vec<u8>>>, odd: bool }
    impl Shaky { fn step(&mut self) -> std::io::Result<()> { self.odd = !self.odd; if self.odd { Err(std::io::ErrorKind::Interrupted.into()) } else { Ok(()) } } }
    impl Read for Shaky { fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> { self.step()?; self.from.read(b) } }
    impl Write for Shaky { fn write(&mut self, b: &[u8]) -> std::io::Result<usize> { self.step()?; let n = b.len().min(3); self.to.lock().unwrap().extend(&b[..n]); Ok(n) } fn flush(&mut self) -> std::io::Result<()> { Ok(()) } }
    impl Turns for Shaky { fn turn(&self) -> std::io::Result<()> { Ok(()) } }

    #[test]
    fn a_secure_connection_says_hello() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("wss://127.0.0.1:{}/live", server.local_addr().unwrap().port());
        let client = std::thread::spawn(move || connect(&url, &[], 1000).is_err());
        let (mut s, _) = server.accept().unwrap();
        let mut first = [0; 3];
        s.read_exact(&mut first).unwrap();
        assert_eq!(first[..2], [22, 3], "a TLS hello");
        drop(s);
        assert!(client.join().expect("no crash"), "not a real server");
    }

    #[test]
    fn an_interrupted_wait_keeps_the_connection() {
        let to = Arc::new(Mutex::new(vec![]));
        let ws = WebSocket::from_raw_socket(Shaky { from: std::io::Cursor::new(b"\x81\x02hi\x81\x02yo".to_vec()), to: to.clone(), odd: false }, Role::Client, None);
        let (send, queue) = mpsc::channel();
        send.send(Out::Text("hello there".into())).unwrap();
        let mut got = vec![];
        run(ws, queue, Duration::from_secs(5), false, |h| { if let Heard::Text(t) = h { got.push(t) } true });
        assert_eq!(got, ["hi", "yo"]);
        assert_eq!(to.lock().unwrap().len(), 2 + 4 + 11);
    }
}
