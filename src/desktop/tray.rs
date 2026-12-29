//! Один значок на всё время работы окна. Все обращения идут из UI-потока.
use super::{activate, call_active, webview, window};
use std::{
    cell::Cell,
    ptr::null,
    time::{Duration, Instant},
};
use windows_sys::{
    Win32::{
        Foundation::{HWND, LPARAM, POINT},
        System::LibraryLoader::GetModuleHandleW,
        UI::{Shell::*, WindowsAndMessaging::*},
    },
    core::{PCWSTR, w},
};

pub(super) const EVENT: u32 = WM_APP + 4;
pub(super) const RETRY_TIMER: usize = 0x4d46;
const KEY_SELECT: u32 = NIN_SELECT | NINF_KEY;
thread_local! {
    static TASKBAR: Cell<u32> = const { Cell::new(0) };
    static PRESENT: Cell<bool> = const { Cell::new(false) };
    static RETRYING: Cell<bool> = const { Cell::new(false) };
    static NOTIFIED: Cell<bool> = const { Cell::new(false) };
    static CALL: Cell<Option<Call>> = const { Cell::new(None) };
    static SPEAKING: Cell<bool> = const { Cell::new(false) };
    static GENERATION: Cell<u64> = const { Cell::new(0) };
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Audio {
    Live,
    Muted,
    Blocked,
    Deafened,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Video {
    Screen,
    ScreenAudio,
    Camera,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Call {
    revision: u64,
    audio: Audio,
    video: Option<Video>,
}

const FIRST_CALL_ITEM: usize = 3;
const MAX_MENU_AGE: Duration = Duration::from_secs(60);

impl Call {
    fn split(message: &str) -> Option<(u64, &str)> {
        let (revision, state) = message.split_once(':')?;
        if revision.len() != 16
            || !revision
                .bytes()
                .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
        {
            return None;
        }
        Some((u64::from_str_radix(revision, 16).ok()?, state))
    }

    fn parse(message: &str) -> Option<Self> {
        let (revision, state) = Self::split(message.strip_prefix("tray:")?)?;
        let (state, video) = if let Some(state) = state.strip_suffix(":screen") {
            (state, Some(Video::Screen))
        } else if let Some(state) = state.strip_suffix(":screen-audio") {
            (state, Some(Video::ScreenAudio))
        } else if let Some(state) = state.strip_suffix(":camera") {
            (state, Some(Video::Camera))
        } else {
            (state, None)
        };
        let audio = match state {
            "on:on" => Audio::Live,
            "off:on" => Audio::Muted,
            "blocked:on" => Audio::Blocked,
            "blocked:off" => Audio::Deafened,
            _ => return None,
        };
        Some(Self {
            revision,
            audio,
            video,
        })
    }

    fn items(self) -> impl Iterator<Item = (PCWSTR, Option<&'static str>)> {
        let mic = match self.audio {
            Audio::Live => (w!("Выключить микрофон"), Some("mic-off")),
            Audio::Muted => (w!("Включить микрофон"), Some("mic-on")),
            Audio::Blocked => (w!("Микрофон недоступен"), None),
            Audio::Deafened => (w!("Микрофон выключен"), None),
        };
        let sound = if self.audio == Audio::Deafened {
            (w!("Включить звук без микрофона"), Some("sound-on"))
        } else {
            (w!("Отключить звук и микрофон"), Some("sound-off"))
        };
        // Из трея захват можно только остановить, в том числе во время паузы.
        let stop = self.video.map(|video| match video {
            Video::Screen | Video::ScreenAudio => (w!("Остановить показ"), Some("stop-screen")),
            Video::Camera => (w!("Выключить камеру"), Some("stop-camera")),
        });
        [mic, sound]
            .into_iter()
            .chain(
                (self.video == Some(Video::ScreenAudio))
                    .then_some((w!("Отключить звук трансляции"), Some("mute-screen"))),
            )
            .chain(stop)
            .chain([(w!("Покинуть голосовой канал"), Some("leave"))])
    }

    fn command(self, selected: i32, age: Duration) -> Option<String> {
        if age >= MAX_MENU_AGE {
            return None;
        }
        let index = usize::try_from(selected)
            .ok()?
            .checked_sub(FIRST_CALL_ITEM)?;
        let action = self.items().nth(index)?.1?;
        Some(format!("tray:{:016x}:{action}", self.revision))
    }
}

fn tooltip() -> String {
    let Some(call) = CALL.get() else {
        return "Mortcord".into();
    };
    let audio = match call.audio {
        Audio::Live if SPEAKING.get() => "Вы говорите",
        Audio::Live => "Микрофон включён",
        Audio::Muted => "Микрофон выключен",
        Audio::Blocked => "Микрофон недоступен",
        Audio::Deafened => "Звук и микрофон выключены",
    };
    let video = match call.video {
        Some(Video::Screen) => "Показ экрана · ",
        Some(Video::ScreenAudio) => "Показ со звуком · ",
        Some(Video::Camera) => "Камера включена · ",
        None => "",
    };
    format!("Mortcord · {video}{audio}")
}

// TrackPopupMenu запускает вложенный цикл сообщений. За это время окно
// может открыться и снова скрыться, а звонок — смениться другим.
fn invalidate_menu() {
    GENERATION.set(GENERATION.get().wrapping_add(1));
}

fn current_menu(generation: u64) -> bool {
    PRESENT.get() && generation == GENERATION.get()
}

fn resource() -> usize {
    match CALL.get().map(|c| c.audio) {
        None => 1,
        Some(Audio::Live) if SPEAKING.get() => 3,
        Some(Audio::Live) => 2,
        Some(Audio::Muted | Audio::Blocked) => 4,
        Some(Audio::Deafened) => 5,
    }
}

fn image() -> HICON {
    // Shared module resources are owned by Windows. No GDI objects are
    // created or destroyed by the application on speech transitions.
    unsafe {
        let module = GetModuleHandleW(null());
        let handle = LoadImageW(
            module,
            resource() as PCWSTR,
            IMAGE_ICON,
            GetSystemMetrics(SM_CXSMICON),
            GetSystemMetrics(SM_CYSMICON),
            LR_SHARED,
        );
        if handle.is_null() {
            LoadIconW(module, 1 as PCWSTR)
        } else {
            handle as HICON
        }
    }
}

fn refresh(hwnd: HWND) {
    if hwnd.is_null() || RETRYING.get() {
        return;
    }
    // Если Проводник недоступен, у скрытого окна должен остаться путь назад.
    if !sync_icon(hwnd) && unsafe { IsWindowVisible(hwnd) == 0 } {
        activate(hwnd);
    }
}

pub(super) fn live_microphone() -> bool {
    CALL.get().is_some_and(|call| call.audio == Audio::Live)
}

pub(super) fn update(message: &str) {
    if let Some(speech) = message.strip_prefix("tray:speech:") {
        let Some((revision, flag @ ("0" | "1"))) = Call::split(speech) else {
            return;
        };
        if call_active()
            && CALL
                .get()
                .is_some_and(|call| call.audio == Audio::Live && call.revision == revision)
            && SPEAKING.replace(flag == "1") != (flag == "1")
        {
            refresh(window());
        }
        return;
    }
    let next = match message {
        "tray:idle" => None,
        _ if !call_active() => return,
        _ => match Call::parse(message) {
            Some(call) => Some(call),
            None => return,
        },
    };
    let old = CALL.replace(next);
    if !live_microphone() {
        super::clicks::stop();
    }
    if old == next {
        return;
    }
    invalidate_menu();
    let was_speaking = SPEAKING.replace(false);
    let status = |c: Call| (c.audio, c.video);
    if was_speaking || old.map(status) != next.map(status) {
        refresh(window());
    }
}

pub(super) fn init(hwnd: HWND) {
    TASKBAR.set(unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) });
    sync_icon(hwnd);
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

fn publish(hwnd: HWND) -> bool {
    unsafe {
        let mut data = icon(hwnd);
        data.uCallbackMessage = EVENT;
        data.hIcon = image();
        data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
        data.szTip = label(&tooltip());
        if data.hIcon.is_null() {
            return false;
        }
        if PRESENT.get() && Shell_NotifyIconW(NIM_MODIFY, &data) != 0 {
            return true;
        }
        // Проводник мог потерять значок или повторно прислать TaskbarCreated.
        // В обоих случаях используем прежнюю пару (hwnd, uID).
        if Shell_NotifyIconW(NIM_ADD, &data) == 0 && Shell_NotifyIconW(NIM_MODIFY, &data) == 0 {
            return false;
        }
        data.Anonymous.uVersion = NOTIFYICON_VERSION_4;
        if Shell_NotifyIconW(NIM_SETVERSION, &data) == 0 {
            Shell_NotifyIconW(NIM_DELETE, &data);
            return false;
        }
    }
    true
}

fn cancel_retry(hwnd: HWND) {
    if RETRYING.replace(false) {
        unsafe { KillTimer(hwnd, RETRY_TIMER) };
    }
}

fn sync_icon(hwnd: HWND) -> bool {
    let present = publish(hwnd);
    if PRESENT.replace(present) && !present {
        invalidate_menu();
    }
    if present {
        cancel_retry(hwnd);
    } else if !RETRYING.get() {
        // При входе в Windows оболочка может запуститься позже клиента.
        RETRYING.set(unsafe { SetTimer(hwnd, RETRY_TIMER, 2_000, None) != 0 });
    }
    present
}

pub(super) fn retry(hwnd: HWND) {
    if RETRYING.get() {
        sync_icon(hwnd);
    }
}

pub(super) fn shown(hwnd: HWND) {
    invalidate_menu();
    if !PRESENT.get() && !RETRYING.get() && !hwnd.is_null() {
        sync_icon(hwnd);
    }
}

pub(super) fn remove(hwnd: HWND) {
    cancel_retry(hwnd);
    if PRESENT.replace(false) {
        invalidate_menu();
        unsafe {
            Shell_NotifyIconW(NIM_DELETE, &icon(hwnd));
        }
    }
}

pub(super) fn recover(hwnd: HWND) {
    invalidate_menu();
    PRESENT.set(false);
    cancel_retry(hwnd);
    refresh(hwnd);
}

pub(super) fn hide(hwnd: HWND) {
    // Проверяем наличие перед скрытием даже при пропущенном TaskbarCreated.
    if !sync_icon(hwnd) {
        return exit(hwnd, true);
    }
    invalidate_menu();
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

fn popup(call: Option<Call>) -> HMENU {
    unsafe {
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return menu;
        }
        AppendMenuW(menu, MF_STRING, 1, w!("Открыть Mortcord"));
        if let Some(call) = call {
            AppendMenuW(menu, MF_SEPARATOR, 0, null());
            for (i, (text, action)) in call.items().enumerate() {
                let flags = if action.is_some() {
                    MF_STRING
                } else {
                    MF_GRAYED
                };
                AppendMenuW(menu, flags, FIRST_CALL_ITEM + i, text);
            }
            AppendMenuW(menu, MF_SEPARATOR, 0, null());
        }
        AppendMenuW(menu, MF_STRING, 2, w!("Выйти"));
        menu
    }
}

pub(super) fn event(hwnd: HWND, lp: LPARAM) {
    if !PRESENT.get() || (lp as u32 >> 16) != 1 {
        return;
    }
    match (lp as u32) & 0xffff {
        NIN_SELECT | KEY_SELECT | NIN_BALLOONUSERCLICK | WM_LBUTTONUP => activate(hwnd),
        WM_CONTEXTMENU => unsafe {
            let generation = GENERATION.get();
            if !current_menu(generation) {
                return;
            }
            let call = CALL.get().filter(|_| call_active());
            let opened = Instant::now();
            let mut point = POINT::default();
            if GetCursorPos(&mut point) == 0 {
                return;
            }
            let menu = popup(call);
            if menu.is_null() {
                return;
            }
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
            if !current_menu(generation) {
                return;
            }
            match selected {
                1 => activate(hwnd),
                2 => exit(hwnd, false),
                _ if call_active() => {
                    if let Some(command) = call.and_then(|c| c.command(selected, opened.elapsed()))
                    {
                        webview::post_tray(&command);
                    }
                }
                _ => {}
            }
        },
        _ => {}
    }
}

#[test]
fn tray_native_menu_limits_actions_to_the_active_call() {
    // Build the real Win32 menus without showing a window or touching the tray.
    unsafe {
        let idle = popup(None);
        assert_eq!(GetMenuItemCount(idle), 2);
        assert_eq!(GetMenuItemID(idle, 1), 2);
        DestroyMenu(idle);
        for audio in [Audio::Live, Audio::Muted, Audio::Blocked, Audio::Deafened] {
            let menu = popup(Some(Call {
                revision: 1,
                audio,
                video: None,
            }));
            assert_eq!(GetMenuItemCount(menu), 7);
            for i in 0..3 {
                assert_eq!(GetMenuItemID(menu, 2 + i), 3 + i as u32);
            }
            let disabled = GetMenuState(menu, 3, MF_BYCOMMAND) & MF_GRAYED != 0;
            assert_eq!(disabled, matches!(audio, Audio::Blocked | Audio::Deafened));
            assert_eq!(GetMenuItemID(menu, 6), 2);
            DestroyMenu(menu);
        }
    }
}

#[test]
fn tray_labels_are_bounded_and_terminated() {
    assert_eq!(label::<4>("Mortcord"), [77, 111, 114, 0]);
    assert_eq!(label::<4>("Я"), [0x42f, 0, 0, 0]);
}

#[test]
fn tray_rejects_malformed_and_inconsistent_states() {
    for message in [
        "call:active",
        "tray:idle",
        "tray::on:on",
        "tray:1234567890abcde:on:on",
        "tray:1234567890abcdef0:on:on",
        "tray:1234567890abcdeF:on:on",
        "tray:1234567890abcdeg:on:on",
        "tray:+234567890abcdef:on:on",
        "tray:1234567890abcdef:on:on:leave",
        "tray:1234567890abcdef:on:on:",
        "tray:1234567890abcdef:on:on:camera:screen",
        "tray:1234567890abcdef:blocked:off:screen:camera",
        "tray:1234567890abcdef:on:on:stop-screen",
        "tray:1234567890abcdef:off:on:camera\0",
        "tray:1234567890abcdef:on:off:screen",
        "tray:1234567890abcdef:on:on\0",
        "tray:1234567890abcdef:on:off",
        "tray:1234567890abcdef:off:off",
        "tray:1234567890abcdef:off:blocked",
        "tray:1234567890abcdef:muted:on",
        "tray:1234567890abcdef:mic-on",
    ] {
        assert!(Call::parse(message).is_none(), "{message}");
    }
}

#[test]
fn tray_actions_are_explicit_and_never_enable_a_blocked_mic() {
    for (state, mic, sound) in [
        ("on:on", Some("mic-off"), "sound-off"),
        ("off:on", Some("mic-on"), "sound-off"),
        ("blocked:on", None, "sound-off"),
        ("blocked:off", None, "sound-on"),
    ] {
        let tag = "tray:0123456789abcdef";
        let call = Call::parse(&format!("{tag}:{state}")).unwrap();
        let select = |id| call.command(id, Duration::ZERO);
        assert_eq!(select(3), mic.map(|action| format!("{tag}:{action}")));
        assert_eq!(select(4), Some(format!("{tag}:{sound}")));
        assert_eq!(select(5), Some(format!("{tag}:leave")));
        assert!(call.command(3, MAX_MENU_AGE).is_none());
        assert!(call.command(5, MAX_MENU_AGE).is_none());
        for id in [-1, 0, 1, 2, 6, i32::MAX] {
            assert!(select(id).is_none());
        }
    }
}

#[test]
fn tray_can_only_silence_an_active_broadcast() {
    let tag = "tray:0123456789abcdef";
    let call = Call::parse(&format!("{tag}:on:on:screen-audio")).unwrap();
    let select = |id| call.command(id, Duration::ZERO);
    assert_eq!(select(5), Some(format!("{tag}:mute-screen")));
    assert_eq!(select(6), Some(format!("{tag}:stop-screen")));
    assert_eq!(select(7), Some(format!("{tag}:leave")));
    assert!(select(8).is_none());
    assert!(call.command(5, MAX_MENU_AGE).is_none());
    assert!(Call::parse(&format!("{tag}:on:on:camera:screen-audio")).is_none());
    unsafe {
        let menu = popup(Some(call));
        assert_eq!(GetMenuItemCount(menu), 9);
        DestroyMenu(menu);
    }
}

#[test]
fn tray_video_is_stop_only_and_bound_to_the_current_menu() {
    super::IN_CALL.set(true);
    let tag = "tray:0123456789abcdef";
    for (kind, title) in [("screen", "Показ экрана"), ("camera", "Камера включена")]
    {
        let old = GENERATION.get();
        update(&format!("{tag}:blocked:off:{kind}"));
        assert_ne!(GENERATION.get(), old);
        assert_eq!(
            tooltip(),
            format!("Mortcord · {title} · Звук и микрофон выключены")
        );
        let call = CALL.get().unwrap();
        let select = |id| call.command(id, Duration::ZERO);
        assert!(select(3).is_none());
        assert_eq!(select(4), Some(format!("{tag}:sound-on")));
        assert_eq!(select(5), Some(format!("{tag}:stop-{kind}")));
        assert_eq!(select(6), Some(format!("{tag}:leave")));
        assert!(select(7).is_none());
        assert!(call.command(5, MAX_MENU_AGE).is_none());
        unsafe {
            let menu = popup(Some(call));
            assert_eq!(GetMenuItemCount(menu), 8);
            assert_eq!(GetMenuItemID(menu, 4), 5);
            assert_eq!(GetMenuItemID(menu, 5), 6);
            DestroyMenu(menu);
        }
    }
    let old = GENERATION.get();
    update(&format!("{tag}:blocked:off"));
    assert_ne!(GENERATION.get(), old);
    assert_eq!(tooltip(), "Mortcord · Звук и микрофон выключены");
    update("tray:idle");
    super::IN_CALL.set(false);
}

#[test]
fn speech_follows_the_active_microphone_without_replacing_the_menu() {
    super::IN_CALL.set(true);
    assert_eq!(resource(), 1);
    assert!(!live_microphone());
    update("tray:0123456789abcdef:on:on");
    assert!(live_microphone());
    let menu = GENERATION.get();
    assert_eq!(resource(), 2);
    for invalid in [
        "tray:speech:fedcba9876543210:1",
        "tray:speech:0123456789abcdef:10",
        "tray:speech:0123456789abcdef:1:screen",
        "tray:speech:0123456789ABCDEf:1",
    ] {
        update(invalid);
        assert_eq!(resource(), 2);
    }
    for _ in 0..128 {
        update("tray:speech:0123456789abcdef:1");
        assert_eq!(resource(), 3);
        assert_eq!(tooltip(), "Mortcord · Вы говорите");
        update("tray:speech:0123456789abcdef:0");
        assert_eq!(resource(), 2);
    }
    assert_eq!(GENERATION.get(), menu);
    update("tray:speech:0123456789abcdef:1");
    update("tray:fedcba9876543210:off:on");
    update("tray:speech:fedcba9876543210:1");
    assert!(!live_microphone());
    assert_eq!(resource(), 4);
    assert!(!SPEAKING.get());
    update("tray:0123456789abcdef:blocked:off");
    assert_eq!(resource(), 5);
    assert!(!live_microphone());
    update("tray:idle");
    update("tray:speech:0123456789abcdef:1");
    assert_eq!(resource(), 1);
    super::IN_CALL.set(false);
}

#[test]
fn idle_icon_keeps_its_menu_when_window_opens_and_call_ends() {
    PRESENT.set(true);
    let menu = GENERATION.get();
    assert!(current_menu(menu));
    shown(window());
    assert!(!current_menu(menu));
    let idle = GENERATION.get();
    assert!(current_menu(idle));
    super::IN_CALL.set(true);
    update("tray:0123456789abcdef:on:on");
    assert!(!current_menu(idle));
    let active = GENERATION.get();
    update("tray:idle");
    super::IN_CALL.set(false);
    assert!(!current_menu(active));
    assert!(current_menu(GENERATION.get()));
    assert_eq!(resource(), 1);
    assert_eq!(tooltip(), "Mortcord");
    PRESENT.set(false);
}

#[test]
#[ignore = "Требуется рабочий стол Windows с Проводником"]
fn tray_shell_lifecycle() {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::RECT;

    // Отдельное тестовое окно. Удаляем только свой значок, не перезапуская Проводник.
    unsafe {
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            w!("STATIC"),
            null(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            null_mut(),
            null_mut(),
            GetModuleHandleW(null()),
            null(),
        );
        assert!(!hwnd.is_null());
        super::WINDOW.set(hwnd);
        let id = NOTIFYICONIDENTIFIER {
            cbSize: size_of::<NOTIFYICONIDENTIFIER>() as u32,
            hWnd: hwnd,
            uID: 1,
            ..Default::default()
        };
        let registered = || Shell_NotifyIconGetRect(&id, &mut RECT::default()) >= 0;
        init(hwnd);
        assert!(registered() && PRESENT.get());
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        shown(hwnd);
        assert!(registered());
        super::IN_CALL.set(true);
        update("tray:0123456789abcdef:on:on");
        update("tray:speech:0123456789abcdef:1");
        assert_eq!(resource(), 3);
        assert_ne!(Shell_NotifyIconW(NIM_DELETE, &icon(hwnd)), 0);
        assert!(!registered());
        recover(hwnd);
        assert!(registered() && !RETRYING.get());
        assert_eq!(resource(), 3);
        // Потерю значка без TaskbarCreated обнаруживаем при смене статуса.
        assert_ne!(Shell_NotifyIconW(NIM_DELETE, &icon(hwnd)), 0);
        update("tray:fedcba9876543210:off:on");
        assert!(registered());
        assert_eq!(resource(), 4);
        update("tray:idle");
        super::IN_CALL.set(false);
        assert!(registered() && current_menu(GENERATION.get()));
        NOTIFIED.set(true);
        hide(hwnd);
        assert!(registered() && IsWindowVisible(hwnd) == 0);
        recover(hwnd);
        assert!(registered() && IsWindowVisible(hwnd) == 0);
        remove(hwnd);
        retry(hwnd);
        assert!(!registered() && !PRESENT.get());
        super::WINDOW.set(null_mut());
        DestroyWindow(hwnd);
    }
}

#[test]
fn tray_ignores_stale_menus_and_updates_outside_calls() {
    let first = "tray:0123456789abcdef:off:on";
    update(first);
    assert!(CALL.get().is_none());
    super::IN_CALL.set(true);
    update(first);
    let generation = GENERATION.get();
    assert!(!current_menu(generation));
    PRESENT.set(true);
    assert!(current_menu(generation));
    shown(window());
    assert!(!current_menu(generation));
    let generation = GENERATION.get();
    update(first);
    assert!(current_menu(generation));
    update("tray:fedcba9876543210:off:on");
    assert!(!current_menu(generation));
    PRESENT.set(false);
    update("tray:idle");
    assert!(CALL.get().is_none());
    assert_eq!(tooltip(), "Mortcord");
    super::IN_CALL.set(false);
}
