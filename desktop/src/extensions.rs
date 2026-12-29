//! The extensions the service lists (`GET /api/extensions`, docs/extensions.md): their pages in
//! the navigation, their switches and declarative settings, and their session menu actions. A
//! declarative page itself is `crate::extview`.

use std::collections::HashMap;

use rune::{Icon, TextEdit};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::api::{self, enc};
use crate::app::{Hooked, Page};
use crate::extview::{ExtView, Outcome};
use crate::icons;
use crate::review_filter::ReviewFilter;

/// A fallback only: the service pushes `extensionsChanged` on its stream (`start_workers`).
const LIST_REFRESH_MS: i64 = 30_000;

/// Extensions whose desktop page is native code of this app, by extension id. Any other
/// extension page is `Page::Ext`.
const NATIVE_PAGES: [(&str, Page); 7] = [
    ("flows", Page::Flows),
    ("github", Page::GitHub),
    ("stats", Page::Stats),
    ("digest", Page::Digest),
    ("memory", Page::Memory),
    ("skills", Page::Skills),
    ("prompts", Page::Prompts),
];

/// An extension as GET /api/extensions lists it (the fields the app needs).
#[derive(Deserialize, Debug, Clone, Default, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct ExtInfo {
    pub id: String,
    pub label: String,
    pub version: String,
    pub description: String,
    pub icon: String,
    pub page: Option<Value>,
    pub desktop: Option<Value>,
    pub settings: Vec<Value>,
    pub session_menu: Vec<Value>,
    /// Its toggles for the Review lens's diff (`crate::review_filter`).
    pub review_filter: Vec<Value>,
    /// Its session lens; one with `items` is a web lens (`crate::web_lens`).
    pub lens: Option<Value>,
    pub source: String,
    pub origin: Option<Value>,
    pub hash: String,
    pub enabled: bool,
    pub active: bool,
    pub errors: Vec<Value>,
    /// The tools it gives the sessions hooked drives.
    pub tools: Vec<String>,
    /// Installed from git: what it can move to (`{ kind, to, commit }`), or `{ error }` when the
    /// service could not read its repository.
    pub update: Option<Value>,
    /// The count it shows next to its page (`ctx.setBadge`), while it runs.
    pub badge: Option<Value>,
    /// The provider capability it needs (`account`, `artifacts`…): hidden while no enabled
    /// provider has it.
    pub requires_capability: Option<String>,
}

impl ExtInfo {
    /// The version an update moves it to: a release, or its branch at a newer commit.
    pub fn update_to(&self) -> Option<String> {
        let u = self.update.as_ref()?;
        let to = u["to"].as_str()?;
        Some(match (u["kind"].as_str(), u["commit"].as_str()) {
            (Some("branch"), Some(c)) => format!("{to} @ {}", c.get(..7).unwrap_or(c)),
            _ => to.to_string(),
        })
    }

    pub fn badge_count(&self) -> Option<usize> {
        self.badge.as_ref()?["count"]
            .as_u64()
            .filter(|n| *n > 0)
            .map(|n| n as usize)
    }

    /// The API route of its declarative desktop view, if it has one.
    pub fn view_route(&self) -> Option<&str> {
        self.desktop.as_ref()?["view"].as_str()
    }

    /// Its web lens: a session lens this app draws from the `items` route it names.
    pub fn web_lens(&self) -> Option<WebLensSpec> {
        let l = self.lens.as_ref()?;
        let text = |k: &str| l[k].as_str().unwrap_or("").to_string();
        Some(WebLensSpec {
            ext: intern(&self.id),
            items: l["items"].as_str()?.to_string(),
            label: text("label"),
            icon: icon_named(l["icon"].as_str().unwrap_or("")),
            kbd: text("kbd"),
        })
    }

    pub fn page_key(&self) -> Option<&str> {
        self.page.as_ref()?["key"].as_str()
    }

    pub fn order(&self) -> f64 {
        self.page
            .as_ref()
            .and_then(|p| p["order"].as_f64())
            .unwrap_or(1000.0)
    }

    /// Where its page opens in this app, if it has one.
    pub fn app_page(&self) -> Option<Page> {
        self.page_key()?;
        Some(
            NATIVE_PAGES
                .iter()
                .find(|(id, _)| *id == self.id)
                .map_or_else(|| Page::Ext(intern(&self.id)), |(_, p)| *p),
        )
    }

    /// Where it comes from: the repository and commit the launcher installed, else its source.
    pub fn provenance(&self) -> String {
        let o = self.origin.as_ref().filter(|o| o["repo"].is_string());
        match o {
            Some(o) => {
                let commit = o["commit"].as_str().unwrap_or("");
                format!(
                    "{}@{}",
                    o["repo"].as_str().unwrap_or(""),
                    commit.chars().take(7).collect::<String>()
                )
            }
            None => [self.source.as_str(), self.version.as_str()]
                .into_iter()
                .filter(|x| !x.is_empty())
                .collect::<Vec<_>>()
                .join(" · "),
        }
    }
}

/// A web lens as its extension declares it (docs/extensions.md, "Web lens").
#[derive(Clone, Debug)]
pub struct WebLensSpec {
    pub ext: &'static str,
    /// Its list route, under `/api/<ext>/`.
    pub items: String,
    pub label: String,
    pub icon: &'static Icon,
    /// The digit that opens it, empty for none.
    pub kbd: String,
}

#[derive(Debug, Default)]
pub struct ExtState {
    pub list: Vec<ExtInfo>,
    /// Entries of `rejected` / `pending`, shown as they come (`{ id, error }`, `{ id, state }`).
    pub rejected: Vec<Value>,
    pub pending: Vec<Value>,
    pub list_at: i64,
    pub views: HashMap<String, ExtView>,
    pub settings: HashMap<String, SettingsForm>,
    /// `defaultPage` naming an extension the list did not hold at launch (a service still booting):
    /// opened once it shows up, unless the user went somewhere first.
    pub pending_page: Option<String>,
    /// The review filters of the active extensions, compiled once per list.
    pub review_filters: Vec<ReviewFilter>,
    /// The install dialog of the Extensions page: the git source, the preview the service
    /// answered for it (`dryRun`), and whether an install is on its way.
    pub install: rune::TextEdit,
    pub install_ref: rune::TextEdit,
    pub install_path: rune::TextEdit,
    pub install_open: bool,
    pub installing: bool,
    pub install_error: Option<String>,
    /// (the body it was asked for, the service's answer)
    pub preview: Option<(Value, Value)>,
    /// The versions of the repository typed in the dialog (`POST /api/extensions/versions`).
    pub versions: Option<Value>,
    /// When the service last read the repositories of extensions installed from git, and whether a
    /// check or an update of several extensions is running.
    pub updates_checked_at: Option<String>,
    pub updating: bool,
    /// The Extensions page: its filter, its scope (all, on, off, from git, updates) and the
    /// extension shown in detail.
    pub query: rune::TextEdit,
    pub scope: usize,
    pub detail: Option<String>,
    /// The page's tab: 0 installed, 1 store.
    pub tab: usize,
    /// The store's answer (`GET /api/extensions/store`), and whether it is being read.
    pub store: Option<Value>,
    pub store_loading: bool,
}

/// Whether a store entry matches the filter: its id, label, description, publisher or tags.
pub fn store_matches(e: &Value, query: &str) -> bool {
    let q = query.trim().to_lowercase();
    q.is_empty()
        || ["id", "label", "description", "publisher"]
            .iter()
            .filter_map(|k| e[*k].as_str())
            .chain(
                e["tags"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str),
            )
            .any(|t| t.to_lowercase().contains(&q))
}

/// The version the dialog picks when none is typed: the latest release, else the default branch.
pub fn default_version(v: &Value) -> Option<String> {
    v["latest"]
        .as_str()
        .or(v["defaultBranch"].as_str())
        .map(str::to_string)
}

/// What the Extensions page shows in a scope: 0 all, 1 on, 2 off, 3 installed from git,
/// 4 with an update.
pub fn in_scope(e: &ExtInfo, scope: usize, query: &str) -> bool {
    let q = query.trim().to_lowercase();
    let matches = q.is_empty()
        || [&e.id, &e.label, &e.description]
            .iter()
            .any(|t| t.to_lowercase().contains(&q));
    matches
        && match scope {
            1 => e.enabled,
            2 => !e.enabled,
            3 => e.source == "installed",
            4 => e.update_to().is_some(),
            _ => true,
        }
}

/// The body of `POST /api/extensions/install` from what the user typed: a git URL, optionally
/// followed by `#ref` or `#ref:folder` (`https://github.com/org/repo#main:extensions/foo`).
pub fn install_source(typed: &str) -> Result<Value, String> {
    let typed = typed.trim();
    let (repo, rest) = typed.split_once('#').unwrap_or((typed, ""));
    if repo.is_empty() {
        return Err("Type a git URL first".into());
    }
    let (r#ref, path) = rest.split_once(':').unwrap_or((rest, ""));
    let or = |v: &str, d: &str| {
        if v.is_empty() {
            d.to_string()
        } else {
            v.to_string()
        }
    };
    Ok(json!({ "repo": repo, "ref": or(r#ref, "main"), "path": or(path, ".") }))
}

impl ExtState {
    pub fn apply(&mut self, v: &Value) {
        // Entry by entry: one the app cannot read must not hide the others.
        self.list = v["extensions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| api::decode(e.clone()).ok())
            .collect();
        self.rejected = v["rejected"].as_array().cloned().unwrap_or_default();
        self.pending = v["pending"].as_array().cloned().unwrap_or_default();
        self.updates_checked_at = v["updatesCheckedAt"].as_str().map(str::to_string);
        self.review_filters = ReviewFilter::of(&self.list);
    }

    /// The web lenses of the active extensions, in the order the service lists them.
    pub fn web_lenses(&self) -> Vec<WebLensSpec> {
        self.list
            .iter()
            .filter(|e| e.active)
            .filter_map(ExtInfo::web_lens)
            .collect()
    }

    /// The page of the active extension whose page has `key`.
    pub fn page_for(&self, key: &str) -> Option<Page> {
        self.list
            .iter()
            .filter(|e| e.active && e.page_key() == Some(key))
            .find_map(ExtInfo::app_page)
    }

    /// Whether `key` is a tab when none were picked, as the service decides it
    /// (`defaultNavTabs()`): Sessions, then the extension pages whose manifest says
    /// `page.defaultNav`, on or not.
    pub fn default_nav_tab(&self, key: &str) -> bool {
        key == "sessions"
            || self.list.iter().any(|e| {
                e.page_key() == Some(key)
                    && e.page.as_ref().is_some_and(|p| p["defaultNav"] == true)
            })
    }

    /// The pending default page, once the list holds it and the app still shows the Deck.
    pub fn resolve_pending_page(&mut self, current: Page) -> Option<Page> {
        if current != Page::Deck {
            self.pending_page = None;
            return None;
        }
        let page = self.page_for(self.pending_page.as_deref()?)?;
        self.pending_page = None;
        Some(page)
    }

    /// What the service's list says of an extension: off when rejected, its `active` when listed,
    /// None when the list does not name it.
    pub fn on(&self, id: &str) -> Option<bool> {
        if self.rejected.iter().any(|r| r["id"] == id) {
            return Some(false);
        }
        self.list.iter().find(|e| e.id == id).map(|e| e.active)
    }
}

/// Extension ids, labels and keys as `&'static str`, so `Page` stays `Copy` and the navigation
/// keeps its static tables: a handful of strings, leaked once each.
pub fn intern(s: &str) -> &'static str {
    use std::sync::{Mutex, OnceLock};
    static ALL: OnceLock<Mutex<Vec<&'static str>>> = OnceLock::new();
    let mut all = ALL.get_or_init(Default::default).lock().unwrap();
    if let Some(found) = all.iter().copied().find(|x| *x == s) {
        return found;
    }
    let leaked: &'static str = Box::leak(s.to_string().into_boxed_str());
    all.push(leaked);
    leaked
}

pub fn icon_named(name: &str) -> &'static Icon {
    match name {
        "clock" | "timer" => &icons::TIMER,
        "plus" => &icons::PLUS,
        "play" => &icons::PLAY,
        "zap" | "sparkle" => &icons::SPARKLE,
        "github" | "pr" => &icons::GITHUB,
        "warning" | "siren" => &icons::SIREN,
        "workflow" => &icons::WORKFLOW,
        "globe" | "browser" => &icons::GLOBE,
        "book" | "digest" | "note" => &icons::BOOK,
        "stats" | "chart" => &icons::CHART,
        "memory" | "brain" => &icons::BRAIN,
        "git-branch" => &icons::GIT_BRANCH,
        "trash" => &icons::TRASH,
        "monitor" | "machine" => &icons::MONITOR,
        "copy" => &icons::COPY,
        "settings" | "gear" => &icons::GEAR,
        "refresh" => &icons::REFRESH,
        "lock" => &icons::LOCK,
        "file" | "file-text" => &icons::FILE_TEXT,
        "image" => &icons::IMAGE,
        _ => &icons::PLUG,
    }
}

pub fn page_extension(page: Page) -> Option<&'static str> {
    match page {
        Page::Ext(id) => Some(id),
        _ => NATIVE_PAGES
            .iter()
            .find(|(_, p)| *p == page)
            .map(|(id, _)| *id),
    }
}

/// A page of the navigation: (settings key, element key, label, icon, page).
pub type NavPage = (
    &'static str,
    &'static str,
    &'static str,
    &'static Icon,
    Page,
);

/// The pages of the active extensions with their `page.order`, for the top bar, the palette and
/// Settings → navigation.
pub fn nav_entries(list: &[ExtInfo]) -> Vec<(NavPage, f64)> {
    let mut out: Vec<(&str, NavPage, f64)> = list
        .iter()
        .filter(|e| e.active)
        .filter_map(|e| {
            let key = intern(e.page_key()?);
            Some((
                e.id.as_str(),
                (
                    key,
                    intern(&format!("tb-{key}")),
                    intern(&e.label),
                    icon_named(&e.icon),
                    e.app_page()?,
                ),
                e.order(),
            ))
        })
        .collect();
    out.sort_by(|a, b| a.2.total_cmp(&b.2).then_with(|| a.0.cmp(b.0)));
    out.into_iter().map(|(_, p, o)| (p, o)).collect()
}

/// The session menu entries of the active extensions, as (extension id, entry), filtered by
/// `when`. hooked drives a session exactly when it is `live` here, so `driven` and `live` read the
/// same flag, as on the web.
pub fn session_actions(list: &[ExtInfo], live: bool) -> Vec<(&str, &Value)> {
    list.iter()
        .filter(|e| e.active)
        .flat_map(|e| e.session_menu.iter().map(move |a| (e.id.as_str(), a)))
        .filter(|(_, a)| match a["when"].as_str().unwrap_or("any") {
            "any" => true,
            "driven" | "live" => live,
            _ => false,
        })
        .collect()
}

/// The text a declarative setting is edited as: a list as comma-separated items.
pub fn setting_text(kind: &str, v: &Value) -> String {
    match (kind, v) {
        ("list", Value::Array(a)) => a
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(", "),
        (_, Value::String(s)) => s.clone(),
        (_, Value::Null) => String::new(),
        (_, v) => v.to_string(),
    }
}

/// What a typed setting sends. Only a number that does not parse is refused here: bounds and the
/// rest are the service's to check, so its message is the one shown.
pub fn setting_value(kind: &str, text: &str) -> Result<Value, String> {
    match kind {
        "number" => text
            .trim()
            .parse::<f64>()
            .map(|n| json!(n))
            .map_err(|_| "Not a number".to_string()),
        "list" => Ok(text
            .split([',', '\n'])
            .map(str::trim)
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .into()),
        _ => Ok(json!(text)),
    }
}

/// One extension's declarative settings as Settings → Extensions edits them.
#[derive(Debug, Default)]
pub struct SettingsForm {
    pub schema: Vec<Value>,
    pub values: Value,
    /// What is typed in the text fields (`number`, `string`, `list`), saved on Enter.
    pub drafts: HashMap<String, TextEdit>,
    pub errors: HashMap<String, String>,
}

impl SettingsForm {
    pub fn new(schema: Vec<Value>, values: Value) -> SettingsForm {
        let drafts = schema
            .iter()
            .filter(|f| matches!(f["type"].as_str(), Some("number" | "string" | "list")))
            .filter_map(|f| {
                let key = f["key"].as_str()?;
                Some((
                    key.to_string(),
                    TextEdit::new(setting_text(f["type"].as_str().unwrap_or(""), &values[key])),
                ))
            })
            .collect();
        SettingsForm {
            schema,
            values,
            drafts,
            errors: HashMap::new(),
        }
    }

    fn kind(&self, key: &str) -> &str {
        self.schema
            .iter()
            .find(|f| f["key"] == key)
            .and_then(|f| f["type"].as_str())
            .unwrap_or("")
    }
}

impl Hooked {
    pub fn ext_info(&self, id: &str) -> Option<&ExtInfo> {
        self.ext.list.iter().find(|e| e.id == id)
    }

    /// Whether an enabled provider can serve extension `id` (its `requiresCapability`).
    pub fn ext_capable(&self, id: &str) -> bool {
        self.ext_info(id)
            .and_then(|e| e.requires_capability.as_deref())
            .is_none_or(|cap| self.providers.any_can(cap))
    }

    /// The count next to a page in the navigation: an extension's badge.
    pub fn page_badge(&self, page: Page) -> Option<usize> {
        match page {
            Page::Ext(id) => self.ext_info(id).and_then(ExtInfo::badge_count),
            _ => None,
        }
    }

    /// A notification an extension sent (`ctx.notify`, the stream's `extensionNotify`).
    pub fn extension_notification(&self, n: &Value) {
        let Some(id) = n["extension"].as_str() else {
            return;
        };
        if !self.notify || !self.extension_on(id) {
            return;
        }
        let (title, body) = (
            n["title"].as_str().unwrap_or(""),
            n["body"].as_str().unwrap_or(""),
        );
        let key = format!("ext-{id}-{}", n["key"].as_str().unwrap_or(""));
        let open = &n["open"];
        match (open["session"].as_str(), open["url"].as_str()) {
            (Some(sid), _) => crate::tray::notify_link(&key, title, body, "session", sid),
            (_, Some(url)) => crate::tray::notify_link(&key, title, body, "url", url),
            _ => {
                let target = format!("{id}\n{}", open["view"].as_str().unwrap_or(""));
                crate::tray::notify_link(&key, title, body, "ext", &target);
            }
        }
    }

    /// Whether an extension is on: what the service's list says once loaded, else the switches of
    /// the settings (`modules` is the mirror an older service only has). Unnamed means on.
    pub fn extension_on(&self, id: &str) -> bool {
        if let Some(on) = self.ext.on(id) {
            return on;
        }
        let named = |k: &str| self.setting(k)[id].as_bool();
        named("extensions").or_else(|| named("modules")) != Some(false)
    }

    /// The page of the extension whose page has `key` (a nav key, `defaultPage`, `--page`).
    pub fn ext_page_for(&self, key: &str) -> Option<Page> {
        self.ext.page_for(key)
    }

    fn apply_extensions(&mut self, v: &Value) {
        let before: HashMap<String, String> = self
            .ext
            .list
            .iter()
            .map(|e| (e.id.clone(), e.hash.clone()))
            .collect();
        let enabled_before: HashMap<String, bool> = self
            .ext
            .list
            .iter()
            .map(|e| (e.id.clone(), e.enabled))
            .collect();
        let extras_before = self.settings_extras_on();
        self.ext.apply(v);
        // The settings carry the keys of the extensions that are on: a switch adds or removes some,
        // and a save from a stale copy would write defaults over the values on disk.
        if !enabled_before.is_empty()
            && self
                .ext
                .list
                .iter()
                .any(|e| enabled_before.get(&e.id) != Some(&e.enabled))
        {
            self.reload_settings();
        }
        if let Some(page) = self.ext.resolve_pending_page(self.page) {
            self.go(page);
        }
        // By hash: `extensionsChanged` also follows every settings save, and reopening a view
        // drops what the user typed in it.
        let updated = |e: &ExtInfo| before.get(&e.id).is_some_and(|h| *h != e.hash);
        self.drop_switched_off();
        // An extension switched off or removed takes its page with it, the open one included: no
        // tab is left behind to say it is off.
        if !self.page_on(self.page) {
            if let Page::Ext(id) = self.page {
                self.ext.views.remove(id);
            }
            self.go_deck();
        } else if let Page::Ext(id) = self.page
            && self.ext_info(id).is_some_and(|e| updated(e))
        {
            let path = self
                .ext
                .views
                .get(id)
                .map(|v| v.path.clone())
                .unwrap_or_default();
            self.ext_open(id, &path);
        }
        if self
            .ext
            .list
            .iter()
            .any(|e| !e.settings.is_empty() && updated(e))
        {
            self.load_extension_settings();
        }
        // The 5-hour window or Remote control switched on with Settings open: their cards need data.
        if self.page == Page::Settings && self.settings_extras_on() != extras_before {
            self.load_settings_extras();
        }
    }

    /// What a switched-off extension leaves open closes with it: the Grafana window, the panel,
    /// the Trace lens (back to Converse).
    fn drop_switched_off(&mut self) {
        if !self.extension_on("grafana") {
            self.query_win = None;
        }
        if !self.extension_on("panels") {
            self.panel_win = None;
        }
        if !self.lens_on(self.lens) {
            self.lens = crate::app::Lens::Converse;
        }
    }

    pub fn load_extensions(&mut self) {
        self.ext.list_at = crate::fmt::now_ms();
        self.spawn(
            || api::get("/api/extensions"),
            |s, r, _| {
                if let Ok(v) = r {
                    s.apply_extensions(&v);
                }
            },
        );
    }

    pub fn poll_extension_list(&mut self, now: i64) {
        if now - self.ext.list_at > LIST_REFRESH_MS {
            self.load_extensions();
        }
    }

    /// The body of an install from the dialog's fields. A URL with `#ref:folder` still works.
    fn install_body(&self) -> Result<Value, String> {
        let e = &self.ext;
        if e.install.text.contains('#') {
            return install_source(&e.install.text);
        }
        let mut body = install_source(&e.install.text)?;
        let (r#ref, path) = (e.install_ref.text.trim(), e.install_path.text.trim());
        if !r#ref.is_empty() {
            body["ref"] = json!(r#ref);
        }
        if !path.is_empty() {
            body["path"] = json!(path);
        }
        Ok(body)
    }

    pub fn open_install(&mut self) {
        self.ext.install_open = true;
        self.ext.install_error = None;
    }

    pub fn close_install(&mut self) {
        self.ext.install_open = false;
        self.ext.preview = None;
        self.ext.versions = None;
        self.ext.install_error = None;
    }

    /// The preview that matches what is typed now, if the service answered one.
    pub fn install_preview(&self) -> Option<&Value> {
        let (asked, answer) = self.ext.preview.as_ref()?;
        (self.install_body().ok().as_ref() == Some(asked)).then_some(answer)
    }

    /// The dialog's button: check the source first (a dry run), then install what was checked.
    pub fn install_step(&mut self) {
        if self.install_preview().is_some() {
            self.install_extension();
        } else {
            self.check_install();
        }
    }

    /// Picks a version in the dialog, and checks it.
    pub fn pick_version(&mut self, name: &str) {
        self.ext.install_ref = rune::TextEdit::new(name.to_string());
        self.check_install();
    }

    /// Reads the versions of the repository (once per repository), picks one when none is typed
    /// (the latest release, else the default branch), then checks it with a dry run.
    fn check_install(&mut self) {
        if self.ext.installing {
            return;
        }
        let asked = match self.install_body() {
            Ok(b) => b,
            Err(e) => {
                self.ext.install_error = Some(e);
                return;
            }
        };
        let repo = asked["repo"].clone();
        let known = self.ext.versions.clone().filter(|v| v["repo"] == repo);
        let typed =
            !self.ext.install_ref.text.trim().is_empty() || self.ext.install.text.contains('#');
        self.ext.installing = true;
        self.ext.install_error = None;
        self.spawn(
            move || {
                let versions = match known {
                    Some(v) => Some(v),
                    // A repository that cannot be listed may still be cloned: the dry run says.
                    None => api::post_any("/api/extensions/versions", json!({ "repo": repo }))
                        .ok()
                        .filter(|v| v["tags"].is_array()),
                };
                let mut body = asked;
                if !typed && let Some(r) = versions.as_ref().and_then(default_version) {
                    body["ref"] = json!(r);
                }
                let mut dry = body.clone();
                dry["dryRun"] = json!(true);
                (
                    versions,
                    body,
                    api::post_any("/api/extensions/install", dry),
                )
            },
            move |s, (versions, body, r), _| {
                s.ext.installing = false;
                s.ext.versions = versions;
                if !typed && let Some(r) = body["ref"].as_str() {
                    s.ext.install_ref = rune::TextEdit::new(r.to_string());
                }
                match r {
                    Ok(v) if v["result"]["state"] == "preview" => {
                        s.ext.preview = Some((body, v["result"].clone()))
                    }
                    Ok(v) => {
                        s.ext.install_error = Some(
                            v["error"]
                                .as_str()
                                .unwrap_or("The service refused the source")
                                .to_string(),
                        )
                    }
                    Err(e) => s.ext.install_error = Some(e),
                }
            },
        );
    }

    pub fn install_extension(&mut self) {
        if self.ext.installing {
            return;
        }
        let body = match self.install_body() {
            Ok(b) => b,
            Err(e) => return self.flash(format!("✗ {e}"), true),
        };
        self.post_install(body);
    }

    /// Moves extensions installed from git to their update (all of those that have one when
    /// `ids` is empty), one after the other, on the service.
    pub fn update_extensions(&mut self, ids: Vec<String>) {
        if self.ext.updating {
            return;
        }
        self.ext.updating = true;
        self.spawn(
            move || api::post_any("/api/extensions/updates", json!({ "apply": ids })),
            |s, r, _| {
                s.ext.updating = false;
                match r {
                    Ok(v) if v["extensions"].is_array() => {
                        s.apply_extensions(&v);
                        let results = v["results"].as_array().cloned().unwrap_or_default();
                        let done: Vec<String> = results
                            .iter()
                            .filter(|r| r["ok"] == true)
                            .map(|r| {
                                format!(
                                    "{} {}",
                                    r["id"].as_str().unwrap_or("?"),
                                    r["to"].as_str().unwrap_or("")
                                )
                            })
                            .collect();
                        let failed: Vec<String> = results
                            .iter()
                            .filter(|r| r["ok"] != true)
                            .map(|r| {
                                format!(
                                    "{}: {}",
                                    r["id"].as_str().unwrap_or("?"),
                                    r["error"].as_str().unwrap_or("failed")
                                )
                            })
                            .collect();
                        match (done.is_empty(), failed.is_empty()) {
                            (_, false) => s.flash(format!("✗ {}", failed.join("; ")), true),
                            (false, true) => {
                                s.flash(format!("✓ Updated {}", done.join(", ")), false)
                            }
                            (true, true) => s.flash("Nothing to update", false),
                        }
                    }
                    Ok(v) => s.flash(
                        format!(
                            "✗ {}",
                            v["error"]
                                .as_str()
                                .unwrap_or("The service refused the update")
                        ),
                        true,
                    ),
                    Err(e) => s.flash(format!("✗ {e}"), true),
                }
            },
        );
    }

    /// Reads every repository of an extension installed from git again, now.
    pub fn check_extension_updates(&mut self) {
        if self.ext.updating {
            return;
        }
        self.ext.updating = true;
        self.spawn(
            || api::post_any("/api/extensions/updates", json!({})),
            |s, r, _| {
                s.ext.updating = false;
                match r {
                    Ok(v) if v["extensions"].is_array() => {
                        s.apply_extensions(&v);
                        let n = s
                            .ext
                            .list
                            .iter()
                            .filter(|e| e.update_to().is_some())
                            .count();
                        s.flash(
                            match n {
                                0 => "✓ Every extension is up to date".to_string(),
                                1 => "✓ 1 update available".to_string(),
                                n => format!("✓ {n} updates available"),
                            },
                            false,
                        );
                    }
                    Ok(v) => s.flash(
                        format!(
                            "✗ {}",
                            v["error"]
                                .as_str()
                                .unwrap_or("The service refused the check")
                        ),
                        true,
                    ),
                    Err(e) => s.flash(format!("✗ {e}"), true),
                }
            },
        );
    }

    fn post_install(&mut self, body: Value) {
        self.ext.installing = true;
        self.spawn(
            move || api::post_any("/api/extensions/install", body),
            |s, r, _| {
                s.ext.installing = false;
                match r {
                    Ok(v) if v["extensions"].is_array() => {
                        s.apply_extensions(&v);
                        let (id, commit) = (
                            v["result"]["id"].as_str().unwrap_or("?").to_string(),
                            v["result"]["commit"].as_str().unwrap_or(""),
                        );
                        let short = commit.get(..7).unwrap_or(commit);
                        let verb = if v["result"]["updated"] == true {
                            "Updated"
                        } else {
                            "Installed"
                        };
                        s.flash(format!("✓ {verb} {id} at {short}"), false);
                        s.ext.install = rune::TextEdit::default();
                        s.ext.install_ref = rune::TextEdit::default();
                        s.ext.install_path = rune::TextEdit::default();
                        s.close_install();
                        // The store shows what is installed: read it again next time.
                        s.ext.store = None;
                        s.ext.tab = 0;
                        s.open_extension_detail(&id);
                    }
                    Ok(v) => {
                        let e = v["error"]
                            .as_str()
                            .unwrap_or("The service refused the install")
                            .to_string();
                        if s.ext.install_open {
                            s.ext.install_error = Some(e);
                        } else {
                            s.flash(format!("✗ {e}"), true);
                        }
                    }
                    Err(e) => s.flash(format!("✗ {e}"), true),
                }
            },
        );
    }

    /// Shows the store tab, and reads the store when it was never read (`refresh`: read it again).
    pub fn open_store(&mut self, refresh: bool) {
        self.ext.tab = 1;
        self.ext.detail = None;
        if self.ext.store_loading || (self.ext.store.is_some() && !refresh) {
            return;
        }
        self.ext.store_loading = true;
        let url = if refresh {
            "/api/extensions/store?refresh"
        } else {
            "/api/extensions/store"
        };
        self.spawn(
            move || api::get(url),
            |s, r, _| {
                s.ext.store_loading = false;
                s.ext.store = Some(r.unwrap_or_else(|e| json!({ "error": e, "extensions": [] })));
            },
        );
    }

    /// Install, from the store: the install dialog, filled with the entry's repository, checking
    /// its latest release. The user still sees what it adds and confirms.
    pub fn install_from_store(&mut self, repo: &str, path: &str) {
        self.ext.install = rune::TextEdit::new(repo.to_string());
        self.ext.install_ref = rune::TextEdit::default();
        self.ext.install_path = rune::TextEdit::new(if path == "." {
            String::new()
        } else {
            path.to_string()
        });
        self.ext.preview = None;
        self.ext.versions = None;
        self.open_install();
        self.check_install();
    }

    pub fn open_extension_detail(&mut self, id: &str) {
        self.ext.detail = Some(id.to_string());
        self.load_extension_settings();
    }

    pub fn set_extension_enabled(&mut self, id: &str, enabled: bool) {
        let body = json!({ "id": id, "enabled": enabled });
        self.spawn(
            move || api::post_any("/api/extensions", body),
            |s, r, _| match r {
                Ok(v) if v["extensions"].is_array() => s.apply_extensions(&v),
                Ok(v) => s.flash(
                    format!(
                        "✗ {}",
                        v["error"]
                            .as_str()
                            .unwrap_or("The service refused the switch")
                    ),
                    true,
                ),
                Err(e) => s.flash(format!("✗ {e}"), true),
            },
        );
    }

    pub fn run_session_action(&mut self, ext: &str, post: &str, session: &str) {
        let (url, body) = (
            format!("/api/{ext}/{post}"),
            json!({ "sessionId": session }),
        );
        self.spawn(
            move || api::post_any(&url, body),
            |s, r, _| {
                let v = r.unwrap_or_else(|e| json!({ "error": e }));
                if let Some(e) = v["error"].as_str() {
                    return s.flash(format!("✗ {e}"), true);
                }
                if let Some(f) = v["flash"].as_str() {
                    s.flash(format!("✓ {f}"), false);
                }
                let open = &v["open"];
                if let Some(id) = open["session"].as_str() {
                    s.open_session(id);
                } else if let Some(key) = open["page"].as_str() {
                    s.open_extension_page(key, open["rest"].as_str().unwrap_or(""));
                }
            },
        );
    }

    pub fn open_extension_page(&mut self, key: &str, rest: &str) {
        let Some(page) = self.ext_page_for(key) else {
            return self.flash(format!("✗ No page {key} in this app"), true);
        };
        self.go(page);
        if let Page::Ext(id) = page
            && !rest.is_empty()
        {
            self.ext_open(id, rest);
        }
    }

    fn settings_ids(&self) -> Vec<String> {
        self.ext
            .list
            .iter()
            .filter(|e| !e.settings.is_empty())
            .map(|e| e.id.clone())
            .collect()
    }

    fn store_extension_settings(&mut self, answers: Vec<(String, Value)>) {
        for (id, v) in answers {
            let schema = v["schema"].as_array().cloned().unwrap_or_default();
            self.ext
                .settings
                .insert(id, SettingsForm::new(schema, v["values"].clone()));
        }
    }

    pub fn load_extension_settings(&mut self) {
        let ids = self.settings_ids();
        self.spawn(
            move || fetch_settings(ids),
            |s, answers, _| s.store_extension_settings(answers),
        );
    }

    /// The synchronous twin of `load_extension_settings`, for headless renders.
    pub fn preload_extension_settings(&mut self) {
        let answers = fetch_settings(self.settings_ids());
        self.store_extension_settings(answers);
    }

    /// Saves one setting along with the others as they were saved.
    pub fn save_extension_setting(&mut self, id: &str, key: &str, value: Value) {
        let Some(form) = self.ext.settings.get(id) else {
            return;
        };
        let mut values = form.values.as_object().cloned().unwrap_or_default();
        values.insert(key.to_string(), value);
        let body = json!({ "id": id, "values": values });
        let id = id.to_string();
        self.spawn(
            move || api::post_any("/api/extensions/settings", body),
            move |s, r, _| {
                let v = r.unwrap_or_else(|e| json!({ "error": e }));
                let Some(form) = s.ext.settings.get_mut(&id) else {
                    return;
                };
                if v["values"].is_object() {
                    *form =
                        SettingsForm::new(std::mem::take(&mut form.schema), v["values"].clone());
                    return;
                }
                let out = Outcome::from(&v);
                form.errors = out.errors;
                if let Some(e) = out.error {
                    s.flash(format!("✗ {e}"), true);
                }
            },
        );
    }

    /// Saves what is typed in a text setting, once it reads as its type.
    pub fn submit_extension_setting(&mut self, id: &str, key: &str) {
        let Some(form) = self.ext.settings.get_mut(id) else {
            return;
        };
        let parsed = setting_value(
            form.kind(key),
            form.drafts.get(key).map_or("", |t| t.text.as_str()),
        );
        match parsed {
            Ok(v) => self.save_extension_setting(id, key, v),
            Err(e) => {
                form.errors.insert(key.to_string(), e);
            }
        }
    }
}

fn fetch_settings(ids: Vec<String>) -> Vec<(String, Value)> {
    ids.into_iter()
        .filter_map(|id| {
            Some((
                id.clone(),
                api::get(&format!("/api/extensions/settings?id={}", enc(&id))).ok()?,
            ))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_the_store_by_its_words() {
        let e = json!({ "id": "incident-io", "label": "incident.io", "description": "Incidents.", "publisher": "hookedlabs", "tags": ["ops"] });
        assert!(store_matches(&e, ""));
        assert!(store_matches(&e, "INCIDENT"));
        assert!(store_matches(&e, "hookedlabs"));
        assert!(store_matches(&e, "ops"));
        assert!(!store_matches(&e, "grafana"));
    }

    #[test]
    fn picks_the_latest_release_and_reads_an_update() {
        assert_eq!(
            default_version(&json!({ "latest": "v1.10.0", "defaultBranch": "main" })).as_deref(),
            Some("v1.10.0")
        );
        assert_eq!(
            default_version(&json!({ "latest": null, "defaultBranch": "main" })).as_deref(),
            Some("main")
        );
        let with = |u: Value| ExtInfo {
            update: Some(u),
            source: "installed".into(),
            ..Default::default()
        };
        assert_eq!(
            with(json!({ "kind": "release", "to": "v1.1.0" }))
                .update_to()
                .as_deref(),
            Some("v1.1.0")
        );
        assert_eq!(
            with(json!({ "kind": "branch", "to": "main", "commit": "0123456789" }))
                .update_to()
                .as_deref(),
            Some("main @ 0123456")
        );
        assert_eq!(with(json!({ "error": "unreachable" })).update_to(), None);
        assert!(in_scope(
            &with(json!({ "kind": "release", "to": "v1" })),
            4,
            ""
        ));
        assert!(!in_scope(&ExtInfo::default(), 4, ""));
    }

    #[test]
    fn reads_the_git_source_typed_in_settings() {
        assert_eq!(
            install_source(" https://github.com/org/repo ").unwrap(),
            json!({ "repo": "https://github.com/org/repo", "ref": "main", "path": "." })
        );
        assert_eq!(
            install_source("git@github.com:org/repo.git#v2").unwrap(),
            json!({ "repo": "git@github.com:org/repo.git", "ref": "v2", "path": "." })
        );
        assert_eq!(
            install_source("https://x/r#dev:extensions/foo").unwrap(),
            json!({ "repo": "https://x/r", "ref": "dev", "path": "extensions/foo" })
        );
        assert_eq!(
            install_source("https://x/r#:extensions/foo").unwrap()["ref"],
            "main"
        );
        assert!(install_source("  ").is_err());
    }

    #[test]
    fn reads_the_badge_an_extension_sets() {
        let info = |badge: Value| ExtInfo {
            badge: Some(badge),
            ..Default::default()
        };
        assert_eq!(info(json!({ "count": 3 })).badge_count(), Some(3));
        assert_eq!(info(json!({ "count": 0 })).badge_count(), None);
        assert_eq!(ExtInfo::default().badge_count(), None);
    }

    fn list() -> Vec<ExtInfo> {
        let path = format!(
            "{}/tests/fixtures/extview/extensions.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        serde_json::from_value(v["extensions"].clone()).unwrap()
    }

    #[test]
    fn the_navigation_holds_the_pages_of_the_active_extensions() {
        let list = list();
        let pages: Vec<(&str, Page, f64)> = nav_entries(&list)
            .into_iter()
            .map(|((key, _, _, _, page), order)| (key, page, order))
            .collect();
        // Legacy pages keep their native code; Flows is off, Hello has no page. By order, not by id.
        assert_eq!(
            pages,
            vec![
                ("github", Page::GitHub, 50.0),
                ("cron", Page::Ext(intern("cron")), 80.0)
            ]
        );
        assert_eq!(page_extension(Page::GitHub), Some("github"));
        assert_eq!(page_extension(Page::Ext(intern("cron"))), Some("cron"));
        assert_eq!(page_extension(Page::Memory), Some("memory"));
        assert_eq!(page_extension(Page::Settings), None);
        assert_eq!(list[0].view_route(), Some("view"));
        assert_eq!(list[1].view_route(), None);
    }

    #[test]
    fn former_core_pages_keep_their_native_page_and_icon() {
        let ext = |id: &str, icon: &str, order: f64| ExtInfo {
            id: id.into(),
            label: id.into(),
            icon: icon.into(),
            page: Some(json!({ "key": id, "order": order })),
            active: true,
            ..Default::default()
        };
        let mut list = vec![
            ext("stats", "stats", 20.0),
            ext("memory", "memory", 40.0),
            ext("prompts", "note", 100.0),
        ];
        list[1].active = false;
        let pages: Vec<(&str, Page, *const Icon)> = nav_entries(&list)
            .into_iter()
            .map(|((key, _, _, icon, page), _)| (key, page, icon as *const Icon))
            .collect();
        // A switched-off extension takes its page out of the navigation.
        assert_eq!(
            pages,
            vec![
                ("stats", Page::Stats, &icons::CHART as *const Icon),
                ("prompts", Page::Prompts, &icons::BOOK as *const Icon)
            ]
        );
        for (page, id) in [
            (Page::Stats, "stats"),
            (Page::Digest, "digest"),
            (Page::Skills, "skills"),
            (Page::Prompts, "prompts"),
        ] {
            assert_eq!(page_extension(page), Some(id));
        }
        assert!(std::ptr::eq(icon_named("digest"), &icons::BOOK));
        assert!(std::ptr::eq(icon_named("memory"), &icons::BRAIN));
        assert!(std::ptr::eq(icon_named("zap"), &icons::SPARKLE));
        assert!(std::ptr::eq(icon_named("git-branch"), &icons::GIT_BRANCH));
        assert!(std::ptr::eq(icon_named("trash"), &icons::TRASH));
        assert!(std::ptr::eq(icon_named("plug"), &icons::PLUG));
    }

    #[test]
    fn a_default_page_missing_at_launch_opens_once_listed() {
        let listed = json!({ "extensions": [{ "id": "stats", "label": "Stats", "active": true, "page": { "key": "stats", "order": 20 } }] });
        let mut st = ExtState {
            pending_page: Some("stats".into()),
            ..Default::default()
        };
        assert_eq!(st.resolve_pending_page(Page::Deck), None);
        assert!(st.pending_page.is_some());
        st.apply(&listed);
        assert_eq!(st.resolve_pending_page(Page::Deck), Some(Page::Stats));
        assert_eq!(st.pending_page, None);
        // The user went elsewhere first: the default page no longer applies.
        let mut st = ExtState {
            pending_page: Some("stats".into()),
            ..Default::default()
        };
        assert_eq!(st.resolve_pending_page(Page::Session), None);
        st.apply(&listed);
        assert_eq!(st.resolve_pending_page(Page::Deck), None);
    }

    #[test]
    fn the_default_tabs_come_from_the_manifests() {
        let mut st = ExtState::default();
        assert!(st.default_nav_tab("sessions"));
        assert!(!st.default_nav_tab("stats"));
        st.apply(&json!({ "extensions": [
            { "id": "stats", "label": "Stats", "active": false, "page": { "key": "stats", "order": 20, "defaultNav": true } },
            { "id": "skills", "label": "Skills", "active": true, "page": { "key": "skills", "order": 60 } },
        ] }));
        assert!(st.default_nav_tab("sessions"));
        assert!(st.default_nav_tab("stats"));
        assert!(!st.default_nav_tab("skills"));
        assert!(!st.default_nav_tab("cron"));
    }

    #[test]
    fn a_rejected_extension_is_off() {
        let mut st = ExtState::default();
        st.apply(&json!({
            "extensions": [{ "id": "stats", "label": "Stats", "active": true }],
            "rejected": [{ "id": "trace", "error": "load: boom" }],
        }));
        assert_eq!(st.on("trace"), Some(false));
        assert_eq!(st.on("stats"), Some(true));
        assert_eq!(st.on("digest"), None);
    }

    #[test]
    fn the_navigation_is_sorted_by_order_then_id() {
        let ext = |id: &str, order: f64| ExtInfo {
            id: id.into(),
            label: id.into(),
            page: Some(json!({ "key": id, "order": order })),
            active: true,
            ..Default::default()
        };
        let list = vec![
            ext("prompts", 100.0),
            ext("digest", 30.0),
            ext("stats", 20.0),
            ext("cron", 30.0),
        ];
        let keys: Vec<&str> = nav_entries(&list)
            .into_iter()
            .map(|((key, ..), _)| key)
            .collect();
        assert_eq!(keys, vec!["stats", "cron", "digest", "prompts"]);
    }

    #[test]
    fn only_the_trace_lens_belongs_to_an_extension() {
        use crate::app::{Lens, lens_extension};
        assert_eq!(lens_extension(Lens::Trace), Some("trace"));
        for lens in [Lens::Converse, Lens::Review, Lens::Mcp] {
            assert_eq!(lens_extension(lens), None);
        }
    }

    #[test]
    fn says_where_an_extension_comes_from() {
        let list = list();
        assert_eq!(list[0].provenance(), "bundled · 1.0.0");
        assert_eq!(list[1].provenance(), "acme/hooked-hello@0123456");
        let odd = ExtInfo {
            origin: Some(json!({ "repo": "r", "commit": "ééééééééé" })),
            ..Default::default()
        };
        assert_eq!(odd.provenance(), "r@ééééééé");
    }

    #[test]
    fn an_entry_the_app_cannot_read_does_not_hide_the_others() {
        let mut st = ExtState::default();
        st.apply(&json!({ "extensions": [{ "id": "a", "label": "A", "version": null }, { "id": "b", "label": "B", "icon": 5 }, { "id": "c", "label": "C" }] }));
        assert_eq!(
            st.list.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            vec!["a", "c"]
        );
    }

    #[test]
    fn session_menu_entries_follow_when() {
        let list = list();
        let ids = |live| {
            session_actions(&list, live)
                .iter()
                .map(|(ext, a)| format!("{ext}/{}", a["id"].as_str().unwrap()))
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(false), vec!["hello/say-hello"]);
        assert_eq!(
            ids(true),
            vec!["hello/say-hello", "hello/nudge", "hello/stop"]
        );
    }

    #[test]
    fn declarative_settings_edit_as_text_and_parse_back() {
        let schema = list()[1].settings.clone();
        let form = SettingsForm::new(
            schema,
            json!({ "loud": true, "name": "you", "max": 3, "tags": ["a", "b"] }),
        );
        assert_eq!(form.drafts["name"].text, "you");
        assert_eq!(form.drafts["max"].text, "3");
        assert_eq!(form.drafts["tags"].text, "a, b");
        assert!(
            !form.drafts.contains_key("loud"),
            "a bool is a switch, not a draft"
        );
        assert_eq!(form.kind("tags"), "list");
        assert_eq!(
            setting_value("list", "a,\n b ,, c"),
            Ok(json!(["a", "b", "c"]))
        );
        assert_eq!(setting_value("number", " 4 "), Ok(json!(4.0)));
        assert!(setting_value("number", "four").is_err());
        assert_eq!(setting_value("string", " x "), Ok(json!(" x ")));
    }
}
