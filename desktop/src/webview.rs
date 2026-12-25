//! The native web views laid over the main window: one for the Artifacts lenses, and one per
//! session for the Browser lens (the `browser` extension), dropped once that session is archived. Rune draws on a GPU surface and has no web view of its
//! own; a claude.ai artifact or a web page needs a real browser, and WebKit's default store keeps
//! its cookies across launches, so signing in to a site there is done once.
//!
//! A native view covers whatever Rune draws at the same place, menus and dialogs included: the
//! caller hides it while one is open. The Artifacts view is hidden then; the browser view is moved
//! out of the window instead, so the page keeps its size and an agent can still drive it and take
//! a picture of it (`browser_*`). Off macOS there is no view: `sync` and `reload` do nothing,
//! `snapshot` answers `None`, and the lenses offer the browser instead (`available`).

/// Whether the lenses can show pages in place.
pub fn available() -> bool {
    cfg!(target_os = "macos")
}

/// What the browser view shows: its address, its title and whether a page is loading.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PageInfo {
    pub url: String,
    pub title: String,
    pub loading: bool,
}

#[cfg(target_os = "macos")]
pub use mac::{
    browser_back, browser_drop, browser_eval, browser_info, browser_navigate, browser_reload,
    browser_screenshot, browser_sessions, browser_sync, reload, snapshot, sync,
};

#[cfg(not(target_os = "macos"))]
pub fn sync(_target: Option<(&str, [f32; 4])>) {}

#[cfg(not(target_os = "macos"))]
pub fn reload() {}

#[cfg(not(target_os = "macos"))]
pub fn snapshot(done: impl FnOnce(Option<Vec<u8>>) + 'static) {
    done(None)
}

#[cfg(not(target_os = "macos"))]
pub fn browser_sync(_shown: Option<(&str, [f32; 4])>) {}

#[cfg(not(target_os = "macos"))]
pub fn browser_navigate(_session: &str, _url: &str) {}

#[cfg(not(target_os = "macos"))]
pub fn browser_back(_session: &str) {}

#[cfg(not(target_os = "macos"))]
pub fn browser_reload(_session: &str) {}

#[cfg(not(target_os = "macos"))]
pub fn browser_info(_session: &str) -> Option<PageInfo> {
    None
}

#[cfg(not(target_os = "macos"))]
pub fn browser_eval(
    _session: &str,
    _body: &str,
    done: impl FnOnce(Result<String, String>) + 'static,
) {
    done(Err("no web view on this platform".into()))
}

#[cfg(not(target_os = "macos"))]
pub fn browser_screenshot(_session: &str, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
    done(None)
}

#[cfg(not(target_os = "macos"))]
pub fn browser_sessions() -> Vec<String> {
    Vec::new()
}

#[cfg(not(target_os = "macos"))]
pub fn browser_drop(_session: &str) {}

#[cfg(target_os = "macos")]
pub(crate) mod mac {
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{MainThreadMarker, msg_send};
    use objc2_app_kit::{NSApplication, NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{
        NSDictionary, NSError, NSPoint, NSRect, NSSize, NSString, NSURL, NSURLRequest,
    };
    use objc2_web_kit::{WKContentWorld, WKWebView, WKWebViewConfiguration};

    use super::PageInfo;

    const ARTIFACTS: &str = "artifacts";
    /// A browser view's key: this prefix and its session id.
    const BROWSER: &str = "browser:";
    /// Where the browser view waits while its lens is not shown: out of the window, at its size.
    const PARKED_X: f64 = -30_000.0;
    /// The size a browser view gets before its lens was ever shown.
    const DEFAULT_SIZE: [f32; 2] = [1280.0, 800.0];

    struct Native {
        view: Retained<WKWebView>,
        url: Option<String>,
        frame: [f32; 4],
    }

    thread_local! {
        // AppKit views live on the main thread, which is where Rune runs `poll` and the handlers.
        static NATIVE: RefCell<HashMap<String, Native>> = RefCell::new(HashMap::new());
        static KEYS: Cell<bool> = const { Cell::new(false) };
    }

    /// The editing action of a ⌘ shortcut a page takes: copy, cut, paste, select all, undo, redo.
    pub(super) fn edit_action(chars: &str, shift: bool) -> Option<&'static str> {
        Some(match (chars.to_ascii_lowercase().as_str(), shift) {
            ("c", false) => "copy:",
            ("x", false) => "cut:",
            ("v", false) => "paste:",
            ("a", false) => "selectAll:",
            ("z", false) => "undo:",
            ("z", true) => "redo:",
            _ => return None,
        })
    }

    /// ⌘C, ⌘V and the other editing keys reach a page through the menu bar's Edit items, which
    /// Rune's window does not give a web view: while one of our views has the keyboard, they are
    /// sent to it directly. Installed once, with the first view.
    fn install_edit_keys() {
        if KEYS.with(|k| k.replace(true)) {
            return;
        }
        const KEY_DOWN_MASK: u64 = 1 << 10;
        const COMMAND: usize = 1 << 20;
        const SHIFT: usize = 1 << 17;
        const OTHERS: usize = (1 << 18) | (1 << 19); // control, option
        let block = RcBlock::new(|event: *mut AnyObject| -> *mut AnyObject {
            // SAFETY: AppKit hands a live key event on the main thread.
            let Some(ev) = (unsafe { event.as_ref() }) else {
                return event;
            };
            let flags: usize = unsafe { msg_send![ev, modifierFlags] };
            if flags & COMMAND == 0 || flags & OTHERS != 0 {
                return event;
            }
            let chars: Option<Retained<NSString>> =
                unsafe { msg_send![ev, charactersIgnoringModifiers] };
            let Some(action) = chars.and_then(|c| edit_action(&c.to_string(), flags & SHIFT != 0))
            else {
                return event;
            };
            let Some(mtm) = MainThreadMarker::new() else {
                return event;
            };
            let app = NSApplication::sharedApplication(mtm);
            let Some(window) = app.keyWindow() else {
                return event;
            };
            let ours = window.firstResponder().is_some_and(|r| {
                NATIVE.with_borrow(|map| {
                    map.values().any(|n| {
                        let v: &AnyObject = &n.view;
                        // SAFETY: a responder of the key window; NSView answers isDescendantOf:.
                        std::ptr::eq(&*r as *const _ as *const AnyObject, v)
                            || unsafe {
                                let is_view: bool =
                                    msg_send![&*r, isKindOfClass: objc2::class!(NSView)];
                                is_view && msg_send![&*r, isDescendantOf: &*n.view]
                            }
                    })
                })
            });
            if !ours {
                return event;
            }
            let sel =
                objc2::runtime::Sel::register(&std::ffi::CString::new(action).expect("selector"));
            // SAFETY: a nil target sends the action along the key window's responder chain,
            // which starts at the web view.
            let sent: bool = unsafe {
                msg_send![&*app, sendAction: sel, to: std::ptr::null::<AnyObject>(), from: std::ptr::null::<AnyObject>()]
            };
            if sent { std::ptr::null_mut() } else { event }
        });
        // SAFETY: main thread; AppKit copies the block and keeps the monitor for the process.
        let token: *mut AnyObject = unsafe {
            msg_send![objc2::class!(NSEvent), addLocalMonitorForEventsMatchingMask: KEY_DOWN_MASK, handler: &*block]
        };
        // The monitor lives as long as the app: its token is never removed.
        let _ = token;
    }

    fn create(mtm: MainThreadMarker) -> Option<Native> {
        install_edit_keys();
        let app = NSApplication::sharedApplication(mtm);
        let window = app.mainWindow().or_else(|| app.keyWindow())?;
        let content = window.contentView()?;
        // SAFETY: plain WebKit object creation on the main thread; the configuration is copied by
        // the initializer.
        let view = unsafe {
            let config = WKWebViewConfiguration::new(mtm);
            WKWebView::initWithFrame_configuration(mtm.alloc(), NSRect::ZERO, &config)
        };
        view.setHidden(true);
        content.addSubview(&view);
        // Rune lifts its Metal layer to zPosition 1 when the window uses system materials, and
        // siblings composite by zPosition first: the page would be drawn under the app.
        // SAFETY: a CALayer property set on the main thread; a WKWebView is always layer-backed.
        unsafe {
            let layer: *mut AnyObject = msg_send![&*view, layer];
            if let Some(layer) = layer.as_ref() {
                let _: () = msg_send![layer, setZPosition: 10.0f64];
            }
        }
        Some(Native {
            view,
            url: None,
            frame: [0.0; 4],
        })
    }

    /// The view of `slot`, made on first use; a view whose window is gone is made again.
    fn with_view<R>(slot: &str, f: impl FnOnce(&mut Native) -> R) -> Option<R> {
        let mtm = MainThreadMarker::new()?;
        NATIVE.with_borrow_mut(|map| {
            if map.get(slot).is_some_and(|n| n.view.window().is_none()) {
                map.remove(slot);
            }
            if !map.contains_key(slot) {
                let mut n = create(mtm)?;
                if slot.starts_with(BROWSER) {
                    let [w, h] = DEFAULT_SIZE;
                    place(&mut n, [PARKED_X as f32, 0.0, w, h]);
                    n.view.setHidden(false);
                }
                map.insert(slot.to_string(), n);
            }
            map.get_mut(slot).map(f)
        })
    }

    /// The view of `slot` if it exists, without making one.
    fn existing(slot: &str) -> Option<Retained<WKWebView>> {
        NATIVE.with_borrow(|map| map.get(slot).map(|n| n.view.clone()))
    }

    fn place(n: &mut Native, frame: [f32; 4]) {
        if n.frame != frame {
            let [x, y, w, h] = frame.map(f64::from);
            n.view
                .setFrame(NSRect::new(NSPoint::new(x, y), NSSize::new(w, h)));
            n.frame = frame;
        }
    }

    fn load(view: &WKWebView, url: &str) {
        let Some(url) = NSURL::URLWithString(&NSString::from_str(url)) else {
            return;
        };
        // SAFETY: a plain navigation request on the main thread.
        unsafe { view.loadRequest(&NSURLRequest::requestWithURL(&url)) };
    }

    /// A clicked web view keeps the keyboard: hand it back to the window's own view, or the app's
    /// shortcuts would stop reaching Rune while the page is out of sight.
    fn release_keyboard(view: &WKWebView) {
        if let Some(window) = view.window()
            && let Some(content) = window.contentView()
        {
            window.makeFirstResponder(Some(&content));
        }
    }

    fn hide(view: &WKWebView) {
        if view.isHidden() {
            return;
        }
        release_keyboard(view);
        view.setHidden(true);
    }

    /// Shows `url` over `frame` (window points, from the top left, like Rune's layout and the
    /// window's flipped content view) in the Artifacts view, or hides it with `None`.
    pub fn sync(target: Option<(&str, [f32; 4])>) {
        let Some((url, frame)) = target else {
            if let Some(view) = existing(ARTIFACTS) {
                hide(&view);
            }
            return;
        };
        with_view(ARTIFACTS, |n| {
            place(n, frame);
            if n.url.as_deref() != Some(url) {
                load(&n.view, url);
                n.url = Some(url.to_string());
            }
            if n.view.isHidden() {
                n.view.setHidden(false);
            }
        });
    }

    pub fn reload() {
        if let Some(view) = existing(ARTIFACTS) {
            // SAFETY: reloads the current page on the main thread.
            unsafe { view.reload() };
        }
    }

    fn png_of(image: &NSImage) -> Option<Vec<u8>> {
        let tiff = image.TIFFRepresentation()?;
        let rep = NSBitmapImageRep::imageRepWithData(&tiff)?;
        // SAFETY: an empty property dictionary is a valid one.
        let png = unsafe {
            rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())
        }?;
        Some(png.to_vec())
    }

    fn capture(view: Retained<WKWebView>, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
        // WebKit takes a block it may call once; `done` is consumed on that call.
        let done = Cell::new(Some(done));
        let block = RcBlock::new(move |image: *mut NSImage, _error: *mut NSError| {
            // SAFETY: WebKit passes a valid image, or null along with an error.
            let png = unsafe { image.as_ref() }.and_then(png_of);
            if let Some(done) = done.take() {
                done(png);
            }
        });
        // SAFETY: a nil configuration captures the visible bounds.
        unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &block) };
    }

    /// The visible part of the Artifacts page as a PNG, handed to `done` on the main thread once
    /// WebKit has drawn it; `None` while no page is shown or when the capture fails.
    pub fn snapshot(done: impl FnOnce(Option<Vec<u8>>) + 'static) {
        match existing(ARTIFACTS).filter(|v| !v.isHidden()) {
            Some(view) => capture(view, done),
            None => done(None),
        }
    }

    fn browser_key(session: &str) -> String {
        format!("{BROWSER}{session}")
    }

    /// Lays the browser view of the session `shown` over its frame, and parks every other one out
    /// of the window: their pages stay loaded, at the same size, for an agent to drive.
    pub fn browser_sync(shown: Option<(&str, [f32; 4])>) {
        let shown_key = shown.map(|(id, _)| browser_key(id));
        if let Some((id, frame)) = shown {
            with_view(&browser_key(id), |n| place(n, frame));
        }
        NATIVE.with_borrow_mut(|map| {
            for (key, n) in map.iter_mut() {
                if key.starts_with(BROWSER)
                    && Some(key) != shown_key.as_ref()
                    && n.frame[0] != PARKED_X as f32
                {
                    release_keyboard(&n.view);
                    let [_, y, w, h] = n.frame;
                    place(n, [PARKED_X as f32, y, w, h]);
                }
            }
        });
    }

    /// The sessions that have a browser view.
    pub fn browser_sessions() -> Vec<String> {
        NATIVE.with_borrow(|map| {
            map.keys()
                .filter_map(|k| k.strip_prefix(BROWSER).map(str::to_string))
                .collect()
        })
    }

    /// Closes the browser view of `session` and frees its page.
    pub fn browser_drop(session: &str) {
        let gone = NATIVE.with_borrow_mut(|map| map.remove(&browser_key(session)));
        if let Some(n) = gone {
            release_keyboard(&n.view);
            // SAFETY: stops the page and takes the view out of the window, on the main thread.
            unsafe { n.view.stopLoading() };
            n.view.removeFromSuperview();
        }
    }

    pub fn browser_navigate(session: &str, url: &str) {
        with_view(&browser_key(session), |n| load(&n.view, url));
    }

    pub fn browser_back(session: &str) {
        if let Some(view) = existing(&browser_key(session)) {
            // SAFETY: a navigation on the main thread; nothing to go back to is a no-op.
            unsafe { view.goBack() };
        }
    }

    pub fn browser_reload(session: &str) {
        if let Some(view) = existing(&browser_key(session)) {
            // SAFETY: reloads the current page on the main thread.
            unsafe { view.reload() };
        }
    }

    /// The page of the session's browser view; `None` before the view exists.
    pub fn browser_info(session: &str) -> Option<PageInfo> {
        let view = existing(&browser_key(session))?;
        // SAFETY: property reads on the main thread.
        unsafe {
            Some(PageInfo {
                url: view
                    .URL()
                    .and_then(|u| u.absoluteString())
                    .map(|s| s.to_string())
                    .unwrap_or_default(),
                title: view.title().map(|s| s.to_string()).unwrap_or_default(),
                loading: view.isLoading(),
            })
        }
    }

    /// Runs `body` as the body of an async function in the page (it may `await`), and hands what
    /// it returns to `done`: a string as is, anything else as its description. A thrown error or a
    /// rejected promise is an `Err`.
    pub fn browser_eval(
        session: &str,
        body: &str,
        done: impl FnOnce(Result<String, String>) + 'static,
    ) {
        let Some(mtm) = MainThreadMarker::new() else {
            return done(Err("not on the main thread".into()));
        };
        let Some(view) = with_view(&browser_key(session), |n| n.view.clone()) else {
            return done(Err("the hooked window is not open".into()));
        };
        let done = Cell::new(Some(done));
        let block = RcBlock::new(move |value: *mut AnyObject, error: *mut NSError| {
            // SAFETY: WebKit passes a valid object or null, and an error or null.
            let out = match unsafe { (error.as_ref(), value.as_ref()) } {
                (Some(e), _) => Err(e.localizedDescription().to_string()),
                (None, None) => Ok(String::new()),
                (None, Some(v)) => Ok(match v.downcast_ref::<NSString>() {
                    Some(s) => s.to_string(),
                    None => {
                        // SAFETY: every object answers `description` with an NSString.
                        let d: Retained<NSString> = unsafe { msg_send![v, description] };
                        d.to_string()
                    }
                }),
            };
            if let Some(done) = done.take() {
                done(out);
            }
        });
        // SAFETY: an async function body in the page's own world, no arguments, main frame.
        unsafe {
            let world = WKContentWorld::pageWorld(mtm);
            view.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
                &NSString::from_str(body),
                None,
                None,
                &world,
                Some(&block),
            );
        }
    }

    /// The session's browser page as a PNG, at the size it has (parked or shown).
    pub fn browser_screenshot(session: &str, done: impl FnOnce(Option<Vec<u8>>) + 'static) {
        match existing(&browser_key(session)) {
            Some(view) => capture(view, done),
            None => done(None),
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    #[test]
    fn editing_shortcuts_map_to_their_actions() {
        use super::mac::edit_action;
        assert_eq!(edit_action("v", false), Some("paste:"));
        assert_eq!(edit_action("C", false), Some("copy:"));
        assert_eq!(edit_action("z", true), Some("redo:"));
        assert_eq!(edit_action("v", true), None);
        assert_eq!(edit_action("q", false), None);
    }
}
