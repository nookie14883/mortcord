//! Ephemeral WebRTC signalling. The engine checks membership and channel permissions.
mod relay;
mod video;

use crate::quote;
use relay::{MediaLimits, Relay};
use std::collections::{BTreeMap, BTreeSet};
use std::net::IpAddr;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_SDP: usize = 16 * 1024;
const MAX_ROOM: usize = 8;
const MAX_ACTIVE: usize = 128;
const WINDOW: Duration = Duration::from_secs(10);
const MAX_JOINS: u8 = 8;
const INVALID: &str = "Некорректный голосовой сигнал";

fn id(raw: &str) -> Result<u64, &'static str> {
    if raw.starts_with('0') || raw.len() > 16 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(INVALID);
    }
    raw.parse().ok().filter(|n| *n < (1 << 53)).ok_or(INVALID)
}

fn valid_candidate(line: &str) -> bool {
    let fields = line.split_ascii_whitespace().collect::<Vec<_>>();
    let [
        _,
        component,
        transport,
        priority,
        host,
        port,
        "typ",
        kind,
        ..,
    ] = fields.as_slice()
    else {
        return false;
    };
    let address = match host.parse::<IpAddr>().map(|ip| ip.to_canonical()) {
        Ok(IpAddr::V4(ip)) => {
            !ip.is_loopback()
                && !ip.is_link_local()
                && (1..224).contains(&ip.octets()[0])
                && !ip.is_broadcast()
        }
        Ok(IpAddr::V6(ip)) => {
            !ip.is_loopback()
                && !ip.is_multicast()
                && !ip.is_unspecified()
                && !ip.is_unicast_link_local()
        }
        Err(_) => {
            *kind == "host"
                && host.strip_suffix(".local").is_some_and(|label| {
                    (16..=63).contains(&label.len())
                        && label.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
                })
        }
    };
    matches!(*component, "1" | "2")
        && transport.eq_ignore_ascii_case("udp")
        && priority.parse::<u32>().is_ok()
        && address
        && port.parse::<u16>().is_ok_and(|n| n >= 1024)
        && matches!(*kind, "host" | "srflx" | "relay")
        && fields
            .windows(2)
            .all(|pair| pair[0] != "raddr" || pair[1].parse::<IpAddr>().is_ok())
}

fn ice_value(value: &str, min: usize) -> bool {
    (min..=256).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'+'))
}

// Accept the canonical JSON frame emitted by voice.js only. The SDP is ASCII
// with escaped CRLF separators. Quotes or other escapes cannot add JSON fields.
fn valid_signal(payload: &str, from: u64, to: u64, allow_video: bool, stream_audio: bool) -> bool {
    let kind = if from < to { "offer" } else { "answer" };
    let prefix = format!(r#"{{"from":{from},"to":{to},"description":{{"type":"{kind}","sdp":""#);
    let Some(sdp) = payload
        .strip_prefix(&prefix)
        .and_then(|s| s.strip_suffix(r#"\r\n"}}"#))
    else {
        return false;
    };
    if !sdp.starts_with(r"v=0\r\no=") {
        return false;
    }
    let mut audio = false;
    let mut video = false;
    let mut extra_audio = false;
    let mut candidates = 0;
    let mut ufrag = false;
    let mut pwd = false;
    let mut fingerprint = false;
    for (index, line) in sdp.split(r"\r\n").enumerate() {
        if index >= 192
            || line.len() > 1024
            || line.as_bytes().get(1) != Some(&b'=')
            || !line.as_bytes()[0].is_ascii_lowercase()
            || !line
                .bytes()
                .all(|b| (32..=126).contains(&b) && !matches!(b, b'"' | b'\\'))
        {
            return false;
        }
        if line.starts_with("c=") || line.starts_with("a=rtcp:") && line.contains(" IN ") {
            if !line
                .split_ascii_whitespace()
                .next_back()
                .is_some_and(|host| host.parse::<IpAddr>().is_ok())
            {
                return false;
            }
        } else if line.starts_with("m=") {
            if !line.contains(" UDP/TLS/RTP/SAVPF ") {
                return false;
            }
            if !audio && line.starts_with("m=audio ") {
                audio = true;
            } else if allow_video && audio && !video && line.starts_with("m=video ") {
                // Chromium supplies ICE credentials and a fingerprint for each media section.
                if !(ufrag && pwd && fingerprint) {
                    return false;
                }
                video = true;
                ufrag = false;
                pwd = false;
                fingerprint = false;
            } else if stream_audio && video && !extra_audio && line.starts_with("m=audio ") {
                if !(ufrag && pwd && fingerprint) {
                    return false;
                }
                extra_audio = true;
                ufrag = false;
                pwd = false;
                fingerprint = false;
            } else {
                return false;
            }
        } else if line.starts_with("a=candidate:") {
            candidates += 1;
            if candidates > 32 || !valid_candidate(line) {
                return false;
            }
        } else if let Some(value) = line.strip_prefix("a=ice-ufrag:") {
            if ufrag || !ice_value(value, 4) {
                return false;
            }
            ufrag = true;
        } else if let Some(value) = line.strip_prefix("a=ice-pwd:") {
            if pwd || !ice_value(value, 22) {
                return false;
            }
            pwd = true;
        } else if let Some(value) = line.strip_prefix("a=fingerprint:sha-256 ") {
            if fingerprint
                || value.len() != 95
                || !value
                    .split(':')
                    .all(|part| part.len() == 2 && part.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                return false;
            }
            fingerprint = true;
        } else if line.starts_with("a=remote-candidates:") || line.starts_with("a=crypto:") {
            return false;
        }
    }
    audio && candidates > 0 && ufrag && pwd && fingerprint
}

#[derive(Default)]
pub struct Voice {
    peers: BTreeMap<u64, Peer>,
    joins: BTreeMap<u64, (Instant, u8)>,
    media_limits: MediaLimits,
    video_relay: video::VideoRelay,
    next_session: u64,
}

struct Peer {
    channel: u64,
    v2: bool,
    muted: bool,
    // Informational only. A local status cannot override moderation.
    status: &'static str,
    session: u64,
    relay: Option<Relay>,
    v4: bool,
    v5: bool,
    v7: bool,
    video: Option<&'static str>,
    // У v6 отдельный счётчик видео на всю сессию, включая паузы и смену источника.
    video_seq: Option<u64>,
    last_seen: Instant,
    inbox: Vec<Signal>,
    // At most one offer and one answer per pair, even after draining the inbox.
    received: BTreeSet<u64>,
}

impl Peer {
    // Старый клиент не знает о муте, поэтому такую пару нельзя соединять.
    fn compatible(&self, other: &Self) -> bool {
        (!self.muted || other.v2) && (!other.muted || self.v2)
    }

    fn forget(&mut self, user: u64) {
        self.inbox.retain(|s| s.from != user);
        self.received.remove(&user);
    }
}

struct Signal {
    from: u64,
    session: u64,
    payload: String,
}

impl Voice {
    // После перезапуска запоздалый leave от старой вкладки не должен совпасть
    // с первым вызовом. Микросекунды задают начало диапазона, старший бит
    // безопасных целых JavaScript остаётся в запасе для счётчика звонков.
    pub fn for_launch(started: SystemTime) -> Self {
        let micros = started
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros();
        Self {
            next_session: (micros % (1 << 52)) as u64,
            ..Self::default()
        }
    }

    pub fn expire(&mut self) {
        let now = Instant::now();
        self.media_limits.expire(now);
        self.video_relay.expire(now);
        self.joins.retain(|_, (start, _)| start.elapsed() < WINDOW);
        let expired: Vec<_> = self
            .peers
            .iter_mut()
            .filter_map(|(&id, p)| {
                if let Some(relay) = &mut p.relay {
                    relay.expire(now);
                }
                (now.duration_since(p.last_seen) >= TIMEOUT).then_some(id)
            })
            .collect();
        for id in expired {
            self.leave(id);
        }
    }

    pub fn active(&self, user: u64) -> Option<u64> {
        self.peers.get(&user).map(|p| p.channel)
    }

    pub fn leave(&mut self, user: u64) {
        if let Some(left) = self.peers.remove(&user) {
            self.video_relay.forget(left.session);
            for peer in self.peers.values_mut() {
                peer.forget(user);
                if let Some(relay) = &mut peer.relay {
                    relay.forget(left.session);
                }
            }
        }
    }

    pub fn set_muted(&mut self, user: u64, muted: bool) {
        let Some(peer) = self.peers.get_mut(&user) else {
            return;
        };
        if peer.muted == muted {
            return;
        }
        if muted && !peer.v2 {
            self.leave(user);
            return;
        }
        peer.muted = muted;
        if muted {
            peer.video = None;
            self.video_relay.discard(peer.session);
            // Отзываем старые сигналы в обе стороны. После снятия мута такая
            // пара сможет заново обменяться SDP с теми же номерами сессий.
            let channel = peer.channel;
            let session = peer.session;
            let mut older = Vec::new();
            for (&id, other) in &mut self.peers {
                if other.channel != channel {
                    continue;
                }
                if let Some(relay) = &mut other.relay {
                    relay.discard(session);
                }
                if !other.v2 {
                    other.forget(user);
                    older.push(id);
                }
            }
            let peer = self.peers.get_mut(&user).unwrap();
            for id in older {
                peer.forget(id);
            }
        }
    }

    pub fn join(
        &mut self,
        user: u64,
        channel: &str,
        v2: bool,
        muted: bool,
    ) -> Result<String, String> {
        if muted && !v2 {
            return Err(
                "Микрофон отключён на сервере. Обновите Mortcord для входа слушателем".into(),
            );
        }
        let channel = id(channel)?;
        if (!self.peers.contains_key(&user) && self.peers.len() >= MAX_ACTIVE)
            || self
                .peers
                .iter()
                .filter(|(id, p)| **id != user && p.channel == channel)
                .count()
                >= MAX_ROOM
        {
            return Err("Голосовой канал или сервер заполнен".into());
        }
        if !self.joins.contains_key(&user) && self.joins.len() >= 2 * MAX_ACTIVE {
            return Err("Слишком много подключений, повторите позже".into());
        }
        let (_, count) = self
            .joins
            .entry(user)
            .or_insert_with(|| (Instant::now(), 0));
        if *count >= MAX_JOINS {
            return Err("Слишком частая смена каналов, подождите 10 секунд".into());
        }
        *count += 1;
        self.leave(user);
        self.next_session += 1;
        let session = self.next_session;
        self.peers.insert(
            user,
            Peer {
                channel,
                v2,
                muted,
                status: "on",
                session,
                relay: None,
                v4: false,
                v5: false,
                v7: false,
                video: None,
                video_seq: None,
                last_seen: Instant::now(),
                inbox: Vec::new(),
                received: BTreeSet::new(),
            },
        );
        Ok(format!(r#"{{"session":{session},"muted":{muted}}}"#))
    }

    pub fn execute(&mut self, user: u64, op: &str, args: &[&str]) -> Result<String, String> {
        match (op, args) {
            ("voice_leave", []) => {
                self.leave(user);
                Ok("{}".into())
            }
            ("voice_leave", [session]) => {
                let session = id(session)?;
                if self.peers.get(&user).is_some_and(|p| p.session == session) {
                    self.leave(user);
                }
                Ok("{}".into())
            }
            ("voice_status", [session, status] | [session, status, _]) => {
                let session = id(session)?;
                let peer = self
                    .peers
                    .get_mut(&user)
                    .filter(|p| p.session == session)
                    .ok_or(INVALID)?;
                let video = match args.get(2).copied() {
                    None => peer.video,
                    Some("off") if peer.v5 => None,
                    Some("screen") if peer.v5 && !peer.muted => Some("screen"),
                    Some("screen_audio") if peer.v7 && !peer.muted => Some("screen_audio"),
                    Some("camera") if peer.v5 && !peer.muted => Some("camera"),
                    _ => return Err(INVALID.into()),
                };
                peer.status = match *status {
                    "on" => "on",
                    "mic" => "mic",
                    "deaf" => "deaf",
                    _ => return Err(INVALID.into()),
                };
                if peer.video != video {
                    self.video_relay.discard(session);
                    peer.video = video;
                }
                Ok("{}".into())
            }
            ("voice_fallback", [channel, session, to, target]) => {
                self.fallback(user, id(channel)?, id(session)?, id(to)?, id(target)?)
            }
            ("voice_signal", [channel, to, payload]) => {
                let channel = id(channel)?;
                let to = id(to)?;
                if user == to || payload.is_empty() || payload.len() > MAX_SDP {
                    return Err(INVALID.into());
                }
                let sender = self
                    .peers
                    .get(&user)
                    .filter(|p| p.channel == channel)
                    .ok_or("Сначала войдите в голосовой канал")?;
                let session = sender.session;
                let got_offer =
                    sender.received.contains(&to) && !sender.inbox.iter().any(|s| s.from == to);
                let peer = self
                    .peers
                    .get(&to)
                    .filter(|p| p.channel == channel && sender.compatible(p))
                    .ok_or("Участник вышел из канала")?;
                if peer.received.contains(&user)
                    || (session > peer.session && !got_offer)
                    || !valid_signal(
                        payload,
                        session,
                        peer.session,
                        sender.v5 && peer.v5,
                        sender.v7 && peer.v7,
                    )
                {
                    return Err(INVALID.into());
                }
                let peer = self.peers.get_mut(&to).unwrap();
                peer.received.insert(user);
                peer.inbox.push(Signal {
                    from: user,
                    session,
                    payload: (*payload).into(),
                });
                Ok("{}".into())
            }
            _ => Err("Неверная голосовая команда".into()),
        }
    }

    pub(crate) fn join_modern(
        &mut self,
        user: u64,
        channel: u64,
        muted: bool,
        key: &str,
        version: &str,
    ) -> Result<String, String> {
        let reply = self.join_v3(user, &channel.to_string(), muted, key)?;
        let peer = self.peers.get_mut(&user).unwrap();
        peer.v4 = true;
        peer.v7 = version == "v7";
        peer.v5 = matches!(version, "v5" | "v6" | "v7");
        peer.video_seq = matches!(version, "v6" | "v7").then_some(0);
        Ok(reply)
    }

    pub(crate) fn v4_room(&self, user: u64, session: Option<u64>) -> Option<u64> {
        self.peers
            .get(&user)
            .filter(|p| p.v4 && Some(p.session) == session)
            .map(|p| p.channel)
    }

    pub(crate) fn open_conversation(&self, channel: u64) -> bool {
        let mut room = self.peers.values().filter(|p| p.channel == channel);
        room.clone().count() < MAX_ROOM && room.any(|p| p.v4 && !p.muted && p.status != "deaf")
    }

    pub fn state(&mut self, user: u64, visible: &[u64], session: Option<u64>) -> String {
        let viewer = self.peers.get(&user);
        let members = self
            .peers
            .iter()
            .filter(|(_, p)| {
                visible.contains(&p.channel)
                    && viewer.is_none_or(|v| v.channel != p.channel || v.compatible(p))
            })
            .map(|(id, p)| {
                let mut extra = match (viewer, &p.relay) {
                    (Some(v), Some(other))
                        if *id != user
                            && v.channel == p.channel
                            && session == Some(v.session)
                            && v.relay.is_some() =>
                    {
                        other.member_fields(v.session)
                    }
                    _ => String::new(),
                };
                if p.v4 {
                    extra.push_str(r#","v4":true"#);
                }
                if p.v5 {
                    extra.push_str(r#","v5":true"#);
                    if p.video_seq.is_some() {
                        extra.push_str(r#","v6":true"#);
                    }
                    if p.v7 {
                        extra.push_str(r#","v7":true"#);
                    }
                    if let Some(video) = p.video
                        && viewer.is_some_and(|v| {
                            v.v5 && v.channel == p.channel && session == Some(v.session)
                        })
                    {
                        if video == "screen_audio" {
                            extra.push_str(r#","video":"screen","streamAudio":true"#);
                        } else {
                            extra.push_str(&format!(r#","video":"{video}""#));
                        }
                    }
                }
                let status = match p.status {
                    "mic" => r#","status":"mic""#,
                    "deaf" => r#","status":"deaf""#,
                    _ => "",
                };
                format!(
                    r#"{{"id":{id},"channel":{},"session":{},"muted":{}{status}{extra}}}"#,
                    p.channel, p.session, p.muted
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let mut signals = Vec::new();
        // Other tabs for the same profile must not consume this call's SDP or
        // keep its membership alive after the active tab is gone.
        if let Some(peer) = self.peers.get_mut(&user)
            && visible.contains(&peer.channel)
            && session == Some(peer.session)
        {
            peer.last_seen = Instant::now();
            for s in peer.inbox.drain(..) {
                signals.push(format!(
                    r#"{{"from":{},"session":{},"payload":{}}}"#,
                    s.from,
                    s.session,
                    quote(&s.payload)
                ));
            }
        }
        let requested = session.map_or_else(|| "null".into(), |id| id.to_string());
        format!(
            r#"{{"members":[{members}],"signals":[{}],"requested":{requested},"relay":true,"status":true,"magic":true,"video":true,"videoRelay":true,"streamAudio":true}}"#,
            signals.join(",")
        )
    }
}

#[cfg(test)]
pub(crate) fn test_offer(from: u64, to: u64) -> String {
    let sdp = format!(
        "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n\
        m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:test\r\n\
        a=ice-pwd:fakeTestPasswordForIceOnly\r\na=fingerprint:sha-256 {}FF\r\n\
        a=candidate:1 1 udp 123 192.0.2.1 9999 typ host\r\n",
        "00:".repeat(31)
    );
    format!(
        r#"{{"from":{from},"to":{to},"description":{{"type":"offer","sdp":{}}}}}"#,
        quote(&sdp)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_is_limited_to_one_track_on_modern_calls() {
        let audio = test_offer(1, 2);
        let extra = audio
            .split_once("m=audio ")
            .unwrap()
            .1
            .split_once(r"\r\n")
            .unwrap()
            .1;
        let audio_video = format!(
            "{}m=video 9 UDP/TLS/RTP/SAVPF 96 97\\r\\n{}",
            &audio[..audio.len() - 3],
            extra
        );
        assert!(valid_signal(&audio_video, 1, 2, true, false));
        assert!(!valid_signal(&audio_video, 1, 2, false, false));
        let sound = format!(
            "{}m=audio 9 UDP/TLS/RTP/SAVPF 111\\r\\n{}",
            &audio_video[..audio_video.len() - 3],
            extra
        );
        assert!(valid_signal(&sound, 1, 2, true, true));
        assert!(!valid_signal(&sound, 1, 2, true, false));
        assert!(!valid_signal(
            &sound.replace("m=video", "m=audio"),
            1,
            2,
            true,
            true
        ));
        assert!(!valid_signal(
            &format!(
                "{}m=audio 9 UDP/TLS/RTP/SAVPF 111\\r\\n{}",
                &sound[..sound.len() - 3],
                extra
            ),
            1,
            2,
            true,
            true
        ));
        assert!(!valid_signal(
            &audio_video.replace("m=video", "m=application"),
            1,
            2,
            true,
            true
        ));
        assert!(!valid_signal(
            &audio_video.replace("m=video", "m=audio"),
            1,
            2,
            true,
            true
        ));
        assert!(!valid_signal(
            &audio_video.replace("m=video ", r"m=video 9 UDP/TLS/RTP/SAVPF 96\r\nm=video "),
            1,
            2,
            true,
            true
        ));
        assert!(valid_signal(&audio, 1, 2, true, false));
        for enabled in [false, true] {
            let mut voice = Voice::default();
            let key = format!("04{}", "a".repeat(128));
            voice.join_modern(10, 5, false, &key, "v5").unwrap();
            voice
                .join_modern(20, 5, false, &key, if enabled { "v5" } else { "v4" })
                .unwrap();
            let send = voice.execute(10, "voice_signal", &["5", "20", &audio_video]);
            assert_eq!(send.is_ok(), enabled);
            assert_eq!(voice.state(20, &[5], Some(2)).contains("m=video"), enabled);
        }
    }

    #[test]
    fn only_a_current_video_session_can_show_its_source_to_room_peers() {
        let mut v = Voice::default();
        let key = format!("04{}", "a".repeat(128));
        for (user, room, enabled) in [(10, 5, true), (20, 5, true), (30, 6, true), (40, 5, false)] {
            v.join_modern(user, room, false, &key, if enabled { "v5" } else { "v4" })
                .unwrap();
        }
        let screen = r#""video":"screen""#;
        for (user, id) in [(10, "2"), (40, "4")] {
            assert!(
                v.execute(user, "voice_status", &[id, "on", "screen"])
                    .is_err()
            );
        }
        v.execute(10, "voice_status", &["1", "mic", "screen"])
            .unwrap();
        assert!(v.state(20, &[5], Some(2)).contains(screen));
        assert!(!v.state(20, &[5], None).contains(screen));
        assert!(!v.state(30, &[5, 6], Some(3)).contains(screen));
        assert!(!v.state(40, &[5], Some(4)).contains(screen));
        assert!(
            v.execute(10, "voice_status", &["1", "on", "other"])
                .is_err()
        );
        v.execute(10, "voice_status", &["1", "on", "off"]).unwrap();
        assert!(!v.state(20, &[5], Some(2)).contains(screen));
        v.execute(10, "voice_status", &["1", "on", "camera"])
            .unwrap();
        v.set_muted(10, true);
        assert!(
            v.execute(10, "voice_status", &["1", "on", "camera"])
                .is_err()
        );
        assert!(!v.state(20, &[5], Some(2)).contains(r#""video":"camera""#));
    }

    #[test]
    fn screen_sound_requires_a_current_v7_sender() {
        let mut v = Voice::default();
        let key = format!("04{}", "a".repeat(128));
        for (user, version) in [(10, "v7"), (20, "v6"), (30, "v7")] {
            v.join_modern(user, 5, false, &key, version).unwrap();
        }
        let share = ["1", "mic", "screen_audio"];
        assert!(
            v.execute(20, "voice_status", &["2", "mic", "screen_audio"])
                .is_err()
        );
        v.execute(10, "voice_status", &share).unwrap();
        let screen = r#""video":"screen","streamAudio":true"#;
        assert!(v.state(20, &[5], Some(2)).contains(screen));
        assert!(v.state(30, &[5], Some(3)).contains(screen));
        assert!(!v.state(30, &[5], None).contains(screen));
        v.set_muted(10, true);
        assert!(v.execute(10, "voice_status", &share).is_err());
        assert!(!v.state(30, &[5], Some(3)).contains(screen));
    }

    fn pair() -> Voice {
        let mut v = Voice::default();
        v.join(10, "5", false, false).unwrap();
        v.join(20, "5", false, false).unwrap();
        v
    }

    #[test]
    fn listener_mute_isolates_only_old_peers_and_resets_their_signals() {
        let mut v = Voice::default();
        v.join(10, "5", false, false).unwrap();
        assert_eq!(
            v.join(20, "5", true, false).unwrap(),
            r#"{"session":2,"muted":false}"#
        );
        v.join(30, "5", true, false).unwrap();
        let offer = test_offer(1, 2);
        let args = ["5", "20", &offer];
        v.execute(10, "voice_signal", &args).unwrap();
        v.execute(20, "voice_signal", &["5", "30", &test_offer(2, 3)])
            .unwrap();
        v.set_muted(20, true);
        let legacy = v.state(10, &[5], Some(1));
        assert!(!legacy.contains(r#""id":20"#) && legacy.contains(r#""id":30"#));
        let listener = v.state(20, &[5], Some(2));
        assert!(!listener.contains(r#""id":10"#) && !listener.contains("offer"));
        let current = v.state(30, &[5], Some(3));
        assert!(current.contains(r#""id":20,"channel":5,"session":2,"muted":true"#));
        assert!(current.contains("offer"));
        assert!(v.execute(10, "voice_signal", &args).is_err());
        v.join(40, "5", false, false).unwrap();
        assert!(
            v.execute(20, "voice_signal", &["5", "40", &test_offer(2, 4)])
                .is_err()
        );
        v.set_muted(20, false);
        v.execute(10, "voice_signal", &args).unwrap();
        assert!(v.state(20, &[5], Some(2)).contains("offer"));
        v.set_muted(10, true);
        assert!(v.active(10).is_none());
        assert!(v.join(10, "5", false, true).is_err());
        assert_eq!(
            v.join(10, "5", true, true).unwrap(),
            r#"{"session":5,"muted":true}"#
        );
    }

    #[test]
    fn status_is_scoped_to_the_current_session_and_cannot_unmute() {
        let mut v = Voice::default();
        v.join(10, "5", true, true).unwrap();
        v.join(20, "5", true, false).unwrap();
        assert!(v.state(20, &[5], Some(2)).contains(r#""status":true"#));
        for value in ["mic", "deaf", "on"] {
            v.execute(10, "voice_status", &["1", value]).unwrap();
            let state = v.state(20, &[5], Some(2));
            assert!(state.contains(r#""id":10,"channel":5,"session":1,"muted":true"#));
            assert_eq!(
                state.contains(&format!(r#""status":"{value}""#)),
                value != "on"
            );
            assert!(!v.state(30, &[6], None).contains(r#""id":10"#));
        }
        assert!(v.execute(20, "voice_status", &["1", "deaf"]).is_err());
        assert!(v.execute(10, "voice_status", &["1", "hidden"]).is_err());
        v.execute(10, "voice_status", &["1", "mic"]).unwrap();
        v.join(10, "5", true, false).unwrap();
        assert!(v.execute(10, "voice_status", &["1", "deaf"]).is_err());
        assert_eq!(v.peers[&10].status, "on");
        v.peers.get_mut(&10).unwrap().last_seen -= TIMEOUT;
        v.execute(10, "voice_status", &["3", "mic"]).unwrap();
        v.expire();
        assert!(v.active(10).is_none());
    }

    #[test]
    fn private_signals_are_delivered_once() {
        let mut v = pair();
        v.execute(10, "voice_signal", &["5", "20", &test_offer(1, 2)])
            .unwrap();
        assert_eq!(
            v.state(30, &[6], None),
            r#"{"members":[],"signals":[],"requested":null,"relay":true,"status":true,"magic":true,"video":true,"videoRelay":true,"streamAudio":true}"#
        );
        assert!(!v.state(10, &[5], Some(1)).contains("offer"));
        assert!(!v.state(30, &[5], Some(2)).contains("offer"));
        assert!(!v.state(20, &[5], None).contains("offer"));
        assert!(!v.state(20, &[5], Some(1)).contains("offer"));
        assert!(v.state(20, &[5], Some(2)).contains("offer"));
        assert!(!v.state(20, &[5], Some(2)).contains("offer"));
    }

    #[test]
    fn stale_session_from_before_a_restart_cannot_cancel_a_new_call() {
        let launched = UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let mut old = Voice::for_launch(launched);
        let mut new = Voice::for_launch(launched + Duration::from_secs(1));
        old.join(10, "5", false, false).unwrap();
        let previous = old.peers[&10].session.to_string();
        new.join(10, "5", false, false).unwrap();
        new.join(20, "5", false, false).unwrap();
        new.execute(10, "voice_leave", &[&previous]).unwrap();
        assert_eq!(new.active(10), Some(5));
        let (from, to) = (new.peers[&10].session, new.peers[&20].session);
        assert!(from < to && to < (1 << 53));
        new.execute(10, "voice_signal", &["5", "20", &test_offer(from, to)])
            .unwrap();
        assert!(new.state(20, &[5], Some(to)).contains("offer"));
    }

    #[test]
    fn stale_tab_cannot_end_a_new_call_or_renew_it() {
        let mut v = pair();
        v.join(10, "6", false, false).unwrap();
        v.execute(10, "voice_leave", &["1"]).unwrap();
        assert_eq!(v.active(10), Some(6));
        v.peers.get_mut(&10).unwrap().last_seen -= TIMEOUT;
        v.state(10, &[6], Some(1));
        v.state(10, &[6], None);
        v.expire();
        assert_eq!(v.active(10), None);
        v.execute(20, "voice_leave", &["2"]).unwrap();
        assert_eq!(v.active(20), None);
    }

    #[test]
    fn moving_and_expiring_remove_pending_signals() {
        let mut v = pair();
        let offer = test_offer(1, 2);
        let args = ["5", "20", offer.as_str()];
        v.execute(10, "voice_signal", &args).unwrap();
        v.join(10, "6", false, false).unwrap();
        assert!(v.execute(10, "voice_signal", &args).is_err());
        assert!(
            v.execute(10, "voice_signal", &["6", "20", "offer"])
                .is_err()
        );
        assert!(!v.state(20, &[5], Some(2)).contains("offer"));
        v.join(10, "5", false, false).unwrap();
        assert!(v.execute(10, "voice_signal", &args).is_err());
        v.execute(20, "voice_signal", &["5", "10", &test_offer(2, 4)])
            .unwrap();
        v.peers.get_mut(&10).unwrap().last_seen -= TIMEOUT;
        v.expire();
        assert_eq!(v.active(10), None);
        assert!(!v.state(20, &[5], Some(2)).contains("offer"));
        v.execute(20, "voice_leave", &[]).unwrap();
        assert_eq!(v.active(20), None);
    }

    #[test]
    fn invalid_signals_are_rejected_before_delivery() {
        let mut v = pair();
        for args in [
            ["5", "10", "x"],
            ["5", "20", ""],
            ["5", "20", &"x".repeat(MAX_SDP + 1)],
        ] {
            assert!(v.execute(10, "voice_signal", &args).is_err());
        }
        let offer = test_offer(1, 2);
        for bad in [
            "offer".into(),
            test_offer(2, 1),
            test_offer(1, 9),
            offer.replace("offer", "answer"),
            offer.replace("m=audio", "m=video"),
            offer.replace(
                "m=audio",
                r"m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nm=audio",
            ),
            offer.replace("192.0.2.1", "domain.invalid"),
            offer.replace("192.0.2.1", "127.0.0.1"),
            offer.replace("192.0.2.1", "169.254.169.254"),
            offer.replace("192.0.2.1", "ff02::1"),
            offer.replace(" 9999 ", " 443 "),
            offer.replace(" udp ", " tcp "),
            offer.replace("v=0", r#"v=0","extra":"1"#),
            offer.replace("a=ice-pwd", "a=ignored"),
            offer.replace("a=candidate", "a=ignored"),
            offer.replace(
                "a=fingerprint:",
                r"a=fingerprint:sha-256 00\r\na=fingerprint:",
            ),
        ] {
            assert!(v.execute(10, "voice_signal", &["5", "20", &bad]).is_err());
        }
        assert!(v.peers[&20].inbox.is_empty());
        for invalid in ["+5", "05", "0", "", "9007199254740992"] {
            assert!(v.join(10, invalid, false, false).is_err());
        }
    }

    #[test]
    fn one_exchange_per_pair_and_only_after_delivery() {
        let mut v = pair();
        let offer = test_offer(1, 2);
        let answer = test_offer(2, 1).replace("offer", "answer");
        let send = ["5", "20", offer.as_str()];
        let reply = ["5", "10", answer.as_str()];
        assert!(v.execute(20, "voice_signal", &reply).is_err());
        v.execute(10, "voice_signal", &send).unwrap();
        assert!(v.execute(20, "voice_signal", &reply).is_err());
        v.state(20, &[5], Some(2));
        assert!(v.execute(10, "voice_signal", &send).is_err());
        v.execute(20, "voice_signal", &reply).unwrap();
        assert!(v.state(10, &[5], Some(1)).contains("answer"));
        assert!(v.execute(20, "voice_signal", &reply).is_err());
        v.join(20, "5", false, false).unwrap();
        assert!(v.execute(10, "voice_signal", &send).is_err());
        v.execute(10, "voice_signal", &["5", "20", &test_offer(1, 3)])
            .unwrap();
    }

    #[test]
    fn join_limits_preserve_the_existing_session() {
        let mut v = Voice::default();
        for n in 1..=MAX_ROOM as u64 {
            v.join(n, "5", false, false).unwrap();
        }
        v.join(42, "6", false, false).unwrap();
        assert!(v.join(42, "5", false, false).is_err());
        assert_eq!(v.active(42), Some(6));
        for _ in 1..MAX_JOINS {
            v.join(42, "6", false, false).unwrap();
        }
        assert!(v.join(42, "6", false, false).is_err());
        v.joins.get_mut(&42).unwrap().0 -= WINDOW;
        v.expire();
        v.join(42, "6", false, false).unwrap();
    }
}
