use super::*;

// Жёсткая граница для всех сохранённых ответов вместе. Локальный движок
// может иметь произвольное число профилей и каналов.
const CACHE_BYTES: usize = 4 * 1024 * 1024;
const CACHE_USERS: usize = 64;

pub(super) struct Snapshot {
    pub(super) users: String,
    pub(super) servers: String,
    pub(super) archived: String,
    pub(super) visible: Vec<u64>,
    pub(super) statuses: Vec<(u64, &'static str)>,
    pub(super) roles: Vec<Option<Role>>,
    pub(super) created: u64,
    pub(super) expires: u64,
}

impl User {
    pub(super) fn current_status(&self) -> &'static str {
        if self
            .seen
            .is_some_and(|t| t.elapsed() < Duration::from_secs(15))
        {
            self.status
        } else {
            "offline"
        }
    }
}

impl Snapshot {
    fn fresh(&self, engine: &Engine, me: u64, now: u64) -> bool {
        self.created <= now
            && now < self.expires
            && self
                .roles
                .iter()
                .copied()
                .eq(engine.servers.iter().map(|s| s.role(me)))
            && self
                .statuses
                .iter()
                .all(|&(id, old)| engine.users[&id].current_status() == old)
    }

    fn bytes(&self) -> usize {
        size_of::<Self>()
            + self.users.capacity()
            + self.servers.capacity()
            + self.archived.capacity()
            + self.visible.capacity() * size_of::<u64>()
            + self.statuses.capacity() * size_of::<(u64, &str)>()
            + self.roles.capacity() * size_of::<Option<Role>>()
    }
}

impl Engine {
    // Возвращаем временный снимок только для таймера или при исчерпании
    // бюджета. У каждого зрителя свой список прав, реакций и приглашений.
    pub(super) fn refresh_snapshot(&mut self, me: u64, now: u64) -> Option<Snapshot> {
        if self
            .snapshots
            .get(&me)
            .is_some_and(|s| s.fresh(self, me, now))
        {
            return None;
        }
        self.snapshots.remove(&me);
        let snapshot = self.snapshot(me, now);
        if snapshot.expires == 0
            || self.snapshots.len() >= CACHE_USERS
            || snapshot.bytes() + self.snapshots.values().map(Snapshot::bytes).sum::<usize>()
                > CACHE_BYTES
        {
            return Some(snapshot);
        }
        self.snapshots.insert(me, snapshot);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::tests::{A, B, CODE, setup};

    #[test]
    fn history_only_authors_stay_private_until_a_server_is_shared_again() {
        let mut e = setup();
        let second = "f".repeat(32);
        e.execute(B, "send", &["8", "До встречи"]).unwrap();
        e.execute(A, "create_server", &["Ещё один"]).unwrap();
        e.execute(A, "invite", &["3", &second]).unwrap();
        e.execute(B, "join_server", &[&second]).unwrap();
        e.execute(B, "leave", &["2", ""]).unwrap();
        assert!(e.state(7, None, 10).contains(r#""id":8,"name":"Тим""#));

        e.execute(B, "leave", &["3", ""]).unwrap();
        let former = e.state(7, None, 11);
        assert!(former.contains(r#""author":8,"text":"До встречи""#));
        assert!(former.contains(r#""id":8,"name":"Бывший участник""#));
        assert_eq!(former.matches(r#""pioneer":true"#).count(), 1);
        assert!(!former.contains("Тим"));
        assert_eq!(e.state(7, None, 12), former);
        assert_eq!(e.snapshots[&7].created, 11);
        e.execute(B, "rename", &["Новый ник"]).unwrap();
        assert_eq!(e.state(7, None, 13), former);
        e.execute(B, "join_server", &[CODE]).unwrap();
        assert!(
            e.state(7, None, 14)
                .contains(r#""id":8,"name":"Новый ник""#)
        );
    }

    #[test]
    fn beta_state_excludes_profile_keys_and_internal_creator_id() {
        let mut e = setup();
        e.beta = Some(Beta {
            owner_key: A.into(),
            writes: HashMap::new(),
        });
        // Отличаем внутренний ID создателя от публичного ID текущего владельца.
        e.servers[0].created_by = 9_000_000_000_001;
        for token in [A, B] {
            let state = e.execute(token, "state", &[]).unwrap();
            assert!(state.contains("Команда"));
            assert!(!state.contains(A) && !state.contains(B));
            assert!(!state.contains("9000000000001"));
        }
    }

    #[test]
    fn polling_reuses_history_but_honors_invite_and_presence_deadlines() {
        let mut e = setup();
        e.servers[0].invites.get_mut(CODE).unwrap().expires = 20;
        let first = e.state(7, None, 10);
        assert!(first.contains(CODE));
        assert_eq!(e.state(7, None, 19), first);
        assert_eq!(e.snapshots[&7].created, 10);
        assert!(!e.state(7, None, 20).contains(CODE));
        assert_eq!(e.state(7, None, 10), first);
        e.execute(B, "presence", &["dnd"]).unwrap();
        assert!(e.state(7, None, 10).contains(r#""status":"dnd""#));
        e.users.get_mut(&8).unwrap().seen = None;
        assert!(e.state(7, None, 10).contains(r#""status":"offline""#));
        e.execute(B, "state", &[]).unwrap();
        assert!(e.state(7, None, 10).contains(r#""status":"dnd""#));
    }

    #[test]
    fn cached_content_is_personal_and_revocation_removes_it_immediately() {
        let mut e = setup();
        e.execute(A, "create_channel", &["2", "text", "штаб", "1"])
            .unwrap();
        e.execute(A, "send", &["10", "Скрыто"]).unwrap();
        e.execute(A, "send", &["8", "Всем"]).unwrap();
        e.execute(B, "react", &["8", "7", "🔥"]).unwrap();
        let owner = e.execute(A, "state", &[]).unwrap();
        let member = e.execute(B, "state", &[]).unwrap();
        assert!(owner.contains("Скрыто") && owner.contains(r#""mine":false"#));
        assert!(
            !member.contains("Скрыто")
                && !member.contains(CODE)
                && member.contains(r#""mine":true"#)
        );
        assert_eq!(e.snapshots.len(), 2);
        e.execute(A, "role", &["2", "8", "admin"]).unwrap();
        assert!(e.execute(B, "state", &[]).unwrap().contains("Скрыто"));
        e.execute(A, "role", &["2", "8", "member"]).unwrap();
        assert_eq!(e.execute(B, "state", &[]).unwrap(), member);
        e.execute(A, "slow_mode", &["8", "300"]).unwrap();
        e.execute(B, "send", &["8", "новое"]).unwrap();
        let timed = e.execute(B, "state", &[]).unwrap();
        assert!(timed.contains("новое") && !e.snapshots.contains_key(&8));
        e.execute(A, "kick", &["2", "8"]).unwrap();
        assert!(!e.execute(B, "state", &[]).unwrap().contains("Всем"));
    }

    #[test]
    fn voice_signals_are_not_cached_or_consumed_by_other_tabs() {
        let mut e = setup();
        e.execute(A, "voice_join", &["9", "v2"]).unwrap();
        e.execute(B, "voice_join", &["9", "v2"]).unwrap();
        e.execute(B, "state", &["2"]).unwrap();
        e.execute(
            A,
            "voice_signal",
            &["9", "8", &crate::voice::test_offer(1, 2)],
        )
        .unwrap();
        assert!(!e.execute(B, "state", &[]).unwrap().contains("offer"));
        assert!(e.execute(B, "state", &["2"]).unwrap().contains("offer"));
        assert!(!e.execute(B, "state", &["2"]).unwrap().contains("offer"));
        e.execute(A, "voice_status", &["1", "mic"]).unwrap();
        assert!(
            e.execute(B, "state", &["2"])
                .unwrap()
                .contains(r#""status":"mic""#)
        );
    }

    #[test]
    fn cache_does_not_grow_beyond_its_budget() {
        let mut e = setup();
        e.users.get_mut(&7).unwrap().bio = "x".repeat(CACHE_BYTES);
        let large = e.execute(A, "state", &[]).unwrap();
        assert!(large.len() > CACHE_BYTES && e.snapshots.is_empty());
        e.users.get_mut(&7).unwrap().bio.clear();
        e.execute(A, "state", &[]).unwrap();
        assert_eq!(e.snapshots.len(), 1);
    }
}
