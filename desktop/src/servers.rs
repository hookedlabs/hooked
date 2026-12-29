//! The hooked services this app has been connected to (pref `servers`), to go from one to another
//! without typing its address and token again: top bar menu, palette, shortcut.

use serde::{Deserialize, Serialize};

use crate::app::{Hooked, Page};
use crate::{api, fmt};

/// Past this many, the least recently used is forgotten.
const MAX: usize = 8;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Saved {
    /// Always a full base URL, `http://localhost:4123` included.
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

fn same(a: &str, b: &str) -> bool {
    a.trim_end_matches('/') == b.trim_end_matches('/')
}

/// `url` becomes the most recently used one, with `token` in place of what it had.
fn remember(list: &mut Vec<Saved>, url: &str, token: Option<String>) {
    list.retain(|x| !same(&x.url, url));
    list.insert(
        0,
        Saved {
            url: url.to_string(),
            token,
        },
    );
    list.truncate(MAX);
}

/// The address as shown: no scheme.
pub fn label(url: &str) -> &str {
    url.split_once("://").map_or(url, |(_, rest)| rest)
}

/// Whether this app may change servers: the web build has the one serving it, and `HOOKED_URL` wins
/// over any pick.
fn switchable() -> bool {
    !cfg!(target_arch = "wasm32") && !api::server_from_env()
}

impl Hooked {
    /// The saved servers in a stable order, empty when there is nothing to switch between.
    pub fn server_choices(&self) -> Vec<Saved> {
        if !switchable() || self.servers.len() < 2 {
            return Vec::new();
        }
        let mut list = self.servers.clone();
        list.sort_by(|a, b| label(&a.url).cmp(label(&b.url)));
        list
    }

    pub fn is_current_server(&self, url: &str) -> bool {
        same(url, &api::base())
    }

    pub fn saved_token(&self, url: &str) -> Option<String> {
        self.servers
            .iter()
            .find(|x| same(&x.url, url))
            .and_then(|x| x.token.clone())
    }

    /// Records the server in force as the most recently used one.
    pub fn remember_server(&mut self) {
        if !switchable() {
            return;
        }
        let before = self.servers.clone();
        remember(&mut self.servers, &api::base(), crate::server::token());
        if self.servers != before {
            let list = self.servers.clone();
            self.save_pref("servers", &list);
        }
    }

    pub fn pick_server(&mut self, url: &str) {
        self.popup = None;
        if self.is_current_server(url) {
            return;
        }
        let token = self.saved_token(url);
        self.switch_server(Some(url.to_string()), token);
    }

    /// Back to the server used before this one; false when there is none.
    pub fn toggle_server(&mut self) -> bool {
        if !switchable() {
            return false;
        }
        let Some(url) = self
            .servers
            .iter()
            .map(|x| x.url.clone())
            .find(|u| !self.is_current_server(u))
        else {
            return false;
        };
        self.pick_server(&url);
        true
    }

    pub fn forget_server(&mut self, url: &str) {
        self.servers.retain(|x| !same(&x.url, url));
        let list = self.servers.clone();
        self.save_pref("servers", &list);
    }

    /// Saves what is being written to the open session, before its server is left.
    pub fn leave_server(&mut self) {
        self.stash_chat_place(true);
        self.stash_draft();
        self.set_term_focus(None);
    }

    /// Drops everything read from the server just left: its sessions, paths and shells mean
    /// nothing to the next one.
    pub fn clear_server_state(&mut self) {
        use std::sync::atomic::Ordering;
        // Ends the open session's stream and voids its answers still in flight.
        self.detail_gen.fetch_add(1, Ordering::SeqCst);
        self.job_gen.fetch_add(1, Ordering::SeqCst);
        self.sessions.clear();
        self.meta.clear();
        self.tags.clear();
        self.folders.clear();
        self.tag_filter.clear();
        self.repo_filter.clear();
        self.provider_filter = None;
        // The next list is what was already waiting there, not news.
        self.announced = None;

        self.selected = None;
        self.detail = None;
        self.detail_loading = false;
        self.live = None;
        self.working_since = None;
        self.composer = rune::TextEdit::new("");
        self.attachments.clear();
        self.queued.clear();
        self.sending = false;
        self.splits.clear();
        self.players.clear();
        self.media.clear();
        self.full_texts.clear();
        self.code_runs.clear();
        self.deck_plans.clear();
        self.job_log = None;
        self.ac = None;
        self.read_only = None;
        self.held_switch = None;
        self.chat_goto = None;
        self.reset_question();
        self.term.terms.clear();
        self.term.active = 0;
        self.term.open = false;
        self.ptys = Default::default();
        self.artifacts = Default::default();
        self.universal = Default::default();
        self.web_lenses = Default::default();
        let mode = self.lens_data.diff.mode();
        self.lens_data = Default::default();
        self.lens_data.diff.set_mode(mode);

        self.popup = None;
        self.picker = None;
        self.row_menu = None;
        self.folder_menu = None;
        self.renaming = None;
        self.dnd = None;
        self.run_win = None;
        self.query_win = None;
        self.panel_win = None;
        self.palette_open = false;
        self.palette_cites.clear();
        self.palette_cites_for.clear();

        self.gauges.clear();
        self.usage = None;
        self.pi_usage = None;
        self.provider_usage.clear();
        self.profiles.clear();
        self.profile_live = Default::default();
        self.profiles_asked = None;
        self.prov_opts.clear();
        self.new_project = rune::TextEdit::new("");
        self.new_folder = None;
        self.new_profile = None;
        self.new_machine = None;
        self.machine_favs.clear();

        self.ext.views.clear();
        self.ext.settings.clear();
        self.ext.pending_page = None;
        let old = std::mem::take(&mut self.pages);
        self.pages = crate::pages::PageData {
            settings_page: old.settings_page,
            settings_query: old.settings_query,
            stats_range: old.stats_range,
            server_url: old.server_url,
            server_token: old.server_token,
            server_link: old.server_link,
            remote_name: old.remote_name,
            remote_url: old.remote_url,
            remote_token: old.remote_token,
            ..Default::default()
        };
        if matches!(self.page, Page::Session | Page::New) {
            self.page = Page::Deck;
        }
    }

    /// Reads from the new server what the app otherwise only reads at launch.
    pub fn load_server_state(&mut self) {
        self.load_extensions();
        self.refresh_usage();
        let epoch = api::server_epoch();
        self.spawn(
            || (api::get("/api/settings"), crate::profiles::list()),
            move |s, (settings, profiles), _| {
                if api::server_epoch() != epoch {
                    return;
                }
                if let Ok(p) = profiles {
                    s.profiles = p;
                }
                if let Ok(v) = settings {
                    s.apply_settings(v);
                    s.apply_new_defaults();
                }
                s.now = fmt::now_ms();
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_used_server_comes_first_and_only_once() {
        let mut l = Vec::new();
        remember(&mut l, "http://a:4123", Some("hkd_a".into()));
        remember(&mut l, "http://b:4123", None);
        remember(&mut l, "http://a:4123/", Some("hkd_new".into()));
        let urls: Vec<_> = l.iter().map(|x| label(&x.url)).collect();
        assert_eq!(urls, ["a:4123/", "b:4123"]);
        assert_eq!(l[0].token.as_deref(), Some("hkd_new"));
    }

    #[test]
    fn the_list_is_bounded() {
        let mut l = Vec::new();
        for i in 0..MAX + 3 {
            remember(&mut l, &format!("http://h{i}"), None);
        }
        assert_eq!(l.len(), MAX);
        assert_eq!(l[0].url, format!("http://h{}", MAX + 2));
    }
}
