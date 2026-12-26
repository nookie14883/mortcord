//! Роли принадлежат конкретному серверу. Порядок ролей и назначение прав
//! не зависят от названий, присланных клиентом.
use crate::quote;
use std::collections::{BTreeMap, BTreeSet};

const CUSTOM_LIMIT: usize = 12;

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Role {
    Owner,
    Admin,
    Moderator,
    Member,
    Guest,
    Unassigned,
    Custom(u64),
}

impl Role {
    pub fn id(self) -> String {
        match self {
            Self::Owner => "owner".into(),
            Self::Admin => "admin".into(),
            Self::Moderator => "moderator".into(),
            Self::Member => "member".into(),
            Self::Guest => "guest".into(),
            Self::Unassigned => "none".into(),
            Self::Custom(n) => format!("r{n}"),
        }
    }

    pub fn custom(self) -> bool {
        matches!(self, Self::Custom(_))
    }

    fn above(self, other: Self) -> bool {
        use Role::*;
        match self {
            Owner => other != Owner,
            Admin => !matches!(other, Owner | Admin),
            Moderator | Custom(_) => matches!(other, Member | Guest | Unassigned),
            Member | Guest | Unassigned => false,
        }
    }
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
pub enum Permission {
    Write,
    Voice,
    Private,
    Channels,
    Avatar,
    Kick,
    Mute,
    Invite,
}

impl Permission {
    fn name(self) -> &'static str {
        match self {
            Self::Write => "write",
            Self::Voice => "voice",
            Self::Private => "private",
            Self::Channels => "channels",
            Self::Avatar => "avatar",
            Self::Kick => "kick",
            Self::Mute => "mute",
            Self::Invite => "invite",
        }
    }
}

use Permission::*;
const ALL: [Permission; 8] = [Write, Voice, Private, Channels, Avatar, Kick, Mute, Invite];

#[derive(Clone, PartialEq)]
struct Definition {
    name: String,
    permissions: BTreeSet<Permission>,
    color: Option<String>,
}

#[derive(Clone, PartialEq)]
pub struct Roles {
    definitions: BTreeMap<Role, Definition>,
    next: u64,
}

impl Default for Roles {
    fn default() -> Self {
        let mut definitions = BTreeMap::new();
        for (role, name, permissions) in [
            (Role::Owner, "Владелец", ALL.as_slice()),
            (Role::Admin, "Админ", ALL.as_slice()),
            (Role::Moderator, "Модератор", &[Write, Voice, Kick, Mute]),
            (Role::Member, "Участник", &[Write, Voice]),
            (Role::Guest, "Гость", &[]),
        ] {
            definitions.insert(
                role,
                Definition {
                    name: name.into(),
                    permissions: permissions.iter().copied().collect(),
                    color: None,
                },
            );
        }
        Self {
            definitions,
            next: 1,
        }
    }
}

impl Roles {
    pub fn json_budget(&self) -> usize {
        // До 32 символов UTF-8 в имени, 8 прав, идентификатор и служебные поля.
        self.definitions.len() * 376 + 192
    }

    pub fn parse(&self, id: &str) -> Option<Role> {
        if id == "none" {
            Some(Role::Unassigned)
        } else {
            self.definitions.keys().copied().find(|r| r.id() == id)
        }
    }

    pub fn contains(&self, role: Role) -> bool {
        role == Role::Unassigned || self.definitions.contains_key(&role)
    }

    pub fn can_delete(&self, actor: Role, role: Role) -> bool {
        actor == Role::Owner && role != Role::Owner && self.definitions.contains_key(&role)
    }

    pub fn can_assign(&self, actor: Role, role: Role) -> bool {
        matches!(actor, Role::Owner | Role::Admin)
            && self.contains(actor)
            && actor.above(role)
            && self.contains(role)
    }

    pub fn can_moderate(&self, actor: Role, target: Role, permission: Permission) -> bool {
        matches!(permission, Kick | Mute)
            && actor.above(target)
            && self.contains(target)
            && self.allows(actor, permission)
    }

    pub fn allows(&self, role: Role, permission: Permission) -> bool {
        self.definitions
            .get(&role)
            .is_some_and(|d| d.permissions.contains(&permission))
    }

    // Проверяем новую конфигурацию до записи команды. Только после успешного
    // сохранения в журнале движок заменит прежний набор ролей.
    pub fn edited(&self, id: &str, name: &str, csv: &str) -> Result<(Self, Role), &'static str> {
        let mut updated = self.clone();
        let role = if id.is_empty() {
            if self.definitions.keys().filter(|r| r.custom()).count() >= CUSTOM_LIMIT {
                return Err("На сервере уже 12 пользовательских ролей");
            }
            updated.next += 1;
            Role::Custom(self.next)
        } else {
            self.parse(id)
                .filter(|r| r.custom())
                .ok_or("Нельзя изменить эту роль")?
        };
        let key = name.to_lowercase();
        if self.definitions.iter().any(|(&r, d)| {
            r != role && d.name.to_lowercase() == key || !r.custom() && r.id() == key
        }) {
            return Err("Такое название роли уже занято");
        }
        let mut permissions = BTreeSet::new();
        if !csv.is_empty() {
            for value in csv.split(',') {
                let permission = ALL
                    .into_iter()
                    .find(|p| p.name() == value)
                    .ok_or("Неизвестное право")?;
                if !permissions.insert(permission) {
                    return Err("Право указано дважды");
                }
            }
        }
        updated.definitions.insert(
            role,
            Definition {
                name: name.into(),
                permissions,
                color: self.definitions.get(&role).and_then(|d| d.color.clone()),
            },
        );
        Ok((updated, role))
    }

    pub fn colored(&self, id: &str, value: &str) -> Result<Self, &'static str> {
        let role = self.parse(id).ok_or("Неизвестная роль")?;
        let mut updated = self.clone();
        let def = updated
            .definitions
            .get_mut(&role)
            .ok_or("Укажите роль для изменения цвета")?;
        def.color = if value.is_empty() {
            None
        } else if value.len() == 7
            && value.starts_with('#')
            && value[1..].bytes().all(|c| c.is_ascii_hexdigit())
        {
            Some(value.to_ascii_lowercase())
        } else {
            return Err("Укажите цвет в формате #rrggbb");
        };
        Ok(updated)
    }

    pub fn remove(&mut self, role: Role) {
        if role != Role::Owner {
            self.definitions.remove(&role);
        }
    }

    pub fn restored(&self, id: &str) -> Result<(Self, Role), &'static str> {
        let (role, definition) = Self::default()
            .definitions
            .into_iter()
            .find(|(r, _)| *r != Role::Owner && r.id() == id)
            .ok_or("Нельзя восстановить эту роль")?;
        if self.contains(role) {
            return Err("Эта роль уже есть на сервере");
        }
        let title = definition.name.to_lowercase();
        if self.definitions.values().any(|d| {
            let key = d.name.to_lowercase();
            key == title || key == id
        }) {
            return Err("Сначала переименуйте пользовательскую роль с таким же названием");
        }
        let mut updated = self.clone();
        updated.definitions.insert(role, definition);
        Ok((updated, role))
    }

    // В протоколе до 0.9.0 список ограничен 17 ролями. Базовое состояние
    // передаём отдельным полем и не занимаем слот пользовательской роли.
    pub fn base_json(&self, viewer: Role) -> String {
        format!(
            r#"{{"id":"none","name":"Без роли","permissions":[],"custom":false,"assignable":{},"canEdit":false,"canDelete":false,"color":null}}"#,
            self.can_assign(viewer, Role::Unassigned)
        )
    }

    pub fn json(&self, viewer: Role) -> String {
        self.definitions.iter().map(|(&id, def)| {
            let permissions = def.permissions.iter().map(|p| quote(p.name())).collect::<Vec<_>>().join(",");
            let color=def.color.as_deref().map(quote).unwrap_or_else(||"null".into());
            format!(r#"{{"id":"{}","name":{},"permissions":[{permissions}],"custom":{},"assignable":{},"canEdit":{},"canDelete":{},"color":{color}}}"#,
                id.id(), quote(&def.name), id.custom(), self.can_assign(viewer, id),viewer==Role::Owner && id.custom(),self.can_delete(viewer,id))
        }).collect::<Vec<_>>().join(",")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_role_cannot_acquire_authority_over_its_peers() {
        let (roles, role) = Roles::default()
            .edited("", "Помощник", "kick,voice,mute")
            .unwrap();
        assert!(roles.allows(role, Mute) && role.above(Role::Guest));
        assert!(!role.above(Role::Custom(2)) && !role.above(Role::Moderator));
        assert!(!Role::Moderator.above(role) && !roles.can_assign(role, Role::Guest));
        assert!(roles.can_assign(Role::Admin, role) && !roles.can_assign(Role::Admin, Role::Admin));
        assert!(!roles.allows(role, Private));
        for bad in ["owner", "admin", "role", "kick,kick", "mute,"] {
            assert!(roles.edited("", "Другая", bad).is_err());
        }
        assert!(roles.edited("admin", "Админ", "").is_err());
        assert!(roles.edited("", "мОДЕРАТОР", "").is_err());
    }

    #[test]
    fn assignment_and_moderation_use_the_current_server_definitions() {
        let (mut roles, role) = Roles::default()
            .edited("", "Помощник", "kick,write")
            .unwrap();
        assert!(roles.can_moderate(role, Role::Guest, Kick));
        assert!(!roles.can_moderate(role, Role::Guest, Write));
        assert!(!roles.can_moderate(role, Role::Guest, Mute));
        assert!(!Roles::default().can_assign(Role::Owner, role));
        roles.remove(role);
        assert!(!roles.can_moderate(role, Role::Guest, Kick));
        assert!(!roles.can_moderate(Role::Owner, role, Kick));
        assert!(!roles.can_assign(Role::Admin, role));
    }

    #[test]
    fn only_the_owner_can_remove_a_role_and_base_state_stays_read_only() {
        let mut roles = Roles::default();
        for id in ["admin", "member", "moderator", "guest"] {
            let role = roles.parse(id).unwrap();
            assert!(!roles.can_delete(Role::Admin, role));
            assert!(roles.can_delete(Role::Owner, role));
            roles.remove(role);
            assert!(roles.parse(id).is_none());
            assert!(!roles.can_assign(Role::Owner, role));
        }
        assert!(!roles.can_assign(Role::Admin, Role::Unassigned));
        assert!(roles.can_assign(Role::Owner, Role::Unassigned));
        for id in ["owner", "none"] {
            let role = roles.parse(id).unwrap();
            assert!(!roles.can_delete(Role::Owner, role));
            roles.remove(role);
            assert!(roles.contains(role));
        }
        for p in ALL {
            assert!(!roles.allows(Role::Unassigned, p));
            assert!(roles.allows(Role::Owner, p));
        }
        assert!(!roles.json(Role::Owner).contains(r#""id":"none""#));
        assert!(
            roles
                .base_json(Role::Owner)
                .contains(r#""name":"Без роли""#)
        );
    }

    #[test]
    fn restoring_a_standard_role_checks_its_name_and_preserves_custom_roles() {
        let (original, custom) = Roles::default().edited("", "Помощник", "write").unwrap();
        for id in ["member", "guest", "moderator", "admin"] {
            assert!(original.restored(id).is_err());
            let mut roles = original.clone();
            let role = roles.parse(id).unwrap();
            roles.remove(role);
            let (restored, actual) = roles.restored(id).unwrap();
            assert_eq!(actual, role);
            assert!(restored == original);
        }
        let mut roles = original;
        roles.remove(Role::Member);
        roles.remove(custom);
        for title in ["уЧастник", "MEMBER"] {
            let (conflict, _) = roles.edited("", title, "").unwrap();
            assert!(conflict.restored("member").is_err());
        }
        for id in ["owner", "none", "r1", "unknown"] {
            assert!(roles.restored(id).is_err());
        }
    }

    #[test]
    fn deletion_frees_a_slot_but_does_not_recycle_an_id() {
        let mut roles = Roles::default();
        for i in 1..=CUSTOM_LIMIT {
            roles = roles.edited("", &format!("Роль {i}"), "").unwrap().0;
        }
        assert!(roles.edited("", "Лишняя", "").is_err());
        roles.remove(Role::Custom(2));
        assert_eq!(roles.edited("", "Новая", "").unwrap().1.id(), "r13");
        assert!(roles.parse("r2").is_none());
    }
}
