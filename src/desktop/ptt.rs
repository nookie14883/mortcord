//! Optional background push-to-talk. Poll one explicitly selected non-text
//! control only while connected. No hooks, input history or system-wide grab.
use super::{webview, window};
use std::cell::Cell;
use windows_sys::Win32::UI::{
    Input::KeyboardAndMouse::{GetAsyncKeyState, VK_F1, VK_XBUTTON1, VK_XBUTTON2},
    WindowsAndMessaging::{KillTimer, SetTimer},
};

pub(super) const TIMER: usize = 0x4d43;

#[derive(Clone, Copy, Default)]
struct Key {
    code: i32,
    ready: bool,
    held: bool,
    ticks: u8,
}

thread_local! {
    static KEYS:[Cell<Key>;2]=[Cell::default(),Cell::default()];
}

fn binding(key: &str) -> Option<i32> {
    match key {
        "Mouse4" => Some(i32::from(VK_XBUTTON1)),
        "Mouse5" => Some(i32::from(VK_XBUTTON2)),
        _ => {
            let value = key.strip_prefix('F')?.parse::<u16>().ok()?;
            if !(1..=12).contains(&value) || key != format!("F{value}") {
                return None;
            }
            Some(i32::from(VK_F1 + value - 1))
        }
    }
}

impl Key {
    fn sample(&mut self, down: bool) -> Option<bool> {
        if !self.ready {
            self.ready = !down;
            return None;
        }
        // Repeat a held signal for the renderer's fail-closed watchdog.
        self.ticks = self.ticks.saturating_add(1);
        if down != self.held || (down && self.ticks >= 6) {
            self.held = down;
            self.ticks = 0;
            return Some(down);
        }
        None
    }
}

pub(super) fn configure(index: usize, key: &str) {
    let hwnd = window(index);
    if hwnd.is_null() {
        return;
    }
    KEYS.with(|keys| {
        let old = keys[index].get();
        let code = binding(key).unwrap_or_default();
        if old.code == code {
            return;
        }
        unsafe {
            if old.code != 0 {
                KillTimer(hwnd, TIMER);
            }
            keys[index].set(Key::default());
            if code != 0 && SetTimer(hwnd, TIMER, 25, None) != 0 {
                keys[index].set(Key {
                    code,
                    ..Key::default()
                });
            }
        }
        if old.held {
            webview::ptt(index, false);
        }
    });
}

pub(super) fn poll(index: usize) {
    let signal = KEYS.with(|keys| {
        let mut key = keys[index].get();
        if key.code == 0 {
            return None;
        }
        let signal = key.sample(unsafe { GetAsyncKeyState(key.code) } < 0);
        keys[index].set(key);
        signal
    });
    if let Some(down) = signal {
        webview::ptt(index, down);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn background_binding_excludes_text_input() {
        assert_eq!(binding("F8"), Some(i32::from(VK_F1) + 7));
        assert!(binding("Mouse4").is_some());
        for v in ["KeyA", "F0", "F13", "F01", "Mouse1", "F+2", ""] {
            assert!(binding(v).is_none());
        }
    }
    #[test]
    fn waits_for_release_before_arming_and_reports_up() {
        let mut key = Key::default();
        assert_eq!(key.sample(true), None);
        assert_eq!(key.sample(false), None);
        assert_eq!(key.sample(true), Some(true));
        for _ in 0..5 {
            assert_eq!(key.sample(true), None);
        }
        assert_eq!(key.sample(true), Some(true));
        assert_eq!(key.sample(false), Some(false));
        assert_eq!(key.sample(false), None);
    }
}
