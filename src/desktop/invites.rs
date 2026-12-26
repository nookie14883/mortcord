//! Приглашение не попадает в URL WebView, локальный HTTP или файлы.
//! Обработчик Windows передаёт его в основной процесс и сразу завершается.
mod registry;

use super::{CLASS, activate, webview, window};
use std::{
    cell::{Cell, RefCell},
    ffi::OsString,
    io,
    os::windows::ffi::OsStringExt,
    path::Path,
    process::Command,
    ptr::null,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*,
    System::{DataExchange::COPYDATASTRUCT, Threading::*},
    UI::WindowsAndMessaging::*,
};

pub(super) const DELIVER: u32 = WM_APP + 5;
const TAG: usize = 0x4d434931;
const MAX_PACKET: usize = 4096;
const ERROR: &str =
    "Не удалось открыть приглашение. Откройте Mortcord и вставьте ссылку через «Войти на сервер».";
thread_local! {
    static READY: Cell<bool> = const { Cell::new(false) };
    static PENDING: RefCell<Option<String>> = const { RefCell::new(None) };
}

fn valid(link: &str) -> bool {
    let Some((code, key)) = link
        .strip_prefix("mortcord://join/#")
        .and_then(|s| s.split_once('.'))
    else {
        return false;
    };
    code.len() == 32
        && key.len() == 64
        && code
            .bytes()
            .chain(key.bytes())
            .all(|b| b.is_ascii_hexdigit())
}

fn argument(mut args: impl Iterator<Item = OsString>) -> io::Result<String> {
    let link = args
        .next()
        .and_then(|s| s.into_string().ok())
        .ok_or_else(|| io::Error::other(ERROR))?;
    if args.next().is_some() || !valid(&link) {
        return Err(io::Error::other(ERROR));
    }
    Ok(link)
}

fn owner(hwnd: HWND, exe: &Path) -> Option<u32> {
    let mut pid = 0;
    let mut buffer = vec![0u16; 32768];
    let mut len = buffer.len() as u32;
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid);
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let ok = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut len);
        CloseHandle(process);
        if ok == 0 {
            return None;
        }
    }
    let path = OsString::from_wide(&buffer[..len as usize]);
    path.eq_ignore_ascii_case(exe.as_os_str()).then_some(pid)
}

fn forward(hwnd: HWND, pid: u32, link: &str) -> io::Result<()> {
    let message = crate::privacy::encode_record(link)?;
    if message.len() > MAX_PACKET {
        return Err(io::Error::other(ERROR));
    }
    let data = COPYDATASTRUCT {
        dwData: TAG,
        cbData: message.len() as u32,
        lpData: message.as_ptr().cast_mut().cast(),
    };
    let mut accepted = 0;
    let ok = unsafe {
        AllowSetForegroundWindow(pid);
        SendMessageTimeoutW(
            hwnd,
            WM_COPYDATA,
            0,
            (&raw const data) as LPARAM,
            SMTO_ABORTIFHUNG | SMTO_BLOCK | SMTO_ERRORONEXIT,
            4000,
            &mut accepted,
        )
    };
    if ok == 0 || accepted != 1 {
        return Err(io::Error::other(ERROR));
    }
    Ok(())
}

pub(crate) fn launch() -> io::Result<()> {
    let link = argument(std::env::args_os().skip(2))?;
    if registry::handle("status") != "invites:enabled" {
        return Err(io::Error::other(ERROR));
    }
    let exe = std::env::current_exe()?;
    let until = Instant::now() + Duration::from_secs(12);
    let mut child = None;
    loop {
        let hwnd = unsafe { FindWindowW(CLASS, null()) };
        if !hwnd.is_null() {
            let pid = owner(hwnd, &exe).ok_or_else(|| io::Error::other(ERROR))?;
            return forward(hwnd, pid, &link);
        }
        if Instant::now() >= until {
            return Err(io::Error::other(ERROR));
        }
        // Ссылка остаётся только в аргументах короткоживущего обработчика.
        let app = match &mut child {
            Some(app) => app,
            None => child.insert(Command::new(&exe).spawn()?),
        };
        if app.try_wait()?.is_some() {
            return Err(io::Error::other(ERROR));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

// WM_COPYDATA передаётся синхронно. Windows освобождает буфер сразу после возврата.
pub(super) unsafe fn receive(lp: LPARAM) -> LRESULT {
    if lp == 0 || unsafe { InSendMessage() } == 0 {
        return 0;
    }
    let data = unsafe { &*(lp as *const COPYDATASTRUCT) };
    if data.dwData != TAG
        || data.lpData.is_null()
        || !(1..=MAX_PACKET).contains(&(data.cbData as usize))
        || registry::handle("status") != "invites:enabled"
        || PENDING.with_borrow(Option::is_some)
    {
        return 0;
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(data.lpData.cast::<u8>(), data.cbData as usize) };
    let Ok(packet) = std::str::from_utf8(bytes) else {
        return 0;
    };
    let Ok(link) = crate::privacy::decode_record(packet) else {
        return 0;
    };
    if !valid(&link) || unsafe { PostMessageW(window(), DELIVER, 0, 0) } == 0 {
        return 0;
    }
    PENDING.replace(Some(link));
    1
}

pub(super) fn navigating() {
    READY.set(false);
}

pub(super) fn handle(command: &str) -> Option<&'static str> {
    if command == "ready" {
        READY.set(true);
        if PENDING.with_borrow(Option::is_some) {
            unsafe {
                PostMessageW(window(), DELIVER, 0, 0);
            }
        }
        return None;
    }
    let result = registry::handle(command);
    if result == "invites:disabled" {
        PENDING.take();
    }
    Some(result)
}

pub(super) fn deliver() {
    if !PENDING.with_borrow(Option::is_some) {
        return;
    }
    activate(window());
    if READY.get()
        && let Some(link) = PENDING.take()
        && !webview::post_invite(&link)
    {
        PENDING.replace(Some(link));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_single_full_invitation_is_accepted() {
        let code = "c".repeat(32);
        let key = "a".repeat(64);
        let link = format!("mortcord://join/#{code}.{key}");
        assert!(argument([OsString::from(&link)].into_iter()).is_ok());
        assert!(argument([OsString::from(&link), OsString::from("--server")].into_iter()).is_err());
        for invalid in [
            link.replace("join/", "join?"),
            link.replace("mortcord:", "https:"),
            link.replace('#', "%23"),
            link.replace(&key, ""),
            link.replace(&code, "0"),
            link.replace(&key, &"z".repeat(64)),
            format!("{link} "),
            format!("{link}\n"),
        ] {
            assert!(!valid(&invalid));
        }
    }
}
