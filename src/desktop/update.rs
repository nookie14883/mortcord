//! Загрузка выполняется в рабочем потоке. Состояние и подтверждение принадлежат окну.
use super::{CONFIRM_UPDATE, github, install, wide, window};
use std::cell::RefCell;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::thread::{self, JoinHandle};
use windows_sys::{Win32::UI::WindowsAndMessaging::*, core::w};

const INSTALLED: &str = env!("CARGO_PKG_VERSION");
const PROMPT_ERROR: &str = "Не удалось показать подтверждение Windows. Установка отменена.";
type Download = Result<Vec<u8>, &'static str>;

pub(super) fn newer(version: &str) -> bool {
    fn parts(version: &str) -> impl Iterator<Item = u32> + '_ {
        version.split('.').filter_map(|s| s.parse().ok())
    }
    github::valid_version(version) && parts(version).cmp(parts(INSTALLED)).is_gt()
}

struct Package {
    version: String,
    size: usize,
    hash: String,
}

impl Package {
    fn parse(value: &str) -> Option<Self> {
        let (version, rest) = value.split_once(':')?;
        let (size, hash) = rest.split_once(':')?;
        if !newer(version)
            || !(1..=8).contains(&size.len())
            || size.starts_with('0')
            || !size.bytes().all(|c| c.is_ascii_digit())
            || hash.len() != 64
            || !hash.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return None;
        }
        let size = size.parse().ok()?;
        (1..=16 * 1024 * 1024).contains(&size).then(|| Self {
            version: version.into(),
            size,
            hash: hash.to_ascii_lowercase(),
        })
    }

    fn verify(&self, bytes: Vec<u8>) -> Download {
        if bytes.len() != self.size
            || crate::privacy::sha256(&bytes).ok().as_ref() != Some(&self.hash)
        {
            return Err("SHA-256 или размер не совпадает. Установка заблокирована.");
        }
        if !install::x64(&bytes) {
            return Err("Ожидалось приложение для Windows x64.");
        }
        Ok(bytes)
    }
}

enum State {
    Idle,
    Downloading {
        version: String,
        size: usize,
        received: Arc<AtomicUsize>,
        worker: JoinHandle<Download>,
    },
    Ready {
        version: String,
        bytes: Vec<u8>,
        pending: bool,
    },
    Error(&'static str),
}

thread_local! {
    static STATE: RefCell<State> = const { RefCell::new(State::Idle) };
}

impl State {
    fn begin(package: Package) -> Self {
        let received = Arc::new(AtomicUsize::new(0));
        // Отмена и закрытие окна освобождают единственную постоянную ссылку.
        let progress = Arc::downgrade(&received);
        let version = package.version.clone();
        let size = package.size;
        let worker = thread::Builder::new().spawn(move || {
            let bytes = github::download(&package.version, size, |n| {
                let Some(counter) = progress.upgrade() else {
                    return false;
                };
                counter.store(n, Ordering::Relaxed);
                true
            })?;
            package.verify(bytes)
        });
        match worker {
            Ok(worker) => Self::Downloading {
                version,
                size,
                received,
                worker,
            },
            Err(_) => Self::Error("Не удалось начать загрузку."),
        }
    }

    fn command(&mut self, command: &str) -> String {
        if let Self::Downloading { worker, .. } = self
            && worker.is_finished()
            && let Self::Downloading {
                version, worker, ..
            } = std::mem::replace(self, Self::Idle)
        {
            *self = match worker
                .join()
                .unwrap_or(Err("Не удалось загрузить обновление."))
            {
                Ok(bytes) => Self::Ready {
                    version,
                    bytes,
                    pending: false,
                },
                Err(e) => Self::Error(e),
            };
        }
        if !matches!(self, Self::Ready { pending: true, .. }) {
            if command == "cancel" {
                *self = Self::Idle;
            } else if let Some(value) = command.strip_prefix("download:")
                && !matches!(self, Self::Downloading { .. })
            {
                *self = match Package::parse(value) {
                    Some(package) => Self::begin(package),
                    None => Self::Error("Некорректные данные релиза."),
                };
            } else if let Some(requested) = command.strip_prefix("install:")
                && let Self::Ready {
                    version, pending, ..
                } = self
                && requested == version
                && !window().is_null()
            {
                // Не запускаем модальный цикл MessageBox внутри обработчика WebView2.
                if unsafe { PostMessageW(window(), CONFIRM_UPDATE, 0, 0) } == 0 {
                    *self = Self::Error(PROMPT_ERROR);
                } else {
                    *pending = true;
                }
            }
        }
        match self {
            Self::Idle => "update:idle".into(),
            Self::Downloading {
                version,
                size,
                received,
                ..
            } => format!(
                "update:downloading:{version}:{}:{size}",
                received.load(Ordering::Relaxed)
            ),
            Self::Ready {
                version,
                pending: true,
                ..
            } => format!("update:installing:{version}"),
            Self::Ready { version, .. } => format!("update:ready:{version}"),
            Self::Error(message) => format!("update:error:{message}"),
        }
    }
}

pub(super) fn handle(command: &str) -> String {
    if install::destination().is_none() {
        return "update:unavailable".into();
    }
    STATE.with_borrow_mut(|s| s.command(command))
}

pub(super) fn confirm() {
    let Some(version) = STATE.with_borrow(|s| match s {
        State::Ready {
            version,
            pending: true,
            ..
        } => Some(version.clone()),
        _ => None,
    }) else {
        return;
    };
    let message = format!(
        "Установить Mortcord {version} и перезапустить приложение?\n\nПрофиль и настройки сохранятся."
    );
    let text = wide(message.as_ref());
    let response = unsafe {
        MessageBoxW(
            window(),
            text.as_ptr(),
            w!("Обновление Mortcord"),
            MB_OKCANCEL | MB_ICONINFORMATION | MB_DEFBUTTON2,
        )
    };
    STATE.with_borrow_mut(|s| {
        if let State::Ready {
            version: current,
            bytes,
            pending,
        } = s
            && *pending
            && *current == version
        {
            if response == 0 {
                *s = State::Error(PROMPT_ERROR);
            } else if response != IDOK || window().is_null() {
                *pending = false;
            } else if super::call_active() {
                *s = State::Error("Сначала выйдите из голосового канала.");
            } else if let Err(message) = install::apply(current, bytes) {
                *s = State::Error(message);
            } else if !super::close_after_update() {
                *s = State::Error("Обновление установлено. Закройте окно Mortcord вручную.");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_newer_bounded_official_build_can_be_requested() {
        let hash = "a".repeat(64);
        let valid = format!("99.1.0:123:{hash}");
        assert!(Package::parse(&valid).is_some());
        for v in [INSTALLED, "0.1.0", "9.01.1", "1.2.3/../", "9.2.1:4"] {
            assert!(Package::parse(&format!("{v}:123:{hash}")).is_none());
        }
        for size in ["0", "-1", "16777217", "2.3", "", "0123", "000000123"] {
            assert!(Package::parse(&format!("99.1.0:{size}:{hash}")).is_none());
        }
        assert!(Package::parse(&valid[0..valid.len() - 1]).is_none());
        assert!(Package::parse(&valid.replace('a', "g")).is_none());
        let p = Package::parse(&valid).unwrap();
        assert!(p.verify(vec![0; 123]).is_err());
    }

    #[test]
    fn download_cannot_install_or_change_version_without_a_ready_package() {
        let mut state = State::Idle;
        assert_eq!(state.command("install:99.1.0"), "update:idle");
        state = State::Ready {
            version: "99.1.0".into(),
            bytes: vec![],
            pending: false,
        };
        assert_eq!(state.command("install:99.1.1"), "update:ready:99.1.0");
        assert_eq!(state.command("cancel"), "update:idle");
        assert_eq!(state.command("install:99.1.0"), "update:idle");
    }

    #[test]
    fn confirmation_keeps_the_same_package_until_windows_responds() {
        let mut state = State::Ready {
            version: "99.1.0".into(),
            bytes: vec![1],
            pending: true,
        };
        for command in ["cancel", "download:invalid", "install:99.1.1", "status"] {
            assert_eq!(state.command(command), "update:installing:99.1.0");
        }
    }
}
