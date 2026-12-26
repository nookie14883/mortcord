//! Только HKCU и только по команде пользователя. Чужое назначение не заменяем.
use crate::desktop::wide;
use std::{
    io,
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::{
    Win32::{
        Foundation::*,
        System::Registry::*,
        UI::Shell::{SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify},
    },
    core::{PCWSTR, w},
};

const ROOT: PCWSTR = w!("Software\\Classes\\mortcord");
const COMMAND: PCWSTR = w!("shell\\open\\command");
const OWNER: PCWSTR = w!("Mortcord.Handler");
const PROTOCOL: PCWSTR = w!("URL Protocol");
const DESCRIPTION: &str = "URL:Mortcord Invitation";

fn check(status: WIN32_ERROR) -> io::Result<()> {
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(status as i32))
    }
}

struct Key(HKEY);
impl Drop for Key {
    fn drop(&mut self) {
        unsafe {
            RegCloseKey(self.0);
        }
    }
}

impl Key {
    fn open(root: HKEY, path: PCWSTR) -> io::Result<Option<Self>> {
        let mut key = null_mut();
        let code = unsafe { RegOpenKeyExW(root, path, 0, KEY_READ, &mut key) };
        if code == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        check(code)?;
        Ok(Some(Self(key)))
    }

    fn matches(&self, name: PCWSTR, value: &str) -> bool {
        let expected = wide(value.as_ref());
        let mut buf = vec![0u16; expected.len()];
        let mut size = (buf.len() * 2) as u32;
        let code = unsafe {
            RegGetValueW(
                self.0,
                null(),
                name,
                RRF_RT_REG_SZ,
                null_mut(),
                buf.as_mut_ptr().cast(),
                &mut size,
            )
        };
        code == ERROR_SUCCESS && size as usize == expected.len() * 2 && buf == expected
    }

    fn shape(&self, children: u32, values: u32) -> bool {
        let (mut n, mut m) = (0, 0);
        let code = unsafe {
            RegQueryInfoKeyW(
                self.0,
                null_mut(),
                null_mut(),
                null(),
                &mut n,
                null_mut(),
                null_mut(),
                &mut m,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
            )
        };
        code == ERROR_SUCCESS && (n, m) == (children, values)
    }

    fn ours(&self, command: &str) -> io::Result<bool> {
        if !self.shape(1, 3)
            || !self.matches(OWNER, "1")
            || !self.matches(PROTOCOL, "")
            || !self.matches(null(), DESCRIPTION)
        {
            return Ok(false);
        }
        for path in [w!("shell"), w!("shell\\open")] {
            if !Self::open(self.0, path)?.is_some_and(|k| k.shape(1, 0)) {
                return Ok(false);
            }
        }
        Ok(Self::open(self.0, COMMAND)?
            .is_some_and(|k| k.shape(0, 1) && k.matches(null(), command)))
    }

    fn set(&self, sub: PCWSTR, name: PCWSTR, value: &str) -> io::Result<()> {
        let value = wide(value.as_ref());
        check(unsafe {
            RegSetKeyValueW(
                self.0,
                sub,
                name,
                REG_SZ,
                value.as_ptr().cast(),
                (value.len() * 2) as u32,
            )
        })
    }

    fn create(command: &str) -> io::Result<()> {
        let mut handle = null_mut();
        let mut disposition = 0;
        check(unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                ROOT,
                0,
                null(),
                REG_OPTION_NON_VOLATILE,
                KEY_READ | KEY_WRITE,
                null(),
                &mut handle,
                &mut disposition,
            )
        })?;
        let key = Self(handle);
        if disposition != REG_CREATED_NEW_KEY {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        // URL Protocol записывается последним, уже после команды запуска.
        let result = key
            .set(null(), OWNER, "1")
            .and_then(|_| key.set(null(), null(), DESCRIPTION))
            .and_then(|_| key.set(COMMAND, null(), command))
            .and_then(|_| key.set(null(), PROTOCOL, ""));
        if result.is_err() {
            let _ = key.remove();
        }
        result
    }

    fn remove(self) -> io::Result<()> {
        // Только известные ключи, без рекурсивного удаления дерева.
        for sub in [COMMAND, w!("shell\\open"), w!("shell")] {
            let result = unsafe { RegDeleteKeyW(self.0, sub) };
            if result != ERROR_FILE_NOT_FOUND {
                check(result)?;
            }
        }
        drop(self);
        check(unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, ROOT) })
    }
}

fn command(exe: &Path) -> io::Result<String> {
    let path = exe
        .to_str()
        .filter(|s| exe.is_absolute() && !s.contains(['"', '%', '\0']))
        .ok_or(io::ErrorKind::InvalidInput)?;
    Ok(format!(r#""{path}" --invite "%1""#))
}

fn apply(action: &str) -> io::Result<&'static str> {
    let expected = command(&std::env::current_exe()?)?;
    let enabled = if let Some(key) = Key::open(HKEY_CURRENT_USER, ROOT)? {
        if !key.ours(&expected)? {
            return Ok("invites:conflict");
        }
        if action != "disable" {
            return Ok("invites:enabled");
        }
        key.remove()?;
        false
    } else {
        if Key::open(HKEY_CLASSES_ROOT, w!("mortcord"))?.is_some() {
            return Ok("invites:conflict");
        }
        if action != "enable" {
            return Ok("invites:disabled");
        }
        Key::create(&expected)?;
        true
    };
    unsafe {
        SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, null(), null());
    }
    Ok(if enabled {
        "invites:enabled"
    } else {
        "invites:disabled"
    })
}

pub(super) fn handle(action: &str) -> &'static str {
    if crate::endpoint().is_none() || !matches!(action, "status" | "enable" | "disable") {
        return "invites:error";
    }
    apply(action).unwrap_or("invites:error")
}

#[test]
fn handler_quotes_the_executable_and_a_single_argument() {
    assert_eq!(
        command(Path::new(r"C:\Мой чат\Mortcord.exe")).unwrap(),
        r#""C:\Мой чат\Mortcord.exe" --invite "%1""#
    );
    for path in [
        "Mortcord.exe",
        r"C:\a%1\Mortcord.exe",
        r#"C:\a"b\Mortcord.exe"#,
    ] {
        assert!(command(Path::new(path)).is_err());
    }
}
