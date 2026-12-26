use super::tests::{A, B, C, CODE, beta, setup, temp_journal};
use super::*;

#[test]
fn last_public_chat_is_protected_and_ids_are_not_reused() {
    let mut e = setup();
    assert!(e.execute(A, "channel_delete", &["2", "8"]).is_err());
    e.execute(A, "channel_save", &["2", "8", "Общий", "0", "*;admin"])
        .unwrap();
    e.execute(A, "send", &["8", "Объявление"]).unwrap();
    let state = e.execute(B, "state", &[]).unwrap();
    assert!(state.contains("Объявление") && state.contains(r#""private":false,"section":0,"visibleRoles":null,"useRoles":["admin"],"canUse":false"#));
    assert!(e.execute(B, "send", &["8", "ответ"]).is_err());
    for acl in ["member;*", "@private;*", ";"] {
        assert!(
            e.execute(A, "channel_save", &["2", "8", "Общий", "0", acl])
                .is_err()
        );
    }
    let new = ["2", "text", "Второй", "0", "*;"];
    assert!(e.execute(B, "channel_save", &new).is_err());
    assert_eq!(e.execute(A, "channel_save", &new).unwrap(), response(10));
    e.execute(A, "channel_delete", &["2", "8"]).unwrap();
    assert!(e.execute(A, "send", &["8", "устарело"]).is_err());
    assert!(e.execute(A, "channel_delete", &["2", "10"]).is_err());
    assert_eq!(
        e.execute(A, "channel_save", &["2", "text", "Общий", "0", ";"])
            .unwrap(),
        response(11)
    );
    e.execute(A, "send", &["11", "Владелец"]).unwrap();
    assert!(
        !e.execute(B, "state", &[])
            .unwrap()
            .contains(r#""text":"Владелец""#)
    );
}

#[test]
fn sections_respect_access_limits_and_deletion_keeps_channels() {
    let mut e = setup();
    assert!(e.execute(B, "section_save", &["2", "", "узел"]).is_err());
    assert_eq!(
        e.execute(A, "section_save", &["2", "", "Архив"]).unwrap(),
        response(1)
    );
    e.execute(A, "section_save", &["2", "1", "Узел"]).unwrap();
    e.execute(A, "channel_save", &["2", "text", "скрытый", "1", ";*"])
        .unwrap();
    e.execute(A, "send", &["10", "история"]).unwrap();
    e.execute(A, "role", &["2", "8", "admin"]).unwrap();
    let state = e.execute(B, "state", &[]).unwrap();
    assert!(!state.contains("Узел") && !state.contains("скрытый"));
    assert!(e.execute(B, "channel_delete", &["2", "10"]).is_err());
    assert!(
        e.execute(B, "channel_save", &["2", "10", "Список", "0", "*;*"])
            .is_err()
    );
    assert!(e.execute(B, "section_delete", &["2", "1"]).is_err());
    assert!(e.execute(B, "section_save", &["2", "1", "Список"]).is_err());
    assert!(e.execute(A, "section_save", &["2", "", "УЗЕЛ"]).is_err());
    for i in 2..=12 {
        e.execute(B, "section_save", &["2", "", &i.to_string()])
            .unwrap();
    }
    assert!(e.execute(A, "section_save", &["2", "", "Лишний"]).is_err());
    e.execute(A, "section_delete", &["2", "1"]).unwrap();
    assert_eq!(
        e.execute(A, "section_save", &["2", "", "Зал"]).unwrap(),
        response(13)
    );
    let state = e.execute(A, "state", &[]).unwrap();
    assert!(state.contains(r#""private":true,"section":0,"visibleRoles":[],"useRoles":null,"canUse":true,"canManage":true"#));
    assert!(state.contains("история") && !state.contains("Узел"));
    assert!(
        e.execute(A, "channel_save", &["2", "10", "скрытый", "1", "*;*"])
            .is_err()
    );
}

#[test]
fn text_rules_also_cover_reactions_and_files_and_keep_messages_on_rename() {
    let path = temp_journal("channel-attachments");
    let dir = path.with_extension("files");
    let mut e = setup();
    e.enable_files(&dir).unwrap();
    e.execute(
        A,
        "channel_save",
        &["2", "text", "зал", "0", "member;member"],
    )
    .unwrap();
    e.execute(B, "send", &["10", "ответ"]).unwrap();
    e.execute(B, "react", &["10", "6", "🔥"]).unwrap();
    let chunk = "AAAAAAAAAAAAAAAAAAAAAAA";
    let get = ["10", CODE, "0"];
    e.execute(B, "file_put", &["10", CODE, "0", "1", chunk])
        .unwrap();
    e.execute(A, "channel_save", &["2", "10", "архив", "0", "member;"])
        .unwrap();
    let state = e.execute(B, "state", &[]).unwrap();
    assert!(state.contains("архив") && state.contains("ответ"));
    assert!(
        state.contains(
            r#""visibleRoles":["member"],"useRoles":[],"canUse":false,"canManage":false"#
        )
    );
    assert!(e.execute(B, "file_get", &get).unwrap().contains(chunk));
    assert_eq!(
        e.execute(B, "file_put", &["10", &"2".repeat(32), "0", "1", chunk])
            .unwrap_err(),
        DENIED
    );
    assert!(e.execute(B, "send", &["10", "новое"]).is_err());
    assert!(e.execute(B, "react", &["10", "6", "🔥"]).is_err());
    e.execute(
        A,
        "channel_save",
        &["2", "10", "архив", "0", "admin;member"],
    )
    .unwrap();
    assert!(e.execute(B, "file_get", &get).is_err());
    assert!(e.execute(B, "send", &["10", "нет"]).is_err());
    assert!(!e.execute(B, "state", &[]).unwrap().contains("ответ"));
    e.execute(A, "channel_delete", &["2", "10"]).unwrap();
    assert!(e.execute(A, "file_get", &get).is_err());
    e.files.as_mut().unwrap().cleanup_at(u64::MAX);
    drop(e);
    std::fs::remove_dir(dir).unwrap();
    std::fs::remove_file(path).unwrap();
}

#[test]
fn permissions_and_deletion_revoke_voice_immediately_and_reset_magic() {
    let mut e = setup();
    e.execute(A, "voice_join", &["9", "v2"]).unwrap();
    e.execute(B, "voice_join", &["9", "v2"]).unwrap();
    e.servers[0].magic = Some(9);
    e.execute(A, "channel_save", &["2", "9", "Чат", "0", "*;*"])
        .unwrap();
    assert_eq!(e.servers[0].magic, Some(9));
    assert_eq!(e.voice.active(8), Some(9));
    e.execute(A, "channel_save", &["2", "9", "Чат", "0", "*;admin"])
        .unwrap();
    assert_eq!(e.servers[0].magic, None);
    assert_eq!(e.voice.active(7), Some(9));
    assert_eq!(e.voice.active(8), None);
    assert!(e.execute(B, "voice_join", &["9"]).is_err());
    e.execute(A, "role", &["2", "8", "admin"]).unwrap();
    e.execute(B, "voice_join", &["9"]).unwrap();
    e.execute(A, "channel_save", &["2", "9", "Чат", "0", "member;*"])
        .unwrap();
    assert_eq!(e.voice.active(8), None);
    assert!(!e.execute(B, "state", &[]).unwrap().contains("Чат"));
    e.execute(A, "channel_save", &["2", "9", "Чат", "0", "*;*"])
        .unwrap();
    e.execute(B, "voice_join", &["9"]).unwrap();
    e.servers[0].magic = Some(9);
    e.execute(A, "channel_delete", &["2", "9"]).unwrap();
    assert_eq!(e.voice.active(7), None);
    assert_eq!(e.voice.active(8), None);
    assert_eq!(e.servers[0].magic, None);
}

#[test]
fn role_removal_downgrades_current_and_future_members_and_replays() {
    let path = temp_journal("channel-replay");
    {
        let mut e = Engine::open_beta(&path, A).unwrap();
        e.execute(A, "start", &["Лина"]).unwrap();
        e.execute(A, "create_server", &["Тест"]).unwrap();
        e.execute(A, "invite", &["2", CODE]).unwrap();
        e.execute(B, "start", &["Тим", CODE]).unwrap();
        e.execute(A, "section_save", &["2", "", "Обсуждения"])
            .unwrap();
        e.execute(
            A,
            "channel_save",
            &["2", "text", "порт", "1", "member;member"],
        )
        .unwrap();
        e.execute(
            A,
            "channel_save",
            &["2", "10", "порт 2", "1", "member;member"],
        )
        .unwrap();
        e.execute(A, "channel_save", &["2", "text", "гости", "0", "guest;*"])
            .unwrap();
        e.execute(B, "voice_join", &["9"]).unwrap();
        e.servers[0].magic = Some(9);
        for id in ["owner", "none"] {
            assert!(e.execute(A, "role_delete", &["2", id]).is_err());
        }
        e.execute(A, "role_delete", &["2", "member"]).unwrap();
        assert_eq!(e.servers[0].magic, None);
        assert_eq!(e.voice.active(8), None);
        assert!(e.execute(A, "role", &["2", "8", "member"]).is_err());
        e.execute(B, "leave", &["2", ""]).unwrap();
        e.execute(B, "join_server", &[CODE]).unwrap();
        e.execute(C, "start", &["Ира", CODE]).unwrap();
        e.execute(A, "role_save", &["2", "", "Доступ", "voice,write"])
            .unwrap();
        e.execute(A, "role", &["2", "9", "r1"]).unwrap();
        e.execute(C, "voice_join", &["9"]).unwrap();
        e.execute(A, "role_delete", &["2", "r1"]).unwrap();
        assert_eq!(e.voice.active(9), None);
        let state = e.execute(A, "state", &[]).unwrap();
        assert!(state.contains(r#""section":1,"visibleRoles":[],"useRoles":[]"#));
        assert!(state.contains(r#""baseRole":{"id":"none""#));
        assert_eq!(
            state.matches(r#""role":"guest","unassigned":true"#).count(),
            2
        );
    }
    {
        let mut e = Engine::open_beta(&path, A).unwrap();
        for token in [B, C] {
            let state = e.execute(token, "state", &[]).unwrap();
            assert!(
                !state.contains("гости")
                    && !state.contains("порт 2")
                    && !state.contains("Обсуждения")
            );
            assert!(e.execute(token, "voice_join", &["9"]).is_err());
            assert!(
                e.execute(token, "send", &["8", super::tests::FRAME])
                    .is_err()
            );
        }
        e.execute(A, "role_delete", &["2", "guest"]).unwrap();
        e.execute(A, "leave", &["2", "8"]).unwrap();
        assert!(e.servers[0].owned_by(8));
        assert!(e.execute(B, "state", &[]).unwrap().contains("порт 2"));
        e.execute(B, "channel_delete", &["2", "10"]).unwrap();
        e.execute(B, "section_delete", &["2", "1"]).unwrap();
    }
    {
        let mut e = Engine::open_beta(&path, A).unwrap();
        assert!(e.servers[0].owned_by(8));
        let state = e.execute(B, "state", &[]).unwrap();
        assert!(!state.contains("порт 2") && !state.contains("Обсуждения"));
    }
    std::fs::remove_file(path).unwrap();
}

#[test]
fn role_restore_only_returns_the_definition_and_replays() {
    let path = temp_journal("role-restore");
    {
        let mut e = Engine::open_beta(&path, A).unwrap();
        e.execute(A, "start", &["Лина"]).unwrap();
        e.execute(A, "create_server", &["Тест"]).unwrap();
        e.execute(A, "invite", &["2", CODE]).unwrap();
        e.execute(B, "start", &["Тим", CODE]).unwrap();
        e.execute(C, "start", &["Кай", CODE]).unwrap();
        e.execute(A, "role", &["2", "9", "admin"]).unwrap();
        e.execute(A, "mute", &["2", "8", "text", "1"]).unwrap();
        e.execute(A, "magic_set", &["2", "9"]).unwrap();
        e.execute(
            A,
            "channel_save",
            &["2", "text", "порт", "0", "member;member"],
        )
        .unwrap();
        e.execute(A, "role_delete", &["2", "member"]).unwrap();
        assert!(e.execute(C, "role_restore", &["2", "member"]).is_err());
        assert_eq!(
            e.execute(A, "role_restore", &["2", "member"]).unwrap(),
            r#"{"id":"member"}"#
        );
        assert_eq!(e.servers[0].role(8), Some(Role::Unassigned));
        e.execute(B, "leave", &["2", ""]).unwrap();
        e.execute(B, "join_server", &[CODE]).unwrap();
    }
    {
        let mut e = Engine::open_beta(&path, A).unwrap();
        assert_eq!(e.servers[0].role(8), Some(Role::Unassigned));
        assert!(e.servers[0].muted(8).text);
        assert_eq!(e.servers[0].magic, None);
        let fresh = "d".repeat(64);
        let state = e.execute(&fresh, "start", &["Мира", CODE]).unwrap();
        assert_eq!(e.servers[0].role(10), Some(Role::Member));
        assert!(!state.contains("порт"));
        assert!(
            e.execute(&fresh, "send", &["10", super::tests::FRAME])
                .is_err()
        );
        let state = e.execute(A, "state", &[]).unwrap();
        assert!(state.contains(r#""visibleRoles":[],"useRoles":[]"#));
    }
    std::fs::remove_file(path).unwrap();
}

#[test]
fn restoring_guest_does_not_restore_a_departed_guests_role() {
    let mut e = setup();
    e.execute(A, "role", &["2", "8", "guest"]).unwrap();
    e.execute(B, "leave", &["2", ""]).unwrap();
    e.execute(A, "role_delete", &["2", "guest"]).unwrap();
    e.execute(A, "role_restore", &["2", "guest"]).unwrap();
    e.execute(B, "join_server", &[CODE]).unwrap();
    assert_eq!(e.servers[0].role(8), Some(Role::Unassigned));
}

#[test]
fn rejoining_cannot_gain_an_excluded_role_list() {
    let mut e = setup();
    e.execute(A, "role", &["2", "8", "moderator"]).unwrap();
    e.execute(A, "channel_save", &["2", "text", "форум", "0", "*;member"])
        .unwrap();
    assert!(e.execute(B, "send", &["10", "нет"]).is_err());
    e.execute(B, "leave", &["2", ""]).unwrap();
    e.execute(B, "join_server", &[CODE]).unwrap();
    assert_eq!(e.servers[0].role(8), Some(Role::Unassigned));
    assert!(e.execute(B, "send", &["10", "нет"]).is_err());
}

#[test]
fn channel_mutations_share_a_limit_and_deletion_frees_a_slot() {
    let mut e = beta();
    for i in 2..BETA_CHANNELS {
        e.execute(
            A,
            "channel_save",
            &["2", "voice", &i.to_string(), "0", "*;*"],
        )
        .unwrap();
    }
    let create = ["2", "text", "новый", "0", "*;*"];
    assert!(
        e.execute(A, "channel_save", &create)
            .unwrap_err()
            .contains("24")
    );
    e.execute(A, "channel_delete", &["2", "9"]).unwrap();
    e.execute(A, "channel_save", &create).unwrap();
    for i in 25..40 {
        e.execute(A, "channel_save", &["2", "8", &i.to_string(), "0", "*;*"])
            .unwrap();
    }
    assert!(
        e.execute(A, "section_save", &["2", "", "Зал"])
            .unwrap_err()
            .contains("минуту")
    );
}

#[test]
fn invalid_rules_and_storage_errors_have_no_effect() {
    let mut e = beta();
    e.execute(B, "start", &["Тим", CODE]).unwrap();
    e.execute(B, "voice_join", &["9"]).unwrap();
    for acl in [
        "*",
        "none;*",
        "*;@private",
        "member,member;*",
        "*;r1",
        "*;*;*",
    ] {
        assert!(
            e.execute(A, "channel_save", &["2", "9", "Чат", "0", acl])
                .is_err()
        );
    }
    e.execute(A, "role_delete", &["2", "moderator"]).unwrap();
    let path = temp_journal("full-channels");
    e.journal.file = Some(File::options().append(true).open(&path).unwrap());
    e.journal.remaining = Some(0);
    for (op, args) in [
        ("role_delete", vec!["2", "member"]),
        ("role_restore", vec!["2", "moderator"]),
        ("section_save", vec!["2", "", "Группа"]),
        ("channel_save", vec!["2", "9", "Чат", "0", ";"]),
        ("channel_save", vec!["2", "text", "Чат", "0", "*;*"]),
        ("channel_delete", vec!["2", "9"]),
    ] {
        assert_eq!(e.execute(A, op, &args).unwrap_err(), BETA_FULL);
    }
    let state = e.execute(B, "state", &[]).unwrap();
    assert!(!state.contains("Чат") && !state.contains("Группа"));
    assert_eq!(e.servers[0].role(8), Some(Role::Member));
    assert!(!e.servers[0].roles.contains(Role::Moderator));
    assert_eq!(e.next_channel, 10);
    assert_eq!(e.voice.active(8), Some(9));
    drop(e);
    std::fs::remove_file(path).unwrap();
}
