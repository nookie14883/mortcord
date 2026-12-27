//! Windows SCM entry point. The service does not serve the WebView UI.
mod access;
mod route;

use std::ffi::c_void;
use std::io::{self, Write};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use windows_sys::{Win32::System::Services::*, core::w};

static STOP: AtomicBool = AtomicBool::new(false);

fn prepare_storage(state: &Path) -> io::Result<std::fs::File> {
    let guard = crate::files::hold_state_dir(state)?;
    let probe = state.join("protection.check");
    let journal = state.join("mortcord.secure");
    // У установленной службы пропажа журнала требует восстановления из копии.
    // Новую пару создаём только при первой настройке.
    let installed = probe.try_exists()?;
    if installed != journal.try_exists()? {
        return Err(io::ErrorKind::NotFound.into());
    }
    if !installed {
        let record = crate::privacy::encode_record("Mortcord Beta v1")?;
        std::fs::File::create_new(&journal)?;
        let mut file = std::fs::File::create_new(&probe)?;
        file.write_all(record.as_bytes())?;
        file.sync_all()?;
    }
    let record = crate::files::read_config(&probe, 4096)?;
    if crate::privacy::decode_record(&record)? != "Mortcord Beta v1" {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(guard)
}

fn save_route_status(state: &Path, status: &str) -> io::Result<()> {
    let mut file = crate::files::open_state(&state.join("route.status"))?;
    file.set_len(0)?;
    file.write_all(status.as_bytes())
}

unsafe extern "system" fn control(code: u32, _: u32, _: *mut c_void, _: *mut c_void) -> u32 {
    match code {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => STOP.store(true, Ordering::Release),
        SERVICE_CONTROL_INTERROGATE => (),
        _ => return 120,
    }
    0
}

unsafe extern "system" fn service_main(_: u32, _: *mut *mut u16) {
    // The dispatcher owns the status handle for the duration of service_main.
    let handle =
        unsafe { RegisterServiceCtrlHandlerExW(w!("MortcordBeta"), Some(control), null()) };
    if handle.is_null() {
        return;
    }
    let report = |state, err| {
        let status = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: state,
            dwControlsAccepted: if state == SERVICE_RUNNING {
                SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
            } else {
                0
            },
            dwWin32ExitCode: err,
            dwWaitHint: if matches!(state, SERVICE_START_PENDING | SERVICE_STOP_PENDING) {
                15000
            } else {
                0
            },
            ..Default::default()
        };
        unsafe { SetServiceStatus(handle, &status) };
    };
    report(SERVICE_START_PENDING, 0);
    let result = (|| -> io::Result<()> {
        let exe = std::env::current_exe()?;
        let root = exe.parent().ok_or(io::ErrorKind::NotFound)?;
        let _root_guard = crate::files::hold_state_dir(root)?;
        access::verify(root, &exe)?;
        let state = root.join("state");
        let _guard = prepare_storage(&state)?;
        let engine = crate::beta::start(root)?;
        report(SERVICE_RUNNING, 0);
        // Optional proxy setup is an administrator's choice in the service folder.
        // Never take routing instructions from an API request or a remote client.
        let mut retry = 0;
        if root.join("route.host").is_file() {
            loop {
                let status = match route::activate(root) {
                    Ok(status) => status.to_owned(),
                    Err(err) => format!(
                        "unavailable-{:?}-{}",
                        err.kind(),
                        err.raw_os_error().unwrap_or_default()
                    ),
                };
                save_route_status(&state, &status)?;
                if !status.starts_with("unavailable-ConnectionRefused") || retry >= 5 {
                    break;
                }
                retry += 1;
                for _ in 0..20 {
                    if STOP.load(Ordering::Acquire) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
                if STOP.load(Ordering::Acquire) {
                    break;
                }
            }
        }
        while !STOP.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(250));
        }
        report(SERVICE_STOP_PENDING, 0);
        drop(engine.lock());
        Ok(())
    })();
    report(
        SERVICE_STOPPED,
        result
            .err()
            .map_or(0, |e| e.raw_os_error().unwrap_or(13) as u32),
    );
}

pub fn run() -> io::Result<()> {
    let list = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: w!("MortcordBeta").cast_mut(),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW {
            lpServiceName: null_mut(),
            lpServiceProc: None,
        },
    ];
    // Both entries remain live until the dispatcher returns on shutdown.
    if unsafe { StartServiceCtrlDispatcherW(list.as_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn directory(label: &str) -> std::path::PathBuf {
        let id = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("storage-{label}-{id}"));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn service_retains_state_and_requires_existing_journal_on_restart() {
        let state = directory("restart");
        let journal = state.join("mortcord.secure");
        let guard = prepare_storage(&state).unwrap();
        assert!(journal.is_file());
        assert!(fs::rename(&state, state.with_extension("moved")).is_err());
        drop(guard);
        drop(prepare_storage(&state).unwrap());
        fs::rename(&journal, state.join("copy.secure")).unwrap();
        assert!(prepare_storage(&state).is_err());
        assert!(!journal.exists());
        fs::remove_dir_all(state).unwrap();
    }

    #[test]
    fn state_files_reject_hard_links_without_modifying_other_files() {
        let state = directory("links");
        let other = state.join("untouched");
        fs::write(&other, "a".repeat(64)).unwrap();
        let config = state.join("owner.sha256");
        fs::hard_link(&other, &config).unwrap();
        assert!(crate::files::read_config(&config, 128).is_err());
        fs::hard_link(&other, state.join("route.status")).unwrap();
        assert!(save_route_status(&state, "present").is_err());
        let journal = state.join("mortcord.secure");
        fs::hard_link(&other, &journal).unwrap();
        assert!(crate::files::open_state(&journal).is_err());
        assert!(crate::Engine::open_beta(&journal, &"a".repeat(64)).is_err());
        assert_eq!(fs::read_to_string(other).unwrap(), "a".repeat(64));
        fs::remove_dir_all(state).unwrap();
    }

    #[test]
    fn config_reads_are_bounded_and_status_is_replaced() {
        let state = directory("config");
        save_route_status(&state, "unavailable").unwrap();
        save_route_status(&state, "present").unwrap();
        let path = state.join("route.status");
        assert_eq!(crate::files::read_config(&path, 7).unwrap(), "present");
        assert!(crate::files::read_config(&path, 6).is_err());
        fs::remove_dir_all(state).unwrap();
    }
}
