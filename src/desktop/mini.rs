//! One player and WebView across regular, pinned and borderless modes.
use super::*;
use windows_sys::Win32::UI::HiDpi::AdjustWindowRectExForDpi;

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum Mode {
    Normal,
    Mini,
    Full,
}

#[derive(Clone, Copy)]
struct Saved {
    placement: WINDOWPLACEMENT,
    frame: u32,
    mode: Mode,
}

thread_local! {
    static SAVED: Cell<Option<Saved>> = const { Cell::new(None) };
}

pub(super) fn active() -> bool {
    SAVED.get().is_some()
}

fn mode() -> Mode {
    SAVED.get().map_or(Mode::Normal, |s| s.mode)
}

pub(super) fn request(next: Mode) {
    let hwnd = window();
    if !hwnd.is_null() && next != mode() {
        if active() {
            restore(hwnd);
        }
        if next != Mode::Normal
            && call_active()
            && unsafe { IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 }
        {
            place(hwnd, next);
        }
    }
    webview::viewer_mode(mode());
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

fn monitor_info(hwnd: HWND) -> Option<MONITORINFO> {
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    (unsafe { GetMonitorInfoW(monitor, &mut info) } != 0).then_some(info)
}

fn cover(hwnd: HWND, area: RECT) -> bool {
    unsafe {
        SetWindowPos(
            hwnd,
            null_mut(),
            area.left,
            area.top,
            area.right - area.left,
            area.bottom - area.top,
            SWP_FRAMECHANGED | SWP_NOZORDER | SWP_NOACTIVATE,
        ) != 0
    }
}

pub(super) fn refit(hwnd: HWND) -> bool {
    if mode() != Mode::Full {
        return false;
    }
    if !monitor_info(hwnd).is_some_and(|info| cover(hwnd, info.rcMonitor)) {
        request(Mode::Normal);
    }
    true
}

fn place(hwnd: HWND, next: Mode) {
    unsafe {
        let mut original = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        let Some(info) = monitor_info(hwnd) else {
            return;
        };
        if GetWindowPlacement(hwnd, &mut original) == 0 {
            return;
        }
        // WM_GETMINMAXINFO fires synchronously during the resize.
        let frame = GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_OVERLAPPEDWINDOW;
        SAVED.set(Some(Saved {
            placement: original,
            frame,
            mode: next,
        }));
        if IsZoomed(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        if next == Mode::Full {
            let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
            SetWindowLongW(hwnd, GWL_STYLE, (style & !WS_OVERLAPPEDWINDOW) as i32);
            if GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_OVERLAPPEDWINDOW != 0
                || !cover(hwnd, info.rcMonitor)
            {
                restore(hwnd);
            }
            return;
        }
        let area = bounds(info.rcWork, GetDpiForWindow(hwnd));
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
    let Some(saved) = SAVED.take() else {
        return;
    };
    let mut original = saved.placement;
    unsafe {
        let mut flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
        if saved.mode == Mode::Full {
            // Keep current visibility, minimization and other unrelated style bits.
            let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
            SetWindowLongW(hwnd, GWL_STYLE, (style | saved.frame) as i32);
            flags |= SWP_NOZORDER | SWP_FRAMECHANGED;
        }
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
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
                place(hwnd, Mode::Mini);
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
            let screen = monitor_info(hwnd).unwrap().rcMonitor;
            let style = GetWindowLongW(hwnd, GWL_STYLE);
            for _ in 0..3 {
                place(hwnd, Mode::Full);
                assert!(mode() == Mode::Full && !topmost());
                assert_eq!(
                    GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_OVERLAPPEDWINDOW,
                    0
                );
                assert!(refit(hwnd));
                assert_eq!(
                    rect(),
                    (screen.left, screen.top, screen.right, screen.bottom)
                );
                restore(hwnd);
                assert_eq!(GetWindowLongW(hwnd, GWL_STYLE), style);
                assert_eq!(rect(), before);
                assert!(!active() && !topmost());
            }
            DestroyWindow(hwnd);
        }
    }
}
