//! The Browser lens (the `browser` extension): each session has its own web page in a native view
//! (`webview.rs`), which the person browses with an address bar and the session's agent drives
//! through the extension's tools. A session's view is closed, and its memory freed, once the
//! session is archived. The views share WebKit's cookie store: a site signed in to once is signed
//! in for every session.
//!
//! The extension's service sends each step as a `browserCommand` event on `/api/stream`
//! (`{ id, session, op, url?, js? }`), and the app answers at `POST /api/browser/result`. The steps are
//! plain: go to a URL, read the page's address and title, run a script, go back, reload, take a
//! picture. What a snapshot or a click is lives in the extension's scripts, not here. Only the
//! macOS app has the view; the others never answer, so a macOS app connected to the same service
//! can.
use base64::Engine;
use rune::TextEdit;
use serde_json::{Value, json};

use crate::app::{Hooked, Lens, Page};
use crate::webview::{self, PageInfo};

pub const EXTENSION: &str = "browser";

pub struct Browser {
    /// The session whose page the lens shows: the address bar and `page` are that page's.
    pub session: Option<String>,
    pub address: TextEdit,
    /// Where the lens's body is, in window points: the view is laid there while the lens shows.
    pub frame: Option<[f32; 4]>,
    pub page: PageInfo,
    /// Beside the session's lens rather than in a tab of its own, `split_w` points wide (0: the
    /// default). The context dock gives up its place meanwhile.
    pub split: bool,
    pub split_w: f32,
}

impl Default for Browser {
    fn default() -> Self {
        Self {
            session: None,
            address: TextEdit::new(""),
            frame: None,
            page: PageInfo::default(),
            split: false,
            split_w: 0.0,
        }
    }
}

/// What the address bar's text opens: a URL as typed, a host without its scheme, or a search.
pub fn address_url(typed: &str) -> Option<String> {
    let t = typed.trim();
    if t.is_empty() {
        return None;
    }
    if t.contains("://") || t.starts_with("about:") {
        return Some(t.to_string());
    }
    let host = t.split('/').next().unwrap_or(t);
    let looks_like_host = !t.contains(' ')
        && (host.contains('.')
            || host.starts_with("localhost")
            || host.parse::<std::net::IpAddr>().is_ok());
    if looks_like_host {
        let local =
            host.starts_with("localhost") || host.starts_with("127.") || host.starts_with("[::1]");
        return Some(format!("{}://{t}", if local { "http" } else { "https" }));
    }
    let q: String = url_query(t);
    Some(format!("https://duckduckgo.com/?q={q}"))
}

fn url_query(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            b' ' => "+".to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn answer(id: String, result: Result<Value, String>) {
    let body = match result {
        Ok(data) => json!({ "id": id, "ok": true, "data": data }),
        Err(e) => json!({ "id": id, "ok": false, "error": e }),
    };
    std::thread::spawn(move || {
        let _ = crate::api::post("/api/browser/result", body);
    });
}

fn info_json(p: &PageInfo) -> Value {
    json!({ "url": p.url, "title": p.title, "loading": p.loading })
}

impl Hooked {
    pub fn browser_on(&self) -> bool {
        self.lens_on(Lens::Browser)
    }

    /// The browser shows beside the lens of the open session.
    pub fn browser_split_shown(&self) -> bool {
        self.browser.split
            && self.page == Page::Session
            && self.lens != Lens::Browser
            && self.browser_on()
            && webview::available()
    }

    pub fn browser_split_width(&self) -> f32 {
        let w = if self.browser.split_w > 0.0 {
            self.browser.split_w
        } else {
            self.window_w * 0.45
        };
        w.clamp(360.0, (self.window_w * 0.7).max(360.0))
    }

    /// Puts the browser beside the conversation, or back in its tab.
    pub fn toggle_browser_split(&mut self) {
        self.browser.split = !self.browser.split;
        let on = self.browser.split;
        self.lens = if on { Lens::Converse } else { Lens::Browser };
        self.save_pref("browserSplit", &on);
    }

    pub fn browser_frame(&mut self, frame: [f32; 4]) {
        if self.browser.frame != Some(frame) {
            self.browser.frame = Some(frame);
            self.sync_browser();
        }
    }

    /// Lays the open session's view over the lens and parks the others, closes the views of
    /// archived sessions, and follows the shown page's address; true when what the lens shows
    /// changed. Called on every poll.
    pub fn sync_browser(&mut self) -> bool {
        for id in webview::browser_sessions() {
            if self.meta.get(&id).is_some_and(|m| m.archived) {
                webview::browser_drop(&id);
            }
        }
        let open = self.open_session_id().map(str::to_string);
        let mut changed = false;
        if open != self.browser.session {
            self.browser.session = open.clone();
            self.browser.page = PageInfo::default();
            self.browser.address = TextEdit::new("");
            changed = true;
        }
        let shown = self.page == Page::Session
            && (self.lens == Lens::Browser || self.browser_split_shown())
            && self.browser_on()
            && !self.overlay_open();
        let target = match (&open, self.browser.frame) {
            (Some(id), Some(frame)) if shown => Some((id.as_str(), frame)),
            _ => None,
        };
        webview::browser_sync(target);
        let Some(info) = open.as_deref().and_then(webview::browser_info) else {
            return changed;
        };
        if info == self.browser.page {
            return changed;
        }
        if info.url != self.browser.page.url {
            self.browser.address = TextEdit::new(info.url.clone());
        }
        self.browser.page = info;
        true
    }

    /// The address bar's Enter.
    pub fn browser_go(&mut self) {
        if let (Some(id), Some(url)) = (
            self.browser.session.clone(),
            address_url(&self.browser.address.text),
        ) {
            webview::browser_navigate(&id, &url);
        }
    }

    pub fn browser_back(&mut self) {
        if let Some(id) = self.browser.session.as_deref() {
            webview::browser_back(id);
        }
    }

    pub fn browser_reload(&mut self) {
        if let Some(id) = self.browser.session.as_deref() {
            webview::browser_reload(id);
        }
    }

    /// One step an agent asked for, from the stream's `browserCommand`.
    pub fn browser_command(&mut self, cmd: &Value) {
        if !webview::available() || !self.browser_on() {
            return;
        }
        let Some(id) = cmd["id"].as_str().map(str::to_string) else {
            return;
        };
        let Some(session) = cmd["session"].as_str().filter(|s| !s.is_empty()) else {
            return answer(
                id,
                Err("no session: the browser belongs to a session".into()),
            );
        };
        if self.meta.get(session).is_some_and(|m| m.archived) {
            return answer(
                id,
                Err("this session is archived: its browser is closed".into()),
            );
        }
        match cmd["op"].as_str().unwrap_or_default() {
            "navigate" => match cmd["url"].as_str() {
                Some(url)
                    if url.starts_with("http://")
                        || url.starts_with("https://")
                        || url.starts_with("about:") =>
                {
                    webview::browser_navigate(session, url);
                    answer(id, Ok(json!({})));
                }
                _ => answer(id, Err("an http(s) URL is expected".into())),
            },
            "info" => {
                let info = webview::browser_info(session).unwrap_or_default();
                answer(id, Ok(info_json(&info)));
            }
            "back" => {
                webview::browser_back(session);
                answer(id, Ok(json!({})));
            }
            "reload" => {
                webview::browser_reload(session);
                answer(id, Ok(json!({})));
            }
            "eval" => {
                let js = cmd["js"].as_str().unwrap_or_default();
                webview::browser_eval(session, js, move |r| answer(id, r.map(Value::String)));
            }
            "screenshot" => webview::browser_screenshot(session, move |png| {
                answer(
                    id,
                    png.map(|p| Value::String(base64::engine::general_purpose::STANDARD.encode(p)))
                        .ok_or_else(|| "the page could not be captured".to_string()),
                )
            }),
            op => answer(id, Err(format!("unknown step {op}"))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_bar_opens_urls_hosts_and_searches() {
        assert_eq!(
            address_url("https://a.b/c").as_deref(),
            Some("https://a.b/c")
        );
        assert_eq!(
            address_url("github.com/x").as_deref(),
            Some("https://github.com/x")
        );
        assert_eq!(
            address_url("localhost:4123").as_deref(),
            Some("http://localhost:4123")
        );
        assert_eq!(
            address_url("127.0.0.1:8080/x").as_deref(),
            Some("http://127.0.0.1:8080/x")
        );
        assert_eq!(
            address_url("rust traits & generics").as_deref(),
            Some("https://duckduckgo.com/?q=rust+traits+%26+generics")
        );
        assert_eq!(address_url("  "), None);
    }
}
