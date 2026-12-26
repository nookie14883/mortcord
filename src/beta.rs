//! Dedicated Windows beta API. Only the local TLS proxy may forward requests.
//! Desktop assets, the CLI and the local development API are never served here.
use crate::{Engine, privacy, quote};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const BIND: &str = "127.0.0.1:47831";
const ORIGIN: &str = "http://127.0.0.1:4141";
const MAX_BODY: usize = 65536;
const DEADLINE: Duration = Duration::from_secs(5);

pub fn init_owner() -> io::Result<()> {
    if crate::endpoint().is_none() {
        return Err(io::Error::other("Нужна отдельная сборка для беты"));
    }
    let dir = crate::desktop::data_dir(&std::env::current_exe()?);
    std::fs::create_dir_all(&dir)?;
    let profile = privacy::desktop_reply(&dir, crate::endpoint(), "identity:bind")?;
    let (master, _) = profile.split_once(':').ok_or(io::ErrorKind::InvalidData)?;
    let auth = privacy::sha256(master.as_bytes())?;
    let verifier = privacy::sha256(auth.as_bytes())?;
    // Upload ONLY this verifier. It is not accepted as a bearer token.
    std::fs::File::create_new(dir.join("owner.sha256"))?.write_all(verifier.as_bytes())
}

struct Window {
    start: Instant,
    normal: u32,
    registrations: u32,
    chunks: u32,
}

impl Window {
    fn new(start: Instant) -> Self {
        Self {
            start,
            normal: 0,
            registrations: 0,
            chunks: 0,
        }
    }
}

#[derive(Default)]
struct Limits {
    clients: HashMap<IpAddr, Window>,
}
impl Limits {
    fn allow(&mut self, ip: IpAddr, op: &str, now: Instant) -> bool {
        let span = Duration::from_secs(10);
        if self.clients.len() >= 1024 {
            self.clients
                .retain(|_, v| now.duration_since(v.start) < span);
            if self.clients.len() >= 1024 && !self.clients.contains_key(&ip) {
                return false;
            }
        }
        let row = self.clients.entry(ip).or_insert_with(|| Window::new(now));
        if now.duration_since(row.start) >= span {
            *row = Window::new(now);
        }
        // 5 МиБ — 160 фрагментов. Передача не должна прерывать голос и опрос чата.
        if matches!(op, "file_put" | "file_get") {
            row.chunks = row.chunks.saturating_add(1);
            return row.chunks <= 640;
        }
        row.normal = row.normal.saturating_add(1);
        let startup = matches!(op, "start" | "join_server");
        if startup {
            row.registrations = row.registrations.saturating_add(1);
        }
        row.normal <= 180 && (!startup || row.registrations <= 10)
    }
}

struct Head {
    ip: IpAddr,
    post: Option<(String, usize)>,
}

fn read_head(input: &mut impl BufRead) -> Option<Head> {
    let mut raw = String::new();
    let mut bounded = input.take(8192);
    while !raw.ends_with("\r\n\r\n") {
        if bounded.read_line(&mut raw).ok()? == 0 {
            return None;
        }
    }
    let mut lines = raw.strip_suffix("\r\n\r\n")?.split("\r\n");
    let options = match lines.next()? {
        "OPTIONS /mortcord/v1 HTTP/1.1" => true,
        "POST /mortcord/v1 HTTP/1.1" => false,
        _ => return None,
    };
    let mut headers = HashMap::new();
    for line in lines {
        let (k, v) = line.split_once(':')?;
        if k.is_empty()
            || !k.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            || v.chars().any(|c| c.is_control())
            || headers.insert(k.to_ascii_lowercase(), v.trim()).is_some()
        {
            return None;
        }
    }
    if headers.get("origin")? != &ORIGIN
        || headers.get("x-forwarded-proto")? != &"https"
        || headers.contains_key("transfer-encoding")
        || headers.contains_key("expect")
    {
        return None;
    }
    // Caddy replaces untrusted X-Forwarded-* headers at the first public hop.
    let ip = headers.get("x-forwarded-for")?.parse().ok()?;
    if options {
        return (headers.get("access-control-request-method")? == &"POST")
            .then_some(Head { ip, post: None });
    }
    let token = headers.get("x-mortcord")?;
    let size = headers.get("content-length")?.parse::<usize>().ok()?;
    if token.len() != 64
        || !token.bytes().all(|c| c.is_ascii_hexdigit())
        || !(1..=MAX_BODY).contains(&size)
    {
        return None;
    }
    Some(Head {
        ip,
        post: Some((token.to_string(), size)),
    })
}

fn reply(mut conn: TcpStream, status: &str, body: &str) -> io::Result<()> {
    let version = env!("CARGO_PKG_VERSION");
    write!(
        conn,
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\
        Content-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n\
        Access-Control-Allow-Origin: {ORIGIN}\r\nAccess-Control-Allow-Methods: POST\r\n\
        Access-Control-Allow-Headers: X-Mortcord, Content-Type\r\nAccess-Control-Max-Age: 0\r\n\
        Access-Control-Expose-Headers: X-Mortcord-Version\r\nX-Mortcord-Version: {version}\r\n\
        X-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\n\r\n",
        body.len()
    )?;
    conn.write_all(body.as_bytes())
}

struct Deadline<'a>(&'a TcpStream, Instant);
impl Read for Deadline<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let left = self
            .1
            .checked_duration_since(Instant::now())
            .ok_or(io::ErrorKind::TimedOut)?;
        self.0.set_read_timeout(Some(left))?;
        self.0.read(buf)
    }
}

fn handle(conn: TcpStream, engine: &Mutex<Engine>, limits: &Mutex<Limits>) -> io::Result<()> {
    const BUSY: &str = r#"{"error":"Слишком много запросов. Подождите 10 секунд."}"#;
    conn.set_write_timeout(Some(DEADLINE))?;
    let mut input = BufReader::new(Deadline(&conn, Instant::now() + DEADLINE));
    let Some(head) = read_head(&mut input) else {
        return reply(conn, "400 Bad Request", "{}");
    };
    let Some((token, size)) = head.post else {
        return reply(conn, "204 No Content", "");
    };
    let mut data = vec![0; size];
    input.read_exact(&mut data)?;
    let body = std::str::from_utf8(&data).map_err(|_| io::ErrorKind::InvalidData)?;
    let mut fields = body.splitn(7, '\0');
    let op = fields.next().unwrap_or_default();
    let mut args: Vec<_> = fields.collect();
    if !limits
        .lock()
        .map_err(|_| io::ErrorKind::Other)?
        .allow(head.ip, op, Instant::now())
    {
        return reply(conn, "429 Too Many Requests", BUSY);
    }
    if args.len() > 5 || op.len() > 32 || op.is_empty() {
        return reply(conn, "400 Bad Request", "{}");
    }
    let verifier = privacy::sha256(token.as_bytes())?;
    // Keep presence and voice heartbeats live, but do not resend avatars and
    // the whole message history on every idle tick.
    let last = if op == "state" && args.last().is_some_and(|s| s.starts_with("if-")) {
        let tag = &args.pop().unwrap()[3..];
        if tag.len() != 64 || !tag.bytes().all(|c| c.is_ascii_hexdigit()) {
            return reply(conn, "400 Bad Request", "{}");
        }
        Some(tag)
    } else {
        None
    };
    let result = engine
        .lock()
        .map_err(|_| io::ErrorKind::Other)?
        .execute(&verifier, op, &args);
    match result {
        Ok(data)
            if op == "state"
                && last.is_some()
                && last == Some(privacy::sha256(data.as_bytes())?.as_str()) =>
        {
            reply(conn, "200 OK", r#"{"same":true}"#)
        }
        Ok(data) => reply(conn, "200 OK", &data),
        Err(msg) => reply(
            conn,
            "400 Bad Request",
            &format!(r#"{{"error":{}}}"#, quote(&msg)),
        ),
    }
}

pub fn start(dir: &Path) -> io::Result<Arc<Mutex<Engine>>> {
    let listener = Arc::new(TcpListener::bind(BIND)?);
    let owner = std::fs::read_to_string(dir.join("owner.sha256"))?;
    let mut engine = Engine::open_beta(&dir.join("state/mortcord.secure"), owner.trim())?;
    engine.enable_files(&dir.join("state").join("attachments"))?;
    let engine = Arc::new(Mutex::new(engine));
    Engine::start_file_cleanup(&engine)?;
    let limits = Arc::new(Mutex::new(Limits::default()));
    for _ in 0..6 {
        let (listener, engine, limits) = (listener.clone(), engine.clone(), limits.clone());
        std::thread::Builder::new().spawn(move || {
            for socket in listener.incoming().flatten() {
                let _ = handle(socket, &engine, &limits);
            }
        })?;
    }
    Ok(engine)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_proxy_https_and_desktop_origin() {
        let data = format!(
            "POST /mortcord/v1 HTTP/1.1\r\nOrigin: {ORIGIN}\r\nX-Mortcord: {}\r\nX-Forwarded-Proto: https\r\nX-Forwarded-For: 192.0.2.1\r\nContent-Length: 5\r\n\r\n",
            "a".repeat(64)
        );
        assert!(read_head(&mut data.as_bytes()).is_some());
        for bad in [
            data.replace("https", "http"),
            data.replace("4141", "4142"),
            data.replace("v1", "v1?x"),
            data.replace("Length: 5", "Length: 65537"),
            data.replace("Length: 5", "Length: 5\r\nContent-Length: 1"),
            data.replace("Length: 5", "Length: 5\r\nTransfer-Encoding: chunked"),
            data.replace("192.0.2.1", "unknown"),
        ] {
            assert!(read_head(&mut bad.as_bytes()).is_none());
        }
    }
    #[test]
    fn independent_ip_quotas_expire() {
        let mut l = Limits::default();
        let now = Instant::now();
        let ip = "192.0.2.10".parse().unwrap();
        for _ in 0..10 {
            assert!(l.allow(ip, "start", now));
        }
        assert!(!l.allow(ip, "join_server", now));
        for _ in 0..640 {
            assert!(l.allow(ip, "file_put", now));
        }
        assert!(!l.allow(ip, "file_get", now));
        assert!(l.allow(ip, "state", now));
        assert!(l.allow("192.0.2.11".parse().unwrap(), "start", now));
        assert!(l.allow(ip, "start", now + Duration::from_secs(10)));
        assert!(l.allow(ip, "file_get", now + Duration::from_secs(10)));
    }
    #[test]
    fn consistent_sha256_hex() {
        assert_eq!(
            privacy::sha256(b"abc").unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
