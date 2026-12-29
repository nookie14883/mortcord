//! Optional on-device timing hint for the microphone filter. Never install an
//! input hook. Retain one button state only until the next sample or disarm.
use super::{call_active, tray, webview, window};
use std::{
    cell::Cell,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::UI::{
    Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON, VK_XBUTTON1, VK_XBUTTON2,
    },
    WindowsAndMessaging::{KillTimer, SetTimer},
};

pub(super) const TIMER: usize = 0x4d47;
const TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Clone, Copy)]
struct Lease {
    session: u32,
    expires: Instant,
    state: Option<u8>,
}

thread_local! {
    static LEASE: Cell<Option<Lease>> = const { Cell::new(None) };
}

impl Lease {
    fn renew(old: Option<Self>, session: u32, now: Instant) -> Self {
        let state = old
            .filter(|v| v.session == session && now < v.expires)
            .and_then(|v| v.state);
        Self {
            state,
            session,
            expires: now + TIMEOUT,
        }
    }

    fn sample(&mut self, next: u8) -> bool {
        // Both edges produce exactly the same hint. A button already held
        // when enabling the mic (e.g. push-to-talk) is not a fresh click.
        self.state.replace(next).is_some_and(|prev| prev != next)
    }
}

fn session(command: &str) -> Option<u32> {
    let id = command.strip_prefix("on:")?;
    if id.starts_with('0') || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    id.parse().ok()
}

pub(super) fn stop() {
    if LEASE.take().is_some() && !window().is_null() {
        unsafe { KillTimer(window(), TIMER) };
    }
}

pub(super) fn command(command: &str, granted: bool) {
    let Some(session) = session(command) else {
        return stop();
    };
    let hwnd = window();
    if !granted || !call_active() || !tray::live_microphone() || hwnd.is_null() {
        return stop();
    }
    let old = LEASE.get();
    if old.is_none() && unsafe { SetTimer(hwnd, TIMER, 12, None) } == 0 {
        return;
    }
    LEASE.set(Some(Lease::renew(old, session, Instant::now())));
}

fn pending(now: Instant) -> Option<Lease> {
    let lease = LEASE.get()?;
    // Check before sampling, including queued WM_TIMER after a mute.
    if !call_active() || !tray::live_microphone() || now >= lease.expires {
        stop();
        return None;
    }
    Some(lease)
}

pub(super) fn poll() {
    let Some(mut lease) = pending(Instant::now()) else {
        return;
    };
    let mut state = 0;
    for button in [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON, VK_XBUTTON1, VK_XBUTTON2] {
        let down = unsafe { GetAsyncKeyState(i32::from(button)) } < 0;
        state = (state << 1) | u8::from(down);
    }
    let edge = lease.sample(state);
    LEASE.set(Some(lease));
    if edge && let Ok(time) = SystemTime::now().duration_since(UNIX_EPOCH) {
        webview::mouse_pulse(lease.session, time.as_millis());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_session_only() {
        assert_eq!(session("on:17"), Some(17));
        for bad in [
            "on",
            "on:0",
            "on:01",
            "on:+9",
            "on:4294967296",
            "on:2\0",
            "off",
            "on:",
        ] {
            assert_eq!(session(bad), None);
        }
    }

    #[test]
    fn muted_expired_or_revoked_lease_never_reaches_mouse_input() {
        let now = Instant::now();
        let reset = || LEASE.set(Some(Lease::renew(None, 1, now)));
        reset();
        assert!(pending(now).is_none());
        super::super::IN_CALL.set(true);
        tray::update("tray:0123456789abcdef:on:on");
        assert!(pending(now).is_none());
        reset();
        assert!(pending(now).is_some());
        assert!(pending(now + TIMEOUT).is_none());
        assert!(LEASE.get().is_none());
        reset();
        command("on:1", false);
        assert!(LEASE.get().is_none());
        reset();
        tray::update("tray:0123456789abcdef:off:on");
        assert!(LEASE.get().is_none());
        tray::update("tray:0123456789abcdef:on:on");
        assert!(pending(now).is_none());
        reset();
        tray::update("tray:idle");
        super::super::IN_CALL.set(false);
        assert!(LEASE.get().is_none());
    }

    #[test]
    fn both_edges_but_no_repeats_or_history_between_sessions() {
        let now = Instant::now();
        let mut lease = Lease::renew(None, 8, now);
        assert!(!lease.sample(1));
        assert!(!lease.sample(1));
        assert!(lease.sample(0));
        lease = Lease::renew(Some(lease), 8, now + TIMEOUT / 3);
        assert!(lease.sample(4));
        assert!(!lease.sample(4));
        assert!(lease.sample(6));
        assert!(lease.sample(2));
        lease = Lease::renew(Some(lease), 9, now + TIMEOUT);
        assert!(!lease.sample(1));
        lease = Lease::renew(Some(lease), 9, lease.expires);
        assert!(!lease.sample(0));
    }
}
