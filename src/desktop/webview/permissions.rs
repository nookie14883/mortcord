//! Device approvals belong to the current Mortcord page, never the WebView2 profile.
use super::super::ACCESS_TIMER;
use super::*;
use std::cell::RefCell;
use std::time::{Duration, Instant};
use windows_sys::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindowVisible, KillTimer, SetTimer};

const ALLOW: i32 = 1;
const DENY: i32 = 2;
const LIMIT: Duration = Duration::from_secs(60);
const ARGS3: GUID = GUID::from_u128(0xe61670bc_3dce_4177_86d2_c629ae3cb6ac);
static REQUEST: Handler<Event> = handler!(Event, 0x15e1c6a3_c72a_4df3_91d7_d097fbec6bfd, requested);

#[repr(C)]
struct Args {
    base: IUnknown_Vtbl,
    uri: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
    kind: unsafe extern "system" fn(Raw, *mut i32) -> HRESULT,
    _initiated_and_state: [usize; 2],
    set_state: Put,
    defer: Get,
}

#[repr(C)]
struct Args3 {
    args: Args,
    _handled_and_get_save: [usize; 3],
    set_save: Put,
}

#[repr(C)]
struct Deferral {
    base: IUnknown_Vtbl,
    complete: unsafe extern "system" fn(Raw) -> HRESULT,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Device {
    Mic = 1,
    Camera = 2,
}

impl Device {
    fn from_kind(kind: i32) -> Option<Self> {
        match kind {
            1 => Some(Self::Mic),
            2 => Some(Self::Camera),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Mic => "mic",
            Self::Camera => "camera",
        }
    }
}

struct Prompt {
    id: u32,
    device: Device,
    deadline: Instant,
}

impl Prompt {
    fn decision(&self, message: &str, now: Instant) -> Option<bool> {
        if now >= self.deadline || message == format!("access:cancel:{}", self.device.name()) {
            return Some(false);
        }
        match message.strip_prefix(&format!("access:reply:{}:", self.id))? {
            "allow" => Some(true),
            "deny" => Some(false),
            _ => None,
        }
    }

    fn remember(&self, approved: bool, completed: HRESULT) {
        // Complete may reenter the host. A navigation or replacement
        // request invalidates this decision even if the call succeeded.
        if approved && completed >= 0 && NEXT.get() == self.id {
            GRANTS.set(GRANTS.get() | self.device as u8);
        }
    }
}

// The UI apartment owns both COM references until Complete, including
// navigation, timeout, failure to display the dialog and window shutdown.
struct Pending {
    prompt: Prompt,
    args: Raw,
    deferral: Raw,
    approved: bool,
}

impl Drop for Pending {
    fn drop(&mut self) {
        unsafe {
            let args = &**self.args.cast::<*const Args>();
            let wait = &**self.deferral.cast::<*const Deferral>();
            let completed = (wait.complete)(self.deferral);
            self.prompt.remember(self.approved, completed);
            (wait.base.Release)(self.deferral);
            (args.base.Release)(self.args);
        }
    }
}

thread_local! {
    static NEXT: Cell<u32> = const { Cell::new(0) };
    static GRANTS: Cell<u8> = const { Cell::new(0) };
    static PENDING: RefCell<Option<Pending>> = const { RefCell::new(None) };
}

pub(super) fn microphone_granted() -> bool {
    GRANTS.get() & Device::Mic as u8 != 0
}

pub(super) unsafe fn attach(view: Raw, api: &View) -> Result<(), HRESULT> {
    let mut token = 0;
    check(unsafe { (api.on_permission)(view, REQUEST.raw(), &mut token) })
}

// A permission URI is an origin. Some runtimes omit the trailing slash.
// The referring page itself is still checked against the exact document URL.
fn app_origin(uri: &[u16]) -> bool {
    let page = unsafe { windows::core::PCWSTR(URL).as_wide() };
    uri == page || Some(uri) == page.strip_suffix(&[b'/' as u16])
}

unsafe fn trusted_origin(args: Raw, api: &Args) -> bool {
    let mut uri = null_mut();
    unsafe {
        if (api.uri)(args, &mut uri) < 0 || uri.is_null() {
            return false;
        }
        let valid = app_origin(windows::core::PCWSTR(uri).as_wide());
        CoTaskMemFree(uri.cast());
        valid
    }
}

unsafe fn disable_persistence(args: Raw, api: &Args) -> bool {
    let mut ptr = null_mut();
    unsafe {
        if (api.base.QueryInterface)(args, &ARGS3, &mut ptr) < 0 || ptr.is_null() {
            return false;
        }
        let extended = &**ptr.cast::<*const Args3>();
        let result = (extended.set_save)(ptr, 0);
        (extended.args.base.Release)(ptr);
        result >= 0
    }
}

unsafe extern "system" fn requested(_: Raw, view: Raw, args: Raw) -> HRESULT {
    if args.is_null() {
        return E_POINTER;
    }
    unsafe {
        let event = &**args.cast::<*const Args>();
        let private = disable_persistence(args, event);
        // Deny before any asynchronous work. No failure path falls back to
        // WebView2's own dialog or to a previously remembered grant.
        let hr = (event.set_state)(args, DENY);
        if hr < 0 || !private || view.is_null() || ACTIVE.get().is_null() {
            return hr;
        }
        let api = &**view.cast::<*const View>();
        let mut kind = 0;
        if !trusted_page(view, api.source)
            || !trusted_origin(args, event)
            || (event.kind)(args, &mut kind) < 0
        {
            return S_OK;
        }
        let Some(device) = Device::from_kind(kind) else {
            return S_OK;
        };
        if GRANTS.get() & device as u8 != 0 {
            return (event.set_state)(args, ALLOW);
        }
        let hwnd = window();
        if hwnd.is_null()
            || IsWindowVisible(hwnd) == 0
            || IsIconic(hwnd) != 0
            || PENDING.with_borrow(Option::is_some)
        {
            return S_OK;
        }
        let mut deferral = null_mut();
        if (event.defer)(args, &mut deferral) < 0 || deferral.is_null() {
            return S_OK;
        }
        (event.base.AddRef)(args);
        let id = NEXT.get().wrapping_add(1).max(1);
        NEXT.set(id);
        PENDING.replace(Some(Pending {
            prompt: Prompt {
                id,
                device,
                deadline: Instant::now() + LIMIT,
            },
            args,
            deferral,
            approved: false,
        }));
        let ask = wide(format!("access:ask:{id}:{}", device.name()).as_ref());
        if SetTimer(hwnd, ACCESS_TIMER, LIMIT.as_millis() as u32, None) == 0 || !post(ask.as_ptr())
        {
            finish(false);
        }
    }
    S_OK
}

fn finish(allow: bool) {
    // Drop the RefCell borrow before calling WebView2 (Complete can reenter).
    let Some(mut pending) = PENDING.take() else {
        return;
    };
    unsafe {
        let hwnd = window();
        if !hwnd.is_null() {
            KillTimer(hwnd, ACCESS_TIMER);
        }
        let event = &**pending.args.cast::<*const Args>();
        pending.approved = allow
            && !hwnd.is_null()
            && IsWindowVisible(hwnd) != 0
            && IsIconic(hwnd) == 0
            && (event.set_state)(pending.args, ALLOW) >= 0;
        if !pending.approved {
            let close = wide(format!("access:close:{}", pending.prompt.id).as_ref());
            post(close.as_ptr());
        }
    }
}

// The caller verified both the sender and the current page before dispatch.
pub(super) fn command(value: &str) {
    let decision =
        PENDING.with_borrow(|slot| slot.as_ref()?.prompt.decision(value, Instant::now()));
    if let Some(allow) = decision {
        finish(allow);
    }
}

pub(super) fn timeout() {
    // A queued WM_TIMER may belong to a prompt that has already closed.
    let Some(deadline) = PENDING.with_borrow(|slot| slot.as_ref().map(|p| p.prompt.deadline))
    else {
        return;
    };
    let remaining = deadline.saturating_duration_since(Instant::now());
    let hwnd = window();
    if remaining.is_zero()
        || hwnd.is_null()
        || unsafe { SetTimer(hwnd, ACCESS_TIMER, remaining.as_millis() as u32 + 1, None) } == 0
    {
        finish(false);
    }
}

// Hiding the window cancels an unanswered prompt without revoking the
// current call's previously approved devices.
pub(super) fn cancel_prompt() {
    finish(false);
}

pub(super) fn clear() {
    NEXT.set(NEXT.get().wrapping_add(1));
    GRANTS.set(0);
    finish(false);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::{offset_of, size_of};

    #[test]
    fn permission_vtables_match_webview2() {
        let slot = size_of::<usize>();
        assert_eq!(offset_of!(View, on_permission), 23 * slot);
        assert_eq!(offset_of!(Args, uri), 3 * slot);
        assert_eq!(offset_of!(Args, kind), 4 * slot);
        assert_eq!(offset_of!(Args, set_state), 7 * slot);
        assert_eq!(offset_of!(Args, defer), 8 * slot);
        assert_eq!(offset_of!(Args3, set_save), 12 * slot);
        assert_eq!(offset_of!(Deferral, complete), 3 * slot);
    }

    #[test]
    fn only_app_devices_and_exact_origin() {
        assert_eq!(Device::from_kind(1).unwrap().name(), "mic");
        assert_eq!(Device::from_kind(2).unwrap().name(), "camera");
        for other in [-1, 0, 3, 6, 9, 257] {
            assert!(Device::from_kind(other).is_none());
        }
        let check = |url: &str| app_origin(&url.encode_utf16().collect::<Vec<_>>());
        assert!(check("http://127.0.0.1:4141"));
        assert!(check("http://127.0.0.1:4141/"));
        for other in [
            "http://localhost:4141/",
            "http://127.0.0.1:4142/",
            "http://127.0.0.1:41410/",
            "http://127.0.0.1:4141/?p=1",
            "http://127.0.0.1:4141//",
            "http://127.0.0.1:4141/a",
        ] {
            assert!(!check(other));
        }
    }

    #[test]
    fn only_matching_live_prompt_can_grant() {
        let now = Instant::now();
        let p = Prompt {
            id: 6,
            device: Device::Mic,
            deadline: now + LIMIT,
        };
        for wrong in [
            "access:reply:7:allow",
            "access:reply:06:allow",
            "access:reply:6:allow:",
            "access:cancel:camera",
            "access:reply:6:allow\0",
        ] {
            assert_eq!(p.decision(wrong, now), None);
        }
        assert_eq!(p.decision("access:reply:6:allow", now), Some(true));
        assert_eq!(p.decision("access:reply:6:deny", now), Some(false));
        assert_eq!(p.decision("access:cancel:mic", now), Some(false));
        assert_eq!(p.decision("", now), None);
        assert_eq!(p.decision("", p.deadline), Some(false));
        assert_eq!(p.decision("access:reply:6:allow", p.deadline), Some(false));
    }

    #[test]
    fn approval_only_survives_for_the_same_device_and_page() {
        clear();
        let p = Prompt {
            id: NEXT.get(),
            device: Device::Camera,
            deadline: Instant::now() + LIMIT,
        };
        p.remember(false, S_OK);
        p.remember(true, E_FAIL);
        assert_eq!(GRANTS.get(), 0);
        p.remember(true, S_OK);
        assert_eq!(GRANTS.get(), Device::Camera as u8);
        assert!(!microphone_granted());
        GRANTS.set(Device::Mic as u8);
        assert!(microphone_granted());
        clear();
        assert!(!microphone_granted());
        p.remember(true, S_OK);
        assert_eq!(GRANTS.get(), 0);
    }
}
