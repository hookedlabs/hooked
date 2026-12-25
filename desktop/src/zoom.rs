//! The window's zoom: ⌘+ / ⌘- / ⌘0 scale the whole view, as a browser tab or a terminal does.
//! Rune applies it as part of the device scale (`Cx::zoom`), so text and borders stay sharp.

use crate::app::Hooked;

/// The zoom levels, as a browser offers them.
pub const LEVELS: [f32; 11] = [0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5];

/// A saved zoom, back to 1 when it is not a level (a hand-edited or corrupt preference).
pub fn sane(k: f32) -> f32 {
    LEVELS
        .iter()
        .copied()
        .find(|l| (l - k).abs() < 0.001)
        .unwrap_or(1.0)
}

/// The level one step in from `k` (`step` > 0 zooms in, < 0 out, 0 resets).
pub fn step(k: f32, step: i32) -> f32 {
    match step.signum() {
        0 => 1.0,
        1 => LEVELS.iter().copied().find(|l| *l > k + 0.001).unwrap_or(k),
        _ => LEVELS
            .iter()
            .rev()
            .copied()
            .find(|l| *l < k - 0.001)
            .unwrap_or(k),
    }
}

impl Hooked {
    pub fn zoom_ui(&mut self, dir: i32) {
        let k = step(self.ui_zoom, dir);
        if k == self.ui_zoom {
            return;
        }
        self.ui_zoom = k;
        self.save_pref("uiZoom", &k);
        self.flash(format!("Zoom {:.0}%", k * 100.0), false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_walk_the_levels_and_stop_at_the_ends() {
        assert_eq!(step(1.0, 1), 1.1);
        assert_eq!(step(1.0, -1), 0.9);
        assert_eq!(step(2.5, 1), 2.5);
        assert_eq!(step(0.67, -1), 0.67);
        assert_eq!(step(1.75, 0), 1.0);
    }

    #[test]
    fn a_saved_zoom_off_the_levels_resets() {
        assert_eq!(sane(1.25), 1.25);
        assert_eq!(sane(3.0), 1.0);
        assert_eq!(sane(f32::NAN), 1.0);
    }
}
