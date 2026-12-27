//! Optional single-route Caddy integration. Never replace the server's whole
//! configuration. Scope the change to the checked route array using its ETag.
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::time::Duration;

fn admin(port: u16, path: &str, insert: Option<(&str, &str)>) -> io::Result<String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_secs(2);
    let mut socket = TcpStream::connect_timeout(&addr, timeout)?;
    socket.set_read_timeout(Some(timeout))?;
    socket.set_write_timeout(Some(timeout))?;
    let (method, header, body) = if let Some((etag, payload)) = insert {
        (
            "PUT",
            format!("If-Match: {etag}\r\nContent-Type: application/json\r\n"),
            payload,
        )
    } else {
        ("GET", String::new(), "")
    };
    write!(
        socket,
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n{header}Content-Length: {}\r\n\r\n{body}",
        body.len()
    )?;
    let mut response = String::new();
    socket.take(8192).read_to_string(&mut response)?;
    Ok(response)
}

fn route(host: &str) -> Option<String> {
    if host.is_empty()
        || host.len() > 253
        || !host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
    {
        return None;
    }
    Some(r#"{"@id":"mortcord-beta-v1","match":[{"host":["HOST"],"path":["/mortcord/v1"]}],"handle":[{"handler":"request_body","max_size":65536},{"handler":"reverse_proxy","upstreams":[{"dial":"127.0.0.1:47831"}]}],"terminal":true}"#.replace("HOST",host))
}

fn tag<'a>(header: &'a str, routes: &str) -> Option<&'a str> {
    let value = header.split("\r\n").find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case("etag").then_some(value.trim())
    })?;
    let hash = value
        .strip_prefix('"')?
        .strip_suffix('"')?
        .strip_prefix(routes)?
        .strip_prefix(' ')?;
    (!hash.is_empty() && hash.bytes().all(|c| c.is_ascii_hexdigit())).then_some(value)
}

pub fn activate(dir: &Path) -> io::Result<&'static str> {
    let name = crate::files::read_config(&dir.join("route.host"), 512)?;
    let mut lines = name.lines();
    let host = lines.next().ok_or(io::ErrorKind::InvalidInput)?.trim();
    let port = lines
        .next()
        .unwrap_or("2019")
        .trim()
        .parse::<u16>()
        .map_err(|_| io::ErrorKind::InvalidInput)?;
    let payload = route(host).ok_or(io::ErrorKind::InvalidInput)?;
    let mut scope = None;
    for i in 0..12 {
        let server = format!("/config/apps/http/servers/srv{i}");
        let listeners = admin(port, &format!("{server}/listen"), None)?;
        if !listeners.starts_with("HTTP/1.1 200 ") {
            break;
        }
        if listeners.contains("\":8443\"") {
            scope = Some(format!("{server}/routes"));
            break;
        }
    }
    let Some(routes) = scope else {
        return Ok("no-matching-listener");
    };
    let response = admin(port, &routes, None)?;
    let Some((head, body)) = response.split_once("\r\n\r\n") else {
        return Ok("no-route-list");
    };
    if !head.starts_with("HTTP/1.1 200 ")
        || response.len() >= 8192
        || !body.contains(&format!("\"host\":[\"{host}\"]"))
    {
        return Ok("unexpected-route-list");
    }
    if body.contains("mortcord-beta-v1") && body.contains("127.0.0.1:47831") {
        return Ok("present");
    }
    if body.contains("mortcord") || body.contains("127.0.0.1:47831") {
        return Ok("conflict");
    }
    let Some(etag) = tag(head, &routes) else {
        return Ok("missing-etag");
    };
    let inserted = admin(port, &format!("{routes}/0"), Some((etag, &payload)))?;
    Ok(if inserted.starts_with("HTTP/1.1 200 ") {
        "activated"
    } else if inserted.starts_with("HTTP/1.1 412 ") {
        "precondition-failed"
    } else if inserted.starts_with("HTTP/1.1 400 ") {
        "route-rejected"
    } else {
        "not-activated"
    })
}

#[test]
fn rejects_unexpected_hosts_and_stale_scope() {
    assert!(route("example.org").unwrap().contains("/mortcord/v1"));
    assert!(route("example.org/*").is_none());
    assert!(route("x\":{}").is_none());
    let scope = "/config/apps/http/servers/srv1/routes";
    assert!(tag(&format!("Etag: \"{scope} 99aabb\""), scope).is_some());
    assert!(tag("Etag: \"/config/ 9099\"", scope).is_none());
}
