use crate::{Engine, quote};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub(crate) const MAX_HEAD: usize = 8192;
const MAX_BODY: usize = 96 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);

// Один срок на все чтения заголовков и тела. Медленные фрагменты его не продлевают.
pub(crate) struct Deadline<'a>(&'a TcpStream, Instant);

impl<'a> Deadline<'a> {
    pub(crate) fn new(stream: &'a TcpStream) -> Self {
        Self(stream, Instant::now() + TIMEOUT)
    }

    fn remaining(&self) -> io::Result<Duration> {
        self.1
            .checked_duration_since(Instant::now())
            .filter(|t| !t.is_zero())
            .ok_or_else(|| io::ErrorKind::TimedOut.into())
    }
}

impl Read for Deadline<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.set_read_timeout(Some(self.remaining()?))?;
        self.0.read(buf)
    }
}

impl Write for Deadline<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.set_write_timeout(Some(self.remaining()?))?;
        self.0.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

// Порядок задаёт каскад. Собираем стили при компиляции, чтобы WebView загружал их одним запросом.
const STYLES: &str = concat!(
    include_str!("../web/style.css"),
    "\n",
    include_str!("../web/setup.css"),
    "\n",
    include_str!("../web/settings.css"),
    "\n",
    include_str!("../web/roles.css"),
    "\n",
    include_str!("../web/manage.css"),
    "\n",
    include_str!("../web/audio.css"),
    "\n",
    include_str!("../web/video.css"),
    "\n",
    include_str!("../web/mentions.css"),
    "\n",
    include_str!("../web/chat.css"),
    "\n",
    include_str!("../web/cards.css"),
    "\n",
    include_str!("../web/switcher.css"),
);

fn asset(path: &str) -> Option<(&'static str, &'static str)> {
    let path = path.split('?').next()?;
    Some(match path {
        "/" => ("text/html", include_str!("../web/index.html")),
        "/style.css" => ("text/css", STYLES),
        "/profile.js" => ("text/javascript", include_str!("../web/profile.js")),
        "/protocol.js" => ("text/javascript", include_str!("../web/protocol.js")),
        "/base64.js" => ("text/javascript", include_str!("../web/base64.js")),
        "/sealed.js" => ("text/javascript", include_str!("../web/sealed.js")),
        "/files.js" => ("text/javascript", include_str!("../web/files.js")),
        "/roles.js" => ("text/javascript", include_str!("../web/roles.js")),
        "/boot.js" => ("text/javascript", include_str!("../web/boot.js")),
        "/app.js" => ("text/javascript", include_str!("../web/app.js")),
        "/manage.js" => ("text/javascript", include_str!("../web/manage.js")),
        "/video.js" => ("text/javascript", include_str!("../web/video.js")),
        "/native-media.js" => ("text/javascript", include_str!("../web/native-media.js")),
        "/streamsound.js" => ("text/javascript", include_str!("../web/streamsound.js")),
        "/streamcodec.js" => ("text/javascript", include_str!("../web/streamcodec.js")),
        "/viewer.js" => ("text/javascript", include_str!("../web/viewer.js")),
        "/screenrelay.js" => ("text/javascript", include_str!("../web/screenrelay.js")),
        "/screencodec.js" => ("text/javascript", include_str!("../web/screencodec.js")),
        "/mentions.js" => ("text/javascript", include_str!("../web/mentions.js")),
        "/replies.js" => ("text/javascript", include_str!("../web/replies.js")),
        "/cards.js" => ("text/javascript", include_str!("../web/cards.js")),
        "/peek.js" => ("text/javascript", include_str!("../web/peek.js")),
        "/drafts.js" => ("text/javascript", include_str!("../web/drafts.js")),
        "/switcher.js" => ("text/javascript", include_str!("../web/switcher.js")),
        "/bookmarks.js" => ("text/javascript", include_str!("../web/bookmarks.js")),
        "/search.js" => ("text/javascript", include_str!("../web/search.js")),
        "/banner.js" => ("text/javascript", include_str!("../web/banner.js")),
        "/invitations.js" => ("text/javascript", include_str!("../web/invitations.js")),
        "/timeline.js" => ("text/javascript", include_str!("../web/timeline.js")),
        "/icons.js" => ("text/javascript", include_str!("../web/icons.js")),
        "/voice.js" => ("text/javascript", include_str!("../web/voice.js")),
        "/playback.js" => ("text/javascript", include_str!("../web/playback.js")),
        "/relay.js" => ("text/javascript", include_str!("../web/relay.js")),
        "/codec.js" => ("text/javascript", include_str!("../web/codec.js")),
        "/sounds.js" => ("text/javascript", include_str!("../web/sounds.js")),
        "/mic.js" => ("text/javascript", include_str!("../web/mic.js")),
        "/audio.js" => ("text/javascript", include_str!("../web/audio.js")),
        "/updates.js" => ("text/javascript", include_str!("../web/updates.js")),
        "/mark.svg" => ("image/svg+xml", include_str!("../web/mark.svg")),
        "/horizon.svg" => ("image/svg+xml", include_str!("../web/horizon.svg")),
        _ => return None,
    })
}

struct Request {
    path: String,
    token: Option<String>,
    body: String,
}

// Общие правила для двух HTTP/1.1 входов. Значения заимствуем из буфера,
// чтобы заголовок X-Mortcord не копировался в таблицу строк.
pub(crate) fn parse_headers(head: &str) -> Option<(&str, HashMap<String, &str>)> {
    let mut lines = head.strip_suffix("\r\n\r\n")?.split("\r\n");
    let start = lines.next()?;
    if !start.bytes().all(|c| (32..=126).contains(&c)) {
        return None;
    }
    let mut headers = HashMap::new();
    for line in lines {
        let (key, value) = line.split_once(':')?;
        if headers.len() >= 64
            || key.is_empty()
            || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            || value.chars().any(char::is_control)
            || headers
                .insert(key.to_ascii_lowercase(), value.trim_matches(' '))
                .is_some()
        {
            return None;
        }
    }
    let host = headers.get("host")?;
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-.:[]".contains(&b))
        || [
            "transfer-encoding",
            "content-encoding",
            "expect",
            "upgrade",
            "trailer",
        ]
        .iter()
        .any(|key| headers.contains_key(*key))
        || headers
            .get("content-length")
            .is_some_and(|s| s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    Some((start, headers))
}

pub(crate) fn text_request(headers: &HashMap<String, &str>) -> bool {
    // У старых клиентов заголовок может отсутствовать.
    headers.get("content-type").is_none_or(|value| {
        let mut fields = value.split(';');
        fields
            .next()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("text/plain"))
            && fields
                .next()
                .is_none_or(|s| s.trim().eq_ignore_ascii_case("charset=utf-8"))
            && fields.next().is_none()
    })
}

fn parse_at(mut input: impl BufRead, port: u16) -> Option<Request> {
    let mut raw = String::new();
    let mut bounded = input.by_ref().take(MAX_HEAD as u64);
    while !raw.ends_with("\r\n\r\n") {
        if bounded.read_line(&mut raw).ok()? == 0 {
            return None;
        }
    }
    let (line, headers) = parse_headers(&raw)?;
    let mut start = line.split(' ');
    let method = start.next()?;
    let path = start.next()?.to_owned();
    let host = *headers.get("host")?;
    if start.next()? != "HTTP/1.1"
        || start.next().is_some()
        || !path.starts_with('/')
        || (host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}"))
    {
        return None;
    }
    if method == "GET" {
        if headers.get("content-length").is_some_and(|s| *s != "0")
            || headers.contains_key("x-mortcord")
        {
            return None;
        }
        return Some(Request {
            path,
            token: None,
            body: String::new(),
        });
    }
    if method != "POST"
        || path != "/api"
        || *headers.get("origin")? != format!("http://{host}")
        || !text_request(&headers)
    {
        return None;
    }
    let token = *headers.get("x-mortcord")?;
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let size: usize = headers.get("content-length")?.parse().ok()?;
    if size == 0 || size > MAX_BODY {
        return None;
    }
    let mut data = vec![0; size];
    input.read_exact(&mut data).ok()?;
    Some(Request {
        path,
        token: Some(token.to_owned()),
        body: String::from_utf8(data).ok()?,
    })
}

fn reply(socket: TcpStream, status: &str, mime: &str, data: &str) -> io::Result<()> {
    let remote = crate::endpoint()
        .map(|origin| format!("{origin}/mortcord/v1"))
        .unwrap_or_default();
    let mut output = Deadline::new(&socket);
    let header = format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\nContent-Type: {mime}; charset=utf-8\r\n\
        Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n\
        Cross-Origin-Resource-Policy: same-origin\r\nPermissions-Policy: camera=(self), geolocation=(), display-capture=(self), microphone=(self)\r\n\
        Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'; media-src 'self' blob:; connect-src 'self' {remote} https://api.github.com/repos/nookie14883/mortcord/releases/latest; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'\r\n\r\n",
        data.len()
    );
    output.write_all(header.as_bytes())?;
    output.write_all(data.as_bytes())
}

pub fn serve(
    socket: TcpStream,
    app: Option<&Mutex<Engine>>,
    remote: Option<&str>,
) -> io::Result<()> {
    let Some(request) = parse_at(
        BufReader::new(Deadline::new(&socket)),
        socket.local_addr()?.port(),
    ) else {
        return reply(
            socket,
            "400 Bad Request",
            "text/plain",
            "Некорректный запрос",
        );
    };
    if request.path == "/client.json" {
        let version = env!("CARGO_PKG_VERSION");
        let address = remote.map_or("/api".to_owned(), |o| format!("{o}/mortcord/v1"));
        return reply(
            socket,
            "200 OK",
            "application/json",
            &format!(r#"{{"api":{},"version":"{version}"}}"#, quote(&address)),
        );
    }
    if let Some(token) = request.token {
        let Some(app) = app.filter(|_| remote.is_none()) else {
            return reply(
                socket,
                "404 Not Found",
                "text/plain",
                "Локальный API отключён",
            );
        };
        let mut fields = request.body.splitn(7, '\0');
        let op = fields.next().unwrap_or_default();
        let args: Vec<_> = fields.collect();
        if args.len() > 5 {
            return reply(socket, "400 Bad Request", "application/json", "{}");
        }
        let result = app
            .lock()
            .map_err(|_| io::Error::other("Ошибка состояния"))?
            .execute(&token, op, &args);
        return match result {
            Ok(data) => reply(socket, "200 OK", "application/json", &data),
            Err(msg) => reply(
                socket,
                "400 Bad Request",
                "application/json",
                &format!("{{\"error\":{}}}", quote(&msg)),
            ),
        };
    }
    match asset(&request.path) {
        Some((mime, data)) => reply(socket, "200 OK", mime, data),
        None => reply(socket, "404 Not Found", "text/plain", "Нет такой страницы"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn parse(input: impl BufRead) -> Option<Request> {
        parse_at(input, 4141)
    }
    #[test]
    fn separate_test_origin() {
        let test = post().replace("4141", "4142");
        assert!(parse_at(test.as_bytes(), 4142).is_some());
        assert!(parse(test.as_bytes()).is_none());
    }
    fn post() -> String {
        format!(
            "POST /api HTTP/1.1\r\nHost: localhost:4141\r\nOrigin: http://localhost:4141\r\nX-Mortcord: {}\r\nContent-Length: 5\r\n\r\nstate",
            "a".repeat(64)
        )
    }

    #[test]
    fn only_accept_local_same_origin_requests() {
        assert_eq!(parse(post().as_bytes()).unwrap().body, "state");
        for bad in [
            post().replace("localhost", "example.com"),
            post().replace("http://localhost", "http://example.com"),
            post().replace("X-Mortcord", "Other"),
            post().replace("Length: 5", "Length: 100000000"),
            post().replace("Length: 5", "Length: 6"),
            post().replace(
                "Content-Length",
                "Transfer-Encoding: chunked\r\nContent-Length",
            ),
        ] {
            assert!(parse(bad.as_bytes()).is_none());
        }
    }
    #[test]
    fn protocol_requires_one_unambiguous_request() {
        let valid = post().replace(
            "Content-Length",
            "Content-Type: text/plain;charset=UTF-8\r\nContent-Length",
        );
        assert!(parse(valid.as_bytes()).is_some());
        for bad in [
            valid.replace("text/plain;charset=UTF-8", "application/json"),
            valid.replace("text/plain;charset=UTF-8", "text/plain; charset=utf-16"),
            valid.replace("Length: 5", "Length: +5"),
            valid.replace("Host:", "Host :"),
            valid.replace("Origin:", "Host: localhost:4141\r\nOrigin:"),
            valid.replace("Origin:", "Content-Encoding: gzip\r\nOrigin:"),
            valid.replace("Origin:", "Expect: 100-continue\r\nOrigin:"),
            valid.replace("Origin:", "X: one\ntwo\r\nOrigin:"),
            valid.replace("Origin:", &format!("{}Origin:", "X-T: a\r\n".repeat(65))),
        ] {
            assert!(parse(bad.as_bytes()).is_none());
        }
        assert!(
            parse(
                b"GET / HTTP/1.1\r\nHost: localhost:4141\r\nContent-Length: 1\r\n\r\nx".as_slice()
            )
            .is_none()
        );
    }

    #[test]
    fn header_count_and_bytes_are_bounded_independently() {
        let mut valid = String::from("GET / HTTP/1.1\r\nHost: localhost:4141\r\n");
        for i in 0..63 {
            valid.push_str(&format!("X-{i}: ok\r\n"));
        }
        assert!(parse(format!("{valid}\r\n").as_bytes()).is_some());
        assert!(parse(format!("{valid}Another: ok\r\n\r\n").as_bytes()).is_none());
        let oversized = post().replace(
            "Origin:",
            &format!("Extra: {}\r\nOrigin:", "a".repeat(8192)),
        );
        assert!(parse(oversized.as_bytes()).is_none());
    }
    #[test]
    fn loads_one_embedded_stylesheet() {
        let (_, html) = asset("/").unwrap();
        assert_eq!(html.matches("rel=\"stylesheet\"").count(), 1);
        assert!(html.contains("href=\"/style.css\""));
        assert!(html.contains("src=\"/boot.js\""));
        assert!(asset("/boot.js").unwrap().1.contains("import('./app.js')"));
        let (mime, css) = asset("/style.css").unwrap();
        assert_eq!(mime, "text/css");
        assert!(css.starts_with(include_str!("../web/style.css")));
        assert!(css.contains(include_str!("../web/audio.css")));
        assert!(css.ends_with(include_str!("../web/switcher.css")));
    }

    #[test]
    fn cover_editor_is_embedded_and_available_for_retry() {
        let (mime, editor) = asset("/banner.js?retry=1").unwrap();
        assert_eq!(mime, "text/javascript");
        assert_eq!(editor, include_str!("../web/banner.js"));
        assert_eq!(asset("/banner.js"), Some((mime, editor)));
        assert!(asset("/unknown.js?retry=1").is_none());
    }

    #[test]
    fn serves_only_embedded_assets() {
        assert!(asset("/?profile=2").is_some());
        assert!(asset("/search.js").is_some());
        assert!(asset("/bookmarks.js").is_some());
        assert!(asset("/data/mortcord.log").is_none());
        assert!(asset("/../src/main.rs").is_none());
    }
}
