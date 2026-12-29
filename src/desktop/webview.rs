//! Minimal Win32 WebView2 ABI. Extensions use QueryInterface before use.
//! Each repr(C) table follows WebView2.h; skipped entries retain their pointer slots.
use super::{WEBVIEW_ERROR, install, options, wide, window};
use std::cell::Cell;
use std::ffi::c_void;
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use windows_sys::{
    Win32::{
        Foundation::*,
        System::{Com::CoTaskMemFree, LibraryLoader::*},
        UI::WindowsAndMessaging::{GetClientRect, PostMessageW},
    },
    core::{GUID, HRESULT, IID_IUnknown, IUnknown_Vtbl, PCWSTR, PWSTR, s, w},
};

const URL: PCWSTR = w!("http://127.0.0.1:4141/");
type Raw = *mut c_void;
type Completion = unsafe extern "system" fn(Raw, HRESULT, Raw) -> HRESULT;
type Event = unsafe extern "system" fn(Raw, Raw, Raw) -> HRESULT;
type Attach = unsafe extern "system" fn(Raw, Raw, *mut i64) -> HRESULT;
type Put = unsafe extern "system" fn(Raw, i32) -> HRESULT;
type Get = unsafe extern "system" fn(Raw, *mut Raw) -> HRESULT;
type Create = unsafe extern "system" fn(PCWSTR, PCWSTR, Raw, Raw) -> HRESULT;

#[repr(C)]
struct Environment {
    base: IUnknown_Vtbl,
    create: unsafe extern "system" fn(Raw, HWND, Raw) -> HRESULT,
}
#[repr(C)]
struct Controller {
    base: IUnknown_Vtbl,
    _get_visible: usize,
    visible: Put,
    _get_bounds: usize,
    bounds: unsafe extern "system" fn(Raw, RECT) -> HRESULT,
    _zoom: [usize; 5],
    move_focus: Put,
    _events_and_parent: [usize; 10],
    moved: unsafe extern "system" fn(Raw) -> HRESULT,
    close: unsafe extern "system" fn(Raw) -> HRESULT,
    view: Get,
}
#[repr(C)]
struct View {
    base: IUnknown_Vtbl,
    settings: Get,
    source: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
    navigate: unsafe extern "system" fn(Raw, PCWSTR) -> HRESULT,
    _navigate_string: usize,
    on_navigation: Attach,
    _events: [usize; 15],
    on_permission: Attach,
    _events_and_script: [usize; 9],
    post_string: unsafe extern "system" fn(Raw, PCWSTR) -> HRESULT,
    on_message: Attach,
    _remove_message_and_devtools: [usize; 2],
    browser_pid: unsafe extern "system" fn(Raw, *mut u32) -> HRESULT,
    _other_events: [usize; 6],
    on_new_window: Attach,
}
#[repr(C)]
struct Settings {
    base: IUnknown_Vtbl,
    _scripting: [usize; 6],
    _get_status: usize,
    status: Put,
    _get_tools: usize,
    tools: Put,
    _get_context_menu: usize,
    context_menu: Put,
    _get_host: usize,
    host_objects: Put,
}
#[repr(C)]
struct Navigation {
    _base: IUnknown_Vtbl,
    uri: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
    _flags: [usize; 4],
    cancel: Put,
}
#[repr(C)]
struct Popup {
    _base: IUnknown_Vtbl,
    uri: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
    _window: [usize; 2],
    handled: Put,
}
#[repr(C)]
struct WebMessage {
    _base: IUnknown_Vtbl,
    uri: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
    json: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
    as_string: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
}

// A callback is immutable and lives for the lifetime of the program. WebView2 calls
// Invoke on the apartment thread; neither windows nor COM references cross threads.
#[repr(C)]
struct Method<F> {
    base: IUnknown_Vtbl,
    invoke: F,
}
#[repr(C)]
struct Handler<F: 'static> {
    methods: &'static Method<F>,
    iid: GUID,
}
impl<F> Handler<F> {
    fn raw(&'static self) -> Raw {
        (self as *const Self).cast_mut().cast()
    }
}
extern "system" fn add_ref(_: Raw) -> u32 {
    2
}
extern "system" fn release(_: Raw) -> u32 {
    1
}
unsafe extern "system" fn query<F: 'static>(this: Raw, id: *const GUID, out: *mut Raw) -> HRESULT {
    if id.is_null() || out.is_null() {
        return E_POINTER;
    }
    unsafe {
        let own = (*this.cast::<Handler<F>>()).iid;
        let equal = |g: GUID| {
            g.data1 == (*id).data1
                && g.data2 == (*id).data2
                && g.data3 == (*id).data3
                && g.data4 == (*id).data4
        };
        if equal(IID_IUnknown) || equal(own) {
            *out = this;
            add_ref(this);
            S_OK
        } else {
            *out = null_mut();
            E_NOINTERFACE
        }
    }
}
macro_rules! handler {
    ($signature:ty, $guid:literal, $callback:expr) => {
        Handler {
            methods: &Method {
                base: IUnknown_Vtbl {
                    QueryInterface: query::<$signature>,
                    AddRef: add_ref,
                    Release: release,
                },
                invoke: $callback,
            },
            iid: GUID::from_u128($guid),
        }
    };
}
mod buffer;
mod permissions;
#[cfg(test)]
mod smoke;
pub(super) use buffer::Shared;

pub(super) fn permission_timeout() {
    permissions::timeout();
}

static READY: Handler<Completion> = handler!(
    Completion,
    0x4e8a3389_c9d8_4bd2_b6b5_124fee6cc14d,
    environment_ready
);
static CONTROLLER: Handler<Completion> = handler!(
    Completion,
    0x6c4819f3_c9b7_4260_8127_c9f5bde7f68c,
    controller_ready
);
static NAVIGATING: Handler<Event> =
    handler!(Event, 0x9adbe429_f36d_432b_9ddc_f8881fbd76e3, navigating);
static NEW_WINDOW: Handler<Event> =
    handler!(Event, 0xd4c185fe_c81c_4989_97af_2d3fa7ab5651, new_window);
static PROFILE: Handler<Event> = handler!(
    Event,
    0x57213f19_00e6_49fa_8e07_898ea01ecbd2,
    profile_message
);

thread_local! {
    static ENV:Cell<Raw>=const {Cell::new(null_mut())};
    static ACTIVE: Cell<Raw> = const { Cell::new(null_mut()) };
    static BACKGROUND_CALL: Cell<bool> = const { Cell::new(false) };
}

fn check(hr: HRESULT) -> Result<(), HRESULT> {
    if hr < 0 { Err(hr) } else { Ok(()) }
}

fn error(hr: HRESULT) {
    let hwnd = window();
    if !hwnd.is_null() {
        unsafe {
            PostMessageW(hwnd, WEBVIEW_ERROR, hr as usize, 0);
        }
    }
}

fn loader_path() -> io::Result<(PathBuf, File)> {
    const LOADER_LEN: usize = 159_816;
    let bundled = std::env::current_exe()?.with_file_name("WebView2Loader.dll");
    if bundled.try_exists()? {
        let file = install::open_locked(&bundled)?;
        let mut bytes = Vec::new();
        (&file)
            .take(LOADER_LEN as u64 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() != LOADER_LEN
            || crate::privacy::sha256(&bytes)?
                != "4cd3ffd5f52122432b6537b360c2317f96650928c927bb3caa59d5807da573a9"
        {
            return Err(io::Error::other(
                "Загрузчик WebView2 не совпадает с версией Mortcord. Распакуйте официальный ZIP повторно.",
            ));
        }
        return Ok((bundled, file));
    }
    // Use the installed Microsoft SDK component, never search the current directory or PATH.
    let root = PathBuf::from(r"C:\Program Files\Microsoft Visual Studio");
    for version in ["18", "2022"] {
        for edition in ["Community", "Professional", "Enterprise", "BuildTools"] {
            let path = root
                .join(version)
                .join(edition)
                .join("Common7/IDE/PrivateAssemblies/WebView2Loader.dll");
            if path.is_file() {
                let file = install::open_locked(&path)?;
                return Ok((path, file));
            }
        }
    }
    Err(io::Error::other(
        "Не найден WebView2Loader.dll x64. Распакуйте все файлы Mortcord из ZIP.",
    ))
}

pub(super) fn init(data: &Path) -> io::Result<()> {
    // Keep write and delete sharing disabled through LoadLibraryExW.
    let (path, _lock) = loader_path()?;
    let path = wide(path.as_os_str());
    let data = wide(data.as_os_str());
    unsafe {
        // Only the loader has an explicit local path. Resolve its imports from System32.
        // Keep the loader mapped until process exit, including asynchronous teardown.
        let module = LoadLibraryExW(path.as_ptr(), null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32);
        if module.is_null() {
            return Err(io::Error::last_os_error());
        }
        let create = GetProcAddress(module, s!("CreateCoreWebView2EnvironmentWithOptions"))
            .ok_or_else(io::Error::last_os_error)?;
        let create: Create = std::mem::transmute(create);
        check(create(
            null(),
            data.as_ptr(),
            options::environment_options(),
            READY.raw(),
        ))
        .map_err(|hr| io::Error::other(format!("Не запустился WebView2 Runtime (0x{hr:08X})")))
    }
}

unsafe extern "system" fn environment_ready(_: Raw, hr: HRESULT, env: Raw) -> HRESULT {
    if hr < 0 || env.is_null() {
        error(hr);
    } else {
        unsafe {
            ((**env.cast::<*const Environment>()).base.AddRef)(env);
        }
        ENV.set(env);
        attach();
    }
    S_OK
}

pub(super) fn attach() {
    let env = ENV.get();
    let hwnd = window();
    if env.is_null() || hwnd.is_null() {
        return;
    }
    let hr = unsafe { ((**env.cast::<*const Environment>()).create)(env, hwnd, CONTROLLER.raw()) };
    if hr < 0 {
        error(hr);
    }
}

unsafe extern "system" fn controller_ready(_: Raw, hr: HRESULT, controller: Raw) -> HRESULT {
    if hr < 0 || controller.is_null() {
        error(hr);
    } else if !window().is_null() {
        let result = unsafe {
            let methods = &**controller.cast::<*const Controller>();
            (methods.base.AddRef)(controller);
            ACTIVE.set(controller);
            resize(true);
            let mut view = null_mut();
            check((methods.view)(controller, &mut view)).and_then(|_| {
                if view.is_null() {
                    return Err(E_POINTER);
                }
                let api = &**view.cast::<*const View>();
                let result = configure(view, api);
                (api.base.Release)(view);
                result
            })
        };
        if let Err(hr) = result {
            error(hr);
        }
    }
    S_OK
}

unsafe fn configure(view: Raw, api: &View) -> Result<(), HRESULT> {
    unsafe {
        let mut settings = null_mut();
        check((api.settings)(view, &mut settings))?;
        if settings.is_null() {
            return Err(E_POINTER);
        }
        let config = &**settings.cast::<*const Settings>();
        let configured = [
            config.status,
            config.tools,
            config.context_menu,
            config.host_objects,
        ]
        .into_iter()
        .try_for_each(|set| check(set(settings, 0)));
        (config.base.Release)(settings);
        configured?;
        let mut token = 0;
        check((api.on_navigation)(view, NAVIGATING.raw(), &mut token))?;
        check((api.on_new_window)(view, NEW_WINDOW.raw(), &mut token))?;
        check((api.on_message)(view, PROFILE.raw(), &mut token))?;
        permissions::attach(view, api)?;
        check((api.navigate)(view, URL))
    }
}

// WebView2 allocates this NUL-terminated URI. Accept only the built-in page.
unsafe fn trusted_page(
    args: Raw,
    get: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
) -> bool {
    let mut uri = null_mut();
    unsafe {
        if get(args, &mut uri) < 0 || uri.is_null() {
            return false;
        }
        let trusted = matches_app_url(uri);
        CoTaskMemFree(uri.cast());
        trusted
    }
}
unsafe fn matches_app_url(uri: PCWSTR) -> bool {
    let mut i = 0;
    unsafe {
        while *URL.add(i) != 0 && *uri.add(i) == *URL.add(i) {
            i += 1;
        }
        *uri.add(i) == 0 && *URL.add(i) == 0
    }
}

#[test]
fn bridge_is_available_only_on_the_main_page() {
    unsafe extern "system" fn missing(_: Raw, _: *mut PWSTR) -> HRESULT {
        S_OK
    }
    unsafe {
        assert!(!trusted_page(null_mut(), missing));
        assert!(matches_app_url(w!("http://127.0.0.1:4141/")));
        assert!(!matches_app_url(w!("http://127.0.0.1:4141/?profile=2")));
        assert!(!matches_app_url(w!("http://127.0.0.1:4141/#section")));
        assert!(!matches_app_url(w!("http://127.0.0.1:4141/index.html")));
        assert!(!matches_app_url(w!("http://127.0.0.1:4142/")));
        assert!(!matches_app_url(w!("http://127.0.0.1:4141")));
    }
}

fn external_url(action: &str) -> Option<&'static str> {
    match action {
        "open:telegram" => Some("https://t.me/VKUP_AUTO"),
        "open:github" => Some("https://github.com/nookie14883/mortcord"),
        _ => None,
    }
}

#[test]
fn opens_only_the_two_explicit_destinations() {
    assert_eq!(
        external_url("open:telegram"),
        Some("https://t.me/VKUP_AUTO")
    );
    assert_eq!(
        external_url("open:github"),
        Some("https://github.com/nookie14883/mortcord")
    );
    for action in [
        "open:github/other",
        "open:https://github.com",
        "open:telegram ",
        "open:",
    ] {
        assert!(external_url(action).is_none());
    }
}

// TryGetWebMessageAsString возвращает NUL-терминированную строку. Не даём
// встроенному NUL превратить префикс в команду или обрезать черновик.
unsafe fn intact_message(args: Raw, event: &WebMessage, limit: usize) -> bool {
    let mut json = null_mut();
    unsafe {
        if (event.json)(args, &mut json) < 0 || json.is_null() {
            return false;
        }
        let limit = limit * 6 + 2;
        let mut len = 0;
        while len <= limit && *json.add(len) != 0 {
            len += 1;
        }
        let valid = len <= limit && !encoded_nul(std::slice::from_raw_parts(json, len));
        CoTaskMemFree(json.cast());
        valid
    }
}

fn encoded_nul(text: &[u16]) -> bool {
    let mut chars = text.iter();
    while chars.any(|&c| c == b'\\' as u16) {
        // Учитываем экранированные обратные косые черты в самом тексте.
        if chars.next().copied() == Some(b'u' as u16)
            && chars.as_slice().starts_with(&[b'0' as u16; 4])
        {
            return true;
        }
    }
    false
}

#[test]
fn drafts_detect_truncation_but_allow_literal_json_escapes() {
    let has_nul = |s: &str| encoded_nul(&s.encode_utf16().collect::<Vec<_>>());
    assert!(has_nul(r#""drafts:save:{}\u0000more""#));
    assert!(has_nul(r#""drafts:load\\\u0000""#));
    assert!(has_nul(r#""tray:0123456789abcdef:off:on\u0000suffix""#));
    assert!(!has_nul(r#""drafts:save:{\"k\":\"\\u0000\"}""#));
}

// A native-only bridge lets the current Windows user reopen a profile without
// persisting the key in localStorage. The HTTP server has no identity endpoint.
unsafe extern "system" fn profile_message(_: Raw, view: Raw, args: Raw) -> HRESULT {
    if view.is_null() || args.is_null() || ACTIVE.get().is_null() {
        return S_OK;
    }
    unsafe {
        let event = &**args.cast::<*const WebMessage>();
        let api = &**view.cast::<*const View>();
        if !trusted_page(args, event.uri) || !trusted_page(view, api.source) {
            return S_OK;
        }
        let mut message = null_mut();
        if (event.as_string)(args, &mut message) < 0 || message.is_null() {
            return S_OK;
        }
        let draft = "drafts:"
            .encode_utf16()
            .enumerate()
            .all(|(i, unit)| *message.add(i) == unit);
        let limit = if draft {
            super::drafts::MAX_COMMAND
        } else {
            128
        };
        let mut len = 0;
        while len <= limit && *message.add(len) != 0 {
            len += 1;
        }
        let value = String::from_utf16(std::slice::from_raw_parts(message, len));
        CoTaskMemFree(message.cast());
        if draft {
            let result = value.ok().and_then(|command| {
                let origin = crate::endpoint()?;
                if command.len() > limit || !intact_message(args, event, limit) {
                    return None;
                }
                let exe = std::env::current_exe().ok()?;
                crate::privacy::desktop_reply(&super::data_dir(&exe), Some(origin), &command).ok()
            });
            let text = wide(result.as_deref().unwrap_or("drafts:error").as_ref());
            return (api.post_string)(view, text.as_ptr());
        }
        let Ok(value) = value else { return S_OK };
        if len > 128 || !value.is_ascii() {
            return S_OK;
        }
        if let Some(volume) = super::mention::level(&value) {
            if !super::call_active() && intact_message(args, event, limit) {
                super::mention::notify(volume);
            }
            return S_OK;
        }
        if value.starts_with("access:") || value.starts_with("screen:") {
            if intact_message(args, event, limit) {
                if value.starts_with("access:") {
                    permissions::command(&value);
                } else {
                    super::screen::command(&value);
                }
            }
            return S_OK;
        }
        if let Some(command) = value.strip_prefix("mouse:") {
            if intact_message(args, event, limit) {
                super::clicks::command(command, permissions::microphone_granted());
            }
            return S_OK;
        }
        if let Some(key) = value.strip_prefix("ptt:") {
            super::ptt::configure(key);
            return S_OK;
        }
        if value.starts_with("tray:") || matches!(value.as_str(), "call:active" | "call:idle") {
            if intact_message(args, event, limit) {
                match value.as_str() {
                    "call:active" => super::set_call(true),
                    "call:idle" => {
                        super::tray::update("tray:idle");
                        super::set_call(false);
                    }
                    _ => super::tray::update(&value),
                }
            }
            return S_OK;
        }
        if value.starts_with("viewer:") && intact_message(args, event, limit) {
            use super::mini::Mode;
            super::mini::request(match value.as_str() {
                "viewer:mini" => Mode::Mini,
                "viewer:full" => Mode::Full,
                "viewer:normal" => Mode::Normal,
                _ => return S_OK,
            });
            return S_OK;
        }
        if value == "presence:check" {
            use windows_sys::Win32::System::SystemInformation::GetTickCount;
            use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
                GetLastInputInfo, LASTINPUTINFO,
            };
            let mut last = LASTINPUTINFO {
                cbSize: size_of::<LASTINPUTINFO>() as u32,
                dwTime: 0,
            };
            if GetLastInputInfo(&mut last) == 0 {
                return S_OK;
            }
            // Only a boolean leaves the host, never input events or timestamps.
            let elapsed = GetTickCount().wrapping_sub(last.dwTime);
            let status = if (300_000..=i32::MAX as u32).contains(&elapsed) {
                w!("presence:idle")
            } else {
                w!("presence:active")
            };
            return (api.post_string)(view, status);
        }
        if let Some(address) = external_url(&value) {
            let url = wide(address.as_ref());
            let result = windows_sys::Win32::UI::Shell::ShellExecuteW(
                super::window(),
                w!("open"),
                url.as_ptr(),
                null(),
                null(),
                1,
            );
            if result as isize <= 32 {
                return (api.post_string)(view, w!("open:error"));
            }
            return S_OK;
        }
        if let Some(command) = value.strip_prefix("invites:") {
            if let Some(reply) = super::invites::handle(command) {
                let text = wide(reply.as_ref());
                return (api.post_string)(view, text.as_ptr());
            }
            return S_OK;
        }
        if let Some(command) = value.strip_prefix("update:") {
            let reply = super::update::handle(command);
            let text = wide(std::ffi::OsStr::new(&reply));
            return (api.post_string)(view, text.as_ptr());
        }
        if matches!(value.as_str(), "theme:white" | "theme:polaris") {
            super::caption_theme(value == "theme:white");
            return S_OK;
        }
        if !value.starts_with("identity:") && !value.starts_with("keys:") {
            return S_OK;
        }
        let result = std::env::current_exe().and_then(|exe| {
            crate::privacy::desktop_reply(&super::data_dir(&exe), crate::endpoint(), &value)
        });
        let reply = result.unwrap_or_else(|e| {
            let topic = if value.starts_with("keys:") {
                "keys"
            } else {
                "identity"
            };
            let reason = if e.kind() == io::ErrorKind::AlreadyExists {
                "conflict"
            } else {
                "error"
            };
            format!("{topic}:{reason}")
        });
        let text = wide(std::ffi::OsStr::new(&reply));
        (api.post_string)(view, text.as_ptr())
    }
}
unsafe extern "system" fn navigating(_: Raw, _: Raw, args: Raw) -> HRESULT {
    unsafe {
        let methods = &**args.cast::<*const Navigation>();
        if !trusted_page(args, methods.uri) {
            return (methods.cancel)(args, 1);
        }
        super::tray::update("tray:idle");
        permissions::clear();
        super::set_call(false);
        super::invites::navigating();
    }
    S_OK
}
unsafe extern "system" fn new_window(_: Raw, _: Raw, args: Raw) -> HRESULT {
    unsafe {
        let methods = &**args.cast::<*const Popup>();
        (methods.handled)(args, 1)
    }
}

pub(super) fn browser_pid() -> Option<u32> {
    let mut result = None;
    with_controller(|ptr, api| unsafe {
        let mut view = null_mut();
        if (api.view)(ptr, &mut view) >= 0 && !view.is_null() {
            let methods = &**view.cast::<*const View>();
            let mut pid = 0;
            if (methods.browser_pid)(view, &mut pid) >= 0 && pid != 0 {
                result = Some(pid);
            }
            (methods.base.Release)(view);
        }
    });
    result
}

fn with_controller(f: impl FnOnce(Raw, &Controller)) {
    let ptr = ACTIVE.get();
    if !ptr.is_null() {
        unsafe {
            let api = &**ptr.cast::<*const Controller>();
            (api.base.AddRef)(ptr);
            f(ptr, api);
            (api.base.Release)(ptr);
        }
    }
}
// Keep the media clock alive during a call. WebView2's document.hidden
// no longer reflects the actual window in that case, so tell the meters.
fn visibility(shown: bool, in_call: bool) -> (bool, bool) {
    (shown || in_call, !shown && in_call)
}

pub(super) fn resize(shown: bool) {
    let (visible, background) = visibility(shown, super::call_active());
    if !shown {
        permissions::cancel_prompt();
    }
    with_controller(|ptr, api| unsafe {
        let mut rect = RECT::default();
        if visible && GetClientRect(window(), &mut rect) != 0 && rect.right > 0 && rect.bottom > 0 {
            (api.bounds)(ptr, rect);
        }
        (api.visible)(ptr, visible.into());
    });
    if BACKGROUND_CALL.get() != background
        && post(if background {
            w!("window:background")
        } else {
            w!("window:foreground")
        })
    {
        BACKGROUND_CALL.set(background);
    }
}
pub(super) fn moved() {
    with_controller(|ptr, api| unsafe {
        (api.moved)(ptr);
    });
}
pub(super) fn focus() {
    with_controller(|ptr, api| unsafe {
        (api.move_focus)(ptr, 0);
    });
}
pub(super) fn ptt(down: bool) {
    post(if down { w!("ptt:down") } else { w!("ptt:up") });
}
pub(super) fn mouse_pulse(session: u32, millis: u128) {
    let message = wide(format!("mouse:pulse:{session}:{millis}").as_ref());
    post(message.as_ptr());
}
pub(super) fn viewer_mode(mode: super::mini::Mode) {
    use super::mini::Mode;
    post(match mode {
        Mode::Mini => w!("viewer:mini"),
        Mode::Full => w!("viewer:full"),
        Mode::Normal => w!("viewer:normal"),
    });
}
pub(super) fn post_invite(link: &str) -> bool {
    let message = wide(std::ffi::OsStr::new(&format!("invite:{link}")));
    post(message.as_ptr())
}
pub(super) fn post_tray(command: &str) {
    let message = wide(command.as_ref());
    post(message.as_ptr());
}
fn post(text: PCWSTR) -> bool {
    let mut sent = false;
    with_controller(|ptr, api| unsafe {
        let mut view = null_mut();
        if (api.view)(ptr, &mut view) >= 0 && !view.is_null() {
            let methods = &**view.cast::<*const View>();
            if trusted_page(view, methods.source) {
                sent = (methods.post_string)(view, text) >= 0;
            }
            (methods.base.Release)(view);
        }
    });
    sent
}
pub(super) fn post_screen(command: &str) -> bool {
    let message = wide(command.as_ref());
    post(message.as_ptr())
}

// One reusable, NUL-terminated message per sound session. The host sends the
// next packet only after WebView acknowledges the preceding one.
pub(super) struct AudioMessage {
    text: Vec<u16>,
    start: usize,
}

impl AudioMessage {
    pub(super) fn new(id: u32, epoch: u32) -> Self {
        let mut text: Vec<_> = format!("screen:pcm:{id}:{epoch}:").encode_utf16().collect();
        let start = text.len();
        text.resize(
            start + (8 * size_of::<super::loopback::Packet>()).div_ceil(6) + 1,
            0,
        );
        Self { text, start }
    }

    fn fill(&mut self, packet: &super::loopback::Packet) {
        let end = self.text.len() - 1;
        crate::files::encode_into(packet, &mut self.text[self.start..end]);
    }

    pub(super) fn send(&mut self, packet: &super::loopback::Packet) -> bool {
        self.fill(packet);
        post(self.text.as_ptr())
    }
}

#[test]
fn pcm_message_reuses_storage_and_overwrites_every_sample() {
    let mut message = AudioMessage::new(42, u32::MAX);
    let address = message.text.as_ptr();
    for value in [255, 83, 0] {
        let packet = [value; 3840];
        message.fill(&packet);
        assert_eq!(message.text.as_ptr(), address);
        let encoded = crate::files::encode_base64url(&packet);
        assert_eq!(encoded.len(), 5120);
        assert_eq!(
            String::from_utf16(&message.text).unwrap(),
            format!("screen:pcm:42:4294967295:{encoded}\0")
        );
    }
}

pub(super) fn close() {
    super::screen::clear();
    permissions::clear();
    let ptr = ACTIVE.replace(null_mut());
    if !ptr.is_null() {
        unsafe {
            let api = &**ptr.cast::<*const Controller>();
            (api.close)(ptr);
            (api.base.Release)(ptr);
        }
    }
}
pub(super) fn shutdown() {
    let env = ENV.replace(null_mut());
    if !env.is_null() {
        unsafe {
            ((**env.cast::<*const Environment>()).base.Release)(env);
        }
    }
}

#[test]
fn background_call_keeps_media_only() {
    assert_eq!(visibility(false, false), (false, false));
    assert_eq!(visibility(false, true), (true, true));
    assert_eq!(visibility(true, true), (true, false));
    assert_eq!(visibility(true, false), (true, false));
}

#[test]
fn webview2_vtable_offsets_match_sdk() {
    use std::mem::{offset_of, size_of};
    let slot = size_of::<usize>();
    assert_eq!(offset_of!(Controller, bounds), 6 * slot);
    assert_eq!(offset_of!(Controller, view), 25 * slot);
    assert_eq!(offset_of!(View, source), 4 * slot);
    assert_eq!(offset_of!(View, on_navigation), 7 * slot);
    assert_eq!(offset_of!(View, on_permission), 23 * slot);
    assert_eq!(offset_of!(View, on_new_window), 44 * slot);
    assert_eq!(offset_of!(View, on_message), 34 * slot);
    assert_eq!(offset_of!(View, browser_pid), 37 * slot);
    assert_eq!(offset_of!(View, post_string), 33 * slot);
    assert_eq!(offset_of!(Navigation, cancel), 8 * slot);
    assert_eq!(offset_of!(Popup, handled), 6 * slot);
    assert_eq!(offset_of!(Settings, host_objects), 16 * slot);
}
