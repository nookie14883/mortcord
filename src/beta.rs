//! Dedicated Windows beta API. Only the local TLS proxy may forward requests.
//! Desktop assets, the CLI and the local development API are never served here.
use crate::{
    Engine,
    http::{Deadline, MAX_HEAD, parse_headers, text_request},
    privacy, quote,
};
use std::collections::{HashMap, VecDeque};
use std::hash::{BuildHasher, RandomState};
use std::io::{self, Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const BIND: &str = "127.0.0.1:47831";
const ORIGIN: &str = "http://127.0.0.1:4141";
const MAX_BODY: usize = 65536;
const SIGNUPS_PER_HOUR: usize = 6;
const HOUR: Duration = Duration::from_secs(3600);
const REQUEST_WINDOW: Duration = Duration::from_secs(10);
const MAX_CLIENTS: usize = 1024;

pub fn init_owner() -> io::Result<()> {
    if crate::endpoint().is_none() {
        return Err(io::Error::other("Нужна отдельная сборка для беты"));
    }
    let dir = crate::desktop::data_dir(&std::env::current_exe()?);
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("owner.sha256");
    if path.try_exists()? {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    let profile = privacy::desktop_reply(&dir, crate::endpoint(), "identity:bind")?;
    let (master, _) = profile.split_once(':').ok_or(io::ErrorKind::InvalidData)?;
    let auth = privacy::sha256(master.as_bytes())?;
    let verifier = privacy::sha256(auth.as_bytes())?;
    // Upload ONLY this verifier. It is not accepted as a bearer token.
    std::fs::File::create_new(path)?.write_all(verifier.as_bytes())
}

struct Window {
    start: Instant,
    posts: u32,
    preflights: u32,
    normal: u32,
    registrations: u32,
    chunks: u32,
    media: u32,
    video: u32,
}

impl Window {
    fn new(start: Instant) -> Self {
        Self {
            start,
            posts: 0,
            preflights: 0,
            normal: 0,
            registrations: 0,
            chunks: 0,
            media: 0,
            video: 0,
        }
    }
}

#[derive(Default)]
struct Limits {
    // Метки действуют только для квот этого экземпляра службы.
    // Не используем их для авторизации и не записываем на диск.
    tags: RandomState,
    last_prune: Option<Instant>,
    clients: HashMap<u64, Window>,
    // Успешные регистрации живут только в памяти. Не зависят от короткого
    // окна запросов, которое сбрасывается каждые 10 секунд.
    signups: VecDeque<(u64, Instant)>,
}
impl Limits {
    fn tag(&self, ip: IpAddr) -> u64 {
        self.tags.hash_one(ip.to_canonical())
    }

    fn prune(&mut self, now: Instant) {
        self.clients
            .retain(|_, row| now.duration_since(row.start) < REQUEST_WINDOW);
        self.prune_signups(now);
        self.last_prune = Some(now);
    }

    fn prune_signups(&mut self, now: Instant) {
        while self
            .signups
            .front()
            .is_some_and(|(_, at)| now.duration_since(*at) >= HOUR)
        {
            self.signups.pop_front();
        }
    }

    fn signup_delay(&mut self, ip: IpAddr, now: Instant) -> Option<u64> {
        self.prune_signups(now);
        let tag = self.tag(ip);
        let mut matching = self.signups.iter().filter(|(key, _)| *key == tag);
        let (_, first) = matching.next()?;
        (matching.count() + 1 >= SIGNUPS_PER_HOUR)
            .then(|| HOUR.as_secs() - now.duration_since(*first).as_secs())
    }

    fn record_signup(&mut self, ip: IpAddr, now: Instant) {
        // Профиль создаётся только один раз за всё время работы службы.
        // Очередь не может быть больше общего числа профилей установки.
        if self.signups.len() < crate::engine::BETA_PROFILES {
            self.signups.push_back((self.tag(ip), now));
        }
    }

    fn window(&mut self, ip: IpAddr, now: Instant) -> Option<&mut Window> {
        let tag = self.tag(ip);
        let full = self.clients.len() >= MAX_CLIENTS && !self.clients.contains_key(&tag);
        if full
            || self
                .last_prune
                .is_none_or(|at| now.duration_since(at) >= REQUEST_WINDOW)
        {
            self.prune(now);
        }
        if full && self.clients.len() >= MAX_CLIENTS {
            return None;
        }
        let row = self.clients.entry(tag).or_insert_with(|| Window::new(now));
        if now.duration_since(row.start) >= REQUEST_WINDOW {
            *row = Window::new(now);
        }
        Some(row)
    }

    fn admit_head<T>(&mut self, head: &Head<T>, now: Instant) -> bool {
        let Some(row) = self.window(head.ip, now) else {
            return false;
        };
        // Отдельные счётчики до выделения буфера. OPTIONS не расходует квоту звонка.
        let counter = if head.post.is_some() {
            &mut row.posts
        } else {
            &mut row.preflights
        };
        *counter = counter.saturating_add(1);
        *counter <= 820
    }

    fn allow(&mut self, ip: IpAddr, op: &str, now: Instant) -> bool {
        let Some(row) = self.window(ip, now) else {
            return false;
        };
        if matches!(op, "voice_media" | "voice_fallback") {
            row.media = row.media.saturating_add(1);
            return row.media <= 600;
        }
        if op == "voice_video" {
            row.video = row.video.saturating_add(1);
            return row.video <= 450;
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

struct Head<T = String> {
    ip: IpAddr,
    post: Option<(T, usize)>,
    page: Option<bool>,
}

fn parse_head(raw: &[u8]) -> Option<Head<&str>> {
    let (line, headers) = parse_headers(std::str::from_utf8(raw).ok()?)?;
    if matches!(
        line,
        "GET /mortcord/v1 HTTP/1.1" | "GET /mortcord/v1?open.js HTTP/1.1"
    ) {
        if *headers.get("x-forwarded-proto")? != "https"
            || headers.contains_key("x-mortcord")
            || headers.contains_key("authorization")
            || headers.get("content-length").is_some_and(|s| *s != "0")
        {
            return None;
        }
        return Some(Head {
            ip: headers.get("x-forwarded-for")?.parse().ok()?,
            post: None,
            page: Some(line.contains("?open.js")),
        });
    }
    let options = match line {
        "OPTIONS /mortcord/v1 HTTP/1.1" => true,
        "POST /mortcord/v1 HTTP/1.1" => false,
        _ => return None,
    };
    if *headers.get("origin")? != ORIGIN
        || *headers.get("x-forwarded-proto")? != "https"
        || !text_request(&headers)
    {
        return None;
    }
    // Caddy replaces untrusted X-Forwarded-* headers at the first public hop.
    let ip = headers.get("x-forwarded-for")?.parse().ok()?;
    if options {
        if headers.contains_key("x-mortcord")
            || headers.get("content-length").is_some_and(|s| *s != "0")
            || headers
                .get("access-control-request-headers")
                .is_some_and(|v| {
                    v.split(',').any(|s| {
                        !s.trim().eq_ignore_ascii_case("x-mortcord")
                            && !s.trim().eq_ignore_ascii_case("content-type")
                    })
                })
        {
            return None;
        }
        return (*headers.get("access-control-request-method")? == "POST").then_some(Head {
            ip,
            post: None,
            page: None,
        });
    }
    let token = *headers.get("x-mortcord")?;
    let size = headers.get("content-length")?.parse::<usize>().ok()?;
    if token.len() != 64
        || !token.bytes().all(|c| c.is_ascii_hexdigit())
        || !(1..=MAX_BODY).contains(&size)
    {
        return None;
    }
    Some(Head {
        ip,
        post: Some((token, size)),
        page: None,
    })
}

enum Admission {
    Invalid,
    Limited,
    Accepted(Head),
}

fn admit(raw: &[u8], limits: &Mutex<Limits>) -> io::Result<Admission> {
    let Some(head) = parse_head(raw) else {
        return Ok(Admission::Invalid);
    };
    if !limits
        .lock()
        .map_err(|_| io::ErrorKind::Other)?
        .admit_head(&head, Instant::now())
    {
        return Ok(Admission::Limited);
    }
    // Не тратим ресурсы на вычисление хеша до проверки заголовков и квоты.
    let post = match head.post {
        Some((token, size)) => Some((privacy::sha256(token.as_bytes())?, size)),
        None => None,
    };
    Ok(Admission::Accepted(Head {
        ip: head.ip,
        post,
        page: head.page,
    }))
}

// Единственный буфер вместо BufReader и копии всех строк. В том же пакете
// может прийти начало тела, его оставляем для последующего read_exact.
fn read_head<'a>(
    input: &mut impl Read,
    buffer: &'a mut [u8; MAX_HEAD],
    limits: &Mutex<Limits>,
) -> io::Result<(Admission, &'a [u8])> {
    let mut used: usize = 0;
    let mut end = None;
    while used < buffer.len() {
        let start = used.saturating_sub(3);
        match input.read(&mut buffer[used..]) {
            Ok(0) => break,
            Ok(n) => used += n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
        if let Some(i) = buffer[start..used]
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
        {
            end = Some(start + i + 4);
            break;
        }
    }
    let (raw, body) = buffer[..used].split_at_mut(end.unwrap_or(used));
    let result = admit(raw, limits);
    raw.fill(0);
    std::hint::black_box(raw);
    Ok((result?, body))
}

fn reply(socket: TcpStream, status: &str, body: &str) -> io::Result<()> {
    respond(socket, status, body, None)
}

fn respond(
    socket: TcpStream,
    status: &str,
    body: &str,
    retry_after: Option<u64>,
) -> io::Result<()> {
    let version = env!("CARGO_PKG_VERSION");
    let length = if status.starts_with("204 ") {
        String::new()
    } else {
        format!("Content-Length: {}\r\n", body.len())
    };
    let retry = retry_after
        .map(|seconds| format!("Retry-After: {seconds}\r\n"))
        .unwrap_or_default();
    let header = format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\n{length}{retry}\
        Content-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n\
        Access-Control-Allow-Origin: {ORIGIN}\r\nAccess-Control-Allow-Methods: POST\r\n\
        Access-Control-Allow-Headers: X-Mortcord, Content-Type\r\nAccess-Control-Max-Age: 300\r\n\
        Access-Control-Expose-Headers: X-Mortcord-Version\r\nX-Mortcord-Version: {version}\r\n\
        X-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\n\r\n",
    );
    let mut conn = Deadline::new(&socket);
    conn.write_all(header.as_bytes())?;
    conn.write_all(body.as_bytes())
}

fn handle(conn: TcpStream, engine: &Mutex<Engine>, limits: &Mutex<Limits>) -> io::Result<()> {
    const BUSY: &str = r#"{"error":"Слишком много запросов. Подождите 10 секунд."}"#;
    let mut input = Deadline::new(&conn);
    let mut buffer = [0; MAX_HEAD];
    let (admission, body) = read_head(&mut input, &mut buffer, limits)?;
    let head = match admission {
        Admission::Invalid => return reply(conn, "400 Bad Request", "{}"),
        Admission::Limited => return respond(conn, "429 Too Many Requests", BUSY, Some(10)),
        Admission::Accepted(head) => head,
    };
    if let Some(script) = head.page {
        let (mime, body) = if script {
            ("text/javascript", include_str!("../web/open.js"))
        } else {
            ("text/html", include_str!("../web/join.html"))
        };
        let mut out = Deadline::new(&conn);
        let headers = format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\nContent-Type: {mime}; charset=utf-8\r\n\
             Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n\
             Permissions-Policy: microphone=(), camera=(), geolocation=()\r\n\
             Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\n\r\n",
            body.len()
        );
        out.write_all(headers.as_bytes())?;
        return out.write_all(body.as_bytes());
    }
    let Some((verifier, size)) = head.post else {
        return reply(conn, "204 No Content", "");
    };
    let mut data = vec![0; size];
    body.chain(input).read_exact(&mut data)?;
    let Ok(body) = std::str::from_utf8(&data) else {
        return reply(conn, "400 Bad Request", "{}");
    };
    let mut fields = body.splitn(7, '\0');
    let op = fields.next().unwrap_or_default();
    let mut args: Vec<_> = fields.collect();
    if !limits
        .lock()
        .map_err(|_| io::ErrorKind::Other)?
        .allow(head.ip, op, Instant::now())
    {
        return respond(conn, "429 Too Many Requests", BUSY, Some(10));
    }
    if args.len() > 5
        || op.len() > 32
        || op.is_empty()
        || !op.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
    {
        return reply(conn, "400 Bad Request", "{}");
    }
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
    let result = {
        // Одна блокировка движка на проверку, создание и учёт. Параллельные
        // запросы не могут одновременно занять последнее место. Во время
        // записи журнала остальные подключения могут проверять сетевые квоты.
        let mut engine = engine.lock().map_err(|_| io::ErrorKind::Other)?;
        let signup = op == "start" && engine.needs_signup_slot(&verifier);
        if signup {
            let delay = limits
                .lock()
                .map_err(|_| io::ErrorKind::Other)?
                .signup_delay(head.ip, Instant::now());
            if let Some(seconds) = delay {
                drop(engine);
                return respond(
                    conn,
                    "429 Too Many Requests",
                    r#"{"error":"С этого адреса уже создано 6 профилей за час. Попробуйте позже."}"#,
                    Some(seconds),
                );
            }
        }
        let result = engine.execute(&verifier, op, &args);
        if signup && result.is_ok() {
            limits
                .lock()
                .map_err(|_| io::ErrorKind::Other)?
                .record_signup(head.ip, Instant::now());
        }
        result
    };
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
    let owner = crate::files::read_config(&dir.join("owner.sha256"), 128)?;
    let mut engine = Engine::open_beta(&dir.join("state/mortcord.secure"), owner.trim())?;
    engine.enable_files(&dir.join("state").join("attachments"))?;
    let engine = Arc::new(Mutex::new(engine));
    let limits = Arc::new(Mutex::new(Limits::default()));
    let cleanup = Arc::clone(&limits);
    Engine::start_file_cleanup(&engine, move || {
        if let Ok(mut limits) = cleanup.lock() {
            limits.prune(Instant::now());
        }
    })?;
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

    fn post(token: &str) -> String {
        format!(
            "POST /mortcord/v1 HTTP/1.1\r\nHost: chat.example.org\r\nOrigin: {ORIGIN}\r\nX-Mortcord: {token}\r\nX-Forwarded-Proto: https\r\nX-Forwarded-For: 192.0.2.1\r\nContent-Length: 5\r\n\r\n"
        )
    }

    #[test]
    fn only_proxy_https_and_desktop_origin() {
        let data = post(&"a".repeat(64));
        assert!(parse_head(data.as_bytes()).is_some());
        for bad in [
            data.replace("https", "http"),
            data.replace("4141", "4142"),
            data.replace("v1", "v1?x"),
            data.replace("Length: 5", "Length: 65537"),
            data.replace("Length: 5", "Length: 5\r\nContent-Length: 1"),
            data.replace("Length: 5", "Length: 5\r\nTransfer-Encoding: chunked"),
            data.replace("192.0.2.1", "unknown"),
        ] {
            assert!(parse_head(bad.as_bytes()).is_none());
        }
    }

    #[test]
    fn only_verifier_survives_header_admission() {
        let token = "aB".repeat(32);
        let head = post(&token);
        let data = format!("{head}state");
        let limits = Mutex::new(Limits::default());
        let mut buffer = [0; MAX_HEAD];
        for split in head.len() - 3..=data.len() {
            let (first, rest) = data.as_bytes().split_at(split);
            let mut input = first.chain(rest);
            let (admission, prefix) = read_head(&mut input, &mut buffer, &limits).unwrap();
            let Admission::Accepted(head_info) = admission else {
                panic!()
            };
            let (verifier, size) = head_info.post.unwrap();
            assert_eq!(size, 5);
            assert!(verifier == privacy::sha256(token.as_bytes()).unwrap());
            let mut body = [0; 5];
            prefix.chain(input).read_exact(&mut body).unwrap();
            assert_eq!(&body, b"state");
            assert!(buffer[..head.len()].iter().all(|&b| b == 0));
        }
        for bad in [
            head.replace("https", "http"),
            head.replace("Length: 5", "Length: 5\r\nX-Mortcord: duplicate"),
            head.trim_end().to_owned(),
        ] {
            let (result, _) = read_head(&mut bad.as_bytes(), &mut buffer, &limits).unwrap();
            assert!(matches!(result, Admission::Invalid));
            assert!(buffer[..bad.len()].iter().all(|&b| b == 0));
        }
        limits
            .lock()
            .unwrap()
            .clients
            .values_mut()
            .next()
            .unwrap()
            .posts = 820;
        let (result, _) = read_head(&mut head.as_bytes(), &mut buffer, &limits).unwrap();
        assert!(matches!(result, Admission::Limited));
        assert!(buffer[..head.len()].iter().all(|&b| b == 0));
    }

    #[test]
    fn preflight_is_limited_to_the_desktop_protocol() {
        let request = format!(
            "OPTIONS /mortcord/v1 HTTP/1.1\r\nHost: chat.example.org\r\nOrigin: {ORIGIN}\r\nX-Forwarded-Proto: https\r\nX-Forwarded-For: 192.0.2.1\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: Content-Type, X-Mortcord\r\n\r\n"
        );
        assert!(parse_head(request.as_bytes()).unwrap().post.is_none());
        for bad in [
            request.replace("Host: chat.example.org\r\n", ""),
            request.replace("X-Mortcord", "X-Other"),
            request.replace("POST", "GET"),
            request.replace("Host:", "Content-Length: 1\r\nHost:"),
        ] {
            assert!(parse_head(bad.as_bytes()).is_none());
        }
    }

    #[test]
    fn ingress_quotas_are_separate_and_use_one_entry_per_ip() {
        let mut limits = Limits::default();
        let now = Instant::now();
        let ip = "192.0.2.10".parse().unwrap();
        let preflight: Head = Head {
            ip,
            post: None,
            page: None,
        };
        let post = Head {
            page: None,
            ip: "::ffff:192.0.2.10".parse().unwrap(),
            post: Some(("a".repeat(64), 5)),
        };
        for _ in 0..820 {
            assert!(limits.admit_head(&preflight, now));
        }
        assert!(!limits.admit_head(&preflight, now));
        assert!(limits.admit_head(&post, now));
        assert_eq!(limits.clients.len(), 1);
        assert!(limits.admit_head(&preflight, now + Duration::from_secs(10)));
    }

    #[test]
    fn quota_tags_expire_on_requests_and_idle_cleanup() {
        let mut limits = Limits::default();
        let first = "192.0.2.10".parse().unwrap();
        let mapped = "::ffff:192.0.2.10".parse().unwrap();
        let second = "2001:db8::1".parse().unwrap();
        let now = Instant::now();
        let at = |s| now + Duration::from_secs(s);
        assert!(limits.allow(first, "start", now));
        limits.record_signup(mapped, now);
        assert_eq!(limits.tag(first), limits.tag(mapped));
        assert_eq!(limits.signups[0].0, limits.tag(first));
        assert!(limits.allow(second, "state", at(9)));
        assert_eq!(limits.clients.len(), 2);
        assert!(limits.allow(second, "state", at(10)));
        assert_eq!(limits.clients.len(), 1);
        assert_eq!(limits.clients[&limits.tag(second)].normal, 2);
        limits.prune(at(3599));
        assert!(limits.clients.is_empty());
        assert_eq!(limits.signups.len(), 1);
        limits.prune(at(3600));
        assert!(limits.signups.is_empty());
    }

    #[test]
    fn full_quota_table_reclaims_expired_tags_before_the_next_sweep() {
        let mut limits = Limits::default();
        let now = Instant::now();
        let later = now + Duration::from_secs(9);
        let first = "192.0.2.10".parse().unwrap();
        let next = "192.0.2.11".parse().unwrap();
        assert!(limits.allow(first, "state", now));
        for i in 1..MAX_CLIENTS {
            let ip = IpAddr::from([0x2001, 0xdb8, 0, 0, 0, 0, 0, i as u16]);
            assert!(limits.allow(ip, "state", later));
        }
        assert!(!limits.allow(next, "state", later));
        assert!(limits.allow(next, "state", now + REQUEST_WINDOW));
        assert_eq!(limits.clients.len(), MAX_CLIENTS);
        assert!(!limits.clients.contains_key(&limits.tag(first)));
    }

    #[test]
    fn successful_signups_use_a_rolling_hour_and_do_not_limit_join_or_presence() {
        let mut limits = Limits::default();
        let ip = "192.0.2.10".parse().unwrap();
        let mapped = "::ffff:192.0.2.10".parse().unwrap();
        let now = Instant::now();
        // Проверка без подтверждения создания профиля не расходует место.
        for _ in 0..10 {
            assert_eq!(limits.signup_delay(ip, now), None);
        }
        for i in 0..SIGNUPS_PER_HOUR {
            let t = now + Duration::from_secs(i as u64);
            assert_eq!(limits.signup_delay(ip, t), None);
            limits.record_signup(mapped, t);
        }
        let later = now + Duration::from_secs(30);
        assert_eq!(limits.signup_delay(ip, later), Some(3570));
        assert!(limits.allow(mapped, "join_server", later));
        assert!(limits.allow(ip, "state", later));
        assert_eq!(
            limits.signup_delay("192.0.2.11".parse().unwrap(), later),
            None
        );
        assert_eq!(limits.signup_delay(mapped, now + HOUR), None);
        limits.record_signup(ip, now + HOUR);
        assert_eq!(limits.signup_delay(ip, now + HOUR), Some(1));
        assert_eq!(limits.signup_delay(ip, now + HOUR + HOUR), None);
        assert!(limits.signups.is_empty());
    }

    #[test]
    fn video_does_not_charge_audio_or_normal_requests() {
        let mut limits = Limits::default();
        let ip = "192.0.2.10".parse().unwrap();
        let now = Instant::now();
        for _ in 0..450 {
            assert!(limits.allow(ip, "voice_video", now));
        }
        assert!(!limits.allow("::ffff:192.0.2.10".parse().unwrap(), "voice_video", now));
        for _ in 0..600 {
            assert!(limits.allow(ip, "voice_media", now));
        }
        for _ in 0..180 {
            assert!(limits.allow(ip, "state", now));
        }
        assert!(limits.allow(ip, "voice_video", now + Duration::from_secs(10)));
    }

    #[test]
    fn relay_uses_a_separate_ip_quota_but_keeps_the_overall_post_limit() {
        let mut limits = Limits::default();
        let ip = "192.0.2.10".parse().unwrap();
        let now = Instant::now();
        let request = Head {
            page: None,
            ip,
            post: Some(("a".repeat(64), 15 * 1024)),
        };
        for _ in 0..600 {
            assert!(limits.admit_head(&request, now));
            assert!(limits.allow(ip, "voice_media", now));
        }
        assert!(!limits.allow("::ffff:192.0.2.10".parse().unwrap(), "voice_media", now));
        assert!(!limits.allow(ip, "voice_fallback", now));
        assert!(limits.allow("192.0.2.11".parse().unwrap(), "voice_media", now));
        for _ in 0..180 {
            assert!(limits.admit_head(&request, now));
            assert!(limits.allow(ip, "state", now));
        }
        assert!(!limits.allow(ip, "state", now));
        for _ in 0..40 {
            assert!(limits.admit_head(&request, now));
            assert!(limits.allow(ip, "file_put", now));
        }
        assert!(!limits.admit_head(&request, now));
        assert!(limits.allow(ip, "voice_media", now + Duration::from_secs(10)));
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
