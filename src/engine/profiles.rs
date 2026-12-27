use super::*;
use std::borrow::Cow;

// 46 КиБ после декодирования. Вместе с префиксом и 180 символами UTF-8
// команда profile_save помещается в сетевой лимит 65 536 байт.
const IMAGE_LIMIT: usize = 46 * 1024;
const JPEG: &str = "data:image/jpeg;base64,";
const GIF: &str = "data:image/gif;base64,";
pub(super) const BANNER_FIELD: usize = JPEG.len() + IMAGE_LIMIT.div_ceil(3) * 4;

#[derive(Default)]
pub(super) struct Banner {
    data: String,
    revision: u64,
}

impl Banner {
    pub(super) fn version(&self) -> String {
        if self.data.is_empty() {
            "null".into()
        } else {
            self.revision.to_string()
        }
    }

    fn set(&mut self, data: &str) {
        if self.data != data {
            self.revision += 1;
            self.data = data.into();
        }
    }
}

// Строгий base64 без пробелов, внутренних '=' и ненулевых битов дополнения.
fn decode(value: &str) -> Option<Vec<u8>> {
    let raw = value.trim_end_matches('=');
    if value.len() > BANNER_FIELD
        || !value.len().is_multiple_of(4)
        || value.len() - raw.len() > 2
        || raw.len() * 6 / 8 > IMAGE_LIMIT
    {
        return None;
    }
    let mut data = Vec::with_capacity(raw.len() * 6 / 8);
    let mut acc = 0u16;
    let mut bits = 0;
    for ch in raw.bytes() {
        let value = match ch {
            b'A'..=b'Z' => ch - b'A',
            b'a'..=b'z' => ch - b'a' + 26,
            b'0'..=b'9' => ch - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u16::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            data.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    (acc == 0).then_some(data)
}

fn dimensions(width: u16, height: u16) -> bool {
    (1..=1920).contains(&width) && (1..=1080).contains(&height)
}

// Проверяем размеры и границы сегментов, не распаковывая пиксели на сервере.
fn jpeg(data: &[u8]) -> Option<()> {
    let mut rest = data.strip_prefix(&[0xff, 0xd8])?;
    let mut frame = false;
    let mut scan = false;
    loop {
        rest = rest.strip_prefix(&[0xff])?;
        while rest.first() == Some(&0xff) {
            rest = &rest[1..];
        }
        let (&marker, bytes) = rest.split_first()?;
        if marker == 0xd9 {
            return (scan && bytes.is_empty()).then_some(());
        }
        let length = usize::from(u16::from_be_bytes(bytes.get(..2)?.try_into().ok()?));
        let segment = bytes.get(2..length)?;
        rest = &bytes[length..];
        match marker {
            0xc0..=0xc2 => {
                let [8, h1, h2, w1, w2, components, ..] = segment else {
                    return None;
                };
                if frame
                    || !(1..=4).contains(components)
                    || segment.len() != 6 + 3 * usize::from(*components)
                    || !dimensions(
                        u16::from_be_bytes([*w1, *w2]),
                        u16::from_be_bytes([*h1, *h2]),
                    )
                {
                    return None;
                }
                frame = true;
            }
            0xda => {
                let count = usize::from(*segment.first()?);
                if !frame || !(1..=4).contains(&count) || segment.len() != 4 + 2 * count {
                    return None;
                }
                let n = rest
                    .windows(2)
                    .position(|w| w[0] == 0xff && !matches!(w[1], 0 | 0xd0..=0xd7))?;
                if n == 0 {
                    return None;
                }
                rest = &rest[n..];
                scan = true;
            }
            0xc4 | 0xdb | 0xdd | 0xe0..=0xef | 0xfe => {}
            _ => return None,
        }
    }
}

fn palette(flag: u8) -> usize {
    if flag & 0x80 == 0 { 0 } else { 6 << (flag & 7) }
}

fn gif(data: &[u8]) -> Option<Vec<u8>> {
    if !matches!(data.get(..6)?, b"GIF87a" | b"GIF89a") {
        return None;
    }
    let header = data.get(6..13)?;
    let width = u16::from_le_bytes([header[0], header[1]]);
    let height = u16::from_le_bytes([header[2], header[3]]);
    if !dimensions(width, height) {
        return None;
    }
    let table = palette(header[4]);
    let mut rest = data.get(13 + table..)?;
    let mut clean = Vec::with_capacity(data.len());
    clean.extend_from_slice(&data[..13 + table]);
    let mut frames = 0;
    loop {
        let start = rest;
        match rest {
            [0x3b] => {
                clean.push(0x3b);
                return (frames != 0).then_some(clean);
            }
            [0x21, _, tail @ ..] => rest = tail,
            [0x2c, x1, x2, y1, y2, w1, w2, h1, h2, flags, tail @ ..] => {
                let x = u16::from_le_bytes([*x1, *x2]);
                let y = u16::from_le_bytes([*y1, *y2]);
                let w = u16::from_le_bytes([*w1, *w2]);
                let h = u16::from_le_bytes([*h1, *h2]);
                frames += 1;
                // Даже маленький фрагмент может потребовать копии всего холста.
                if frames > 120
                    || frames * usize::from(width) * usize::from(height) > 40_000_000
                    || w == 0
                    || h == 0
                    || x.checked_add(w)? > width
                    || y.checked_add(h)? > height
                {
                    return None;
                }
                let local = palette(*flags);
                if table == 0 && local == 0 {
                    return None;
                }
                let [2..=8, 1..=255, ..] = tail.get(local..)? else {
                    return None;
                };
                rest = tail.get(local + 1..)?;
            }
            _ => return None,
        }
        // Расширения и изображения заканчиваются пустым блоком.
        loop {
            let (&n, tail) = rest.split_first()?;
            rest = tail.get(usize::from(n)..)?;
            if n == 0 {
                break;
            }
        }
        // Сохраняем кадры, управление кадрами и счётчик цикла. При чтении
        // прежнего журнала применяем те же правила без изменений на диске.
        let block = &start[..start.len() - rest.len()];
        match block {
            [0x2c, ..] | [0x21, 0xf9, 4, _, _, _, _, 0] => clean.extend_from_slice(block),
            [0x21, 0xff, 11, ..]
                if block.len() >= 19
                    && matches!(&block[3..14], b"NETSCAPE2.0" | b"ANIMEXTS1.0")
                    && block[14..16] == [3, 1] =>
            {
                clean.extend_from_slice(&block[..18]);
                clean.push(0);
            }
            _ => {}
        }
    }
}

fn gif_url(bytes: &[u8]) -> String {
    let encoded = crate::files::encode_base64url(bytes)
        .replace('-', "+")
        .replace('_', "/");
    let padding = "=".repeat(encoded.len().next_multiple_of(4) - encoded.len());
    format!("{GIF}{encoded}{padding}")
}

fn validate_banner(data: &str) -> Result<Cow<'_, str>, &'static str> {
    const BAD: &str = "Выберите JPEG или GIF до 46 КиБ и 1920 × 1080 пикселей";
    if let Some(payload) = data.strip_prefix(GIF) {
        let bytes = decode(payload).ok_or(BAD)?;
        let clean = gif(&bytes).ok_or(BAD)?;
        if clean.len() != bytes.len() {
            return Ok(Cow::Owned(gif_url(&clean)));
        }
    } else if !data.is_empty() {
        let bytes = data.strip_prefix(JPEG).and_then(decode).ok_or(BAD)?;
        jpeg(&bytes).ok_or(BAD)?;
    }
    Ok(Cow::Borrowed(data))
}

impl Engine {
    pub(super) fn save_profile(
        &mut self,
        e: &Entry<'_>,
        bio: &str,
        banner: &str,
    ) -> Result<(), String> {
        let user = self.users.get_mut(&e.actor).ok_or(DENIED)?;
        if bio.chars().count() > 180 || bio.chars().any(|c| c.is_control() && c != '\n') {
            return Err("Описание профиля должно содержать до 180 символов".into());
        }
        let banner = validate_banner(banner)?;
        if user.bio != bio || user.banner.data != banner {
            self.journal.append(&Entry {
                args: &[bio, &banner],
                ..*e
            })?;
            user.bio = bio.into();
            user.banner.set(&banner);
        }
        Ok(())
    }

    pub(super) fn save_banner(
        &mut self,
        e: &Entry<'_>,
        server: u64,
        banner: &str,
    ) -> Result<(), String> {
        let server = self
            .servers
            .iter_mut()
            .find(|s| s.id == server && s.has(e.actor, P::Avatar))
            .ok_or(DENIED)?;
        let banner = validate_banner(banner)?;
        if server.banner.data != banner {
            self.journal.append(&Entry {
                args: &[e.args[0], &banner],
                ..*e
            })?;
            server.banner.set(&banner);
        }
        Ok(())
    }

    pub(super) fn banner(&self, user: u64, kind: &str, target: u64) -> Result<String, String> {
        let image = match kind {
            "user"
                if user == target
                    || self
                        .servers
                        .iter()
                        .any(|s| s.role(user).is_some() && s.role(target).is_some()) =>
            {
                &self.users.get(&target).ok_or(DENIED)?.banner
            }
            "server" => {
                &self
                    .servers
                    .iter()
                    .find(|s| s.id == target && s.role(user).is_some())
                    .ok_or(DENIED)?
                    .banner
            }
            _ => return Err(DENIED.into()),
        };
        let data = if image.data.is_empty() {
            "null".into()
        } else {
            quote(&image.data)
        };
        Ok(format!(
            r#"{{"banner":{data},"version":{}}}"#,
            image.version()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::tests::{A, B, C, CODE, FRAME, setup, temp_journal};

    const STILL: &str = "data:image/jpeg;base64,/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAJgABAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k=";
    const TINY: &str = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=";

    #[test]
    fn banner_checks_dimensions_frame_limits_and_strict_encoding() {
        assert!(validate_banner(TINY).is_ok() && validate_banner(STILL).is_ok());
        for invalid in [
            TINY.replace("gif", "jpeg"),
            TINY.replace("gif", "svg+xml"),
            TINY.replace("Ds=", "Dt="),
            TINY.replace("///", "_//"),
            STILL.replace("/9j/", "XXX/"),
            format!("{TINY}AAAA"),
            TINY.trim_end_matches('=').to_string(),
        ] {
            assert!(validate_banner(&invalid).is_err());
        }
        let mut jpg = decode(&STILL[JPEG.len()..]).unwrap();
        let marker = jpg.windows(2).position(|w| w == [255, 192]).unwrap();
        jpg[marker + 7..marker + 9].copy_from_slice(&1921u16.to_be_bytes());
        assert!(jpeg(&jpg).is_none());
        let mut image = decode(&TINY[GIF.len()..]).unwrap();
        let frame = image[19..34].to_vec();
        image.pop();
        image.extend(frame.repeat(119));
        image.push(59);
        assert!(gif(&image).is_some());
        image[6..10].copy_from_slice(&[0x80, 0x07, 0x38, 0x04]);
        assert!(gif(&image).is_none());
        image[6..10].copy_from_slice(&[1, 0, 1, 0]);
        image.pop();
        image.extend(frame);
        image.push(59);
        assert!(gif(&image).is_none());
        for n in 0..image.len() {
            assert!(gif(&image[..n]).is_none());
        }
    }

    #[test]
    fn old_gif_comments_are_hidden_on_replay_and_new_records_are_clean() {
        let original = decode(&TINY[GIF.len()..]).unwrap();
        let frame_control = [33, 249, 4, 9, 8, 0, 0, 0];
        let repeat = b"\x21\xff\x0bNETSCAPE2.0\x03\x01\x04\x00\x00";
        let make = |extra: &[u8]| {
            gif_url(
                &[
                    &original[..19],
                    repeat,
                    extra,
                    &frame_control,
                    &original[19..],
                ]
                .concat(),
            )
        };
        let clean = make(&[]);
        let private = make(b"\x21\xfe\x06author\x00\x21\xff\x0bXMP DataXMP\x03abc\x00");
        assert_eq!(validate_banner(&private).unwrap(), clean);
        assert_eq!(validate_banner(&clean).unwrap(), clean);
        let path = temp_journal("gif-history");
        {
            let mut e = Engine::open(&path).unwrap();
            e.execute(A, "start", &["Лена"]).unwrap();
            e.execute(A, "create_server", &["Тест"]).unwrap();
            e.execute(A, "server_banner", &["2", &private]).unwrap();
            drop(e);
            let saved = std::fs::read_to_string(&path).unwrap();
            assert!(saved.contains(&clean) && !saved.contains(&private));
            let mut e = Engine::open(&path).unwrap();
            e.journal
                .append(&Entry {
                    actor: 7,
                    time: 123,
                    op: "profile_save",
                    args: &["", &private],
                })
                .unwrap();
        }
        let before = std::fs::read(&path).unwrap();
        {
            let mut e = Engine::open(&path).unwrap();
            for args in [["user", "7"], ["server", "2"]] {
                let banner = e.execute(A, "banner_get", &args).unwrap();
                assert!(banner.contains(&clean) && !banner.contains(&private));
            }
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn banners_are_lazy_authorized_and_restored_without_presence() {
        let path = temp_journal("profiles");
        // 1 × 1 GIF с блоками комментария до предельного размера.
        let image = format!(
            "{GIF}R0lGODlhAQABAIAAAAAAAP///yH+{}AUEALAAAAAABAAEAAAICRAEAOw==",
            "AkFB".repeat(15688)
        );
        let bio = "🦀".repeat(180);
        assert_eq!(decode(&image[GIF.len()..]).unwrap().len(), IMAGE_LIMIT);
        assert!(format!("profile_save\0{bio}\0{image}").len() <= 65536);
        assert!(validate_banner(&image.replace("AUEA", "AkFBAUEA")).is_err());
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            e.execute(A, "start", &["Рома"]).unwrap();
            e.execute(A, "profile_save", &[&bio, &image]).unwrap();
            e.execute(A, "presence", &["dnd"]).unwrap();
            e.execute(A, "create_server", &["Тест"]).unwrap();
            e.execute(A, "server_banner", &["2", STILL]).unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(A, "send", &["8", FRAME]).unwrap();
            let state = e.execute(B, "start", &["Лена", CODE]).unwrap();
            assert!(state.contains(&bio) && state.contains(r#""status":"dnd""#));
            assert!(!state.contains(TINY) && !state.contains(&image) && !state.contains(STILL));
            assert_eq!(state.matches(r#""banner":1"#).count(), 2);
            assert!(e.execute(B, "server_banner", &["2", ""]).is_err());
            assert!(
                e.execute(B, "banner_get", &["user", "7"])
                    .unwrap()
                    .contains(TINY)
            );
            assert!(
                e.execute(B, "banner_get", &["server", "2"])
                    .unwrap()
                    .contains(STILL)
            );
            e.execute(C, "start", &["Вера"]).unwrap();
            for args in [["server", "2"], ["user", "7"]] {
                assert!(e.execute(C, "banner_get", &args).is_err());
            }
        }
        let log = std::fs::read_to_string(&path).unwrap();
        assert!(log.contains(TINY) && !log.contains(&image));
        assert!(!log.contains("presence") && !log.contains("banner_get"));
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            let state = e.execute(B, "state", &[]).unwrap();
            assert!(state.contains(&bio) && state.contains(r#""status":"offline""#));
            assert!(
                e.execute(B, "banner_get", &["user", "7"])
                    .unwrap()
                    .contains(TINY)
            );
            assert!(
                e.execute(B, "banner_get", &["server", "2"])
                    .unwrap()
                    .contains(STILL)
            );
            e.execute(A, "leave", &["2", "8"]).unwrap();
            let state = e.execute(B, "state", &[]).unwrap();
            assert!(state.contains(FRAME) && !state.contains(&bio));
            assert!(e.execute(B, "banner_get", &["user", "7"]).is_err());
            assert!(e.execute(A, "banner_get", &["server", "2"]).is_err());
            assert!(e.execute(A, "banner_get", &["user", "7"]).is_ok());
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn profile_updates_are_atomic_and_versions_do_not_recur() {
        let mut e = setup();
        e.execute(A, "profile_save", &["один\nдва", TINY]).unwrap();
        e.execute(A, "profile_save", &["обновлено", TINY]).unwrap();
        assert_eq!(e.users[&7].banner.revision, 1);
        assert!(e.execute(A, "profile_save", &["не менять", "bad"]).is_err());
        for bad in ["\t", &"я".repeat(181)] {
            assert!(e.execute(A, "profile_save", &[bad, ""]).is_err());
        }
        assert_eq!(e.users[&7].bio, "обновлено");
        e.execute(A, "profile_save", &["", ""]).unwrap();
        assert_eq!(
            e.execute(A, "banner_get", &["user", "7"]).unwrap(),
            r#"{"banner":null,"version":null}"#
        );
        e.execute(A, "profile_save", &["", STILL]).unwrap();
        assert_eq!(e.users[&7].banner.revision, 3);
        e.execute(A, "presence", &["away"]).unwrap();
        assert!(e.execute(A, "presence", &["offline"]).is_err());
        let state = e.execute(B, "state", &[]).unwrap();
        assert!(state.contains(r#""online":true,"avatar":null,"status":"away""#));
        e.users.get_mut(&7).unwrap().seen = Some(Instant::now() - Duration::from_secs(16));
        let state = e.execute(B, "state", &[]).unwrap();
        assert!(state.contains(r#""online":false,"avatar":null,"status":"offline""#));
        e.execute(A, "presence", &["online"]).unwrap();
        assert!(
            e.execute(B, "state", &[])
                .unwrap()
                .contains(r#""status":"online""#)
        );
    }

    #[test]
    fn admin_can_set_colors_without_changing_permissions_or_other_servers() {
        let path = temp_journal("colors");
        {
            let mut e = Engine::open(&path).unwrap();
            e.execute(A, "start", &["Рома"]).unwrap();
            e.execute(B, "start", &["Лена"]).unwrap();
            e.execute(A, "create_server", &["Тест"]).unwrap();
            e.execute(A, "create_server", &["Личный"]).unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(B, "join_server", &[CODE]).unwrap();
            let color = ["2", "owner", "#AAf321"];
            assert!(e.execute(B, "role_color", &color).is_err());
            e.execute(A, "role", &["2", "8", "admin"]).unwrap();
            e.execute(A, "role_save", &["2", "", "Помощник", "voice"])
                .unwrap();
            e.execute(B, "server_banner", &["2", TINY]).unwrap();
            e.execute(B, "role_color", &color).unwrap();
            e.execute(B, "role_color", &["2", "r1", "#0088ff"]).unwrap();
            e.execute(A, "role_save", &["2", "r1", "Главный помощник", "write"])
                .unwrap();
            assert!(
                e.execute(B, "role_color", &["3", "member", "#0088ff"])
                    .is_err()
            );
            assert!(
                e.execute(B, "role_color", &["2", "none", "#0088ff"])
                    .is_err()
            );
            for invalid in ["#1234", "red", "ff2200", "#gg2211", "#abc1234", " #fff00"] {
                assert!(
                    e.execute(B, "role_color", &["2", "owner", invalid])
                        .is_err()
                );
            }
        }
        {
            let mut e = Engine::open(&path).unwrap();
            let state = e.execute(B, "state", &[]).unwrap();
            assert!(state.contains("#aaf321") && state.contains("#0088ff"));
            assert!(e.servers[0].roles.allows(Role::Custom(1), P::Write));
            assert!(!e.servers[0].roles.allows(Role::Custom(1), P::Voice));
            e.execute(B, "role_color", &["2", "owner", ""]).unwrap();
            assert!(!e.execute(A, "state", &[]).unwrap().contains("#aaf321"));
        }
        std::fs::remove_file(path).unwrap();
    }
}
