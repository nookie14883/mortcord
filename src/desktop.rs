//! Win32 shell. Window handles and WebView2 objects live on the UI apartment only.
mod options;
mod ptt;
mod webview;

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
        System::{Com::*, LibraryLoader::GetModuleHandleW},
        UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::*},
    },
    core::{PCWSTR, w},
};

const CLASS: PCWSTR = w!("Mortcord.Desktop.Window");
const OPEN_PROFILE: u32 = WM_APP + 1;
const WEBVIEW_ERROR: u32 = WM_APP + 2;
thread_local! {
    static WINDOWS: [Cell<HWND>; 2] = const { [const { Cell::new(null_mut()) }; 2] };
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

fn window(index: usize) -> HWND {
    WINDOWS.with(|windows| windows[index].get())
}

fn activate(hwnd: HWND) {
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        SetForegroundWindow(hwnd);
    }
}

fn caption_theme(index: usize, light: bool) {
    let hwnd = window(index);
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

fn open_window(index: usize) -> io::Result<()> {
    let old = window(index);
    if !old.is_null() {
        activate(old);
        return Ok(());
    }
    unsafe {
        let titles = [w!("Mortcord"), w!("Mortcord — второй профиль")];
        let width = (GetSystemMetrics(SM_CXSCREEN) - 80).clamp(640, 1440);
        let height = (GetSystemMetrics(SM_CYSCREEN) - 100).clamp(480, 940);
        let hwnd = CreateWindowExW(
            0,
            CLASS,
            titles[index],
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
        WINDOWS.with(|windows| windows[index].set(hwnd));
        caption_theme(index, false);
        ShowWindow(hwnd, SW_SHOW);
        webview::attach(index);
    }
    Ok(())
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    // All pointer arguments below are supplied synchronously by the window manager.
    unsafe {
        match msg {
            WM_GETMINMAXINFO => {
                let dpi = GetDpiForWindow(hwnd) as i32;
                (*(lp as *mut MINMAXINFO)).ptMinTrackSize = POINT {
                    x: 400 * dpi / 96,
                    y: 420 * dpi / 96,
                };
                return 0;
            }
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
        let Some(index) = WINDOWS.with(|windows| windows.iter().position(|w| w.get() == hwnd))
        else {
            return DefWindowProcW(hwnd, msg, wp, lp);
        };
        match msg {
            WM_SIZE => webview::resize(index, wp as u32 != SIZE_MINIMIZED),
            WM_TIMER if wp == ptt::TIMER => ptt::poll(index),
            WM_MOVE => webview::moved(index),
            WM_SETFOCUS => webview::focus(index),
            OPEN_PROFILE if wp < 2 => {
                if let Err(e) = open_window(wp) {
                    alert(&e.to_string());
                }
            }
            WEBVIEW_ERROR => {
                alert(&format!(
                    "Не удалось открыть интерфейс WebView2 (0x{:08X}).",
                    wp as u32
                ));
                DestroyWindow(hwnd);
            }
            WM_DESTROY => {
                ptt::configure(index, "");
                WINDOWS.with(|windows| windows[index].set(null_mut()));
                webview::close(index);
                if window(1 - index).is_null() {
                    PostQuitMessage(0);
                }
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
        open_window(0)?;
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
        let hr = CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32);
        if hr < 0 {
            return Err(io::Error::other(format!(
                "Не удалось запустить COM (0x{hr:08X})"
            )));
        }
        let result = event_loop(&data);
        CoUninitialize();
        // Wait for any journal write started by the closing window.
        drop(engine.lock());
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
