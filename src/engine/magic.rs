//! Подбор в открытые разговоры. Служба передаёт зашифрованный ключ
//! между клиентами, в журнал попадает только факт обычного вступления.
use super::*;
use std::hash::{BuildHasher, RandomState};

const EMPTY: &str = "Сейчас нет открытых комнат с собеседниками. Попробуйте чуть позже.";
const EXPIRED: &str = "Комната больше недоступна. Попробуйте ещё раз.";
struct Request {
    at: Instant,
    server: u64,
    channel: u64,
    key: String,
    envelope: Option<String>,
    admitted: bool,
}
impl Request {
    fn live(&self) -> bool {
        self.at.elapsed() < Duration::from_secs(18)
    }
}
#[derive(Default)]
pub(super) struct Matches {
    queue: BTreeMap<u64, Request>,
    pub(super) excluded: BTreeSet<(u64, u64)>,
}

fn valid_key(key: &str) -> bool {
    key.len() == 130
        && key.starts_with("04")
        && key.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
}

impl Server {
    fn open_for(&self, user: u64, channel: u64) -> bool {
        self.magic == Some(channel)
            && self.archived_for.is_none()
            && self.roles.contains(Role::Member)
            && self.roles.allows(Role::Member, P::Voice)
            && !self.members.contains_key(&user)
            && self.members.len() < BETA_MEMBERS
            && !self.left_guests.contains(&user)
            && !self.left_unassigned.contains(&user)
            && !self.muted(user).voice
            && self
                .channels
                .iter()
                .any(|c| c.id == channel && c.voice && c.is_public())
    }
}

impl Engine {
    pub(super) fn set_magic(
        &mut self,
        e: &Entry<'_>,
        server: u64,
        raw: &str,
    ) -> Result<String, String> {
        let s = self
            .servers
            .iter_mut()
            .find(|s| s.id == server)
            .ok_or(DENIED)?;
        if !matches!(s.role(e.actor), Some(Role::Owner | Role::Admin)) {
            return Err(DENIED.into());
        }
        let next = if raw == "0" {
            None
        } else {
            let channel = id(raw)?;
            if !s.roles.contains(Role::Member) {
                return Err("Для Магии нужна роль «Участник»".into());
            }
            if !s
                .channels
                .iter()
                .any(|c| c.id == channel && c.voice && c.is_public())
            {
                return Err("Для Магии нужен открытый голосовой канал".into());
            }
            Some(channel)
        };
        if next != s.magic {
            self.journal.append(e)?;
            s.magic = next;
            self.magic
                .queue
                .retain(|_, r| r.server != server || r.admitted);
        }
        Ok("{}".into())
    }

    fn available(&self, s: &Server, user: u64, channel: u64) -> bool {
        s.open_for(user, channel)
            && !self.magic.excluded.contains(&(s.id, user))
            && self.voice.open_conversation(channel)
    }

    pub(super) fn seek_magic(&mut self, me: u64, key: &str) -> Result<String, String> {
        let local = self.beta.is_none() && key == "local";
        if !local && !valid_key(key) {
            return Err(INVALID.into());
        }
        if let Some(beta) = &mut self.beta {
            beta.admit(me, "magic_seek")?;
        }
        self.magic.queue.retain(|_, r| r.live());
        if self
            .magic
            .queue
            .get(&me)
            .is_some_and(|r| r.at.elapsed() < Duration::from_secs(3))
        {
            return Err("Подождите пару секунд перед новым поиском".into());
        }
        let candidates: Vec<_> = self
            .servers
            .iter()
            .filter_map(|s| {
                let channel = s.magic?;
                self.available(s, me, channel).then_some((s.id, channel))
            })
            .collect();
        if candidates.is_empty() {
            return Err(EMPTY.into());
        }
        let at = Instant::now();
        let index = RandomState::new().hash_one((me, at)) as usize % candidates.len();
        let (server, channel) = candidates[index];
        self.magic.queue.insert(
            me,
            Request {
                at,
                server,
                channel,
                key: key.into(),
                envelope: local.then(String::new),
                admitted: false,
            },
        );
        Ok("{}".into())
    }

    // Заявку видят только текущие клиенты в назначенной голосовой комнате.
    pub(super) fn magic_requests(&self, me: u64, session: Option<u64>) -> String {
        let Some(channel) = self.voice.v4_room(me, session) else {
            return String::new();
        };
        let Some(s) = self
            .servers
            .iter()
            .find(|s| s.magic == Some(channel) && s.has(me, P::Voice))
        else {
            return String::new();
        };
        let requests = self
            .magic
            .queue
            .iter()
            .filter(|&(&user, r)| {
                r.channel == channel
                    && r.live()
                    && r.envelope.is_none()
                    && self.available(s, user, channel)
            })
            .take(4)
            .map(|(user, r)| {
                format!(
                    r#"{{"user":{user},"server":{},"channel":{channel},"key":"{}"}}"#,
                    s.id, r.key
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        if requests.is_empty() {
            String::new()
        } else {
            format!(r#","magicRequests":[{requests}]"#)
        }
    }

    pub(super) fn grant_magic(
        &mut self,
        me: u64,
        session: u64,
        target: u64,
        key: &str,
        envelope: &str,
    ) -> Result<String, String> {
        let channel = self.voice.v4_room(me, Some(session)).ok_or(DENIED)?;
        let r = self
            .magic
            .queue
            .get(&target)
            .filter(|r| r.channel == channel && r.key == key && r.live())
            .ok_or(EXPIRED)?;
        if !self
            .servers
            .iter()
            .any(|s| s.id == r.server && s.has(me, P::Voice) && self.available(s, target, channel))
        {
            return Err(DENIED.into());
        }
        if envelope.len() != 214
            || !envelope.is_ascii()
            || !valid_key(&envelope[..130])
            || !envelope[130..].starts_with("mc1.")
            || !envelope[134..]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
        {
            return Err(INVALID.into());
        }
        self.magic
            .queue
            .get_mut(&target)
            .unwrap()
            .envelope
            .get_or_insert_with(|| envelope.into());
        Ok("{}".into())
    }

    pub(super) fn join_magic(&mut self, me: u64, key: &str, time: u64) -> Result<String, String> {
        let r = self
            .magic
            .queue
            .get(&me)
            .filter(|r| r.key == key && r.live())
            .ok_or(EXPIRED)?;
        let (server, channel) = (r.server, r.channel);
        let s = self
            .servers
            .iter()
            .find(|s| s.id == server)
            .ok_or(EXPIRED)?;
        if if r.admitted {
            !s.members.contains_key(&me)
        } else {
            !self.available(s, me, channel)
        } {
            return Err(EXPIRED.into());
        }
        let Some(envelope) = r.envelope.clone() else {
            return Ok(r#"{"pending":true}"#.into());
        };
        if !r.admitted {
            let args = [server.to_string(), channel.to_string()];
            let e = Entry {
                actor: me,
                time,
                op: "magic_admit",
                args: &[&args[0], &args[1]],
            };
            self.admit_magic(&e, server, channel)?;
            self.magic.queue.get_mut(&me).unwrap().admitted = true;
        }
        Ok(format!(
            r#"{{"id":{server},"channel":{channel},"envelope":"{envelope}"}}"#
        ))
    }

    // Только подтверждённая заявка выше или восстановление из журнала.
    pub(super) fn admit_magic(
        &mut self,
        e: &Entry<'_>,
        server: u64,
        channel: u64,
    ) -> Result<String, String> {
        let s = self
            .servers
            .iter_mut()
            .find(|s| s.id == server && s.open_for(e.actor, channel))
            .ok_or(EXPIRED)?;
        if self.magic.excluded.contains(&(server, e.actor)) {
            return Err(DENIED.into());
        }
        self.journal.append(e)?;
        s.members.insert(e.actor, Role::Member);
        self.snapshots.clear();
        Ok("{}".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::tests::{A, B, C, CODE, FRAME, beta, setup, temp_journal};

    fn key(byte: &str) -> String {
        format!("04{}", byte.repeat(64))
    }

    fn envelope() -> String {
        format!("{}mc1.{}", key("dd"), "Q".repeat(80))
    }

    fn host(e: &mut Engine) {
        e.execute(A, "voice_join", &["9", "v4", &key("aa")])
            .unwrap();
    }

    fn open_request() -> Engine {
        let mut e = beta();
        e.execute(B, "start", &["Тим"]).unwrap();
        e.execute(A, "magic_set", &["2", "9"]).unwrap();
        host(&mut e);
        e.execute(B, "magic_seek", &[&key("bb")]).unwrap();
        e
    }

    #[test]
    fn joining_is_persistent_in_local_and_network_mode_and_kicks_survive_replay() {
        for network in [false, true] {
            let path = temp_journal("magic");
            let open = || {
                if network {
                    Engine::open_beta(&path, A).unwrap()
                } else {
                    Engine::open(&path).unwrap()
                }
            };
            let secret = key("bb");
            let encrypted = envelope();
            {
                let mut e = open();
                // Фиксированный номер голосового сеанса только для этого теста.
                e.voice = Voice::default();
                e.execute(A, "start", &["Лина"]).unwrap();
                e.execute(B, "start", &["Тим"]).unwrap();
                e.execute(A, "create_server", &["Клуб"]).unwrap();
                e.execute(A, "send", &["8", FRAME]).unwrap();
                e.execute(A, "magic_set", &["2", "9"]).unwrap();
                assert!(e.execute(B, "magic_seek", &[&secret]).is_err());
                host(&mut e);
                if network {
                    assert!(e.execute(B, "magic_seek", &["local"]).is_err());
                }
                assert!(e.execute(B, "magic_admit", &["2", "9"]).is_err());
                e.execute(B, "magic_seek", &[&secret]).unwrap();
                assert!(e.execute(B, "magic_join", &[&key("cc")]).is_err());
                assert_eq!(
                    e.execute(B, "magic_join", &[&secret]).unwrap(),
                    r#"{"pending":true}"#
                );
                assert!(!e.execute(B, "state", &[]).unwrap().contains(FRAME));
                assert!(e.execute(B, "voice_join", &["9"]).is_err());
                assert!(!e.execute(A, "state", &[]).unwrap().contains(&secret));
                assert!(!e.execute(A, "state", &["2"]).unwrap().contains(&secret));
                assert!(e.execute(A, "state", &["1"]).unwrap().contains(&secret));
                let grant = ["1", "8", &secret, &encrypted];
                assert!(e.execute(B, "magic_grant", &grant).is_err());
                assert!(
                    e.execute(A, "magic_grant", &["1", "8", &secret, "x"])
                        .is_err()
                );
                e.execute(A, "magic_grant", &grant).unwrap();
                assert!(!e.execute(A, "state", &["1"]).unwrap().contains(&secret));
                let reply = e.execute(B, "magic_join", &[&secret]).unwrap();
                assert!(reply.contains(&encrypted));
                assert_eq!(e.execute(B, "magic_join", &[&secret]).unwrap(), reply);
                assert_eq!(e.servers[0].role(8), Some(Role::Member));
                assert!(e.execute(B, "state", &[]).unwrap().contains(FRAME));
                e.execute(B, "voice_join", &["9", "v4", &key("cc")])
                    .unwrap();
                e.execute(B, "voice_leave", &[]).unwrap();
                assert_eq!(e.servers[0].role(8), Some(Role::Member));
            }
            let log = std::fs::read_to_string(&path).unwrap();
            assert_eq!(log.matches("magic_admit").count(), 1);
            assert!(!log.contains(&secret) && !log.contains(&encrypted));
            assert!(!log.contains("magic_grant") && !log.contains("magic_seek"));
            {
                let mut e = open();
                assert_eq!(e.servers[0].role(8), Some(Role::Member));
                assert!(e.execute(B, "state", &[]).unwrap().contains(FRAME));
                assert!(e.execute(B, "magic_join", &[&secret]).is_err());
                e.execute(B, "voice_join", &["9"]).unwrap();
                e.execute(A, "kick", &["2", "8"]).unwrap();
                assert_eq!(e.voice.active(8), None);
            }
            {
                let mut e = open();
                host(&mut e);
                assert!(e.execute(B, "magic_seek", &[&secret]).is_err());
                assert!(e.execute(B, "magic_admit", &["2", "9"]).is_err());
                assert!(e.servers[0].role(8).is_none());
            }
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn local_search_needs_an_open_conversation_and_no_key_exchange() {
        let mut e = setup();
        e.execute(C, "start", &["Соня"]).unwrap();
        assert!(e.execute(B, "magic_set", &["2", "9"]).is_err());
        assert!(e.execute(A, "magic_set", &["2", "8"]).is_err());
        e.execute(A, "channel_save", &["2", "9", "Чат", "0", "*;member"])
            .unwrap();
        assert!(e.execute(A, "magic_set", &["2", "9"]).is_err());
        e.execute(A, "channel_save", &["2", "9", "Чат", "0", "*;*"])
            .unwrap();
        e.execute(A, "role", &["2", "8", "admin"]).unwrap();
        e.execute(B, "magic_set", &["2", "9"]).unwrap();
        host(&mut e);
        e.execute(A, "voice_status", &["1", "deaf"]).unwrap();
        assert!(e.execute(C, "magic_seek", &["local"]).is_err());
        e.execute(A, "voice_status", &["1", "on"]).unwrap();
        e.execute(C, "magic_seek", &["local"]).unwrap();
        let reply = e.execute(C, "magic_join", &["local"]).unwrap();
        assert!(reply.contains(r#""envelope":"""#));
        assert_eq!(e.servers[0].role(9), Some(Role::Member));
    }

    #[test]
    fn pending_admission_rechecks_the_room_even_after_a_grant() {
        let secret = key("bb");
        let grant = ["1", "8", &secret, &envelope()];
        for (op, args) in [
            ("magic_set", vec!["2", "0"]),
            ("voice_leave", vec![]),
            ("role_delete", vec!["2", "member"]),
            ("channel_save", vec!["2", "9", "Чат", "0", "admin;*"]),
            ("channel_delete", vec!["2", "9"]),
        ] {
            let mut e = open_request();
            e.execute(A, "magic_grant", &grant).unwrap();
            e.execute(A, op, &args).unwrap();
            assert!(e.execute(B, "magic_join", &[&secret]).is_err());
            assert!(e.servers[0].role(8).is_none());
        }
        let mut e = open_request();
        e.magic.queue.get_mut(&8).unwrap().at -= Duration::from_secs(19);
        assert!(e.execute(A, "magic_grant", &grant).is_err());
        assert!(e.execute(B, "magic_join", &[&secret]).is_err());
        assert!(!e.execute(A, "state", &["1"]).unwrap().contains(&secret));
    }

    #[test]
    fn a_pending_request_cannot_replace_an_invited_members_role() {
        let mut e = open_request();
        e.execute(A, "magic_grant", &["1", "8", &key("bb"), &envelope()])
            .unwrap();
        e.execute(B, "join_server", &[CODE]).unwrap();
        e.execute(A, "role", &["2", "8", "guest"]).unwrap();
        assert!(e.execute(B, "magic_join", &[&key("bb")]).is_err());
        assert_eq!(e.servers[0].role(8), Some(Role::Guest));
        e.execute(B, "leave", &["2", ""]).unwrap();
        assert!(e.execute(B, "magic_join", &[&key("bb")]).is_err());
        e.magic.queue.clear();
        assert!(e.execute(B, "magic_seek", &[&key("cc")]).is_err());
    }

    #[test]
    fn failed_grant_persistence_does_not_change_membership() {
        let mut e = open_request();
        let path = temp_journal("full-magic");
        e.journal.file = Some(File::options().append(true).open(&path).unwrap());
        e.journal.remaining = Some(0);
        e.execute(A, "magic_grant", &["1", "8", &key("bb"), &envelope()])
            .unwrap();
        assert_eq!(
            e.execute(B, "magic_join", &[&key("bb")]).unwrap_err(),
            BETA_FULL
        );
        assert!(e.servers[0].role(8).is_none());
        assert!(!e.magic.queue[&8].admitted);
        drop(e);
        std::fs::remove_file(path).unwrap();
    }
}
