use super::*;

const BURST: usize = 8;
const WINDOW: Duration = Duration::from_secs(4);
const MUTE: Duration = Duration::from_secs(30);

fn remaining(start: Instant, interval: Duration, now: Instant) -> u64 {
    let left = interval.saturating_sub(now.saturating_duration_since(start));
    left.as_secs() + u64::from(left.subsec_nanos() != 0)
}

#[derive(Default)]
struct Burst {
    recent: VecDeque<Instant>,
    muted: Option<Instant>,
}

#[derive(Default)]
pub(super) struct Spam(BTreeMap<u64, Burst>);

impl Spam {
    fn wait(&self, user: u64, now: Instant) -> u64 {
        self.0
            .get(&user)
            .and_then(|b| b.muted)
            .map_or(0, |t| remaining(t, MUTE, now))
    }

    fn check(&mut self, user: u64, now: Instant) -> Result<(), String> {
        let b = self.0.entry(user).or_default();
        if let Some(t) = b.muted {
            let seconds = remaining(t, MUTE, now);
            if seconds != 0 {
                return Err(spam_error(seconds));
            }
            b.muted = None;
        }
        while b
            .recent
            .front()
            .is_some_and(|t| now.saturating_duration_since(*t) >= WINDOW)
        {
            b.recent.pop_front();
        }
        if b.recent.len() >= BURST {
            b.recent.clear();
            b.muted = Some(now);
            return Err(spam_error(MUTE.as_secs()));
        }
        Ok(())
    }
}

fn spam_error(seconds: u64) -> String {
    format!("Слишком много сообщений. Повторите через {seconds} сек.")
}

#[derive(Default)]
pub(super) struct SlowMode {
    seconds: u64,
    sent: BTreeMap<u64, Instant>,
}

impl SlowMode {
    fn wait(&self, user: u64, now: Instant) -> u64 {
        self.sent
            .get(&user)
            .map_or(0, |t| remaining(*t, Duration::from_secs(self.seconds), now))
    }

    fn record(&mut self, e: &Entry<'_>, live: Option<Instant>) {
        if self.seconds == 0 {
            return;
        }
        if let Some(now) = live {
            self.sent.insert(e.actor, now);
        } else {
            // На перезапуске восстанавливаем только незавершённый интервал.
            let age = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs()
                .saturating_sub(e.time);
            if age < self.seconds
                && let Some(t) = Instant::now().checked_sub(Duration::from_secs(age))
            {
                self.sent.insert(e.actor, t);
            }
        }
    }
}

impl Server {
    pub(super) fn check_text_mute(&self, user: u64) -> Result<(), String> {
        let seconds = self.spam.wait(user, Instant::now());
        if seconds != 0 && !self.admin(user) {
            return Err(spam_error(seconds));
        }
        Ok(())
    }
}

impl Channel {
    pub(super) fn write_limits(&self, out: &mut String, server: &Server, user: u64) -> bool {
        if self.voice {
            return false;
        }
        let now = Instant::now();
        let (slow, spam) = if server.admin(user) {
            (0, 0)
        } else {
            (self.slow.wait(user, now), server.spam.wait(user, now))
        };
        write!(
            out,
            r#","slowMode":{},"retryAfter":{},"spamMuted":{}"#,
            self.slow.seconds,
            slow.max(spam),
            spam != 0
        )
        .unwrap();
        slow != 0 || spam != 0
    }
}

impl Engine {
    pub(super) fn set_slow(
        &mut self,
        e: &Entry<'_>,
        channel: u64,
        raw: &str,
    ) -> Result<(), String> {
        let (i, j) = self.allowed(e.actor, channel, ChannelAccess::ReadText)?;
        let server = &mut self.servers[i];
        if !server.admin(e.actor) {
            return Err(DENIED.into());
        }
        if !matches!(
            raw,
            "0" | "5" | "10" | "15" | "30" | "60" | "120" | "300" | "600"
        ) {
            return Err("Выберите интервал медленного режима".into());
        }
        let seconds = id(raw)?;
        let mode = &mut server.channels[j].slow;
        if mode.seconds != seconds {
            self.journal.append(e)?;
            mode.seconds = seconds;
            mode.sent.clear();
        }
        Ok(())
    }

    // Поток старых команд не является спамом. Журнал воспроизводится без
    // ограничений по частоте, с теми же проверками доступа и содержимого.
    pub(super) fn send(
        &mut self,
        e: &Entry<'_>,
        channel: u64,
        text: &str,
        live: Option<Instant>,
    ) -> Result<String, String> {
        let me = e.actor;
        let (i, j) = self.allowed(me, channel, ChannelAccess::WriteText)?;
        let text = if self.beta.is_some() {
            // Подлинность шифротекста проверяет клиент.
            if !(42..=BETA_MESSAGE_BYTES).contains(&text.len())
                || !text.starts_with("mc1.")
                || !text
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+/_=-.".contains(&b))
            {
                return Err("Требуется зашифрованное сообщение формата mc1".into());
            }
            text
        } else {
            let text = text.trim();
            if text.is_empty() || text.chars().count() > 2000 {
                return Err("Сообщение должно содержать от 1 до 2000 символов".into());
            }
            text
        };
        let server = &mut self.servers[i];
        let exempt = server.admin(me);
        let c = &mut server.channels[j];
        if !exempt && let Some(now) = live {
            let seconds = c.slow.wait(me, now);
            if seconds != 0 {
                return Err(format!("Медленный режим. Повторите через {seconds} сек."));
            }
            server.spam.check(me, now)?;
        }
        self.journal.append(e)?;
        if !exempt {
            if let Some(now) = live {
                server.spam.0.entry(me).or_default().recent.push_back(now);
            }
            c.slow.record(e, live);
        }
        if c.messages.len() == HISTORY {
            c.messages.pop_front();
        }
        let id = self.next_message;
        c.messages.push_back(Message {
            id,
            author: me,
            text_json: quote(text).into_boxed_str(),
            time: e.time,
            reactions: BTreeMap::new(),
        });
        self.next_message += 1;
        let retry = if exempt { 0 } else { c.slow.seconds };
        Ok(format!(r#"{{"id":{id},"retryAfter":{retry}}}"#))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::tests::{A, B, C, CODE, setup, temp_journal};

    fn send_at(e: &mut Engine, channel: u64, now: Instant) -> Result<String, String> {
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let raw = channel.to_string();
        let entry = Entry {
            actor: 8,
            time,
            op: "send",
            args: &[&raw, "тест"],
        };
        e.send(&entry, channel, "тест", Some(now))
    }

    #[test]
    fn slow_mode_is_channel_scoped_and_reserved_for_admins() {
        let mut e = setup();
        e.execute(C, "start", &["Соня"]).unwrap();
        e.execute(C, "join_server", &[CODE]).unwrap();
        e.execute(A, "role", &["2", "9", "admin"]).unwrap();
        e.execute(A, "create_channel", &["2", "text", "другой", "0"])
            .unwrap();
        e.execute(A, "channel_save", &["2", "text", "личный", "0", ";*"])
            .unwrap();
        for invalid in ["", "1", "05", "20", "-1", "601", "+60"] {
            assert!(e.execute(A, "slow_mode", &["8", invalid]).is_err());
        }
        assert!(e.execute(C, "slow_mode", &["11", "5"]).is_err());
        assert!(e.execute(A, "slow_mode", &["9", "5"]).is_err());
        assert!(e.execute(B, "slow_mode", &["8", "5"]).is_err());
        for value in ["5", "10", "15", "30", "60", "120", "300", "600", "0", "5"] {
            e.execute(C, "slow_mode", &["8", value]).unwrap();
        }
        let start = Instant::now();
        assert_eq!(
            send_at(&mut e, 8, start).unwrap(),
            r#"{"id":6,"retryAfter":5}"#
        );
        assert_eq!(
            send_at(&mut e, 8, start + Duration::from_millis(4999)).unwrap_err(),
            "Медленный режим. Повторите через 1 сек."
        );
        let state = e.execute(B, "state", &[]).unwrap();
        assert!(state.contains(r#""slowMode":5,"retryAfter":5,"spamMuted":false"#));
        for token in [A, C] {
            assert!(
                e.execute(token, "state", &[])
                    .unwrap()
                    .contains(r#""slowMode":5,"retryAfter":0"#)
            );
            for _ in 0..10 {
                assert!(
                    e.execute(token, "send", &["8", "быстро"])
                        .unwrap()
                        .contains(r#""retryAfter":0"#)
                );
            }
        }
        send_at(&mut e, 10, start).unwrap();
        send_at(&mut e, 8, start + Duration::from_secs(5)).unwrap();
        e.execute(A, "slow_mode", &["8", "0"]).unwrap();
        e.execute(B, "send", &["8", "без ожидания"]).unwrap();
    }

    #[test]
    fn spam_mute_counts_successes_across_channels_but_not_other_servers() {
        let mut e = setup();
        e.execute(A, "create_channel", &["2", "text", "другой", "0"])
            .unwrap();
        e.execute(A, "create_server", &["Другой сервер"]).unwrap();
        let code = "a".repeat(32);
        e.execute(A, "invite", &["3", &code]).unwrap();
        e.execute(B, "join_server", &[&code]).unwrap();
        for _ in 0..10 {
            assert!(e.execute(B, "send", &["8", " "]).is_err());
        }
        let start = Instant::now();
        for n in 0..BURST {
            send_at(&mut e, if n % 2 == 0 { 8 } else { 10 }, start).unwrap();
        }
        assert_eq!(send_at(&mut e, 8, start).unwrap_err(), spam_error(30));
        assert_eq!(e.next_message, FIRST_MESSAGE + BURST as u64);
        assert_eq!(
            e.execute(B, "react", &["8", "6", "🔥"]).unwrap_err(),
            spam_error(30)
        );
        assert_eq!(
            e.execute(B, "file_put", &["10", "file"]).unwrap_err(),
            spam_error(30)
        );
        let state = e.execute(B, "state", &[]).unwrap();
        assert_eq!(state.matches(r#""spamMuted":true"#).count(), 2);
        assert!(
            !e.execute(A, "state", &[])
                .unwrap()
                .contains(r#""spamMuted":true"#)
        );
        e.execute(B, "send", &["11", "разрешено"]).unwrap();
        e.execute(B, "leave", &["2", ""]).unwrap();
        e.execute(B, "join_server", &[CODE]).unwrap();
        assert_eq!(
            send_at(&mut e, 10, start + Duration::from_millis(29999)).unwrap_err(),
            spam_error(1)
        );
        send_at(&mut e, 8, start + MUTE).unwrap();
    }

    #[test]
    fn replay_does_not_count_history_as_spam_or_discard_slow_mode() {
        let path = temp_journal("slow-mode");
        {
            let mut e = Engine::open(&path).unwrap();
            e.execute(A, "start", &["А"]).unwrap();
            e.execute(B, "start", &["Б"]).unwrap();
            e.execute(A, "create_server", &["Тест"]).unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(B, "join_server", &[CODE]).unwrap();
            let time = Instant::now();
            for i in 0..12 {
                send_at(&mut e, 8, time + Duration::from_secs(i)).unwrap();
            }
            e.execute(A, "slow_mode", &["8", "600"]).unwrap();
            send_at(&mut e, 8, time + Duration::from_secs(12)).unwrap();
        }
        {
            let mut e = Engine::open(&path).unwrap();
            assert_eq!(e.servers[0].channels[0].messages.len(), 13);
            assert!(
                e.execute(B, "send", &["8", "рано"])
                    .unwrap_err()
                    .starts_with("Медленный режим")
            );
            e.execute(A, "slow_mode", &["8", "0"]).unwrap();
            e.execute(B, "send", &["8", "можно"]).unwrap();
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn failed_write_does_not_start_a_timer_or_update_settings() {
        let mut e = setup();
        e.execute(A, "slow_mode", &["8", "15"]).unwrap();
        let path = temp_journal("limit-write");
        e.journal.file = Some(File::options().append(true).open(&path).unwrap());
        e.journal.remaining = Some(0);
        for _ in 0..10 {
            assert_eq!(e.execute(B, "send", &["8", "тест"]).unwrap_err(), BETA_FULL);
        }
        assert_eq!(
            e.execute(A, "slow_mode", &["8", "60"]).unwrap_err(),
            BETA_FULL
        );
        assert_eq!(
            e.execute(A, "role_color", &["2", "owner", "#ff11aa"])
                .unwrap_err(),
            BETA_FULL
        );
        assert_eq!(
            e.execute(B, "profile_save", &["секрет", ""]).unwrap_err(),
            BETA_FULL
        );
        let state = e.execute(B, "state", &[]).unwrap();
        assert!(state.contains(r#""slowMode":15,"retryAfter":0,"spamMuted":false"#));
        assert!(!state.contains("секрет") && !state.contains("#ff11aa"));
        drop(e);
        std::fs::remove_file(path).unwrap();
    }
}
