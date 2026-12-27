//! Резервный транспорт для пар v3. Содержимое кадров обрабатывают клиенты.
//! Ключи и очереди привязаны к текущей сессии и не попадают в журнал.
use super::{MAX_ROOM, Voice, id};
use std::{
    collections::{BTreeMap, VecDeque},
    fmt::Write,
    time::{Duration, Instant},
};

const SECOND: Duration = Duration::from_secs(1);
const MAX_CALLS: usize = 16;
const MAX_PACKET: usize = 2048;
const PER_SENDER: usize = 5;
const BAD_PACKET: &str = "Некорректный голосовой пакет";
const INACTIVE: &str = "Голосовая сессия недоступна";
// У каждого идентификатора и номера пакета не более 16 цифр.
const _: () = assert!((MAX_ROOM - 1) * PER_SENDER * (MAX_PACKET + 80) + 16 <= 100_000);

#[derive(Default)]
pub(super) struct MediaLimits(BTreeMap<u64, VecDeque<Instant>>);

impl MediaLimits {
    // Счётчик остаётся у профиля при смене комнаты. Создаём его только
    // для активной сессии после проверки владельца и канала.
    fn admit(&mut self, user: u64, now: Instant) -> Result<(), &'static str> {
        let calls = self.0.entry(user).or_default();
        while calls
            .front()
            .is_some_and(|t| now.duration_since(*t) >= SECOND)
        {
            calls.pop_front();
        }
        if calls.len() >= MAX_CALLS {
            return Err("Слишком частая передача голоса");
        }
        calls.push_back(now);
        Ok(())
    }

    pub(super) fn expire(&mut self, now: Instant) {
        self.0.retain(|_, calls| {
            calls
                .back()
                .is_some_and(|t| now.duration_since(*t) < SECOND)
        });
    }
}

struct Frame {
    at: Instant,
    from: u64,
    seq: u64,
    data: Box<str>,
}

#[derive(Default)]
pub(super) struct Relay {
    key: Box<str>,
    // Номер сессии → профиль собеседника. Связи всегда двусторонние.
    routes: BTreeMap<u64, u64>,
    last_seq: u64,
    inbox: VecDeque<Frame>,
}

impl Relay {
    pub(super) fn remote(&self, session: u64) -> Option<u64> {
        self.routes.get(&session).copied()
    }

    pub(super) fn member_fields(&self, viewer_session: u64) -> String {
        let active = if self.routes.contains_key(&viewer_session) {
            r#","relay":true"#
        } else {
            ""
        };
        format!(r#","key":"{}"{active}"#, self.key)
    }

    pub(super) fn discard(&mut self, session: u64) {
        self.inbox.retain(|f| f.from != session);
    }

    pub(super) fn forget(&mut self, session: u64) {
        self.routes.remove(&session);
        self.discard(session);
    }

    pub(super) fn expire(&mut self, now: Instant) {
        while self
            .inbox
            .front()
            .is_some_and(|f| now.duration_since(f.at) >= SECOND)
        {
            self.inbox.pop_front();
        }
    }

    fn enqueue(&mut self, at: Instant, from: u64, seq: u64, data: &str) {
        self.expire(at);
        if self.inbox.iter().filter(|f| f.from == from).count() >= PER_SENDER
            && let Some(oldest) = self.inbox.iter().position(|f| f.from == from)
        {
            self.inbox.remove(oldest);
        }
        self.inbox.push_back(Frame {
            at,
            from,
            seq,
            data: data.into(),
        });
    }

    fn receive(&mut self, now: Instant, allowed: impl Fn(u64) -> bool) -> String {
        self.expire(now);
        let mut out = String::from(r#"{"frames":["#);
        let mut sep = "";
        for frame in self.inbox.drain(..) {
            if self
                .routes
                .get(&frame.from)
                .is_some_and(|&user| allowed(user))
            {
                // Только канонический base64, кавычек и управляющих символов нет.
                write!(
                    out,
                    r#"{sep}{{"from":{},"seq":{},"data":"{}"}}"#,
                    frame.from, frame.seq, frame.data
                )
                .unwrap();
                sep = ",";
            }
        }
        out.push_str("]}");
        out
    }
}

fn valid_data(data: &str) -> bool {
    (40..=MAX_PACKET).contains(&data.len()) && valid_base64(data)
}

pub(super) fn valid_base64(data: &str) -> bool {
    if data.is_empty() || !data.len().is_multiple_of(4) {
        return false;
    }
    let raw = data.trim_end_matches('=');
    let padding = data.len() - raw.len();
    let mut last = 0u8;
    for b in raw.bytes() {
        last = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return false,
        };
    }
    padding <= 2 && last & ((1 << (padding * 2)) - 1) == 0
}

impl Voice {
    pub(crate) fn join_v3(
        &mut self,
        user: u64,
        channel: &str,
        muted: bool,
        key: &str,
    ) -> Result<String, String> {
        // Здесь проверяется формат открытого ключа. Саму точку P-256
        // проверяет Web Crypto при импорте на принимающем клиенте.
        if key.len() != 130
            || !key.starts_with("04")
            || !key.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
        {
            return Err("Неверный формат ключа голосового канала".into());
        }
        let response = self.join(user, channel, true, muted)?;
        self.peers.get_mut(&user).unwrap().relay = Some(Relay {
            key: key.into(),
            ..Relay::default()
        });
        Ok(response)
    }

    fn endpoint(&self, user: u64, channel: u64, session: u64) -> Result<&Relay, &'static str> {
        self.peers
            .get(&user)
            .filter(|p| p.channel == channel && p.session == session)
            .and_then(|p| p.relay.as_ref())
            .ok_or(INACTIVE)
    }

    pub(super) fn fallback(
        &mut self,
        user: u64,
        channel: u64,
        session: u64,
        to: u64,
        target: u64,
    ) -> Result<String, String> {
        if user == to {
            return Err(INACTIVE.into());
        }
        self.endpoint(user, channel, session)?;
        self.endpoint(to, channel, target)?;
        for (uid, remote, remote_session) in [(user, to, target), (to, user, session)] {
            let relay = self.peers.get_mut(&uid).unwrap().relay.as_mut().unwrap();
            relay.routes.insert(remote_session, remote);
        }
        Ok("{}".into())
    }

    pub(crate) fn media(
        &mut self,
        user: u64,
        args: &[&str],
        // None, если у профиля больше нет доступа к каналу.
        mute_status: impl Fn(u64) -> Option<bool>,
    ) -> Result<String, String> {
        let [channel, session, seq, packets] = args else {
            return Err(BAD_PACKET.into());
        };
        let (channel, session, seq) = (id(channel)?, id(session)?, id(seq)?);
        self.endpoint(user, channel, session)?;
        let muted = mute_status(user).ok_or(INACTIVE)?;
        let now = Instant::now();
        self.media_limits.admit(user, now)?;
        let peer = &self.peers[&user];
        let sender = peer.relay.as_ref().unwrap();
        if seq <= sender.last_seq {
            return Err(BAD_PACKET.into());
        }
        // До изменения очередей проверяем всю посылку. Повторный seq не
        // принимается и для опроса без исходящих кадров.
        let mut deliveries = Vec::new();
        if !packets.is_empty() {
            for packet in packets.split(',') {
                let (target, data) = packet.split_once(':').ok_or(BAD_PACKET)?;
                let target = id(target)?;
                let &to = sender.routes.get(&target).ok_or(INACTIVE)?;
                if deliveries.len() >= MAX_ROOM - 1
                    || deliveries.iter().any(|&(uid, _)| uid == to)
                    || !valid_data(data)
                {
                    return Err(BAD_PACKET.into());
                }
                if mute_status(to).is_none()
                    || self.endpoint(to, channel, target)?.routes.get(&session) != Some(&user)
                {
                    return Err(INACTIVE.into());
                }
                deliveries.push((to, data));
            }
        }
        // Во время мута оставляем возможность слушать, даже если локальный
        // клиент отправил кадр до того, как получил новое состояние сервера.
        if !muted && !peer.muted {
            for (to, data) in deliveries {
                self.peers
                    .get_mut(&to)
                    .unwrap()
                    .relay
                    .as_mut()
                    .unwrap()
                    .enqueue(now, session, seq, data);
            }
        }
        let sender = self.peers.get_mut(&user).unwrap().relay.as_mut().unwrap();
        sender.last_seq = seq;
        Ok(sender.receive(now, |from| mute_status(from) == Some(false)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EMPTY: &str = r#"{"frames":[]}"#;
    const DATA: &str = "0123456789012345678901234567890123456789";

    fn key(n: u8) -> String {
        format!("04{}", format!("{n:02x}").repeat(64))
    }

    fn room(count: u64) -> Voice {
        let mut v = Voice::default();
        for session in 1..=count {
            v.join_v3(session * 10, "5", false, &key(session as u8))
                .unwrap();
        }
        v
    }

    fn media(v: &mut Voice, session: u64, seq: u64, raw: &str) -> Result<String, String> {
        v.media(
            session * 10,
            &["5", &session.to_string(), &seq.to_string(), raw],
            |_| Some(false),
        )
    }

    #[test]
    fn keys_and_pair_state_are_scoped_to_the_active_v3_room_and_session() {
        let mut v = room(3);
        v.join(40, "5", true, false).unwrap();
        v.join_v3(50, "6", false, &key(5)).unwrap();
        for invalid in [
            key(1)[1..].to_string(),
            key(1).replacen("04", "02", 1),
            key(0xae).to_uppercase(),
            format!("04{}x", "b".repeat(127)),
        ] {
            assert!(v.join_v3(10, "6", false, &invalid).is_err());
        }
        assert_eq!(v.active(10), Some(5));
        for (uid, session) in [
            (10, None),
            (10, Some(2)),
            (40, Some(4)),
            (50, Some(5)),
            (60, Some(1)),
        ] {
            let state = v.state(uid, &[5, 6], session);
            assert!(state.contains(r#""relay":true"#) && !state.contains(r#""key""#));
        }
        let state = v.state(10, &[5, 6], Some(1));
        assert!(state.contains(&key(2)) && state.contains(&key(3)));
        assert!(!state.contains(&key(1)) && !state.contains(&key(5)));
        for args in [
            ["5", "1", "10", "1"],
            ["5", "2", "20", "2"],
            ["5", "1", "20", "3"],
            ["5", "1", "40", "4"],
            ["5", "1", "50", "5"],
            ["6", "1", "20", "2"],
        ] {
            assert!(v.execute(10, "voice_fallback", &args).is_err());
        }
        for _ in 0..2 {
            assert_eq!(
                v.execute(10, "voice_fallback", &["5", "1", "20", "2"])
                    .unwrap(),
                "{}"
            );
        }
        for (uid, session, count) in [(10, 1, 2), (20, 2, 2), (30, 3, 1), (40, 4, 1), (50, 5, 1)] {
            assert_eq!(
                v.state(uid, &[5, 6], Some(session))
                    .matches(r#""relay":true"#)
                    .count(),
                count
            );
        }
    }

    #[test]
    fn base64_is_bounded_and_canonical() {
        for suffix in ["AA==", "AAA=", "/++/"] {
            assert!(valid_data(&format!("{}{suffix}", "x".repeat(36))));
        }
        for suffix in [
            "AB==", "AAB=", "A===", "A=AA", "_---", "AA A", "AA\"A", "AAA",
        ] {
            assert!(!valid_data(&format!("{}{suffix}", "x".repeat(36))));
        }
        assert!(!valid_data(&"A".repeat(36)));
        assert!(valid_data(&"A".repeat(2048)));
        assert!(!valid_data(&"A".repeat(2052)));
    }

    #[test]
    fn the_whole_batch_must_be_valid_before_delivery_or_consumption() {
        let mut v = room(3);
        let packet = format!("2:{DATA}");
        assert!(media(&mut v, 1, 1, &packet).is_err());
        v.fallback(10, 5, 1, 20, 2).unwrap();
        v.fallback(10, 5, 1, 30, 3).unwrap();
        let heartbeat = v.peers[&10].last_seen;
        media(&mut v, 2, 1, &format!("1:{DATA}")).unwrap();
        for malformed in [
            format!("{packet},{packet}"),
            format!("{packet},3:bad"),
            format!("{packet},4:{DATA}"),
            format!("{packet},"),
            format!("1:{DATA}"),
            format!("02:{DATA}"),
        ] {
            assert!(media(&mut v, 1, 2, &malformed).is_err());
        }
        assert_eq!(media(&mut v, 2, 2, "").unwrap(), EMPTY);
        assert!(
            v.media(10, &["5", "1", "2", &packet], |id| (id != 20)
                .then_some(false))
                .is_err()
        );
        let result = media(&mut v, 1, 3, &format!("{packet},3:{DATA}")).unwrap();
        assert_eq!(
            result,
            format!(r#"{{"frames":[{{"from":2,"seq":1,"data":"{DATA}"}}]}}"#)
        );
        assert_eq!(v.peers[&10].last_seen, heartbeat);
        assert!(media(&mut v, 1, 3, "").is_err());
        assert!(media(&mut v, 1, 2, &packet).is_err());
        assert!(media(&mut v, 1, 0, "").is_err());
        assert!(media(&mut v, 1, 1u64 << 53, "").is_err());
        assert!(media(&mut v, 3, 4, "").unwrap().contains(DATA));
        assert_eq!(
            v.media(20, &["5", "2", "4", ""], |id| (id != 10).then_some(false))
                .unwrap(),
            EMPTY
        );
        assert_eq!(media(&mut v, 3, 5, "").unwrap(), EMPTY);
    }

    #[test]
    fn queues_drop_oldest_per_sender_and_expire_in_order() {
        let mut r = Relay::default();
        r.routes.extend([(1, 10), (2, 20)]);
        let now = Instant::now();
        r.enqueue(now - SECOND, 2, 1, DATA);
        r.enqueue(now, 1, 1, DATA);
        r.enqueue(now, 1, 2, DATA);
        r.enqueue(now, 2, 2, DATA);
        for seq in 3..=6 {
            r.enqueue(now, 1, seq, DATA);
        }
        let order = r.inbox.iter().map(|f| (f.from, f.seq)).collect::<Vec<_>>();
        assert_eq!(order, [(1, 2), (2, 2), (1, 3), (1, 4), (1, 5), (1, 6)]);
        assert_eq!(r.receive(now + SECOND, |_| true), EMPTY);
    }

    #[test]
    fn full_room_fanout_and_response_are_bounded() {
        let mut v = room(8);
        let data = "A".repeat(MAX_PACKET);
        let mut packets = Vec::new();
        for target in 2..=8 {
            v.fallback(10, 5, 1, target * 10, target).unwrap();
            packets.push(format!("{target}:{data}"));
            for seq in 1..=6 {
                media(&mut v, target, seq, &format!("1:{data}")).unwrap();
            }
        }
        let result = media(&mut v, 1, 1, &packets.join(",")).unwrap();
        assert_eq!(result.matches(r#""from""#).count(), 35);
        assert!(result.len() < 100_000);
        for target in 2..=8 {
            assert!(media(&mut v, target, 7, "").unwrap().contains(&data));
        }
    }

    #[test]
    fn leave_and_expiration_drop_packets_and_links_without_refreshing_presence() {
        let mut v = room(2);
        v.fallback(10, 5, 1, 20, 2).unwrap();
        media(&mut v, 1, 1, &format!("2:{DATA}")).unwrap();
        v.join_v3(10, "6", false, &key(3)).unwrap();
        assert_eq!(media(&mut v, 2, 1, "").unwrap(), EMPTY);
        assert!(media(&mut v, 2, 2, &format!("1:{DATA}")).is_err());
        v.join_v3(10, "5", false, &key(4)).unwrap();
        assert!(media(&mut v, 1, 2, "").is_err());
        assert!(media(&mut v, 2, 2, &format!("4:{DATA}")).is_err());
        v.fallback(10, 5, 4, 20, 2).unwrap();
        v.peers.get_mut(&10).unwrap().last_seen -= super::super::TIMEOUT;
        v.media(10, &["5", "4", "1", &format!("2:{DATA}")], |_| Some(false))
            .unwrap();
        v.expire();
        assert_eq!(v.active(10), None);
        assert_eq!(media(&mut v, 2, 4, "").unwrap(), EMPTY);
    }

    #[test]
    fn per_profile_limit_survives_rejoin_and_uses_a_rolling_second() {
        let mut v = room(2);
        for seq in 1..=16 {
            media(&mut v, 1, seq, "").unwrap();
        }
        assert!(media(&mut v, 1, 17, "").is_err());
        v.join_v3(10, "5", false, &key(3)).unwrap();
        assert!(v.media(10, &["5", "3", "1", ""], |_| Some(false)).is_err());
        assert_eq!(media(&mut v, 2, 1, "").unwrap(), EMPTY);
        let after = Instant::now() + SECOND;
        v.media_limits.expire(after);
        assert!(v.media_limits.0.is_empty());
        assert!(v.media(10, &["5", "3", "1", ""], |_| Some(false)).is_ok());
    }
}
