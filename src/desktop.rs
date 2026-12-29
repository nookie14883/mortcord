//! Win32 shell. Window handles and WebView2 objects live on the UI apartment only.
mod capture;
mod clicks;
pub(crate) mod drafts;
mod github;
mod install;
mod invites;
mod loopback;
mod mention;
mod mini;
mod options;
mod picker;
mod ptt;
mod screen;
mod tray;
mod update;
mod webview;

pub(crate) use invites::launch as open_invite;

use std::cell::Cell;
use std::ffi::OsStr;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use windows_sys::{
    Win32::{
        Foundation::*,
        Graphics::{Dwm::*, Gdi::*},
        System::LibraryLoader::GetModuleHandleW,
        UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::*},
    },
    core::{PCWSTR, w},
};

const CLASS: PCWSTR = w!("Mortcord.Desktop.Window");
const WEBVIEW_ERROR: u32 = WM_APP + 2;
const CONFIRM_UPDATE: u32 = WM_APP + 3;
const ACCESS_TIMER: usize = 0x4d44;
thread_local! {
    static WINDOW: Cell<HWND> = const { Cell::new(null_mut()) };
    static IN_CALL: Cell<bool> = const { Cell::new(false) };
    static LIGHT: Cell<bool> = const { Cell::new(false) };
    static UPDATING: Cell<bool> = const { Cell::new(false) };
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain([0]).collect()
}

pub fn alert(message: &str) {
    let text = wide(OsStr::new(message));
    unsafe {
        MessageBoxW(
            null_mut(),
            text.as_ptr(),
            w!("Mortcord"),
            MB_OK | MB_ICONERROR,
        );
    }
}

pub(crate) fn data_dir(exe: &Path) -> PathBuf {
    let mut root = exe.parent().unwrap_or(Path::new("."));
    if matches!(
        root.file_name().and_then(OsStr::to_str),
        Some("debug" | "release")
    ) && let Some(target) = root.parent()
        && target.ends_with("target")
        && let Some(project) = target.parent()
    {
        root = project;
    }
    root.join("data").join(if crate::endpoint().is_some() {
        "beta"
    } else {
        "desktop"
    })
}

fn window() -> HWND {
    WINDOW.get()
}

fn activate(hwnd: HWND) {
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        } else if IsWindowVisible(hwnd) == 0 {
            ShowWindow(hwnd, SW_SHOW);
        }
        if hwnd == window() && IsWindowVisible(hwnd) != 0 {
            tray::shown(hwnd);
        }
        SetForegroundWindow(hwnd);
    }
}

fn call_active() -> bool {
    IN_CALL.get()
}

fn set_call(active: bool) {
    if !active {
        clicks::stop();
        screen::clear();
    }
    if !active && mini::active() {
        mini::request(mini::Mode::Normal);
    }
    if IN_CALL.replace(active) != active {
        let hwnd = window();
        let visible = unsafe { IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 };
        webview::resize(visible);
    }
}

fn close_after_update() -> bool {
    // Установка уже завершена. Если очередь полна, крестик тоже должен завершить процесс.
    UPDATING.set(true);
    unsafe { PostMessageW(window(), WM_CLOSE, 0, 0) != 0 }
}

fn caption_theme(light: bool) {
    LIGHT.set(light);
    let hwnd = window();
    if hwnd.is_null() {
        return;
    }
    let color = if light { 0x00f3ebeb } else { 0x00160e0d };
    for (attr, value) in [
        (DWMWA_USE_IMMERSIVE_DARK_MODE, u32::from(!light)),
        (DWMWA_CAPTION_COLOR, color),
    ] {
        unsafe {
            DwmSetWindowAttribute(hwnd, attr as u32, (&raw const value).cast(), 4);
        }
    }
}

fn open_window() -> io::Result<()> {
    unsafe {
        let width = (GetSystemMetrics(SM_CXSCREEN) - 80).clamp(640, 1440);
        let height = (GetSystemMetrics(SM_CYSCREEN) - 100).clamp(480, 940);
        let hwnd = CreateWindowExW(
            0,
            CLASS,
            w!("Mortcord"),
            WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            width,
            height,
            null_mut(),
            null_mut(),
            GetModuleHandleW(null()),
            null(),
        );
        if hwnd.is_null() {
            return Err(io::Error::last_os_error());
        }
        WINDOW.set(hwnd);
        tray::init(hwnd);
        caption_theme(false);
        ShowWindow(hwnd, SW_SHOW);
        webview::attach();
    }
    Ok(())
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    // All pointer arguments below are supplied synchronously by the window manager.
    unsafe {
        match msg {
            WM_GETMINMAXINFO => {
                let dpi = GetDpiForWindow(hwnd) as i32;
                let (width, height) = if mini::active() {
                    (336, 240)
                } else {
                    (400, 420)
                };
                (*(lp as *mut MINMAXINFO)).ptMinTrackSize = POINT {
                    x: width * dpi / 96,
                    y: height * dpi / 96,
                };
                return 0;
            }
            WM_DPICHANGED | WM_DISPLAYCHANGE if hwnd == window() && mini::refit(hwnd) => return 0,
            WM_DPICHANGED => {
                let rect = &*(lp as *const RECT);
                SetWindowPos(
                    hwnd,
                    null_mut(),
                    rect.left,
                    rect.top,
                    rect.right - rect.left,
                    rect.bottom - rect.top,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
                return 0;
            }
            _ => {}
        }
        if hwnd != window() {
            return DefWindowProcW(hwnd, msg, wp, lp);
        }
        match msg {
            WM_SIZE => webview::resize(wp as u32 != SIZE_MINIMIZED && IsWindowVisible(hwnd) != 0),
            WM_SHOWWINDOW => {
                if wp != 0 {
                    tray::shown(hwnd);
                }
                webview::resize(wp != 0 && IsIconic(hwnd) == 0);
                return DefWindowProcW(hwnd, msg, wp, lp);
            }
            WM_SYSCOMMAND if wp as u32 & 0xfff0 == SC_MAXIMIZE && mini::active() => {
                mini::request(mini::Mode::Normal);
            }
            WM_CLOSE if !UPDATING.get() => {
                if mini::active() {
                    mini::request(mini::Mode::Normal);
                }
                tray::hide(hwnd);
            }
            WM_ENDSESSION if wp == 0 => return DefWindowProcW(hwnd, msg, wp, lp),
            WM_CLOSE | WM_ENDSESSION => {
                DestroyWindow(hwnd);
            }
            tray::EVENT => tray::event(hwnd, lp),
            WM_COPYDATA => return invites::receive(lp),
            invites::DELIVER => invites::deliver(),
            _ if tray::restarted(msg) => tray::recover(hwnd),
            WM_TIMER if wp == ptt::TIMER => ptt::poll(),
            WM_TIMER if wp == clicks::TIMER => clicks::poll(),
            WM_TIMER if wp == ACCESS_TIMER => webview::permission_timeout(),
            WM_TIMER if wp == screen::TIMER => screen::expire(),
            WM_TIMER if wp == tray::RETRY_TIMER => tray::retry(hwnd),
            screen::PICK => screen::pick(wp as u32),
            screen::FRAME => screen::deliver(wp as u32),
            screen::SOUND => screen::audio(wp as u32),
            WM_MOVE => webview::moved(),
            WM_SETFOCUS => webview::focus(),
            CONFIRM_UPDATE => update::confirm(),
            WEBVIEW_ERROR => {
                alert(&format!(
                    "Не удалось открыть интерфейс WebView2 (0x{:08X}).",
                    wp as u32
                ));
                DestroyWindow(hwnd);
            }
            WM_DESTROY => {
                clicks::stop();
                tray::remove(hwnd);
                ptt::configure("");
                WINDOW.set(null_mut());
                webview::close();
                PostQuitMessage(0);
            }
            _ => return DefWindowProcW(hwnd, msg, wp, lp),
        }
    }
    0
}

fn event_loop(data: &Path) -> io::Result<()> {
    unsafe {
        let instance = GetModuleHandleW(null());
        let background = CreateSolidBrush(0x00291c1b);
        let class = WNDCLASSW {
            hInstance: instance,
            lpszClassName: CLASS,
            lpfnWndProc: Some(procedure),
            hIcon: LoadIconW(instance, 1 as PCWSTR),
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            hbrBackground: background,
            ..Default::default()
        };
        if RegisterClassW(&class) == 0 {
            return Err(io::Error::last_os_error());
        }
        webview::init(&data.join("webview"))?;
        open_window()?;
        let mut message = MSG::default();
        loop {
            match GetMessageW(&mut message, null_mut(), 0, 0) {
                -1 => return Err(io::Error::last_os_error()),
                0 => break,
                _ => {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            }
        }
        webview::shutdown();
        UnregisterClassW(CLASS, instance);
    }
    Ok(())
}

pub fn restart() -> io::Result<()> {
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };
    let pid = std::env::args_os()
        .nth(2)
        .and_then(|s| s.to_str()?.parse::<u32>().ok())
        .filter(|&p| p != 0 && p != std::process::id())
        .ok_or(io::ErrorKind::InvalidInput)?;
    // Предыдущая копия может уже завершиться. Ждём только выхода из процесса,
    // чтобы порт 4141 и каталог WebView2 успели освободиться.
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !process.is_null() {
            let status = WaitForSingleObject(process, 15_000);
            CloseHandle(process);
            if status != WAIT_OBJECT_0 {
                return Err(io::Error::other(
                    "Закройте предыдущую версию и запустите Mortcord заново.",
                ));
            }
        }
    }
    run()
}

pub fn run() -> io::Result<()> {
    let existing = unsafe { FindWindowW(CLASS, null()) };
    if !existing.is_null() {
        activate(existing);
        return Ok(());
    }
    let data = data_dir(&std::env::current_exe()?);
    let engine = crate::start_server(&data, true, 4141).map_err(|e| {
        if e.kind() == io::ErrorKind::AddrInUse {
            io::Error::other(
                "Порт 4141 занят. Закройте отдельный сервер Mortcord и повторите запуск.",
            )
        } else {
            e
        }
    })?;
    unsafe {
        use windows::Win32::System::WinRT::{RO_INIT_SINGLETHREADED, RoInitialize, RoUninitialize};
        RoInitialize(RO_INIT_SINGLETHREADED).map_err(|e| {
            io::Error::other(format!(
                "Не удалось запустить интерфейс Windows ({})",
                e.code()
            ))
        })?;
        let result = event_loop(&data);
        RoUninitialize();
        // Wait for any journal write started by the closing window.
        if let Some(engine) = engine {
            drop(engine.lock());
        }
        result
    }
}

#[test]
fn desktop_storage_is_independent_of_working_directory() {
    let folder = Path::new("C:/Mortcord/data").join(if crate::endpoint().is_some() {
        "beta"
    } else {
        "desktop"
    });
    for binary in [
        "Mortcord.exe",
        "target/debug/mortcord.exe",
        "target/release/mortcord.exe",
    ] {
        assert_eq!(data_dir(&Path::new("C:/Mortcord").join(binary)), folder);
    }
}
