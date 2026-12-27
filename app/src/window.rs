//! The desktop window. It shows the page with the system's own web view.
use crate::util::*;
use crate::{Behind, Shell, open_page, say};
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::WindowBuilder;
use wry::{NewWindowResponse, WebContext, WebViewBuilder};

enum Ask { Show, Quit, Pick(mpsc::Sender<Option<PathBuf>>), Title(String), Closed }

struct Window(Mutex<EventLoopProxy<Ask>>);
impl Window { fn ask(&self, a: Ask) { let _ = lock(&self.0).send_event(a); } }
impl Shell for Window {
    fn show(&self) { self.ask(Ask::Show) }
    fn quit(&self) { self.ask(Ask::Quit) }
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
    let titles = shell.clone();
    let view = WebViewBuilder::new_with_web_context(&mut context).with_url(&behind.url).with_clipboard(true).with_devtools(false)
        .with_background_color((0xe4, 0xe2, 0xef, 255))
        // Only HiveMind's own page may show in this window. Web links go to the normal browser.
        .with_navigation_handler(move |to| to.starts_with(&origin) || to.starts_with(&boxed))
        .with_new_window_req_handler(|to, _| { if to.starts_with("https://") { open_page(&to) } NewWindowResponse::Deny })
        .with_document_title_changed_handler(move |t| titles.ask(Ask::Title(t)))
        .build(&window).map_err(|e| { behind.close(); bad(&e) })?;
    window.set_visible(true);
    window.set_focus();
    if handover { say("up") }

    let (mut quitting, mut working) = (false, false);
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
