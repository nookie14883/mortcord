//! Запасная передача видео v6. Один шифротекст на кадр и отдельная
//! зашифрованная копия ключа для каждой пары. Данные живут только в памяти.
use super::{MAX_ROOM, Peer, Voice, id, relay::valid_base64};
use std::{
    collections::{BTreeMap, VecDeque},
    fmt::Write,
    time::{Duration, Instant},
};

const SECOND: Duration = Duration::from_secs(1);
const MAX_CALLS: usize = 14;
const MAX_BYTES: usize = 330 * 1024;
const MAX_DATA: usize = 60_000;
const MAX_BUFFER: usize = 8 * 1024 * 1024;
const PER_SENDER: usize = 6;
const PER_REPLY: usize = 8;
const EMPTY: &str = r#"{"frames":[]}"#;
const INVALID: &str = "Некорректный видеопакет";
const INACTIVE: &str = "Видеосессия недоступна";

struct Frame {
    at: Instant,
    from: u64,
    seq: u64,
    targets: Vec<(u64, Box<str>)>,
    data: Box<str>,
}

#[derive(Default)]
pub(super) struct VideoRelay {
    // Не больше MAX_ACTIVE × PER_SENDER кадров, до семи адресатов у каждого.
    frames: VecDeque<Frame>,
    // Привязка к профилю, повторный вход в звонок не обнуляет квоту.
    limits: BTreeMap<u64, VecDeque<(Instant, usize)>>,
}

impl VideoRelay {
    fn admit(&mut self, user: u64, now: Instant, bytes: usize) -> Result<(), &'static str> {
        let calls = self.limits.entry(user).or_default();
        while calls
            .front()
            .is_some_and(|(at, _)| now.duration_since(*at) >= SECOND)
        {
            calls.pop_front();
        }
        if calls.len() >= MAX_CALLS
            || bytes + calls.iter().map(|(_, n)| n).sum::<usize>() > MAX_BYTES
        {
            return Err("Слишком частая передача видео");
        }
        calls.push_back((now, bytes));
        Ok(())
    }

    pub(super) fn expire(&mut self, now: Instant) {
        self.limits.retain(|_, calls| {
            calls
                .back()
                .is_some_and(|(at, _)| now.duration_since(*at) < SECOND)
        });
        while self
            .frames
            .front()
            .is_some_and(|f| now.duration_since(f.at) >= SECOND)
        {
            self.frames.pop_front();
        }
    }

    pub(super) fn discard(&mut self, session: u64) {
        self.frames.retain(|f| f.from != session);
    }

    pub(super) fn forget(&mut self, session: u64) {
        self.frames.retain_mut(|f| {
            f.targets.retain(|(to, _)| *to != session);
            f.from != session && !f.targets.is_empty()
        });
    }

    fn enqueue(&mut self, frame: Frame) {
        if self.frames.iter().filter(|f| f.from == frame.from).count() >= PER_SENDER
            && let Some(i) = self.frames.iter().position(|f| f.from == frame.from)
        {
            self.frames.remove(i);
        }
        let mut bytes = self.frames.iter().map(|f| f.data.len()).sum::<usize>() + frame.data.len();
        while bytes > MAX_BUFFER {
            bytes -= self.frames.pop_front().unwrap().data.len();
        }
        self.frames.push_back(frame);
    }

    fn receive(&mut self, session: u64, allowed: impl Fn(u64) -> bool) -> String {
        let mut out = String::from(r#"{"frames":["#);
        let mut count = 0;
        self.frames.retain_mut(|f| {
            if count < PER_REPLY
                && let Some(i) = f.targets.iter().position(|(to, _)| *to == session)
            {
                let (_, key) = f.targets.swap_remove(i);
                if allowed(f.from) {
                    if count != 0 {
                        out.push(',');
                    }
                    // При приёме обе строки уже проверены на канонический base64.
                    write!(
                        out,
                        r#"{{"from":{},"seq":{},"key":"{key}","data":"{}"}}"#,
                        f.from, f.seq, f.data
                    )
                    .unwrap();
                    count += 1;
                }
            }
            !f.targets.is_empty()
        });
        out.push_str("]}");
        out
    }
}

// В обе стороны проверяем маршрут именно между действующими сессиями.
fn partner<'a>(
    peers: &'a BTreeMap<u64, Peer>,
    user: u64,
    me: &Peer,
    target: u64,
) -> Option<(u64, &'a Peer)> {
    let uid = me.relay.as_ref()?.remote(target)?;
    let peer = peers.get(&uid)?;
    (peer.channel == me.channel
        && peer.session == target
        && peer.video_seq.is_some()
        && peer.relay.as_ref()?.remote(me.session) == Some(user))
    .then_some((uid, peer))
}

impl Voice {
    pub(crate) fn video(
        &mut self,
        user: u64,
        args: &[&str],
        mute_status: impl Fn(u64) -> Option<bool>,
    ) -> Result<String, String> {
        let [channel, session, seq, targets, data] = args else {
            return Err(INVALID.into());
        };
        let (channel, session, seq) = (id(channel)?, id(session)?, id(seq)?);
        let peer = self
            .peers
            .get(&user)
            .filter(|p| p.channel == channel && p.session == session)
            .ok_or(INACTIVE)?;
        let last = peer.video_seq.ok_or(INACTIVE)?;
        let muted = mute_status(user).ok_or(INACTIVE)?;
        let now = Instant::now();
        self.video_relay
            .admit(user, now, targets.len() + data.len())?;
        if seq <= last || targets.is_empty() != data.is_empty() {
            return Err(INVALID.into());
        }
        if !data.is_empty() {
            if !(40..=MAX_DATA).contains(&data.len()) || !valid_base64(data) {
                return Err(INVALID.into());
            }
            let mut keys = Vec::new();
            for entry in targets.split(',') {
                let (to, key) = entry.split_once(':').ok_or(INVALID)?;
                let to = id(to)?;
                if keys.len() >= MAX_ROOM - 1
                    || keys.iter().any(|(s, _)| *s == to)
                    || key.len() != 80
                    || key.ends_with('=')
                    || !valid_base64(key)
                {
                    return Err(INVALID.into());
                }
                let (uid, _) = partner(&self.peers, user, peer, to).ok_or(INACTIVE)?;
                mute_status(uid).ok_or(INACTIVE)?;
                keys.push((to, key.into()));
            }
            // Первое изображение могло опередить voice_status. Не накапливаем
            // его и не выдаём после снятия мута или включения камеры.
            if muted || peer.muted || peer.video.is_none() {
                self.peers.get_mut(&user).unwrap().video_seq = Some(seq);
                return Ok(EMPTY.into());
            }
            self.video_relay.enqueue(Frame {
                at: now,
                from: session,
                seq,
                targets: keys,
                data: (*data).into(),
            });
        }
        let result = self.video_relay.receive(session, |from| {
            partner(&self.peers, user, peer, from).is_some_and(|(uid, sender)| {
                sender.video.is_some() && !sender.muted && mute_status(uid) == Some(false)
            })
        });
        self.peers.get_mut(&user).unwrap().video_seq = Some(seq);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DATA: &str = "0123456789012345678901234567890123456789";
    const KEY: &str =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/ABCDEFGHIJKLMNOP";

    fn join(v: &mut Voice, user: u64, room: u64, version: &str) {
        v.join_modern(
            user,
            room,
            false,
            &format!("04{}", "b".repeat(128)),
            version,
        )
        .unwrap();
    }

    fn room(n: u64) -> Voice {
        let mut v = Voice::default();
        for i in 1..=n {
            join(&mut v, i * 10, 5, "v6");
            if i != 1 {
                v.fallback(10, 5, 1, i * 10, i).unwrap();
            }
            v.execute(i * 10, "voice_status", &[&i.to_string(), "on", "screen"])
                .unwrap();
        }
        v
    }

    fn post(v: &mut Voice, s: u64, n: u64, targets: &str, data: &str) -> Result<String, String> {
        v.video(
            s * 10,
            &["5", &s.to_string(), &n.to_string(), targets, data],
            |_| Some(false),
        )
    }

    fn poll(v: &mut Voice, s: u64, n: u64) -> String {
        post(v, s, n, "", "").unwrap()
    }

    #[test]
    fn video_fanout_requires_a_live_v6_pair_and_gives_each_recipient_only_their_key() {
        let mut v = room(3);
        join(&mut v, 40, 5, "v5");
        v.fallback(10, 5, 1, 40, 4).unwrap();
        let state = v.state(10, &[5], Some(1));
        assert!(state.contains(r#""videoRelay":true"#));
        assert_eq!(state.matches(r#""v5":true,"v6":true"#).count(), 3);
        assert_eq!(state.matches(r#""v5":true"#).count(), 4);
        for (s, to) in [(1, 4), (4, 1), (2, 3), (2, 2)] {
            assert!(post(&mut v, s, 1, &format!("{to}:{KEY}"), DATA).is_err());
        }
        let second = "x".repeat(80);
        let targets = format!("2:{KEY},3:{second}");
        let heartbeat = v.peers[&10].last_seen;
        assert_eq!(post(&mut v, 1, 5, &targets, DATA).unwrap(), EMPTY);
        assert_eq!(v.video_relay.frames.len(), 1);
        assert_eq!(v.peers[&10].last_seen, heartbeat);
        assert!(post(&mut v, 1, 5, &targets, DATA).is_err());
        assert!(post(&mut v, 1, 4, "", "").is_err());
        assert!(
            v.video(20, &["5", "3", "1", "", ""], |_| Some(false))
                .is_err()
        );
        assert!(
            v.video(20, &["6", "2", "1", "", ""], |_| Some(false))
                .is_err()
        );
        for (s, key) in [(2, KEY), (3, second.as_str())] {
            assert_eq!(
                poll(&mut v, s, 1),
                format!(r#"{{"frames":[{{"from":1,"seq":5,"key":"{key}","data":"{DATA}"}}]}}"#)
            );
            assert!(post(&mut v, s, 1, "", "").is_err());
            assert_eq!(poll(&mut v, s, 2), EMPTY);
        }
        assert!(v.video_relay.frames.is_empty());
    }

    #[test]
    fn video_validates_the_whole_batch_before_sending_or_reading() {
        let mut v = room(3);
        let to = format!("2:{KEY}");
        post(&mut v, 2, 1, &format!("1:{KEY}"), DATA).unwrap();
        for bad in [
            "".into(),
            format!("02:{KEY}"),
            format!("{to},{to}"),
            format!("{to},3:123"),
            format!("2:{}=", "a".repeat(79)),
            format!("2:{}_", "a".repeat(79)),
        ] {
            assert!(post(&mut v, 1, 1, &bad, DATA).is_err());
        }
        for bad in [
            "".into(),
            "x".repeat(36),
            "x".repeat(41),
            "x".repeat(MAX_DATA + 4),
            format!("{}AB==", "x".repeat(36)),
        ] {
            assert!(post(&mut v, 1, 1, &to, &bad).is_err());
        }
        assert_eq!(poll(&mut v, 2, 2), EMPTY);
        assert!(poll(&mut v, 1, 1).contains(DATA));
        assert!(post(&mut v, 1, 0, "", "").is_err());
        assert!(post(&mut v, 1, 1 << 53, "", "").is_err());
    }

    #[test]
    fn video_stop_switch_mute_and_leave_revoke_queued_frames() {
        let mut v = room(2);
        let to = format!("2:{KEY}");
        for (n, mode) in [(1, "camera"), (2, "off")] {
            post(&mut v, 1, n, &to, DATA).unwrap();
            v.execute(10, "voice_status", &["1", "on", mode]).unwrap();
            assert!(v.video_relay.frames.is_empty());
        }
        assert_eq!(post(&mut v, 1, 3, &to, DATA).unwrap(), EMPTY);
        v.execute(10, "voice_status", &["1", "on", "screen"])
            .unwrap();
        assert!(post(&mut v, 1, 3, &to, DATA).is_err());
        assert_eq!(poll(&mut v, 2, 1), EMPTY);
        post(&mut v, 1, 4, &to, DATA).unwrap();
        v.set_muted(10, true);
        post(&mut v, 1, 5, &to, DATA).unwrap();
        assert_eq!(poll(&mut v, 2, 2), EMPTY);
        post(&mut v, 2, 3, &format!("1:{KEY}"), DATA).unwrap();
        assert!(poll(&mut v, 1, 6).contains(DATA));
        post(&mut v, 2, 4, &format!("1:{KEY}"), DATA).unwrap();
        join(&mut v, 10, 6, "v6");
        assert!(v.video_relay.frames.is_empty());
        assert!(post(&mut v, 1, 7, "", "").is_err());
        assert!(post(&mut v, 2, 5, &format!("1:{KEY}"), DATA).is_err());
        v.peers.get_mut(&20).unwrap().last_seen -= super::super::TIMEOUT;
        assert_eq!(poll(&mut v, 2, 6), EMPTY);
        v.expire();
        assert_eq!(v.active(20), None);
    }

    #[test]
    fn video_rechecks_current_permissions_in_both_directions() {
        let mut v = room(2);
        let to = format!("2:{KEY}");
        let blocked = |uid| (uid != 20).then_some(false);
        assert!(v.video(10, &["5", "1", "1", &to, DATA], blocked).is_err());
        assert!(v.video(20, &["5", "2", "1", "", ""], blocked).is_err());
        v.video(10, &["5", "1", "1", &to, DATA], |uid| Some(uid == 10))
            .unwrap();
        assert!(v.video_relay.frames.is_empty());
        post(&mut v, 1, 2, &to, DATA).unwrap();
        assert_eq!(
            v.video(20, &["5", "2", "1", "", ""], |uid| Some(uid == 10))
                .unwrap(),
            EMPTY
        );
        assert_eq!(poll(&mut v, 2, 2), EMPTY);
    }

    #[test]
    fn video_drops_old_frames_bounds_each_reply_and_expires_in_one_second() {
        let mut v = room(3);
        for s in 2..=3 {
            for n in 1..=7 {
                post(&mut v, s, n, &format!("1:{KEY}"), DATA).unwrap();
            }
        }
        let first = poll(&mut v, 1, 1);
        assert_eq!(first.matches(r#""from""#).count(), 8);
        assert!(!first.contains(r#""seq":1,"#));
        assert_eq!(poll(&mut v, 1, 2).matches(r#""from":3"#).count(), 4);
        assert_eq!(poll(&mut v, 1, 3), EMPTY);
        post(&mut v, 2, 8, &format!("1:{KEY}"), DATA).unwrap();
        v.video_relay.expire(Instant::now() + SECOND);
        assert_eq!(poll(&mut v, 1, 4), EMPTY);
    }

    #[test]
    fn video_quota_survives_rejoin_and_is_separate_from_audio() {
        let mut v = room(2);
        for n in 1..=14 {
            assert_eq!(poll(&mut v, 1, n), EMPTY);
        }
        assert!(post(&mut v, 1, 15, "", "").is_err());
        v.media(10, &["5", "1", "1", ""], |_| Some(false)).unwrap();
        let data = "A".repeat(MAX_DATA);
        for n in 1..=5 {
            post(&mut v, 2, n, &format!("1:{KEY}"), &data).unwrap();
        }
        assert!(post(&mut v, 2, 6, &format!("1:{KEY}"), &data).is_err());
        join(&mut v, 10, 5, "v6");
        let poll = |v: &mut Voice| v.video(10, &["5", "3", "1", "", ""], |_| Some(false));
        assert!(poll(&mut v).is_err());
        v.video_relay.expire(Instant::now() + SECOND);
        assert_eq!(poll(&mut v).unwrap(), EMPTY);
    }

    #[test]
    fn video_total_buffer_drops_oldest_without_duplicating_payloads() {
        let mut relay = VideoRelay::default();
        for seq in 1..=160 {
            relay.enqueue(Frame {
                at: Instant::now(),
                from: seq % 64 + 1,
                seq,
                targets: vec![(100, KEY.into()), (101, KEY.into())],
                data: "x".repeat(MAX_DATA).into(),
            });
        }
        assert_eq!(relay.frames.len(), MAX_BUFFER / MAX_DATA);
        assert_eq!(relay.frames.back().unwrap().seq, 160);
        relay.forget(100);
        assert_eq!(relay.frames.len(), MAX_BUFFER / MAX_DATA);
        relay.forget(101);
        assert!(relay.frames.is_empty());
    }
}
