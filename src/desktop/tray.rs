//! Значок существует только пока окно скрыто. Все обращения идут из UI-потока.
use super::{activate, call_active};
use std::{cell::Cell, ptr::null};
use windows_sys::{
    Win32::{
        Foundation::{HWND, LPARAM, POINT},
        System::LibraryLoader::GetModuleHandleW,
        UI::{Shell::*, WindowsAndMessaging::*},
    },
    core::{PCWSTR, w},
};

pub(super) const EVENT: u32 = WM_APP + 4;
const KEY_SELECT: u32 = NIN_SELECT | NINF_KEY;
thread_local! {
    static TASKBAR: Cell<u32> = const { Cell::new(0) };
    static PRESENT: Cell<bool> = const { Cell::new(false) };
    static NOTIFIED: Cell<bool> = const { Cell::new(false) };
}

pub(super) fn init() {
    TASKBAR.set(unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) });
}

pub(super) fn restarted(message: u32) -> bool {
    message != 0 && TASKBAR.get() == message
}

fn icon(hwnd: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: 1,
        ..Default::default()
    }
}

fn label<const N: usize>(text: &str) -> [u16; N] {
    let mut buffer = [0; N];
    for (out, ch) in buffer[..N - 1].iter_mut().zip(text.encode_utf16()) {
        *out = ch;
    }
    buffer
}

fn add(hwnd: HWND) -> bool {
    unsafe {
        let mut data = icon(hwnd);
        data.uCallbackMessage = EVENT;
        data.hIcon = LoadIconW(GetModuleHandleW(null()), 1 as PCWSTR);
        data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
        data.szTip = label("Mortcord");
        if data.hIcon.is_null() || Shell_NotifyIconW(NIM_ADD, &data) == 0 {
            return false;
        }
        data.Anonymous.uVersion = NOTIFYICON_VERSION_4;
        if Shell_NotifyIconW(NIM_SETVERSION, &data) == 0 {
            Shell_NotifyIconW(NIM_DELETE, &data);
            return false;
        }
    }
    PRESENT.set(true);
    true
}

pub(super) fn remove(hwnd: HWND) {
    if PRESENT.replace(false) {
        unsafe {
            Shell_NotifyIconW(NIM_DELETE, &icon(hwnd));
        }
    }
}

pub(super) fn recover(hwnd: HWND) {
    if PRESENT.replace(false) && !add(hwnd) {
        activate(hwnd);
    }
}

pub(super) fn hide(hwnd: HWND) {
    if PRESENT.get() {
        return;
    }
    if !add(hwnd) {
        return exit(hwnd, true);
    }
    unsafe {
        ShowWindow(hwnd, SW_HIDE);
        if !NOTIFIED.get() {
            let mut data = icon(hwnd);
            data.uFlags = NIF_INFO;
            data.dwInfoFlags = NIIF_INFO | NIIF_NOSOUND | NIIF_RESPECT_QUIET_TIME;
            data.szInfoTitle = label("Mortcord работает в фоне");
            data.szInfo = label(
                "Нажмите на значок, чтобы вернуть окно. Для полного выхода нажмите правой кнопкой и выберите «Выйти».",
            );
            NOTIFIED.set(Shell_NotifyIconW(NIM_MODIFY, &data) != 0);
        }
    }
}

fn exit(hwnd: HWND, missing: bool) {
    let prompt = match (missing, call_active()) {
        (true, true) => Some(w!(
            "Не удалось показать значок в трее. Завершить звонок и выйти из Mortcord?"
        )),
        (true, false) => Some(w!("Не удалось показать значок в трее. Выйти из Mortcord?")),
        (false, true) => Some(w!("Завершить звонок и выйти из Mortcord?")),
        (false, false) => None,
    };
    unsafe {
        if let Some(message) = prompt {
            activate(hwnd);
            if MessageBoxW(
                hwnd,
                message,
                w!("Mortcord"),
                MB_OKCANCEL | MB_ICONQUESTION | MB_DEFBUTTON2,
            ) != IDOK
            {
                return;
            }
        }
        DestroyWindow(hwnd);
    }
}

pub(super) fn event(hwnd: HWND, lp: LPARAM) {
    if !PRESENT.get() || (lp as u32 >> 16) != 1 {
        return;
    }
    match (lp as u32) & 0xffff {
        NIN_SELECT | KEY_SELECT | NIN_BALLOONUSERCLICK | WM_LBUTTONUP => activate(hwnd),
        WM_CONTEXTMENU => unsafe {
            let mut point = POINT::default();
            if GetCursorPos(&mut point) == 0 {
                return;
            }
            let menu = CreatePopupMenu();
            if menu.is_null() {
                return;
            }
            AppendMenuW(menu, MF_STRING, 1, w!("Открыть Mortcord"));
            AppendMenuW(menu, MF_STRING, 2, w!("Выйти"));
            SetForegroundWindow(hwnd);
            let selected = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
                point.x,
                point.y,
                0,
                hwnd,
                null(),
            );
            DestroyMenu(menu);
            PostMessageW(hwnd, WM_NULL, 0, 0);
            match selected {
                1 => activate(hwnd),
                2 => exit(hwnd, false),
                _ => {}
            }
        },
        _ => {}
    }
}

#[test]
fn tray_labels_are_bounded_and_terminated() {
    assert_eq!(label::<4>("Mortcord"), [77, 111, 114, 0]);
    assert_eq!(label::<4>("Я"), [0x42f, 0, 0, 0]);
}
