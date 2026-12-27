//! The desktop window. It shows the page with the system's own web view.
use crate::util::*;
use crate::{Behind, Shell, open_page, say};
use crate::setup::no_page;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::WindowBuilder;
use wry::dpi::LogicalPosition;
use wry::{NewWindowResponse, PageLoadEvent, Rect, WebContext, WebView, WebViewBuilder};

enum Ask { Show, Quit, Pick(mpsc::Sender<Option<PathBuf>>), Title(String), Closed, Browse(Value), /** The browser: a page starts or is done, or has a new title. */ Seen(Value) }

struct Window(Mutex<EventLoopProxy<Ask>>);
impl Window { fn ask(&self, a: Ask) { let _ = lock(&self.0).send_event(a); } }
impl Shell for Window {
    fn show(&self) { self.ask(Ask::Show) }
    fn quit(&self) { self.ask(Ask::Quit) }
    fn browse(&self) -> Option<Box<dyn Fn(Value) + Send + Sync>> { let to = lock(&self.0).clone(); let to = Mutex::new(to); Some(Box::new(move |what| { let _ = lock(&to).send_event(Ask::Browse(what)); })) }
    fn pick(&self, cancel: &Cancel) -> R<Option<PathBuf>> {
        let (tell, told) = mpsc::channel();
        self.ask(Ask::Pick(tell));
        while !cancel.stopped() {
            match told.recv_timeout(Duration::from_millis(100)) { Ok(p) => return Ok(p), Err(mpsc::RecvTimeoutError::Timeout) => {} Err(_) => break }
        }
        Ok(None)
    }
}

pub fn problem(text: &str) {
    rfd::MessageDialog::new().set_level(rfd::MessageLevel::Error).set_title("HiveMind Queen Bee could not go on").set_description(text).show();
}

fn is_web(to: &str) -> bool { url::Url::parse(to).is_ok_and(|u| ["http", "https"].contains(&u.scheme())) }

/// On a Mac, our page replaced the window's first view, so the browser has to go into the one that is there now.
#[cfg(target_os = "macos")] struct Inside(wry::raw_window_handle::AppKitWindowHandle);
#[cfg(target_os = "macos")] impl wry::raw_window_handle::HasWindowHandle for Inside {
    fn window_handle(&self) -> Result<wry::raw_window_handle::WindowHandle<'_>, wry::raw_window_handle::HandleError> { Ok(unsafe { wry::raw_window_handle::WindowHandle::borrow_raw(self.0.into()) }) }
}

/// The user's browser: websites in a view of their own on top of our page, with their own storage.
/// They get no way to our page, the engine or the files on this PC.
/// shortcut: a site's pop-up opens in the same view, so "log in with ..." pop-ups that report back don't work. Give them a window when people need that.
fn open_web(window: &tao::window::Window, page: &WebView, storage: &mut WebContext, shell: &Arc<Window>, to: &str) -> wry::Result<WebView> {
    let (s1, s2, s3) = (shell.clone(), shell.clone(), shell.clone());
    let b = WebViewBuilder::new_with_web_context(storage).with_url(to).with_visible(false).with_focused(false).with_devtools(false)
        .with_bounds(Rect { position: LogicalPosition::new(0, 0).into(), size: LogicalSize::new(100, 100).into() })
        // The last three are what sites put in their own frames.
        .with_navigation_handler(|to| is_web(&to) || ["about:", "blob:", "data:"].iter().any(|s| to.starts_with(s)))
        .with_new_window_req_handler(move |to, _| { if is_web(&to) { s1.ask(Ask::Browse(json!({ "url": to }))) } NewWindowResponse::Deny })
        .with_on_page_load_handler(move |what, url| s2.ask(Ask::Seen(json!({ "url": url, "loading": matches!(what, PageLoadEvent::Started) }))))
        .with_document_title_changed_handler(move |t| s3.ask(Ask::Seen(json!({ "title": t }))));
    #[cfg(target_os = "macos")] {
        use wry::WebViewExtMacOS;
        let _ = window;
        let Some(v) = page.ns_window().contentView() else { return b.build_as_child(window) };
        let inside = Inside(wry::raw_window_handle::AppKitWindowHandle::new(std::ptr::NonNull::from(&*v).cast()));
        b.build_as_child(&inside)
    }
    #[cfg(not(target_os = "macos"))] { let _ = page; b.build_as_child(window) }
}

pub fn run(ui_port: u16, handover: bool) -> R<()> {
    let bad = |e: &dyn std::fmt::Display| err(format!("The window did not open: {e}"));
    let events = EventLoopBuilder::<Ask>::with_user_event().build();
    let shell = Arc::new(Window(Mutex::new(events.create_proxy())));
    let window = WindowBuilder::new().with_title("HiveMind Queen Bee").with_inner_size(LogicalSize::new(1280.0, 820.0)).with_min_inner_size(LogicalSize::new(420.0, 520.0)).with_visible(false).build(&events).map_err(|e| bad(&e))?;
    #[cfg(windows)] {
        use tao::platform::windows::IconExtWindows;
        // The icon in the program file.
        window.set_window_icon(tao::window::Icon::from_resource(1, None).ok());
    }
    let behind = Arc::new(Behind::open(ui_port, shell.clone())?);
    let origin = behind.url.split('#').next().unwrap_or("").to_string();
    let boxed = format!("{}view/", origin.replace("127.0.0.1", "localhost"));
    // The web view keeps its own files here, not next to the program.
    let mut context = WebContext::new(Some(crate::keys::hivemind_home().join("queen").join("webview")));
    let mut storage = WebContext::new(Some(crate::keys::hivemind_home().join("queen").join("browser")));
    let (titles, fresh) = (shell.clone(), shell.clone());
    let view = WebViewBuilder::new_with_web_context(&mut context).with_url(&behind.url).with_clipboard(true).with_devtools(false)
        .with_background_color((0xe4, 0xe2, 0xef, 255))
        // Only HiveMind's own page may show in this window. Web links go to the normal browser.
        .with_navigation_handler(move |to| to.starts_with(&origin) || to.starts_with(&boxed))
        .with_new_window_req_handler(|to, _| { if to.starts_with("https://") { open_page(&to) } NewWindowResponse::Deny })
        .with_document_title_changed_handler(move |t| titles.ask(Ask::Title(t)))
        // A fresh page of ours knows nothing of the browser on top of it.
        .with_on_page_load_handler(move |_, _| fresh.ask(Ask::Browse(json!({ "place": null }))))
        .build(&window).map_err(|e| { behind.close(); bad(&e) })?;
    window.set_visible(true);
    window.set_focus();
    if handover { say("up") }

    let (mut quitting, mut working) = (false, false);
    let (mut web, mut now, mut place, mut focus) = (None::<WebView>, no_page(), Value::Null, false);
    events.run(move |event, _, flow| {
        let _ = (&view, &context);
        *flow = ControlFlow::Wait;
        let mut quit = false;
        match event {
            Event::NewEvents(StartCause::Init) => {}
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } if !quitting => {
                quit = !working || rfd::MessageDialog::new().set_parent(&window).set_level(rfd::MessageLevel::Warning).set_title("Your AI is still working")
                    .set_description("If you quit now, it stops. Files it already changed are kept.\n\nStop and quit?").set_buttons(rfd::MessageButtons::YesNo).show() == rfd::MessageDialogResult::Yes;
            }
            Event::UserEvent(a) => match a {
                Ask::Show => { window.set_minimized(false); window.set_visible(!quitting); window.set_focus() }
                Ask::Quit => quit = true,
                Ask::Pick(tell) => { let _ = tell.send(rfd::FileDialog::new().set_parent(&window).set_title("Choose a project folder").pick_folder()); }
                // The page puts a dot in the title while the user's AI works.
                Ask::Title(t) => { working = t.starts_with('●'); window.set_title(&t.replacen("HiveMind", "HiveMind Queen Bee", 1)) }
                Ask::Browse(b) => {
                    if let Some(p) = b.get("place") { place = p.clone() }
                    match b["url"].as_str() {
                        Some("") => { web = None; now = no_page(); behind.setup.browsed(now.clone()) }
                        Some(to) if is_web(to) => {
                            // The web view doesn't say if there is a page before or after this one, so both buttons stay on.
                            now = json!({ "url": to, "title": "", "loading": true, "back": true, "forward": true, "problem": "" });
                            focus = true;
                            let went = match &web { Some(w) => w.load_url(to), None => open_web(&window, &view, &mut storage, &shell, to).map(|w| web = Some(w)) };
                            if let Err(e) = went { now["problem"] = e.to_string().into(); now["loading"] = false.into() }
                            behind.setup.browsed(now.clone());
                        }
                        _ => {}
                    }
                    if let Some(w) = &web {
                        let _ = match b["go"].as_str() { Some("back") => w.evaluate_script("history.back()"), Some("forward") => w.evaluate_script("history.forward()"), Some("reload") => w.reload(), Some("stop") => { now["loading"] = false.into(); behind.setup.browsed(now.clone()); w.evaluate_script("window.stop()") } _ => Ok(()) };
                        let n = |k: &str| place[k].as_f64().unwrap_or(0.0);
                        if place.is_object() { let _ = w.set_bounds(Rect { position: LogicalPosition::new(n("x"), n("y")).into(), size: LogicalSize::new(n("width"), n("height")).into() }); }
                        let _ = w.set_visible(place.is_object());
                        if place.is_object() && std::mem::take(&mut focus) { let _ = w.focus(); }
                    }
                }
                // shortcut: a Mac doesn't tell when a page can't be opened, so that one stays blank.
                Ask::Seen(s) => if let Some(w) = &web {
                    let before = now.clone();
                    for (k, v) in s.as_object().into_iter().flatten() { now[k] = v.clone() }
                    // Some sites change their address without loading a page.
                    if let Ok(at) = w.url() && is_web(&at) { now["url"] = at.into() }
                    if now != before { behind.setup.browsed(now.clone()) }
                },
                Ask::Closed => *flow = ControlFlow::Exit,
            },
            _ => {}
        }
        if quit && !quitting {
            quitting = true;
            window.set_visible(false);
            // Lets the app save and stop the AI first, but not forever.
            let (b, s) = (behind.clone(), shell.clone());
            std::thread::spawn(move || { b.close(); s.ask(Ask::Closed) });
            std::thread::spawn(|| { std::thread::sleep(Duration::from_secs(15)); std::process::exit(1) });
        }
    });
}
