//! Minimal Win32 WebView2 ABI. Only the original (non-versioned) interfaces are used.
//! Each repr(C) table follows WebView2.h; skipped entries retain their pointer slots.
use super::{OPEN_PROFILE, WEBVIEW_ERROR, options, wide, window};
use std::cell::Cell;
use std::ffi::c_void;
use std::io;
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

const URLS: [PCWSTR; 2] = [
    w!("http://127.0.0.1:4141/"),
    w!("http://127.0.0.1:4141/?profile=2"),
];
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
    _source: usize,
    navigate: unsafe extern "system" fn(Raw, PCWSTR) -> HRESULT,
    _navigate_string: usize,
    on_navigation: Attach,
    _events_and_script: [usize; 25],
    post_string: unsafe extern "system" fn(Raw, PCWSTR) -> HRESULT,
    on_message: Attach,
    _other_events: [usize; 9],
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
    _json: usize,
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
static READY: Handler<Completion> = handler!(
    Completion,
    0x4e8a3389_c9d8_4bd2_b6b5_124fee6cc14d,
    environment_ready
);
static CONTROLLERS: [Handler<Completion>; 2] = [
    handler!(
        Completion,
        0x6c4819f3_c9b7_4260_8127_c9f5bde7f68c,
        controller_ready::<0>
    ),
    handler!(
        Completion,
        0x6c4819f3_c9b7_4260_8127_c9f5bde7f68c,
        controller_ready::<1>
    ),
];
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
    static ACTIVE:[Cell<Raw>;2]=const {[const {Cell::new(null_mut())};2]};
}

fn check(hr: HRESULT) -> Result<(), HRESULT> {
    if hr < 0 { Err(hr) } else { Ok(()) }
}

fn error(index: usize, hr: HRESULT) {
    let hwnd = window(index);
    if !hwnd.is_null() {
        unsafe {
            PostMessageW(hwnd, WEBVIEW_ERROR, hr as usize, 0);
        }
    }
}

fn loader_path() -> io::Result<PathBuf> {
    let bundled = std::env::current_exe()?.with_file_name("WebView2Loader.dll");
    if bundled.try_exists()? {
        let file = std::fs::File::open(&bundled)?;
        if file.metadata()?.len() != 159816
            || crate::privacy::sha256(&std::fs::read(&bundled)?)?
                != "4cd3ffd5f52122432b6537b360c2317f96650928c927bb3caa59d5807da573a9"
        {
            return Err(io::Error::other(
                "Загрузчик WebView2 не совпадает с версией Mortcord. Распакуйте официальный ZIP повторно.",
            ));
        }
        return Ok(bundled);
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
                return Ok(path);
            }
        }
    }
    Err(io::Error::other(
        "Не найден WebView2Loader.dll x64. Распакуйте все файлы Mortcord из ZIP.",
    ))
}

pub(super) fn init(data: &Path) -> io::Result<()> {
    let path = wide(loader_path()?.as_os_str());
    let data = wide(data.as_os_str());
    unsafe {
        // Keep the loader mapped until process exit, including asynchronous teardown.
        let module = LoadLibraryExW(
            path.as_ptr(),
            null_mut(),
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
        );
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
        error(0, hr);
    } else {
        unsafe {
            ((**env.cast::<*const Environment>()).base.AddRef)(env);
        }
        ENV.set(env);
        attach(0);
    }
    S_OK
}

pub(super) fn attach(index: usize) {
    let env = ENV.get();
    let hwnd = window(index);
    if env.is_null() || hwnd.is_null() {
        return;
    }
    let hr = unsafe {
        ((**env.cast::<*const Environment>()).create)(env, hwnd, CONTROLLERS[index].raw())
    };
    if hr < 0 {
        error(index, hr);
    }
}

unsafe extern "system" fn controller_ready<const INDEX: usize>(
    _: Raw,
    hr: HRESULT,
    controller: Raw,
) -> HRESULT {
    if hr < 0 || controller.is_null() {
        error(INDEX, hr);
    } else if !window(INDEX).is_null() {
        let result = unsafe {
            let methods = &**controller.cast::<*const Controller>();
            (methods.base.AddRef)(controller);
            ACTIVE.with(|items| items[INDEX].set(controller));
            resize(INDEX, true);
            let mut view = null_mut();
            check((methods.view)(controller, &mut view)).and_then(|_| {
                if view.is_null() {
                    return Err(E_POINTER);
                }
                let api = &**view.cast::<*const View>();
                let result = configure(view, api, INDEX);
                (api.base.Release)(view);
                result
            })
        };
        if let Err(hr) = result {
            error(INDEX, hr);
        }
    }
    S_OK
}

unsafe fn configure(view: Raw, api: &View, index: usize) -> Result<(), HRESULT> {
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
        check((api.navigate)(view, URLS[index]))
    }
}

// Callbacks receive a newly allocated, NUL-terminated URI. Only the two
// built-in profile pages may ever be loaded in a Mortcord window.
unsafe fn profile(
    args: Raw,
    get: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
) -> Option<usize> {
    let mut uri = null_mut();
    unsafe {
        if get(args, &mut uri) < 0 || uri.is_null() {
            return None;
        }
        let result = URLS.iter().position(|&expected| {
            let mut i = 0;
            while *uri.add(i) == *expected.add(i) {
                if *uri.add(i) == 0 {
                    return true;
                }
                i += 1;
            }
            false
        });
        CoTaskMemFree(uri.cast());
        result
    }
}
fn release_url(command: &str) -> Option<String> {
    const BASE: &str = "https://github.com/nookie14883/mortcord/releases";
    if command == "releases" {
        return Some(format!("{BASE}/latest"));
    }
    let version = command.strip_prefix("download:")?;
    let parts = version
        .split('.')
        .map(|s| {
            if s.len() > 6
                || s.is_empty()
                || !s.bytes().all(|c| c.is_ascii_digit())
                || (s.starts_with('0') && s.len() > 1)
            {
                return None;
            }
            s.parse::<u32>().ok()
        })
        .collect::<Option<Vec<_>>>()?;
    let installed = env!("CARGO_PKG_VERSION")
        .split('.')
        .map(|v| v.parse::<u32>().ok())
        .collect::<Option<Vec<_>>>()?;
    if parts.len() != 3 || parts <= installed {
        return None;
    }
    Some(format!(
        "{BASE}/download/v{version}/Mortcord-{version}-win-x64.zip"
    ))
}

#[test]
fn download_is_limited_to_newer_official_packages() {
    assert!(
        release_url("download:9.12.3")
            .unwrap()
            .ends_with("/download/v9.12.3/Mortcord-9.12.3-win-x64.zip")
    );
    for bad in [
        "download:0.1.0",
        "download:0.99.0/../x",
        "download://example.com",
        "download:9.9",
        "download:1.02.3",
        "download:1000000.1.0",
    ] {
        assert!(release_url(bad).is_none());
    }
}

// A native-only bridge lets the current Windows user reopen a profile without
// persisting the key in localStorage. The HTTP server has no identity endpoint.
unsafe extern "system" fn profile_message(_: Raw, view: Raw, args: Raw) -> HRESULT {
    unsafe {
        let event = &**args.cast::<*const WebMessage>();
        let Some(index) = profile(args, event.uri) else {
            return S_OK;
        };
        let mut message = null_mut();
        if (event.as_string)(args, &mut message) < 0 || message.is_null() {
            return S_OK;
        }
        let mut len = 0;
        while len < 80 && *message.add(len) != 0 {
            len += 1;
        }
        let value = String::from_utf16_lossy(std::slice::from_raw_parts(message, len));
        CoTaskMemFree(message.cast());
        if let Some(key) = value.strip_prefix("ptt:") {
            super::ptt::configure(index, key);
            return S_OK;
        }
        if let Some(url) = release_url(&value) {
            // User-initiated only. No shell command, arguments or client-supplied URL.
            let url = wide(std::ffi::OsStr::new(&url));
            windows_sys::Win32::UI::Shell::ShellExecuteW(
                null_mut(),
                w!("open"),
                url.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            );
            return S_OK;
        }
        if matches!(value.as_str(), "theme:white" | "theme:polaris") {
            super::caption_theme(index, value == "theme:white");
            return S_OK;
        }
        let Some(legacy) = value.strip_prefix("identity:") else {
            return S_OK;
        };
        let result = std::env::current_exe().and_then(|exe| {
            crate::privacy::identity(
                &super::data_dir(&exe),
                index,
                if crate::endpoint().is_some() {
                    ""
                } else {
                    legacy
                },
            )
        });
        let reply = result.unwrap_or_else(|_| "error".to_owned());
        let text = wide(std::ffi::OsStr::new(&reply));
        ((**view.cast::<*const View>()).post_string)(view, text.as_ptr())
    }
}
unsafe extern "system" fn navigating(_: Raw, _: Raw, args: Raw) -> HRESULT {
    unsafe {
        let methods = &**args.cast::<*const Navigation>();
        if profile(args, methods.uri).is_none() {
            return (methods.cancel)(args, 1);
        }
    }
    S_OK
}
unsafe extern "system" fn new_window(_: Raw, _: Raw, args: Raw) -> HRESULT {
    unsafe {
        let methods = &**args.cast::<*const Popup>();
        (methods.handled)(args, 1);
        if let Some(target) = profile(args, methods.uri) {
            let source = window(1 - target);
            if !source.is_null() {
                PostMessageW(source, OPEN_PROFILE, target, 0);
            }
        }
    }
    S_OK
}

fn with_controller(index: usize, f: impl FnOnce(Raw, &Controller)) {
    let ptr = ACTIVE.with(|items| items[index].get());
    if !ptr.is_null() {
        unsafe {
            let api = &**ptr.cast::<*const Controller>();
            (api.base.AddRef)(ptr);
            f(ptr, api);
            (api.base.Release)(ptr);
        }
    }
}
pub(super) fn resize(index: usize, visible: bool) {
    with_controller(index, |ptr, api| unsafe {
        let mut rect = RECT::default();
        if visible && GetClientRect(window(index), &mut rect) != 0 {
            (api.bounds)(ptr, rect);
        }
        (api.visible)(ptr, visible.into());
    });
}
pub(super) fn moved(index: usize) {
    with_controller(index, |ptr, api| unsafe {
        (api.moved)(ptr);
    });
}
pub(super) fn focus(index: usize) {
    with_controller(index, |ptr, api| unsafe {
        (api.move_focus)(ptr, 0);
    });
}
pub(super) fn ptt(index: usize, down: bool) {
    with_controller(index, |ptr, api| unsafe {
        let mut view = null_mut();
        if (api.view)(ptr, &mut view) >= 0 && !view.is_null() {
            let methods = &**view.cast::<*const View>();
            (methods.post_string)(view, if down { w!("ptt:down") } else { w!("ptt:up") });
            (methods.base.Release)(view);
        }
    });
}
pub(super) fn close(index: usize) {
    let ptr = ACTIVE.with(|items| items[index].replace(null_mut()));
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
fn webview2_vtable_offsets_match_sdk() {
    use std::mem::{offset_of, size_of};
    let slot = size_of::<usize>();
    assert_eq!(offset_of!(Controller, bounds), 6 * slot);
    assert_eq!(offset_of!(Controller, view), 25 * slot);
    assert_eq!(offset_of!(View, on_navigation), 7 * slot);
    assert_eq!(offset_of!(View, on_new_window), 44 * slot);
    assert_eq!(offset_of!(View, on_message), 34 * slot);
    assert_eq!(offset_of!(View, post_string), 33 * slot);
    assert_eq!(offset_of!(Navigation, cancel), 8 * slot);
    assert_eq!(offset_of!(Popup, handled), 6 * slot);
    assert_eq!(offset_of!(Settings, host_objects), 16 * slot);
}
