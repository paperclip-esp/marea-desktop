//! Opening Marea without a network (0.4.3, with Marea 0.26.2 and later).
//!
//! Marea 0.26.2 keeps its application on the computer (a service worker and its caches), so it can open with no
//! network. Before, the app checked the server first and, when it didn't answer, showed its own offline screen
//! without even trying: the stored copy was never used. Now, when the check fails because of the network and Marea's
//! page said last time that its application is stored here, the window opens Marea anyway, and the web engine gets
//! it from that copy. If Marea's page doesn't say it has loaded within a few seconds (no copy after all: the engine
//! threw it away, or shows its own error page), the window goes back to the app's offline screen, with «Reintentar»,
//! never a blank page. Contract: Marea's `dev/briefs/app-escritorio.md`, «Hecho en la 0.26.2». See NOTES.md,
//! "Offline".

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime};
use url::Url;

use crate::server;

/// What the app remembers between launches: whether that Marea's application is stored on this computer.
const FLAG: &str = "stored_app";
/// How long Marea's stored page has to say it is there. Marea's service worker waits up to 4 seconds for the
/// network before giving its stored front page.
const GIVE_UP: Duration = Duration::from_secs(12);
/// After the engine says a page finished loading, how long Marea's page still has to say so (it says it on
/// `DOMContentLoaded`, which comes first, but the message may arrive a little later). Meanwhile, on Linux, the
/// window shows the engine's own error page («Could not connect…»): the bridge doesn't run there.
const AFTER_LOAD: Duration = Duration::from_millis(1500);

/// The stored copy being opened, until Marea's page says it has loaded.
#[derive(Default)]
pub struct Opening {
    pending: Mutex<Option<u64>>,
    next: AtomicU64,
}

/// Can that Marea open without a network on this computer? (What its page said the last time it loaded.)
pub fn stored<R: Runtime>(app: &AppHandle<R>, base: &Url) -> bool {
    let Some(flag) = server::get_flag(app, FLAG) else {
        return false;
    };
    let same = flag.get("origin").and_then(|o| o.as_str()) == Some(server::origin(base).as_str());
    same && flag.get("stored").and_then(|s| s.as_bool()) == Some(true)
}

/// Remembers what Marea's page said about its stored application.
pub fn remember<R: Runtime>(app: &AppHandle<R>, origin: &str, stored: bool) {
    let flag = serde_json::json!({ "origin": origin, "stored": stored });
    if server::get_flag(app, FLAG).as_ref() != Some(&flag) {
        server::set_flag(app, FLAG, flag);
    }
}

/// The window is about to open the stored copy: if Marea's page doesn't say it has loaded in time, give up.
pub fn begin<R: Runtime>(app: &AppHandle<R>) {
    let opening = app.state::<Opening>();
    let id = opening.next.fetch_add(1, Ordering::SeqCst) + 1;
    if let Ok(mut pending) = opening.pending.lock() {
        *pending = Some(id);
    }
    give_up_after(app, id, GIVE_UP);
}

/// The engine finished loading a page of Marea while the stored copy was being opened: Marea's own page says it has
/// loaded right before; an error page of the engine never does.
pub fn page_finished<R: Runtime>(app: &AppHandle<R>) {
    if let Some(id) = pending(app) {
        give_up_after(app, id, AFTER_LOAD);
    }
}

/// Marea's page has loaded: nothing to give up.
pub fn ready<R: Runtime>(app: &AppHandle<R>) {
    if let Ok(mut pending) = app.state::<Opening>().pending.lock() {
        *pending = None;
    }
}

/// A page that isn't Marea's loaded at Marea's address (an error page of a web engine that runs the bridge on its
/// error pages; WebKitGTK doesn't): if the stored copy was being opened, it isn't there.
pub fn not_marea<R: Runtime>(app: &AppHandle<R>) {
    if let Some(id) = pending(app) {
        give_up(app, id);
    }
}

/// Not opening the stored copy after all (the window couldn't even try).
pub fn cancel<R: Runtime>(app: &AppHandle<R>) {
    ready(app);
}

fn pending<R: Runtime>(app: &AppHandle<R>) -> Option<u64> {
    app.try_state::<Opening>().and_then(|o| o.pending.lock().ok().and_then(|p| *p))
}

fn give_up_after<R: Runtime>(app: &AppHandle<R>, id: u64, wait: Duration) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(wait).await;
        give_up(&app, id);
    });
}

/// No stored copy after all: don't try again until Marea's page says there is one, and back to the app's offline
/// screen, which checks the server again and offers «Reintentar». Only once per attempt.
fn give_up<R: Runtime>(app: &AppHandle<R>, id: u64) {
    let mine = match app.state::<Opening>().pending.lock() {
        Ok(mut pending) if *pending == Some(id) => {
            *pending = None;
            true
        }
        _ => false,
    };
    if !mine {
        return;
    }
    if let Some(base) = server::saved(app) {
        remember(app, &server::origin(&base), false);
    }
    if let Some(window) = app.get_webview_window(crate::MAIN) {
        let _ = window.navigate(crate::local_url("index.html"));
    }
}
