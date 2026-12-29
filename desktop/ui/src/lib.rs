//! hooked's look for its native apps: the colour schemes, the icons and the pieces of the window
//! the desktop app (`desktop/`) and the launcher (hookedlabs/hooked-launcher) both draw. The
//! launcher takes this crate through git at a pinned commit, and follows it with
//! `cargo update -p hooked-ui`: a change that breaks its use needs a change there.

pub mod icons;
pub mod knobs;
pub mod logo;
pub mod theme;
pub mod widgets;
