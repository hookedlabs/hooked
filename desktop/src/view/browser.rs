//! The Browser lens (the `browser` extension): back, reload and an address bar, over an empty
//! body the native web view (`webview.rs`) is laid on. Off macOS there is no view.
use rune::{El, col, text};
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
                .on_press(|_: &mut Hooked| crate::webview::browser_back())
                .build(k),
        )
        .child(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::GhostMuted)
                .label("Reload")
                .help("Reload the page")
                .on_press(|_: &mut Hooked| crate::webview::browser_reload())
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
