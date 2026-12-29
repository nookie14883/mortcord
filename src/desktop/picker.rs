//! Owned Win32 picker. DWM composites the six visible previews directly
//! into our window. The renderer never receives a list of desktop sources.
mod paint;
#[cfg(test)]
mod tests;

use super::{LIGHT, capture, loopback, screen, window};
use std::{
    cell::RefCell,
    mem::size_of,
    ptr::{null, null_mut},
    sync::Arc,
};
use windows::Graphics::Capture::GraphicsCaptureItem;
use windows_sys::{
    Win32::{
        Foundation::*,
        Graphics::{Dwm::*, Gdi::*},
        System::LibraryLoader::GetModuleHandleW,
        UI::{HiDpi::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
    },
    core::{PCWSTR, w},
};

const CLASS: PCWSTR = w!("Mortcord.SharePicker");
const COLUMNS: usize = 3;
const PAGE: usize = COLUMNS * 2;
const WIDTH: i32 = 768;
const HEIGHT: i32 = 496;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Source {
    Window {
        hwnd: usize,
        pid: u32,
    },
    Display {
        monitor: usize,
        bounds: [i32; 4],
        number: u32,
    },
}

impl Source {
    pub(super) fn item(self) -> Option<GraphicsCaptureItem> {
        let interop = capture::interop().ok()?;
        match self {
            Self::Window { hwnd, pid } if owner(hwnd as _) == Some(pid) => unsafe {
                interop
                    .CreateForWindow(windows::Win32::Foundation::HWND(hwnd as _))
                    .ok()
            },
            Self::Display { monitor, .. } if display(monitor as _)? == self => unsafe {
                interop
                    .CreateForMonitor(windows::Win32::Graphics::Gdi::HMONITOR(monitor as _))
                    .ok()
            },
            _ => None,
        }
    }

    pub(super) fn application(self) -> Option<Arc<loopback::Application>> {
        match self {
            Self::Window { hwnd, pid } if owner(hwnd as _) == Some(pid) => {
                loopback::Application::open(hwnd, pid)
            }
            _ => None,
        }
    }
}

pub(super) struct Selection {
    pub video: Source,
    pub audio: Option<Source>,
}

fn owner(hwnd: HWND) -> Option<u32> {
    let mut pid = 0;
    unsafe {
        if GetWindowThreadProcessId(hwnd, &mut pid) == 0
            || pid == 0
            || pid == std::process::id()
            || IsWindowVisible(hwnd) == 0
            || IsIconic(hwnd) != 0
            || hwnd == GetShellWindow()
            || GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW != 0
        {
            return None;
        }
        let mut cloaked = 0u32;
        let mut protection = 0;
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as _, (&raw mut cloaked).cast(), 4);
        GetWindowDisplayAffinity(hwnd, &mut protection);
        (cloaked == 0 && protection == WDA_NONE).then_some(pid)
    }
}

fn display(handle: HMONITOR) -> Option<Source> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if unsafe { GetMonitorInfoW(handle, &mut info.monitorInfo) } == 0 {
        return None;
    }
    let r = info.monitorInfo.rcMonitor;
    // Enumeration order need not match the display device numbers.
    let device = String::from_utf16_lossy(&info.szDevice);
    let number = device
        .trim_end_matches('\0')
        .rsplit_once("DISPLAY")
        .and_then(|(_, suffix)| suffix.parse().ok())
        .unwrap_or(0);
    Some(Source::Display {
        monitor: handle as _,
        bounds: [r.left, r.top, r.right, r.bottom],
        number,
    })
}

struct Entry {
    name: String,
    source: Source,
}

unsafe extern "system" fn add_window(hwnd: HWND, data: LPARAM) -> i32 {
    let Some(pid) = owner(hwnd) else { return 1 };
    let mut label = [0u16; 256];
    // GetWindowTextW on other processes reads the caption without
    // sending a message to a potentially unresponsive application.
    let n = unsafe { GetWindowTextW(hwnd, label.as_mut_ptr(), label.len() as i32) };
    if n > 0 {
        let list = unsafe { &mut *(data as *mut Vec<Entry>) };
        list.push(Entry {
            name: String::from_utf16_lossy(&label[..n as usize]),
            source: Source::Window {
                hwnd: hwnd as _,
                pid,
            },
        });
        if list.len() >= 240 {
            return 0;
        }
    }
    1
}

unsafe extern "system" fn add_monitor(handle: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> i32 {
    if let Some(source @ Source::Display { bounds, number, .. }) = display(handle) {
        let list = unsafe { &mut *(data as *mut Vec<Entry>) };
        let [x, y, r, b] = bounds;
        let label = if x == 0 && y == 0 {
            "Основной экран".to_string()
        } else if number > 0 {
            format!("Экран {number}")
        } else {
            "Экран".into()
        };
        list.push(Entry {
            name: format!("{label}  ·  {} × {}", r - x, b - y),
            source,
        });
    }
    1
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tab {
    Windows,
    Displays,
    Sound(Source),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Windows,
    Displays,
    Refresh,
    Previous,
    Next,
    Tile(usize),
    Cancel,
    Silent,
    Confirm,
}

struct Picker {
    hwnd: HWND,
    id: u32,
    sound: bool,
    tab: Tab,
    entries: Vec<Entry>,
    page: usize,
    selection: Option<usize>,
    hover: Option<Action>,
    pressed: Option<Action>,
    thumbs: Vec<paint::Thumbnail>,
    scale: f32,
}

thread_local! {
    static OPEN: RefCell<Option<Picker>> = const { RefCell::new(None) };
}

impl Picker {
    fn new(hwnd: HWND, id: u32, sound: bool, scale: f32) -> Self {
        Self {
            hwnd,
            id,
            sound,
            tab: Tab::Windows,
            entries: Vec::new(),
            page: 0,
            selection: None,
            hover: None,
            pressed: None,
            thumbs: Vec::new(),
            scale,
        }
    }

    fn load(&mut self, tab: Tab) {
        self.entries.clear();
        self.tab = tab;
        let data = &raw mut self.entries as LPARAM;
        unsafe {
            if tab == Tab::Displays {
                EnumDisplayMonitors(null_mut(), null(), Some(add_monitor), data);
            } else {
                EnumWindows(Some(add_window), data);
            }
        }
        self.set_page(0);
    }

    fn set_page(&mut self, page: usize) {
        self.page = page.min(self.entries.len().saturating_sub(1) / PAGE);
        self.hover = None;
        self.pressed = None;
        self.selection = None;
        self.previews();
    }

    fn visible(&self) -> &[Entry] {
        let first = self.page * PAGE;
        &self.entries[first..self.entries.len().min(first + PAGE)]
    }

    fn chosen(&self) -> Option<Source> {
        self.visible().get(self.selection?).map(|e| e.source)
    }

    fn select(&self, source: Source) -> Selection {
        match self.tab {
            Tab::Sound(display) => Selection {
                video: display,
                audio: Some(source),
            },
            _ => Selection {
                video: source,
                audio: self.sound.then_some(source),
            },
        }
    }

    fn action(&mut self, action: Action) -> Option<Option<Selection>> {
        match action {
            Action::Cancel => return Some(None),
            Action::Windows => self.load(Tab::Windows),
            Action::Displays => self.load(Tab::Displays),
            Action::Refresh => self.load(self.tab),
            Action::Previous => self.set_page(self.page.saturating_sub(1)),
            Action::Next => self.set_page(self.page + 1),
            Action::Tile(i) if i < self.visible().len() => self.selection = Some(i),
            Action::Silent => {
                if let Tab::Sound(video) = self.tab {
                    return Some(Some(Selection { video, audio: None }));
                }
            }
            Action::Confirm => {
                let source = self.chosen()?;
                if self.sound && self.tab == Tab::Displays {
                    self.load(Tab::Sound(source));
                } else {
                    return Some(Some(self.select(source)));
                }
            }
            _ => {}
        }
        None
    }

    fn arrow(&mut self, delta: isize) {
        if self.entries.is_empty() {
            return;
        }
        let base = self.page * PAGE;
        let n = self
            .selection
            .map_or(base, |i| (base + i).saturating_add_signed(delta))
            .min(self.entries.len() - 1);
        if n / PAGE != self.page {
            self.set_page(n / PAGE)
        }
        self.selection = Some(n % PAGE);
    }

    fn key(&mut self, key: u16) -> Option<Action> {
        match key {
            VK_ESCAPE => Some(Action::Cancel),
            VK_RETURN | VK_SPACE => Some(Action::Confirm),
            VK_F5 => Some(Action::Refresh),
            VK_TAB => Some(if self.tab == Tab::Displays {
                Action::Windows
            } else {
                Action::Displays
            }),
            VK_NEXT if (self.page + 1) * PAGE < self.entries.len() => Some(Action::Next),
            VK_PRIOR if self.page > 0 => Some(Action::Previous),
            _ => {
                match key {
                    VK_LEFT => self.arrow(-1),
                    VK_RIGHT => self.arrow(1),
                    VK_UP => self.arrow(-(COLUMNS as isize)),
                    VK_DOWN => self.arrow(COLUMNS as isize),
                    _ => {}
                }
                None
            }
        }
    }
}

pub(super) fn dismiss(id: Option<u32>) {
    let state = OPEN.with_borrow_mut(|slot| slot.take_if(|p| id.is_none_or(|i| p.id == i)));
    if let Some(state) = state {
        let hwnd = state.hwnd;
        drop(state);
        unsafe {
            if !window().is_null() {
                EnableWindow(window(), 1);
            }
            DestroyWindow(hwnd);
        }
    }
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg == WM_ERASEBKGND {
        return 1;
    }
    let mut finish = None;
    let handled = OPEN.with(|slot| {
        let Ok(mut state) = slot.try_borrow_mut() else {
            return false;
        };
        let Some(p) = state.as_mut().filter(|p| p.hwnd == hwnd) else {
            return false;
        };
        let at = || (lp as i16 as i32, (lp >> 16) as i16 as i32);
        let action = match msg {
            WM_PAINT => {
                p.paint();
                return true;
            }
            WM_CLOSE => Some(Action::Cancel),
            WM_KEYDOWN
                if lp & (1 << 30) != 0 && matches!(wp as u16, VK_RETURN | VK_SPACE | VK_TAB) =>
            {
                return true;
            }
            WM_KEYDOWN => p.key(wp as u16),
            WM_MOUSEWHEEL => p.key(if (wp >> 16) as i16 > 0 {
                VK_PRIOR
            } else {
                VK_NEXT
            }),
            WM_MOUSEMOVE => {
                let hover = p.hit(at());
                if hover == p.hover {
                    return true;
                }
                p.hover = hover;
                None
            }
            WM_LBUTTONDOWN => {
                p.pressed = p.hit(at());
                None
            }
            WM_LBUTTONUP => p.pressed.take().filter(|&a| Some(a) == p.hit(at())),
            _ => return false,
        };
        if let Some(action) = action
            && (action == Action::Cancel || unsafe { GetForegroundWindow() } == hwnd)
            && let Some(choice) = p.action(action)
        {
            finish = Some((p.id, choice));
        }
        true
    });
    if !handled {
        return unsafe { DefWindowProcW(hwnd, msg, wp, lp) };
    }
    if let Some((id, choice)) = finish {
        dismiss(Some(id));
        screen::selected(id, choice);
    } else if msg != WM_PAINT {
        unsafe {
            InvalidateRect(hwnd, null(), 0);
        }
    }
    0
}

pub(super) fn show(id: u32, sound: bool) -> Result<(), ()> {
    let host = window();
    if host.is_null() || OPEN.with_borrow(Option::is_some) || capture::interop().is_err() {
        return Err(());
    }
    unsafe {
        let instance = GetModuleHandleW(null());
        let class = WNDCLASSW {
            hInstance: instance,
            lpszClassName: CLASS,
            lpfnWndProc: Some(procedure),
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            hIcon: LoadIconW(instance, 1 as PCWSTR),
            ..Default::default()
        };
        if RegisterClassW(&class) == 0 && GetLastError() != ERROR_CLASS_ALREADY_EXISTS {
            return Err(());
        }
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(MonitorFromWindow(host, MONITOR_DEFAULTTONEAREST), &mut info) == 0 {
            return Err(());
        }
        let r = info.rcWork;
        let dpi = GetDpiForWindow(host);
        let style = WS_POPUP | WS_CAPTION | WS_SYSMENU;
        let mut frame = RECT::default();
        if AdjustWindowRectExForDpi(&mut frame, style, 0, 0, dpi) == 0 {
            return Err(());
        }
        let (dx, dy) = (frame.right - frame.left, frame.bottom - frame.top);
        let scale = (dpi as f32 / 96.)
            .min((r.right - r.left - dx - 16) as f32 / WIDTH as f32)
            .min((r.bottom - r.top - dy - 16) as f32 / HEIGHT as f32);
        if scale < 0.5 {
            return Err(());
        }
        let (w, h) = (
            (WIDTH as f32 * scale).round() as i32 + dx,
            (HEIGHT as f32 * scale).round() as i32 + dy,
        );
        let mut bounds = RECT::default();
        GetWindowRect(host, &mut bounds);
        let x = ((bounds.left + bounds.right - w) / 2).clamp(r.left, r.right - w);
        let y = ((bounds.top + bounds.bottom - h) / 2).clamp(r.top, r.bottom - h);
        let hwnd = CreateWindowExW(
            0,
            CLASS,
            w!("Mortcord  ·  Показ экрана"),
            style,
            x,
            y,
            w,
            h,
            host,
            null_mut(),
            instance,
            null(),
        );
        if hwnd.is_null() {
            return Err(());
        }
        let dark = u32::from(!LIGHT.get());
        let caption = paint::background();
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE as _,
            (&raw const dark).cast(),
            4,
        );
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_CAPTION_COLOR as _,
            (&raw const caption).cast(),
            4,
        );
        let mut picker = Picker::new(hwnd, id, sound, scale);
        picker.load(Tab::Windows);
        OPEN.set(Some(picker));
        EnableWindow(host, 0);
        ShowWindow(hwnd, SW_SHOW);
        SetForegroundWindow(hwnd);
        Ok(())
    }
}
