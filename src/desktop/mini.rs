//! Pin the existing player and WebView. Never open a second media session.
use super::*;
use windows_sys::Win32::UI::HiDpi::AdjustWindowRectExForDpi;

thread_local! {
    static SAVED: Cell<Option<WINDOWPLACEMENT>> = const { Cell::new(None) };
}

pub(super) fn active() -> bool {
    SAVED.get().is_some()
}

pub(super) fn request(pin: bool) {
    let hwnd = window();
    if !hwnd.is_null() && pin != active() {
        if !pin {
            restore(hwnd);
        } else if call_active() && unsafe { IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 } {
            pin_window(hwnd);
        }
    }
    webview::viewer_mode(active());
}

fn bounds(work: RECT, dpi: u32) -> RECT {
    let scale = |px| px * dpi as i32 / 96;
    let mut frame = RECT {
        right: scale(480),
        bottom: scale(270),
        ..Default::default()
    };
    unsafe { AdjustWindowRectExForDpi(&mut frame, WS_OVERLAPPEDWINDOW, 0, 0, dpi) };
    let left = work
        .left
        .max(work.right - scale(16) - (frame.right - frame.left));
    let top = work
        .top
        .max(work.bottom - scale(16) - (frame.bottom - frame.top));
    RECT {
        left,
        top,
        right: work.right.min(left + (frame.right - frame.left)),
        bottom: work.bottom.min(top + (frame.bottom - frame.top)),
    }
}

fn pin_window(hwnd: HWND) {
    unsafe {
        let mut original = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetWindowPlacement(hwnd, &mut original) == 0 || GetMonitorInfoW(monitor, &mut info) == 0
        {
            return;
        }
        let area = bounds(info.rcWork, GetDpiForWindow(hwnd));
        // WM_GETMINMAXINFO fires synchronously during the resize.
        SAVED.set(Some(original));
        if IsZoomed(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        let placed = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            area.left,
            area.top,
            area.right - area.left,
            area.bottom - area.top,
            SWP_NOACTIVATE,
        ) != 0;
        // A successful resize can leave the window in the normal z-order.
        // Check the actual style before reporting compact mode to the viewer.
        let pinned = || GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST != 0;
        if placed && !pinned() {
            SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
        if !placed || !pinned() {
            restore(hwnd);
        }
    }
}

fn restore(hwnd: HWND) {
    let Some(mut original) = SAVED.take() else {
        return;
    };
    unsafe {
        SetWindowPos(
            hwnd,
            HWND_NOTOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
        // A remote stop must not take focus from a game or reopen a hidden client.
        let maximized = original.showCmd == SW_SHOWMAXIMIZED as u32;
        if IsWindowVisible(hwnd) == 0 {
            original.showCmd = SW_HIDE as u32;
        } else if IsIconic(hwnd) != 0 || (maximized && GetForegroundWindow() != hwnd) {
            original.showCmd = SW_SHOWMINNOACTIVE as u32;
            if maximized {
                original.flags |= WPF_RESTORETOMAXIMIZED;
            }
        } else if !maximized {
            original.showCmd = SW_SHOWNOACTIVATE as u32;
        }
        SetWindowPlacement(hwnd, &original);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secondary_monitor_and_small_work_area() {
        let work = RECT {
            left: -1920,
            top: -180,
            right: 0,
            bottom: 860,
        };
        let area = bounds(work, 144);
        assert_eq!((area.right, area.bottom), (-24, 836));
        assert!(area.left >= work.left && area.top >= work.top);
        assert!(area.right - area.left >= 720 && area.bottom - area.top >= 405);
        let small = bounds(
            RECT {
                right: 400,
                bottom: 240,
                ..Default::default()
            },
            96,
        );
        assert_eq!(
            (small.left, small.top, small.right, small.bottom),
            (0, 0, 400, 240)
        );
    }

    #[test]
    fn pin_and_restore_hidden_test_window() {
        unsafe {
            let hwnd = CreateWindowExW(
                0,
                w!("STATIC"),
                null(),
                WS_OVERLAPPEDWINDOW,
                40,
                50,
                680,
                510,
                null_mut(),
                null_mut(),
                GetModuleHandleW(null()),
                null(),
            );
            assert!(!hwnd.is_null());
            let rect = || {
                let mut r = RECT::default();
                assert_ne!(GetWindowRect(hwnd, &mut r), 0);
                (r.left, r.top, r.right, r.bottom)
            };
            let topmost = || GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST != 0;
            let before = rect();
            assert!(!topmost());
            // Windows can temporarily decline the z-order change for a hidden
            // test window. Each declined request must roll back completely.
            for attempt in 0..5 {
                pin_window(hwnd);
                if active() {
                    break;
                }
                assert!(!topmost());
                assert_eq!(rect(), before);
                assert_eq!(IsWindowVisible(hwnd), 0);
                if attempt < 4 {
                    std::thread::sleep(std::time::Duration::from_millis(40));
                }
            }
            assert!(active(), "Window placement was not saved");
            assert!(topmost(), "Windows did not apply WS_EX_TOPMOST");
            assert_ne!(rect(), before);
            restore(hwnd);
            assert!(!active() && !topmost());
            assert_eq!(rect(), before);
            assert_eq!(IsWindowVisible(hwnd), 0);
            DestroyWindow(hwnd);
        }
    }
}
