//! The Extensions page: every extension the service lists, grouped by where it comes from, with a
//! filter, its switch and a detail view with its settings. "Install from git", top right, opens a
//! dialog that checks a git source (a dry run of `POST /api/extensions/install`) before it
//! installs it.

use rune::{Color, Cursor, El, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, SegmentedControl, Switch, TextInput};
use serde_json::Value;

use super::pages::{page, scroll};
use super::{Shadows, glyph, pill, section_title};
use crate::app::Hooked;
use crate::extensions::{ExtInfo, icon_named, in_scope, intern, store_matches};
use crate::icons;

const SCOPES: [&str; 5] = ["All", "On", "Off", "From git", "Updates"];
const TABS: [&str; 2] = ["Installed", "Store"];
const TEMPLATE: &str = "https://github.com/hookedlabs/hooked-extension-template";
const WIDTH: f32 = 1000.0;

fn small(k: &Kit, s: impl Into<String>, color: Color) -> El {
    text(s.into()).font(k.ty.text_small).color(color).wrap()
}

fn tile(k: &Kit, icon: &str, on: bool, size: f32) -> El {
    row()
        .w(size)
        .h(size)
        .center()
        .radius(k.radius.md)
        .fill(k.c.layer_02)
        .child(glyph(
            icon_named(icon),
            size * 0.5,
            if on { k.c.icon_accent } else { k.c.icon_muted },
        ))
}

fn count(n: usize, one: &str) -> Option<String> {
    match n {
        0 => None,
        1 => Some(format!("1 {one}")),
        n => Some(format!("{n} {one}s")),
    }
}

/// What an extension brings, as small badges: a page, tools, settings.
fn brings(e: &ExtInfo) -> Vec<String> {
    [
        e.page_key().map(|_| "page".to_string()),
        count(e.tools.len(), "tool"),
        count(e.settings.len(), "setting"),
    ]
    .into_iter()
    .flatten()
    .collect()
}

fn switch(k: &Kit, e: &ExtInfo) -> El {
    let (id, on) = (intern(&e.id), e.enabled);
    Switch::new(on)
        .hide_label()
        .label(format!("{} on", e.label))
        .on_toggle(move |s: &mut Hooked| s.set_extension_enabled(id, !on))
        .build(k)
        .key(format!("ext-switch-{id}"))
}

fn ext_row(s: &Hooked, k: &Kit, e: &ExtInfo) -> El {
    let id = intern(&e.id);
    let mut sub = vec![e.description.clone()];
    if e.source == "installed" {
        sub.push(e.provenance());
    }
    let mut info = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(2.0)
        .child(
            text(e.label.clone())
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .truncate(),
        )
        .child(
            text(
                sub.into_iter()
                    .filter(|x| !x.is_empty())
                    .collect::<Vec<_>>()
                    .join(" · "),
            )
            .font(k.ty.text_xsmall)
            .color(k.c.text_muted)
            .max_lines(2)
            .wrap(),
        );
    if e.enabled && !e.active && e.errors.is_empty() {
        info = info.child(small(
            k,
            "On, but not available on this machine.",
            k.c.warning.fg,
        ));
    }
    for x in &e.errors {
        info = info.child(small(
            k,
            x.as_str().map_or_else(|| x.to_string(), str::to_string),
            k.c.danger.fg,
        ));
    }
    if let Some(why) = e.update.as_ref().and_then(|u| u["error"].as_str()) {
        info = info.child(small(
            k,
            format!("Could not check for updates: {why}"),
            k.c.text_faint,
        ));
    }
    let update = e
        .update_to()
        .map(|to| update_button(s, k, e, to, ControlSize::Small));
    row()
        .key(format!("ext-row-{id}"))
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(14.0)
        .center_y()
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut Hooked| s.open_extension_detail(id))
        .child(tile(k, &e.icon, e.enabled, 36.0))
        .child(info)
        .children(
            brings(e)
                .into_iter()
                .map(|b| pill(k, b, k.c.text_muted, k.c.layer_02)),
        )
        .children(update)
        .child(switch(k, e))
        .child(glyph(&icons::CHEVRON_RIGHT, 14.0, k.c.icon_muted))
}

/// "Update to v1.1.0": moves this extension to its update, on the service.
fn update_button(s: &Hooked, k: &Kit, e: &ExtInfo, to: String, size: ControlSize) -> El {
    let id = intern(&e.id);
    Button::new(if s.ext.updating {
        "Updating…".to_string()
    } else {
        format!("Update to {to}")
    })
    .icon(&icons::REFRESH)
    .variant(ButtonVariant::Contrast)
    .control_size(size)
    .disabled(s.ext.updating || s.ext.installing)
    .on_press(move |s: &mut Hooked| s.update_extensions(vec![id.to_string()]))
    .build(k)
    .key(format!("ext-update-{id}"))
}

/// Above the list: when the repositories were last read, a button to read them again, and one to
/// apply every update.
fn updates_bar(s: &Hooked, k: &Kit) -> Option<El> {
    let git = s
        .ext
        .list
        .iter()
        .filter(|e| {
            e.source == "installed" && e.origin.as_ref().is_some_and(|o| o["repo"].is_string())
        })
        .count();
    if git == 0 {
        return None;
    }
    let n = s
        .ext
        .list
        .iter()
        .filter(|e| e.update_to().is_some())
        .count();
    let checked = s.ext.updates_checked_at.as_deref().map_or_else(
        || "Not checked yet".to_string(),
        |at| {
            format!(
                "Checked {}",
                crate::fmt::ago_short(Some(at), crate::fmt::now_ms())
            )
        },
    );
    let label = match n {
        0 => format!("Every extension from git is up to date · {checked}"),
        1 => format!("1 update available · {checked}"),
        n => format!("{n} updates available · {checked}"),
    };
    let check = Button::new(if s.ext.updating {
        "Checking…"
    } else {
        "Check for updates"
    })
    .icon(&icons::REFRESH)
    .variant(ButtonVariant::Outline)
    .control_size(ControlSize::Small)
    .disabled(s.ext.updating)
    .on_press(|s: &mut Hooked| s.check_extension_updates())
    .build(k)
    .key("ext-check-updates");
    let all = (n > 1).then(|| {
        Button::new(format!("Update all ({n})"))
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Small)
            .disabled(s.ext.updating || s.ext.installing)
            .on_press(|s: &mut Hooked| s.update_extensions(Vec::new()))
            .build(k)
            .key("ext-update-all")
    });
    Some(
        row()
            .key("ext-updates")
            .w_full()
            .px(16.0)
            .py(10.0)
            .gap(10.0)
            .center_y()
            .radius(k.radius.lg)
            .fill(if n > 0 { k.c.info.bg } else { k.c.layer_01 })
            .border(
                1.0,
                if n > 0 {
                    k.c.info.border
                } else {
                    k.c.border_weak
                },
            )
            .child(glyph(
                &icons::REFRESH,
                14.0,
                if n > 0 { k.c.info.fg } else { k.c.icon_muted },
            ))
            .child(
                small(k, label, if n > 0 { k.c.text_base } else { k.c.text_muted })
                    .grow(1.0)
                    .min_w(0.0),
            )
            .child(check)
            .children(all),
    )
}

fn group(k: &Kit, key: &str, title: String, rows: Vec<El>) -> El {
    let n = rows.len();
    let mut b = col()
        .key(format!("{key}-box"))
        .w_full()
        .radius(k.radius.lg)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_weak);
    for (i, r) in rows.into_iter().enumerate() {
        b = b.child(if i + 1 < n {
            r.border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
        } else {
            r
        });
    }
    col()
        .key(key.to_string())
        .w_full()
        .gap(8.0)
        .child(row().px(4.0).child(section_title(k, &title)))
        .child(b)
}

/// Installed or Store, above both lists.
fn tabs(s: &Hooked, k: &Kit) -> El {
    let installed = s.ext.list.len();
    let store = s
        .ext
        .store
        .as_ref()
        .and_then(|v| v["extensions"].as_array())
        .map(Vec::len);
    let labels = [
        format!("{} · {installed}", TABS[0]),
        store.map_or_else(|| TABS[1].to_string(), |n| format!("{} · {n}", TABS[1])),
    ];
    let refs: Vec<&str> = labels.iter().map(String::as_str).collect();
    SegmentedControl::new(&refs, Some(s.ext.tab))
        .label("Extensions")
        .fit()
        .on_pick(|s: &mut Hooked, i, _| {
            if i == 1 {
                s.open_store(false);
            } else {
                s.ext.tab = 0;
            }
        })
        .build(k)
        .key("ext-tabs")
}

fn store_row(k: &Kit, e: &Value) -> El {
    let st = |key: &str| e[key].as_str().unwrap_or("").to_string();
    let (repo, path) = (st("repo"), st("path"));
    let installed = &e["installed"];
    let id = intern(&st("id"));
    let mut meta = vec![];
    if !st("publisher").is_empty() {
        meta.push(format!("by {}", st("publisher")));
    }
    meta.push(repo.trim_start_matches("https://").to_string());
    let action: El = if e["bundled"] == true {
        pill(k, "Bundled with hooked", k.c.text_muted, k.c.layer_02)
    } else if installed.is_object() {
        let to = installed["update"]["to"].as_str().map(str::to_string);
        let label = match (&to, installed["ref"].as_str()) {
            (Some(v), _) => format!("Update to {v}"),
            (None, Some(r)) => format!("Installed · {r}"),
            (None, None) => "Installed".to_string(),
        };
        Button::new(label)
            .variant(if to.is_some() {
                ButtonVariant::Contrast
            } else {
                ButtonVariant::Outline
            })
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Hooked| {
                s.ext.tab = 0;
                s.open_extension_detail(id)
            })
            .build(k)
            .key(format!("store-open-{id}"))
    } else {
        Button::new("Install")
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Hooked| s.install_from_store(&repo, &path))
            .build(k)
            .key(format!("store-install-{id}"))
    };
    let mut title = row()
        .gap(8.0)
        .center_y()
        .child(text(st("label")).font(k.ty.ui_medium).color(k.c.text_base));
    if e["verified"] == true {
        title = title.child(pill(k, "hookedlabs", k.c.success.fg, k.c.success.bg));
    }
    for t in e["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        title = title.child(pill(k, t, k.c.text_muted, k.c.layer_02));
    }
    row()
        .key(format!("store-row-{id}"))
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(14.0)
        .center_y()
        .child(tile(k, &st("icon"), true, 36.0))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(title)
                .child(
                    text(st("description"))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                        .max_lines(2)
                        .wrap(),
                )
                .child(
                    text(meta.join(" · "))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint)
                        .truncate(),
                ),
        )
        .child(action)
}

fn store(s: &Hooked, k: &Kit) -> El {
    let e = &s.ext;
    let filter = TextInput::new(&e.query)
        .placeholder("Search the store")
        .width(Some(280.0))
        .on_edit(|s: &mut Hooked| &mut s.ext.query)
        .build(k)
        .key("store-filter");
    let refresh = Button::new(if e.store_loading {
        "Loading…"
    } else {
        "Refresh"
    })
    .icon(&icons::REFRESH)
    .variant(ButtonVariant::Outline)
    .control_size(ControlSize::Small)
    .disabled(e.store_loading)
    .on_press(|s: &mut Hooked| s.open_store(true))
    .build(k)
    .key("store-refresh");
    let mut body = col()
        .key("ext-store")
        .w_full()
        .max_w(WIDTH)
        .self_center()
        .padding(24.0)
        .gap(20.0)
        .child(tabs(s, k))
        .child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(filter)
                .child(el().grow(1.0))
                .child(refresh),
        );
    let Some(v) = e.store.as_ref() else {
        return body.child(small(k, "Loading the store…", k.c.text_faint));
    };
    if let Some(err) = v["error"].as_str() {
        body = body.child(small(
            k,
            format!("The store could not be read: {err}"),
            k.c.danger.fg,
        ));
    }
    let entries: Vec<&Value> = v["extensions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|x| store_matches(x, &e.query.text))
        .collect();
    if entries.is_empty() {
        return body.child(small(
            k,
            if e.query.text.trim().is_empty() {
                "The store lists no extension yet."
            } else {
                "No extension matches."
            },
            k.c.text_faint,
        ));
    }
    body.child(group(k, "store-list", format!("EXTENSIONS · {}", entries.len()), entries.into_iter().map(|x| store_row(k, x)).collect()))
        .child(small(
            k,
            "The store lists extensions published by hookedlabs and the community. Install shows what an extension adds before anything is installed. Publish yours with a pull request on hookedlabs/hooked-extensions.",
            k.c.text_faint,
        ))
}

fn list(s: &Hooked, k: &Kit) -> El {
    let e = &s.ext;
    let shown: Vec<&ExtInfo> = e
        .list
        .iter()
        .filter(|x| in_scope(x, e.scope, &e.query.text))
        .collect();
    let on = e.list.iter().filter(|x| x.enabled).count();
    let filter = TextInput::new(&e.query)
        .placeholder("Filter extensions")
        .width(Some(280.0))
        .on_edit(|s: &mut Hooked| &mut s.ext.query)
        .build(k)
        .key("ext-filter");
    let scopes = SegmentedControl::new(&SCOPES, Some(e.scope))
        .label("Show")
        .fit()
        .on_pick(|s: &mut Hooked, i, _| s.ext.scope = i)
        .build(k)
        .key("ext-scope");
    let mut body = col()
        .key("ext-list")
        .w_full()
        .max_w(WIDTH)
        .self_center()
        .padding(24.0)
        .gap(20.0)
        .child(tabs(s, k))
        .child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(filter)
                .child(scopes)
                .child(el().grow(1.0))
                .child(small(
                    k,
                    format!("{} extensions · {on} on", e.list.len()),
                    k.c.text_faint,
                )),
        )
        .children(updates_bar(s, k));
    let (git, bundled): (Vec<_>, Vec<_>) = shown.into_iter().partition(|x| x.source == "installed");
    if !git.is_empty() {
        body = body.child(group(
            k,
            "ext-git",
            format!("FROM GIT · {}", git.len()),
            git.iter().map(|x| ext_row(s, k, x)).collect(),
        ));
    }
    if !bundled.is_empty() {
        body = body.child(group(
            k,
            "ext-bundled",
            format!("BUNDLED WITH HOOKED · {}", bundled.len()),
            bundled.iter().map(|x| ext_row(s, k, x)).collect(),
        ));
    }
    if git.is_empty() && bundled.is_empty() {
        body = body.child(small(k, "No extension matches.", k.c.text_faint));
    }
    let named = |v: &Value, what: &str| {
        format!(
            "{} · {}",
            v["id"].as_str().unwrap_or("?"),
            v[what].as_str().unwrap_or("")
        )
    };
    body.children(e.rejected.iter().map(|r| {
        small(
            k,
            format!("Not loaded: {}", named(r, "error")),
            k.c.danger.fg,
        )
    }))
    .children(
        e.pending
            .iter()
            .map(|p| small(k, named(p, "state"), k.c.text_muted)),
    )
}

fn fact(k: &Kit, label: &str, value: String) -> El {
    row()
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(16.0)
        .center_y()
        .child(
            text(label.to_string())
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .w(180.0),
        )
        .child(
            text(value)
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .wrap()
                .grow(1.0)
                .min_w(0.0),
        )
}

fn detail(s: &Hooked, k: &Kit, e: &ExtInfo) -> El {
    let id = intern(&e.id);
    let back = Button::new("Extensions")
        .icon(&icons::ARROW_LEFT)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .on_press(|s: &mut Hooked| s.ext.detail = None)
        .build(k)
        .key("ext-back");
    let open = e.page_key().filter(|_| e.active).map(|key| {
        let key = intern(key);
        Button::new("Open the page")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Regular)
            .on_press(move |s: &mut Hooked| s.open_extension_page(key, ""))
            .build(k)
            .key("ext-open-page")
    });
    let update = e
        .update_to()
        .map(|to| update_button(s, k, e, to, ControlSize::Regular));
    let head = row()
        .w_full()
        .gap(14.0)
        .center_y()
        .child(tile(k, &e.icon, e.enabled, 44.0))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(
                    text(e.label.clone())
                        .font(k.ty.body_medium)
                        .color(k.c.text_base),
                )
                .child(small(k, e.description.clone(), k.c.text_muted)),
        )
        .children(update)
        .children(open)
        .child(switch(k, e));
    let mut body = col()
        .key("ext-detail")
        .w_full()
        .max_w(WIDTH)
        .self_center()
        .padding(24.0)
        .gap(20.0)
        .child(row().child(back))
        .child(head);
    for x in &e.errors {
        body = body.child(small(
            k,
            x.as_str().map_or_else(|| x.to_string(), str::to_string),
            k.c.danger.fg,
        ));
    }
    if !e.settings.is_empty() {
        let rows: Vec<El> = match s.ext.settings.get(id) {
            Some(form) if e.enabled => form
                .schema
                .iter()
                .map(|f| {
                    super::settings::extension_setting(k, id, form, f)
                        .px(16.0)
                        .py(6.0)
                })
                .collect(),
            _ if !e.enabled => vec![row().padding(16.0).child(small(
                k,
                "Turn it on to change its settings.",
                k.c.text_faint,
            ))],
            _ => vec![
                row()
                    .padding(16.0)
                    .child(small(k, "Loading…", k.c.text_faint)),
            ],
        };
        body = body.child(group(k, "ext-settings", "SETTINGS".into(), rows));
    }
    let mut facts = vec![];
    if let Some(key) = e.page_key() {
        facts.push(fact(
            k,
            "Page",
            format!("{} in the navigation ({key})", e.label),
        ));
    }
    if !e.tools.is_empty() {
        facts.push(fact(k, "Tools for sessions", e.tools.join(", ")));
    }
    if !e.session_menu.is_empty() {
        let labels: Vec<&str> = e
            .session_menu
            .iter()
            .filter_map(|m| m["label"].as_str())
            .collect();
        facts.push(fact(k, "Session menu", labels.join(", ")));
    }
    let source = match e.source.as_str() {
        "bundled" => format!("Bundled with hooked · {}", e.version),
        _ => match e.origin.as_ref().filter(|o| o["repo"].is_string()) {
            Some(_) => e.provenance(),
            None => format!("Installed by hand · {}", e.version),
        },
    };
    if let Some(r) = e.origin.as_ref().and_then(|o| o["ref"].as_str()) {
        let note = match (e.update_to(), s.ext.updates_checked_at.is_some()) {
            (Some(v), _) => format!(" · {v} is available"),
            (None, true) if e.update.is_none() => " · up to date".to_string(),
            _ => String::new(),
        };
        facts.push(fact(k, "Version", format!("{r}{note}")));
    }
    facts.push(fact(k, "Source", source));
    body.child(group(k, "ext-facts", "WHAT IT ADDS".into(), facts))
}

pub fn view(s: &Hooked, k: &Kit) -> El {
    let template = Button::new("Template")
        .icon(&icons::LINK)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .help("Start an extension of your own from the template")
        .on_press_tx(|_: &mut Hooked, tx| {
            let _ = tx.open_url(TEMPLATE);
        })
        .build(k)
        .key("ext-template");
    let install = Button::new("Install from git")
        .icon(&icons::PLUS)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut Hooked| s.open_install())
        .build(k)
        .key("ext-install-open");
    let actions = row().gap(8.0).center_y().child(template).child(install);
    let shown = s.ext.detail.as_deref().and_then(|id| s.ext_info(id));
    let body = match shown {
        Some(e) => detail(s, k, e),
        None if s.ext.tab == 1 => store(s, k),
        None => list(s, k),
    };
    page(
        k,
        "extensions",
        "Extensions",
        actions,
        scroll("extensions-scroll", body),
    )
}

fn field(k: &Kit, label: &str, input: El) -> El {
    col()
        .grow(1.0)
        .gap(6.0)
        .child(
            text(label.to_string())
                .font(k.ty.text_xsmall_medium)
                .color(k.c.text_muted),
        )
        .child(input)
}

fn preview_card(k: &Kit, p: &Value) -> El {
    let v = &p["preview"];
    let st = |key: &str| v[key].as_str().unwrap_or("").to_string();
    let mut what = vec![];
    if v["page"] == true {
        what.push("a page".to_string());
    }
    if v["tools"] == true {
        what.push("tools for sessions".to_string());
    }
    if let Some(n) = count(v["settings"].as_u64().unwrap_or(0) as usize, "setting") {
        what.push(n);
    }
    if v["background"] == true {
        what.push("background work".to_string());
    }
    let commit = p["commit"].as_str().unwrap_or("");
    let verb = if p["updated"] == true {
        "Replaces the installed version"
    } else {
        "New extension"
    };
    row()
        .key("ext-preview")
        .w_full()
        .padding(14.0)
        .gap(12.0)
        .radius(k.radius.lg)
        .fill(k.c.bg_base)
        .border(1.0, k.c.border_weak)
        .child(tile(k, &st("icon"), true, 36.0))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(4.0)
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(text(st("label")).font(k.ty.ui_medium).color(k.c.text_base))
                        .children(
                            (!st("version").is_empty())
                                .then(|| pill(k, st("version"), k.c.text_muted, k.c.layer_02)),
                        ),
                )
                .child(small(k, st("description"), k.c.text_muted))
                .child(small(
                    k,
                    format!(
                        "Adds {}.",
                        if what.is_empty() {
                            "no page, tool or setting".into()
                        } else {
                            what.join(", ")
                        }
                    ),
                    k.c.text_base,
                ))
                .child(
                    text(format!(
                        "{verb} · id {} · commit {}",
                        p["id"].as_str().unwrap_or("?"),
                        commit.get(..7).unwrap_or(commit)
                    ))
                    .font(k.ty.mono)
                    .color(k.c.text_faint),
                ),
        )
}

/// The versions found in the repository, as buttons: the releases (newest first, at most 8), then
/// the default branch. The one checked is highlighted; a click checks another.
fn versions_row(s: &Hooked, k: &Kit) -> Option<El> {
    let v = s.ext.versions.as_ref()?;
    let current = s.ext.install_ref.text.trim().to_string();
    let mut names: Vec<(String, bool)> = v["tags"]
        .as_array()?
        .iter()
        .filter_map(|t| Some((t["name"].as_str()?.to_string(), t["prerelease"] == true)))
        .take(8)
        .collect();
    if let Some(b) = v["defaultBranch"].as_str() {
        names.push((b.to_string(), false));
    }
    if names.is_empty() {
        return None;
    }
    let latest = v["latest"].as_str().unwrap_or("");
    let buttons = names.into_iter().enumerate().map(|(i, (name, pre))| {
        let label = match (
            name == latest,
            pre,
            v["defaultBranch"].as_str() == Some(name.as_str()),
        ) {
            (true, _, _) => format!("{name} · latest"),
            (_, true, _) => format!("{name} · pre-release"),
            (_, _, true) => format!("{name} · branch"),
            _ => name.clone(),
        };
        let on = name == current;
        Button::new(label)
            .variant(if on {
                ButtonVariant::Contrast
            } else {
                ButtonVariant::Outline
            })
            .control_size(ControlSize::Small)
            .disabled(s.ext.installing)
            .on_press(move |s: &mut Hooked| s.pick_version(&name))
            .build(k)
            .key(format!("ext-version-{i}"))
    });
    let count = v["tags"].as_array().map_or(0, Vec::len);
    Some(
        col()
            .key("ext-versions")
            .w_full()
            .gap(6.0)
            .child(
                text(if count == 0 {
                    "No release yet: the default branch is installed.".to_string()
                } else {
                    format!(
                        "Versions · {count} release{}",
                        if count == 1 { "" } else { "s" }
                    )
                })
                .font(k.ty.text_xsmall_medium)
                .color(k.c.text_muted),
            )
            .child(buttons.fold(row().w_full().gap(6.0).flex_wrap(), |r, b| r.child(b))),
    )
}

/// The install dialog, over the page.
pub fn modal(s: &Hooked, k: &Kit) -> Option<El> {
    if !s.ext.install_open || !matches!(s.page, crate::app::Page::Extensions) {
        return None;
    }
    let e = &s.ext;
    let repo = TextInput::new(&e.install)
        .placeholder("https://github.com/org/repo")
        .width(Some(540.0))
        .on_edit(|s: &mut Hooked| &mut s.ext.install)
        .on_submit(|s: &mut Hooked, _| s.install_step())
        .build(k)
        .key("ext-install-repo");
    let r#ref = TextInput::new(&e.install_ref)
        .placeholder("the latest release")
        .width(Some(265.0))
        .on_edit(|s: &mut Hooked| &mut s.ext.install_ref)
        .on_submit(|s: &mut Hooked, _| s.install_step())
        .build(k)
        .key("ext-install-ref");
    let path = TextInput::new(&e.install_path)
        .placeholder(".")
        .width(Some(265.0))
        .on_edit(|s: &mut Hooked| &mut s.ext.install_path)
        .on_submit(|s: &mut Hooked, _| s.install_step())
        .build(k)
        .key("ext-install-path");
    let preview = s.install_preview();
    let label = match (e.installing, preview.is_some()) {
        (true, true) => "Installing…",
        (true, false) => "Checking…",
        (false, true) => "Install",
        (false, false) => "Check",
    };
    let go = Button::new(label)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .disabled(e.installing || e.install.text.trim().is_empty())
        .on_press(|s: &mut Hooked| s.install_step())
        .build(k)
        .key("ext-install-go");
    let cancel = Button::new("Cancel")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut Hooked| s.close_install())
        .build(k)
        .key("ext-install-cancel");
    let warning = row()
        .w_full()
        .padding(10.0)
        .gap(10.0)
        .radius(k.radius.md)
        .fill(k.c.warning.bg)
        .child(glyph(&icons::LOCK, 14.0, k.c.warning.fg))
        .child(small(
            k,
            "Its code runs inside hooked, with access to every session and to this machine's files. Install only what you trust.",
            k.c.warning.fg,
        ).grow(1.0).min_w(0.0));
    let panel = col()
        .key("ext-install-panel")
        .w(580.0)
        .radius(k.radius.lg)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_strong)
        .box_shadows(&k.elevation.overlay)
        .child(
            col()
                .w_full()
                .padding(20.0)
                .gap(14.0)
                .child(text("Install an extension").font(k.ty.body_medium).color(k.c.text_base))
                .child(field(k, "Git repository", repo))
                .child(row().w_full().gap(10.0).child(field(k, "Version: a tag or a branch", r#ref)).child(field(k, "Folder in the repository", path)))
                .children(versions_row(s, k))
                .children(preview.map(|p| preview_card(k, p)))
                .children(e.install_error.as_ref().map(|x| small(k, format!("✗ {x}"), k.c.danger.fg)))
                .child(warning),
        )
        .child(
            row()
                .w_full()
                .px(20.0)
                .py(12.0)
                .gap(8.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak)
                .child(small(k, if preview.is_some() { "" } else { "Check lists the repository's versions and shows what the latest release adds, before anything is installed." }, k.c.text_faint).grow(1.0).min_w(0.0))
                .child(cancel)
                .child(go),
        );
    Some(super::modal_scrim(
        k,
        "ext-install",
        110.0,
        panel,
        |s: &mut Hooked| s.close_install(),
    ))
}
