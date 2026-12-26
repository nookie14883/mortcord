use crate::{Engine, quote};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::Mutex;
use std::time::Duration;

const MAX_HEAD: u64 = 8192;
const MAX_BODY: usize = 96 * 1024;

fn asset(path: &str) -> Option<(&'static str, &'static str)> {
    let path = path.split('?').next()?;
    Some(match path {
        "/" => ("text/html", include_str!("../web/index.html")),
        "/style.css" => ("text/css", include_str!("../web/style.css")),
        "/setup.css" => ("text/css", include_str!("../web/setup.css")),
        "/profile.js" => ("text/javascript", include_str!("../web/profile.js")),
        "/sealed.js" => ("text/javascript", include_str!("../web/sealed.js")),
        "/files.js" => ("text/javascript", include_str!("../web/files.js")),
        "/roles.js" => ("text/javascript", include_str!("../web/roles.js")),
        "/roles.css" => ("text/css", include_str!("../web/roles.css")),
        "/app.js" => ("text/javascript", include_str!("../web/app.js")),
        "/icons.js" => ("text/javascript", include_str!("../web/icons.js")),
        "/voice.js" => ("text/javascript", include_str!("../web/voice.js")),
        "/mic.js" => ("text/javascript", include_str!("../web/mic.js")),
        "/audio.js" => ("text/javascript", include_str!("../web/audio.js")),
        "/updates.js" => ("text/javascript", include_str!("../web/updates.js")),
        "/settings.css" => ("text/css", include_str!("../web/settings.css")),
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

// Small loopback-only protocol. No pipelining, multipart or chunked requests.
fn parse_at(mut input: impl BufRead, port: u16) -> Option<Request> {
    let mut head = String::new();
    let mut bounded = (&mut input).take(MAX_HEAD);
    loop {
        if bounded.read_line(&mut head).ok()? == 0 {
            return None;
        }
        if head.ends_with("\r\n\r\n") {
            break;
        }
    }
    let mut lines = head.trim_end().split("\r\n");
    let mut start = lines.next()?.split_ascii_whitespace();
    let method = start.next()?;
    let path = start.next()?.to_owned();
    if start.next()? != "HTTP/1.1" || start.next().is_some() {
        return None;
    }
    let mut headers = std::collections::HashMap::new();
    for line in lines {
        let (key, value) = line.split_once(':')?;
        if headers
            .insert(key.to_ascii_lowercase(), value.trim())
            .is_some()
        {
            return None;
        }
    }
    let host = *headers.get("host")?;
    if (host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}"))
        || headers.contains_key("transfer-encoding")
    {
        return None;
    }
    if method == "GET" {
        return Some(Request {
            path,
            token: None,
            body: String::new(),
        });
    }
    if method != "POST" || path != "/api" || *headers.get("origin")? != format!("http://{host}") {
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

fn reply(mut output: TcpStream, status: &str, mime: &str, data: &str) -> io::Result<()> {
    let remote = crate::endpoint().unwrap_or_default();
    write!(
        output,
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\nContent-Type: {mime}; charset=utf-8\r\n\
        Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n\
        Cross-Origin-Resource-Policy: same-origin\r\nPermissions-Policy: camera=(), microphone=(self)\r\n\
        Content-Security-Policy: default-src 'self'; connect-src 'self' {remote} https://api.github.com/repos/nookie14883/mortcord/releases/latest; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'\r\n\r\n",
        data.len()
    )?;
    output.write_all(data.as_bytes())
}

pub fn serve(
    socket: TcpStream,
    app: Option<&Mutex<Engine>>,
    remote: Option<&str>,
) -> io::Result<()> {
    let timeout = Some(Duration::from_secs(5));
    socket.set_read_timeout(timeout)?;
    socket.set_write_timeout(timeout)?;
    let Some(request) = parse_at(BufReader::new(&socket), socket.local_addr()?.port()) else {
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
    fn serves_only_embedded_assets() {
        assert!(asset("/?profile=2").is_some());
        assert!(asset("/data/mortcord.log").is_none());
        assert!(asset("/../src/main.rs").is_none());
    }
}
