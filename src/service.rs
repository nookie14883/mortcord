//! Windows SCM entry point. The service does not serve the WebView UI.
mod route;

use std::ffi::c_void;
use std::io;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use windows_sys::{Win32::System::Services::*, core::w};

static STOP: AtomicBool = AtomicBool::new(false);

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
        // Refuse to serve if this account cannot protect and reopen its data.
        // The probe is constant and contains no credentials or user information.
        let probe = root.join("state/protection.check");
        if !probe.try_exists()? {
            use std::io::Write;
            let record = crate::privacy::encode_record("Mortcord Beta v1")?;
            let mut file = std::fs::File::create_new(&probe)?;
            file.write_all(record.as_bytes())?;
            file.sync_all()?;
        }
        if crate::privacy::decode_record(&std::fs::read_to_string(probe)?)? != "Mortcord Beta v1" {
            return Err(io::ErrorKind::InvalidData.into());
        }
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
                std::fs::write(root.join("state/route.status"), &status)?;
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
