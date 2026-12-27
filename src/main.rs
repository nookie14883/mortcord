#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

#[cfg(windows)]
mod beta;
#[cfg(windows)]
mod desktop;
mod engine;
mod files;
mod http;
mod privacy;
mod roles;
#[cfg(windows)]
mod service;
mod voice;

use engine::Engine;
use std::fmt::Write;
use std::io;
use std::net::TcpListener;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;

// Only the desktop release may contact its compiled-in endpoint. Never read
// addresses from invitation codes, user-controlled files or query strings.
fn endpoint() -> Option<&'static str> {
    option_env!("MORTCORD_BETA_ORIGIN").filter(|origin| {
        origin.strip_prefix("https://").is_some_and(|host| {
            !host.is_empty()
                && host
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-:".contains(&c))
        })
    })
}

fn quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' | '\\' => {
                out.push('\\');
                out.push(c);
            }
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '\r' => out.push_str("\\r"),
            '\u{0}'..='\u{1f}' => write!(&mut out, "\\u{:04x}", c as u32).unwrap(),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

fn start_server(data: &Path, desktop: bool, port: u16) -> io::Result<Option<Arc<Mutex<Engine>>>> {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))?;
    std::fs::create_dir_all(data)?;
    let remote = desktop.then(endpoint).flatten();
    // В сетевом режиме локальный HTTP отдаёт только встроенный интерфейс.
    let engine = if remote.is_some() {
        None
    } else {
        let path = if desktop {
            privacy::protected_journal(data)?
        } else {
            data.join("mortcord.log")
        };
        let mut engine = Engine::open(&path)?;
        engine.enable_files(&data.join("attachments"))?;
        let engine = Arc::new(Mutex::new(engine));
        Engine::start_file_cleanup(&engine, || {})?;
        Some(engine)
    };
    // The local client sends one request per connection. Bound concurrent readers.
    let listener = Arc::new(listener);
    let workers = if remote.is_some() { 4 } else { 8 };
    for _ in 0..workers {
        let engine = engine.clone();
        let listener = listener.clone();
        thread::Builder::new().spawn(move || {
            for socket in listener.incoming().flatten() {
                let _ = http::serve(socket, engine.as_deref(), remote);
            }
        })?;
    }
    Ok(engine)
}

fn main() -> io::Result<()> {
    #[cfg(debug_assertions)]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--test-ui")) {
        let _engine = start_server(Path::new("data"), false, 4142)?;
        loop {
            thread::park();
        }
    }
    #[cfg(windows)]
    match std::env::args_os()
        .nth(1)
        .as_deref()
        .and_then(|s| s.to_str())
    {
        Some("--service") => return service::run(),
        Some("--invite") => {
            return desktop::open_invite().inspect_err(|err| desktop::alert(&err.to_string()));
        }
        Some("--after-update") if endpoint().is_some() => {
            return desktop::restart().inspect_err(|err| desktop::alert(&err.to_string()));
        }
        Some("--init-owner") => return beta::init_owner(),
        Some("--test-beta") if cfg!(debug_assertions) => {
            let _app = beta::start(Path::new("."))?;
            loop {
                thread::park();
            }
        }
        _ => {}
    }
    #[cfg(windows)]
    if std::env::args_os().nth(1).is_none() {
        return desktop::run().inspect_err(|err| desktop::alert(&err.to_string()));
    }
    if std::env::args_os().skip(1).any(|arg| arg != "--server") {
        return Err(io::Error::other("Использование: mortcord [--server]"));
    }
    let _engine = start_server(Path::new("data"), false, 4141)?;
    println!("Mortcord   http://127.0.0.1:4141   (Ctrl+C для остановки)");
    loop {
        thread::park();
    }
}

#[test]
fn json_string_escapes_control_characters() {
    assert_eq!(quote("Я\t\"\\\u{1}\n"), "\"Я\\t\\\"\\\\\\u0001\\n\"");
}
