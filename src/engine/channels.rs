use super::*;

const SECTION_LIMIT: usize = 12;
const KEEP_PUBLIC: &str = "Оставьте хотя бы один текстовый канал, видимый всем";

#[derive(Default)]
pub(super) struct Sections {
    names: BTreeMap<u64, String>,
    last_id: u64,
}

#[derive(PartialEq)]
pub(super) enum Audience {
    All,
    // У старых закрытых каналов доступ зависит от права private, в том числе
    // после создания новой роли. Явные списки проверяются по ID роли.
    Private,
    Roles(BTreeSet<Role>),
}

impl Audience {
    fn parse(value: &str, roles: &Roles) -> Result<Self, &'static str> {
        if value == "*" {
            return Ok(Self::All);
        }
        let mut set = BTreeSet::new();
        if !value.is_empty() {
            for id in value.split(',') {
                let role = roles.parse(id).ok_or("Неизвестная роль канала")?;
                if role == Role::Unassigned || !set.insert(role) {
                    return Err("Проверьте список ролей канала");
                }
            }
        }
        // Владельца нельзя исключить даже пустым списком.
        set.remove(&Role::Owner);
        Ok(Self::Roles(set))
    }

    fn allows(&self, role: Role, roles: &Roles) -> bool {
        role == Role::Owner
            || match self {
                Self::All => true,
                Self::Private => roles.allows(role, P::Private),
                Self::Roles(set) => set.contains(&role),
            }
    }

    pub(super) fn json(&self) -> String {
        match self {
            Self::All => "null".into(),
            Self::Private => r#""@private""#.into(),
            Self::Roles(set) => {
                let ids = set
                    .iter()
                    .map(|r| quote(&r.id()))
                    .collect::<Vec<_>>()
                    .join(",");
                format!("[{ids}]")
            }
        }
    }

    fn budget(&self) -> usize {
        match self {
            Self::All => 4,
            Self::Private => 10,
            Self::Roles(set) => 2 + set.len() * 14,
        }
    }
}

#[derive(PartialEq)]
pub(super) struct ChannelRules {
    pub(super) view: Audience,
    pub(super) use_roles: Audience,
}

impl ChannelRules {
    pub(super) fn legacy(private: bool) -> Self {
        Self {
            view: if private {
                Audience::Private
            } else {
                Audience::All
            },
            use_roles: Audience::All,
        }
    }

    fn parse(value: &str, roles: &Roles) -> Result<Self, &'static str> {
        let (view, use_roles) = value.split_once(';').ok_or(INVALID)?;
        let view = if view == "@private" {
            Audience::Private
        } else {
            Audience::parse(view, roles)?
        };
        Ok(Self {
            view,
            use_roles: Audience::parse(use_roles, roles)?,
        })
    }

    pub(super) fn private(&self) -> bool {
        self.view != Audience::All
    }

    pub(super) fn remove(&mut self, role: Role) {
        for list in [&mut self.view, &mut self.use_roles] {
            if let Audience::Roles(set) = list {
                // Пустой список остаётся закрытым.
                set.remove(&role);
            }
        }
    }
}

impl Channel {
    pub(super) fn is_public(&self) -> bool {
        !self.rules.private() && self.rules.use_roles == Audience::All
    }
}

impl Server {
    // У роли с правами модератора может не быть доступа к каналу участников.
    // Переход на обычную роль через повторный вход не должен открывать его.
    pub(super) fn gains_channel_on_return(&self, user: u64, next: Role) -> bool {
        self.role(user).is_some_and(|current| {
            current != next
                && self.channels.iter().any(|c| {
                    let rules = &c.rules;
                    rules.view.allows(next, &self.roles)
                        && (!rules.view.allows(current, &self.roles)
                            || (next == Role::Member
                                && rules.use_roles.allows(next, &self.roles)
                                && !rules.use_roles.allows(current, &self.roles)))
                })
        })
    }

    pub(super) fn can_view(&self, user: u64, channel: &Channel) -> bool {
        self.role(user)
            .is_some_and(|role| channel.rules.view.allows(role, &self.roles))
    }

    pub(super) fn can_use(&self, user: u64, channel: &Channel) -> bool {
        let Some(role) = self.role(user) else {
            return false;
        };
        channel.rules.view.allows(role, &self.roles)
            && channel.rules.use_roles.allows(role, &self.roles)
            && if channel.voice {
                self.roles.allows(role, P::Voice)
            } else {
                self.roles.allows(role, P::Write) && !self.muted(user).text
            }
    }

    pub(super) fn can_manage(&self, user: u64, channel: &Channel) -> bool {
        self.has(user, P::Channels)
            && self.can_view(user, channel)
            && (!channel.rules.private() || self.has(user, P::Private))
            && channel
                .rules
                .use_roles
                .allows(self.members[&user], &self.roles)
    }

    fn can_edit_section(&self, user: u64, section: u64) -> bool {
        self.has(user, P::Channels)
            && self
                .channels
                .iter()
                .filter(|c| c.section == section)
                .all(|c| self.can_manage(user, c))
    }

    pub(super) fn section_json(&self, user: u64) -> String {
        self.sections
            .names
            .iter()
            .filter_map(|(&id, title)| {
                let manage = self.can_edit_section(user, id);
                if !manage
                    && !self
                        .channels
                        .iter()
                        .any(|c| c.section == id && self.can_view(user, c))
                {
                    return None;
                }
                Some(format!(
                    r#"{{"id":{id},"name":{},"canManage":{manage}}}"#,
                    quote(title)
                ))
            })
            .collect::<Vec<_>>()
            .join(",")
    }

    pub(super) fn channel_budget(&self) -> usize {
        self.sections.names.len() * 256
            + self
                .channels
                .iter()
                .map(|c| {
                    262 + (2 * c.name.len()).min(192)
                        + c.rules.view.budget()
                        + c.rules.use_roles.budget()
                })
                .sum::<usize>()
    }

    pub(super) fn join_role(&mut self, user: u64) -> Role {
        let role = if self.left_unassigned.remove(&user) {
            Role::Unassigned
        } else if self.left_guests.remove(&user) {
            Role::Guest
        } else {
            Role::Member
        };
        if self.roles.contains(role) {
            role
        } else {
            Role::Unassigned
        }
    }
}

impl Engine {
    pub(super) fn section_change(&mut self, e: Entry<'_>) -> Result<String, String> {
        let me = e.actor;
        let [server, raw, ..] = e.args else {
            return Err(INVALID.into());
        };
        let sid = id(server)?;
        let s = self
            .servers
            .iter_mut()
            .find(|s| s.id == sid && s.has(me, P::Channels))
            .ok_or(DENIED)?;
        let section = if raw.is_empty() && e.op == "section_save" {
            if s.sections.names.len() >= SECTION_LIMIT {
                return Err("На сервере уже 12 разделов".into());
            }
            s.sections.last_id + 1
        } else {
            let section = id(raw)?;
            if !s.sections.names.contains_key(&section) || !s.can_edit_section(me, section) {
                return Err(DENIED.into());
            }
            section
        };
        match (e.op, e.args) {
            ("section_save", [_, _, title]) => {
                let title = name(title, 48)?;
                if s.sections
                    .names
                    .iter()
                    .any(|(&n, t)| n != section && t.to_lowercase() == title.to_lowercase())
                {
                    return Err("Такой раздел уже существует".into());
                }
                if s.sections
                    .names
                    .get(&section)
                    .is_none_or(|old| old != title)
                {
                    self.journal.append(&e)?;
                    s.sections.last_id = s.sections.last_id.max(section);
                    s.sections.names.insert(section, title.into());
                }
                Ok(response(section))
            }
            ("section_delete", [_, _]) => {
                self.journal.append(&e)?;
                s.sections.names.remove(&section);
                for c in &mut s.channels {
                    if c.section == section {
                        c.section = 0
                    }
                }
                Ok("{}".into())
            }
            _ => Err(INVALID.into()),
        }
    }

    pub(super) fn channel_change(&mut self, e: Entry<'_>) -> Result<String, String> {
        let me = e.actor;
        let [server, raw, ..] = e.args else {
            return Err(INVALID.into());
        };
        let sid = id(server)?;
        let s = self
            .servers
            .iter_mut()
            .find(|s| s.id == sid && s.has(me, P::Channels))
            .ok_or(DENIED)?;
        let creating = e.op == "channel_save" && matches!(*raw, "text" | "voice");
        let (channel, voice, index) = if creating {
            if self.beta.is_some() && s.channels.len() >= BETA_CHANNELS {
                return Err("На сервере уже 24 канала".into());
            }
            (self.next_channel, *raw == "voice", None)
        } else {
            let channel = id(raw)?;
            let i = s
                .channels
                .iter()
                .position(|c| c.id == channel && s.can_manage(me, c))
                .ok_or(DENIED)?;
            (channel, s.channels[i].voice, Some(i))
        };
        let must_stay_visible = !voice
            && !s
                .channels
                .iter()
                .any(|c| c.id != channel && !c.voice && !c.rules.private());
        let changed = match (e.op, e.args) {
            ("channel_save", [_, _, title, section, rules]) => {
                let title = name(title, 48)?;
                let section = id(section)?;
                if section != 0
                    && (!s.sections.names.contains_key(&section)
                        || !s.can_edit_section(me, section))
                {
                    return Err(DENIED.into());
                }
                let rules = ChannelRules::parse(rules, &s.roles)?;
                if rules.private() && !s.has(me, P::Private) {
                    return Err(DENIED.into());
                }
                if must_stay_visible && rules.private() {
                    return Err(KEEP_PUBLIC.into());
                }
                if s.channels.iter().any(|c| {
                    c.id != channel
                        && c.voice == voice
                        && c.name.to_lowercase() == title.to_lowercase()
                }) {
                    return Err("Такой канал уже существует".into());
                }
                if let Some(i) = index {
                    let c = &mut s.channels[i];
                    let changed = c.rules != rules;
                    if !changed && c.name == title && c.section == section {
                        return Ok(response(channel));
                    }
                    self.journal.append(&e)?;
                    c.name = title.into();
                    c.section = section;
                    c.rules = rules;
                    changed
                } else {
                    self.journal.append(&e)?;
                    let mut c = Channel::new(channel, title, voice, false);
                    c.rules = rules;
                    c.section = section;
                    s.channels.push(c);
                    self.next_channel += 1;
                    false
                }
            }
            ("channel_delete", [_, _]) => {
                let i = index.ok_or(INVALID)?;
                if must_stay_visible {
                    return Err(KEEP_PUBLIC.into());
                }
                self.journal.append(&e)?;
                s.channels.remove(i);
                true
            }
            _ => return Err(INVALID.into()),
        };
        if changed && voice {
            if s.magic == Some(channel) {
                s.magic = None;
            }
            let affected = s
                .members
                .keys()
                .copied()
                .filter(|&uid| self.voice.active(uid) == Some(channel))
                .collect::<Vec<_>>();
            for user in affected {
                self.check_voice(user);
            }
        }
        if e.op == "channel_delete" {
            Ok("{}".into())
        } else {
            Ok(response(channel))
        }
    }
}
