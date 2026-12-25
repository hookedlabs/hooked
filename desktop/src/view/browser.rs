//! The Browser lens (the `browser` extension): back, reload and an address bar, over an empty
//! body the native web view (`webview.rs`) is laid on. Off macOS there is no view.
use rune::{Cursor, El, col, el, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, Spinner, TextInput};

use super::lenses::bar;
use crate::app::Hooked;
use crate::icons;

pub fn view(s: &Hooked, k: &Kit) -> El {
    let page = &s.browser.page;
    let mut b = bar(k, "browser-bar")
        .child(
            IconButton::new(&icons::ARROW_LEFT)
                .variant(IconButtonVariant::GhostMuted)
                .label("Back")
                .help("Go back")
                .on_press(|s: &mut Hooked| s.browser_back())
                .build(k),
        )
        .child(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::GhostMuted)
                .label("Reload")
                .help("Reload the page")
                .on_press(|s: &mut Hooked| s.browser_reload())
                .build(k),
        )
        .child(
            TextInput::new(&s.browser.address)
                .width(None)
                .placeholder("Search or enter an address")
                .on_edit(|s: &mut Hooked| &mut s.browser.address)
                .on_submit(|s: &mut Hooked, _| s.browser_go())
                .build(k)
                .key("browser-address")
                .grow(1.0)
                .min_w(0.0),
        );
    if page.loading {
        b = b.child(Spinner::new().build(k));
    }
    let split = s.browser.split;
    b = b.child(
        IconButton::new(&icons::SPLIT)
            .variant(IconButtonVariant::GhostMuted)
            .label(if split {
                "Back to a tab"
            } else {
                "Beside the conversation"
            })
            .help(if split {
                "Show the browser in its own tab"
            } else {
                "Show the browser beside the conversation"
            })
            .on_press(|s: &mut Hooked| s.toggle_browser_split())
            .build(k),
    );
    col().key("browser").w_full().h_full().child(b).child(
        col()
            .key("browser-page")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .on_layout_tx(|s: &mut Hooked, r, _| s.browser_frame(r))
            .child(placeholder(k)),
    )
}

/// The browser beside the lens, with a grip on its left edge to resize it.
pub fn side(s: &Hooked, k: &Kit) -> El {
    let grip = el()
        .key("browser-resize")
        .w(6.0)
        .h_full()
        .cursor(Cursor::ResizeColumn)
        .help("Drag to resize")
        .on_drag(|s: &mut Hooked, d: &mut rune::Drag, _| {
            if d.phase == rune::Phase::Down {
                d.data = s.browser_split_width();
            }
            let w = (d.data - d.dx).clamp(360.0, (s.window_w * 0.7).max(360.0));
            s.browser.split_w = w;
            if d.phase == rune::Phase::Up {
                s.save_pref("browserSplitW", &w);
            }
        });
    row()
        .key("browser-side")
        .w(s.browser_split_width())
        .h_full()
        .border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_weak)
        .child(grip)
        .child(col().grow(1.0).min_w(0.0).h_full().child(view(s, k)))
}

/// Under the web view, which covers it.
fn placeholder(k: &Kit) -> El {
    let body = col().w_full().h_full();
    if crate::webview::available() {
        return body;
    }
    body.center().child(
        text("The browser runs in the macOS app only.")
            .font(k.ty.body)
            .color(k.c.text_faint),
    )
}
