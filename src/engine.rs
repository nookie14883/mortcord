#[cfg(test)]
mod channel_tests;
mod channels;
mod limits;
mod magic;
mod profiles;
mod snapshots;
use crate::{
    files::Store,
    quote,
    roles::{Permission as P, Role, Roles},
    voice::Voice,
};
use channels::{ChannelRules, Sections};
use profiles::Banner;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    fmt::Write as _,
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const DENIED: &str = "Нет доступа";
const INVALID: &str = "Неверные параметры";
const HISTORY: usize = 80;
const INVITE_TTL: u64 = 7 * 24 * 60 * 60;
const CLAIM_RETRY: u64 = 10 * 60;
const BAD_INVITE: &str = "Приглашение недействительно или истекло";
const MAX_INVITES: usize = 10;
const FIRST_USER: u64 = 7;
// ID назначаются по порядку успешных записей в журнале и не переиспользуются.
const FIRST_THOUSAND: std::ops::Range<u64> = FIRST_USER..FIRST_USER + 1000;
const FIRST_MESSAGE: u64 = 6;
const EMOJI: [&str; 4] = ["🔥", "💜", "👍", "👀"];

pub(crate) const BETA_PROFILES: usize = 1024;
const BETA_SERVERS: usize = 24;
const SERVERS_PER_PROFILE: usize = 2;
const BETA_MEMBERS: usize = 32;
const BETA_CHANNELS: usize = 24;
const BETA_BYTES: u64 = 64 * 1024 * 1024;
const BETA_STATE_BYTES: usize = 2 * 1024 * 1024;
const BETA_MESSAGE_BYTES: usize = 8200;
const PROFILE_AVATAR: usize = 8192;
// С запасом для старых записей, экранирования и обёртки DPAPI.
const MAX_RECORD: u64 = 1024 * 1024;
const BETA_FULL: &str = "Журнал беты заполнен (64 МиБ). Обратитесь к владельцу установки";

struct Beta {
    owner_key: String,
    writes: HashMap<u64, VecDeque<(Instant, &'static str)>>,
}

impl Beta {
    // Учитываем и неудачные попытки. Воспроизведение журнала и чтение
    // состояния не расходуют лимит. Число очередей ограничено числом профилей.
    fn admit(&mut self, user: u64, op: &str) -> Result<(), String> {
        let class = match op {
            "role" => "role",
            "role_save" | "role_color" | "role_delete" | "role_restore" | "kick" | "mute"
            | "disconnect" => "moderation",
            "channel_save" | "channel_delete" | "section_save" | "section_delete" | "slow_mode" => {
                "channels"
            }
            "avatar" | "user_avatar" => "avatar",
            "profile_save" | "server_banner" => "banner",
            _ => "other",
        };
        let writes = self.writes.entry(user).or_default();
        let now = Instant::now();
        while writes
            .front()
            .is_some_and(|(t, _)| now.duration_since(*t) >= Duration::from_secs(60))
        {
            writes.pop_front();
        }
        let count = writes.iter().filter(|(_, key)| *key == class).count();
        if writes.len() >= 60
            || (class == "role" && count >= 10)
            || (class == "moderation" && count >= 20)
            || (class == "channels" && count >= 40)
            || (matches!(class, "avatar" | "banner") && count >= 3)
        {
            return Err("Слишком много изменений. Повторите через минуту".into());
        }
        writes.push_back((now, class));
        Ok(())
    }
}

#[derive(Clone, Copy, Default, PartialEq)]
struct Mutes {
    voice: bool,
    text: bool,
}

struct User {
    name: String,
    avatar: Option<String>,
    bio: String,
    banner: Banner,
    status: &'static str,
    needs_name: bool,
    seen: Option<Instant>,
}

#[derive(Default)]
struct Invite {
    expires: u64,
    once: bool,
    claimed: Option<u64>,
}

impl Invite {
    fn valid_at(&self, now: u64) -> bool {
        self.expires == 0 || self.expires > now
    }
}

struct Server {
    id: u64,
    created_by: u64,
    name: String,
    invites: BTreeMap<String, Invite>,
    avatar: Option<String>,
    banner: Banner,
    archived_for: Option<u64>,
    left_guests: BTreeSet<u64>,
    left_unassigned: BTreeSet<u64>,
    members: BTreeMap<u64, Role>,
    roles: Roles,
    mutes: BTreeMap<u64, Mutes>,
    spam: limits::Spam,
    channels: Vec<Channel>,
    sections: Sections,
    magic: Option<u64>,
}

impl Server {
    fn new(id: u64, name: &str, owner: u64, channels: Vec<Channel>) -> Self {
        Self {
            id,
            created_by: owner,
            name: name.into(),
            invites: BTreeMap::new(),
            avatar: None,
            banner: Banner::default(),
            archived_for: None,
            left_guests: BTreeSet::new(),
            left_unassigned: BTreeSet::new(),
            members: BTreeMap::from([(owner, Role::Owner)]),
            roles: Roles::default(),
            mutes: BTreeMap::new(),
            spam: limits::Spam::default(),
            channels,
            sections: Sections::default(),
            magic: None,
        }
    }

    fn owned_by(&self, user: u64) -> bool {
        self.members.get(&user) == Some(&Role::Owner)
    }

    fn admin(&self, user: u64) -> bool {
        matches!(self.role(user), Some(Role::Owner | Role::Admin))
    }

    fn role(&self, user: u64) -> Option<Role> {
        self.members
            .get(&user)
            .copied()
            .filter(|&r| self.roles.contains(r))
    }

    fn has(&self, user: u64, permission: P) -> bool {
        self.members
            .get(&user)
            .is_some_and(|&role| self.roles.allows(role, permission))
    }

    fn muted(&self, user: u64) -> Mutes {
        self.mutes.get(&user).copied().unwrap_or_default()
    }

    fn can_act(&self, actor: u64, target: u64, permission: P) -> bool {
        self.members
            .get(&actor)
            .zip(self.members.get(&target))
            .is_some_and(|(&a, &b)| self.roles.can_moderate(a, b, permission))
    }

    fn depart(&mut self, user: u64) {
        // Повторный вход не должен возвращать привилегии или снимать запреты.
        // Муты хранятся отдельно, в том числе для вышедших профилей.
        let limited = !self.has(user, P::Write) || !self.has(user, P::Voice);
        let next = if limited { Role::Guest } else { Role::Member };
        if self.role(user) == Some(Role::Unassigned) || self.gains_channel_on_return(user, next) {
            self.left_unassigned.insert(user);
        } else if limited {
            self.left_guests.insert(user);
        }
        self.invites
            .retain(|_, invite| invite.claimed != Some(user));
        self.members.remove(&user);
    }

    fn active_invites(&self, now: u64) -> impl Iterator<Item = (&String, &Invite)> {
        self.invites
            .iter()
            .filter(move |(_, invite)| invite.valid_at(now) && invite.claimed.is_none())
    }

    // Вступление записано в журнал одной операцией. Метка нужна лишь для
    // повтора от того же профиля, если ответ не дошёл. При выходе метка исчезает.
    fn claim(&mut self, code: &str, user: u64, now: u64) {
        if let Some(invite) = self.invites.get_mut(&code.trim().to_ascii_lowercase())
            && invite.once
        {
            invite.claimed = Some(user);
            // Бессрочность действует только до первого входа. У старых срочных
            // приглашений сохраняем прежний срок, в том числе при чтении журнала.
            if invite.expires == 0 {
                invite.expires = now.saturating_add(CLAIM_RETRY);
            }
        }
    }

    // Первая версия автоматически включала реальные профили в сервер 1.
    fn legacy(owner: u64) -> Self {
        Self::new(
            1,
            "Полярис",
            owner,
            vec![
                Channel::new(1, "общий", false, false),
                Channel::new(2, "анонсы", false, false),
                Channel::new(3, "дизайн", false, false),
                Channel::new(4, "музыка", false, false),
                Channel::new(5, "штаб", false, true),
                Channel::new(6, "Лобби", true, false),
                Channel::new(7, "Студия", true, false),
            ],
        )
    }
}

#[derive(Clone, Copy)]
enum ChannelAccess {
    ReadText,
    WriteText,
    ViewVoice,
    JoinVoice,
}

struct Channel {
    id: u64,
    name: String,
    voice: bool,
    section: u64,
    rules: ChannelRules,
    slow: limits::SlowMode,
    messages: VecDeque<Message>,
}

struct Message {
    id: u64,
    author: u64,
    time: u64,
    // Неизменяемый текст храним в одном экземпляре, сразу в формате JSON.
    text_json: Box<str>,
    reactions: BTreeMap<&'static str, BTreeSet<u64>>,
}

impl Message {
    fn write_json(&self, out: &mut String, me: u64) {
        write!(
            out,
            r#"{{"id":{},"author":{},"text":{},"time":{},"reactions":["#,
            self.id, self.author, self.text_json, self.time
        )
        .unwrap();
        let mut separator = "";
        for emoji in EMOJI {
            if let Some(voters) = self.reactions.get(emoji) {
                write!(
                    out,
                    r#"{separator}{{"emoji":"{emoji}","count":{},"mine":{}}}"#,
                    voters.len(),
                    voters.contains(&me)
                )
                .unwrap();
                separator = ",";
            }
        }
        out.push_str("]}");
    }
}

impl Channel {
    fn new(id: u64, name: &str, voice: bool, private: bool) -> Self {
        Self {
            id,
            name: name.into(),
            voice,
            section: 0,
            rules: ChannelRules::legacy(private),
            slow: limits::SlowMode::default(),
            messages: VecDeque::new(),
        }
    }

    fn write_json(&self, out: &mut String, server: &Server, me: u64, skip: usize) -> bool {
        write!(
            out,
            r#"{{"id":{},"name":{},"kind":"{}","private":{},"section":{},"visibleRoles":{},"useRoles":{},"canUse":{},"canManage":{}"#,
            self.id,
            quote(&self.name),
            if self.voice { "voice" } else { "text" },
            self.rules.private(),
            self.section,
            self.rules.view.json(),
            self.rules.use_roles.json(),
            server.can_use(me, self),
            server.can_manage(me, self)
        )
        .unwrap();
        let countdown = self.write_limits(out, server, me);
        out.push_str(r#","messages":["#);
        for (index, message) in self.messages.iter().skip(skip).enumerate() {
            if index != 0 {
                out.push(',');
            }
            message.write_json(out, me);
        }
        out.push_str("]}");
        countdown
    }
}

fn id(s: &str) -> Result<u64, String> {
    s.parse().map_err(|_| INVALID.into())
}

fn check_fields(op: &str, args: &[&str]) -> Result<(), String> {
    if op.len() > 32 || args.len() > 5 {
        return Err(INVALID.into());
    }
    // Проверяем до trim и преобразования ID. У блоков файлов и SDP также
    // есть собственные проверки формата перед использованием.
    for (i, arg) in args.iter().enumerate() {
        let max = match (op, i) {
            ("avatar", 1) => 60 * 1024,
            ("user_avatar", 0) => PROFILE_AVATAR,
            ("profile_save", 0) => 180 * 4,
            ("profile_save" | "server_banner", 1) => profiles::BANNER_FIELD,
            ("send", 1) => BETA_MESSAGE_BYTES,
            ("channel_save", 4) => 1024,
            ("file_put", 4) => 44 * 1024,
            ("voice_signal", 2) | ("voice_media", 3) => 16 * 1024,
            ("voice_video", 3) => 7 * (16 + 2 + 80),
            ("voice_video", 4) => 60_000,
            _ => 256,
        };
        if arg.len() > max {
            return Err("Слишком длинное значение".into());
        }
    }
    Ok(())
}

fn valid_key(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|c| c.is_ascii_hexdigit())
}

// Храним 16 байт на выданное приглашение, включая отозванные. Повторно
// выпустить тот же идентификатор нельзя даже после очистки списка на сервере.
fn new_invite(issued: &BTreeSet<u128>, code: &str) -> Result<u128, &'static str> {
    if valid_key(code, 32)
        && let Ok(key) = u128::from_str_radix(code, 16)
        && !issued.contains(&key)
    {
        return Ok(key);
    }
    Err("Создайте новое приглашение")
}

fn invite_expiry(now: u64, seconds: Option<&str>) -> Result<u64, &'static str> {
    let ttl = match seconds {
        Some("0") => return Ok(0),
        Some("3600") => 3600,
        Some("86400") => 86400,
        Some("2592000") => 2592000,
        None | Some("604800") => INVITE_TTL,
        _ => return Err("Недопустимый срок приглашения"),
    };
    Ok(now.saturating_add(ttl))
}

fn name(s: &str, limit: usize) -> Result<&str, String> {
    let s = s.trim();
    if s.is_empty() || s.chars().count() > limit || s.contains(char::is_control) {
        return Err(format!("Введите название от 1 до {limit} символов"));
    }
    Ok(s)
}

// Проверяем формат base64 и маркеры JPEG. Для проверки FF D9 достаточно
// удерживать последние биты, не выделяя буфер под декодированное изображение.
fn valid_avatar(value: &str) -> bool {
    if !value.starts_with("/9j/") || value.len() > 60 * 1024 || !value.len().is_multiple_of(4) {
        return false;
    }
    let raw = value.trim_end_matches('=');
    let padding = value.len() - raw.len();
    if padding > 2 {
        return false;
    }
    let mut bits = 0u32;
    for byte in raw.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return false,
        };
        bits = bits << 6 | u32::from(digit);
    }
    let shift = padding * 2;
    bits & ((1 << (16 + shift)) - 1) == 0xffd9 << shift
}

fn response(id: u64) -> String {
    format!(r#"{{"id":{id}}}"#)
}

// До изменения состояния фиксируем команду. Ключ хранится только в записи
// регистрации, последующие команды ссылаются на профиль по ID.
struct Entry<'a> {
    actor: u64,
    time: u64,
    op: &'a str,
    args: &'a [&'a str],
}

#[derive(Default)]
struct Journal {
    file: Option<File>,
    failed: bool,
    protected: bool,
    remaining: Option<u64>,
}

impl Journal {
    fn append(&mut self, e: &Entry<'_>) -> Result<(), String> {
        self.append_with(e, |file, record| {
            file.write_all(record)?;
            file.sync_data()
        })
    }

    fn append_with(
        &mut self,
        e: &Entry<'_>,
        persist: impl FnOnce(&mut File, &[u8]) -> io::Result<()>,
    ) -> Result<(), String> {
        let Some(file) = &mut self.file else {
            return Ok(());
        }; // replay
        const ERROR: &str = "Не удалось записать журнал. Проверьте диск и перезапустите Mortcord";
        if self.failed {
            return Err(ERROR.into());
        }
        let mut line = format!("{}\t{}\t{}", e.actor, e.time, e.op);
        for arg in e.args {
            line.push('\t');
            line.push_str(
                &arg.replace('%', "%25")
                    .replace('\t', "%09")
                    .replace('\r', "%0D")
                    .replace('\n', "%0A"),
            );
        }
        line.push('\n');
        let record = if self.protected {
            crate::privacy::encode_record(&line).map_err(|_| ERROR)?
        } else {
            line
        };
        let remaining = self
            .remaining
            .map(|n| n.checked_sub(record.len() as u64).ok_or(BETA_FULL))
            .transpose()?;
        // Файл заблокирован на всё время жизни движка. Откатываем только
        // текущую запись, в том числе если запись прошла, но сброс на диск нет.
        let Ok(start) = file.seek(SeekFrom::End(0)) else {
            self.failed = true;
            return Err(ERROR.into());
        };
        if persist(file, record.as_bytes()).is_err() {
            self.failed = true;
            if file.set_len(start).and_then(|_| file.sync_all()).is_err() {
                return Err(
                    "Не удалось восстановить конец журнала. Проверьте диск и журнал Mortcord"
                        .into(),
                );
            }
            return Err(ERROR.into());
        }
        self.remaining = remaining;
        Ok(())
    }
}

struct SnapshotBudget {
    skip: HashMap<u64, usize>,
    portraits: BTreeSet<u64>,
    server_avatars: BTreeSet<u64>,
}

pub struct Engine {
    beta: Option<Beta>,
    files: Option<Store>,
    profiles: HashMap<String, u64>,
    users: BTreeMap<u64, User>,
    servers: Vec<Server>,
    issued: BTreeSet<u128>,
    next_channel: u64,
    next_message: u64,
    voice: Voice,
    magic: magic::Matches,
    journal: Journal,
    snapshots: BTreeMap<u64, snapshots::Snapshot>,
}

impl Engine {
    fn empty() -> Self {
        Self {
            beta: None,
            files: None,
            profiles: HashMap::new(),
            users: BTreeMap::new(),
            servers: Vec::new(),
            issued: BTreeSet::new(),
            next_channel: 8,
            next_message: FIRST_MESSAGE,
            voice: Voice::default(),
            magic: magic::Matches::default(),
            journal: Journal::default(),
            snapshots: BTreeMap::new(),
        }
    }

    // В раннем журнале ID 1–6 обозначали вымышленных участников, а ID
    // сообщений 1–5 — примеры. Их роли и реакции не влияли на реальные данные.
    fn replay(&mut self, e: Entry<'_>) -> Result<(), String> {
        // Старый локальный клиент допускал длинные поля до удаления пробелов.
        if self.beta.is_some() {
            check_fields(e.op, e.args)?;
        }
        if let Some(server) = self.servers.first().filter(|s| s.id == 1) {
            match (e.op, e.args) {
                ("role", ["1", target, "admin" | "member" | "guest"])
                    if server.owned_by(e.actor) && (1..FIRST_USER).contains(&id(target)?) =>
                {
                    return Ok(());
                }
                ("react", ["1", message, emoji])
                    if EMOJI.contains(emoji) && (1..FIRST_MESSAGE).contains(&id(message)?) =>
                {
                    self.allowed(e.actor, 1, ChannelAccess::WriteText)?;
                    return Ok(());
                }
                _ => {}
            }
        }
        if let ("send", [channel, text]) = (e.op, e.args) {
            return self.send(&e, id(channel)?, text, None).map(|_| ());
        }
        self.change(e).map(|_| ())
    }

    pub fn open(path: &Path) -> io::Result<Self> {
        Self::open_journal(path, None)
    }

    pub fn enable_files(&mut self, path: &Path) -> io::Result<()> {
        self.files = Some(Store::open(path)?);
        Ok(())
    }

    pub fn start_file_cleanup(
        engine: &Arc<Mutex<Self>>,
        mut on_tick: impl FnMut() + Send + 'static,
    ) -> io::Result<()> {
        let engine = Arc::downgrade(engine);
        std::thread::Builder::new()
            .name("mortcord-files".into())
            .spawn(move || {
                loop {
                    std::thread::sleep(Duration::from_secs(60));
                    let Some(engine) = engine.upgrade() else {
                        break;
                    };
                    on_tick();
                    let Ok(mut engine) = engine.lock() else { break };
                    let Some(files) = &mut engine.files else {
                        break;
                    };
                    files.cleanup();
                }
            })?;
        Ok(())
    }

    pub fn open_beta(path: &Path, owner_key: &str) -> io::Result<Self> {
        if !valid_key(owner_key, 64) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Неверный ключ владельца беты",
            ));
        }
        Self::open_journal(
            path,
            Some(Beta {
                owner_key: owner_key.to_ascii_lowercase(),
                writes: HashMap::new(),
            }),
        )
    }

    fn open_journal(path: &Path, beta: Option<Beta>) -> io::Result<Self> {
        let file = if beta.is_some() {
            crate::files::open_state(path)?
        } else {
            File::options()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(path)?
        };
        file.try_lock()?;
        let mut engine = Self::empty();
        engine.voice = Voice::for_launch(SystemTime::now());
        if beta.is_some() {
            let size = file.metadata()?.len();
            engine.journal.remaining = Some(
                BETA_BYTES
                    .checked_sub(size)
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, BETA_FULL))?,
            );
        }
        engine.beta = beta;
        engine.journal.protected = path.extension().is_some_and(|x| x == "secure");
        let mut reader = BufReader::new(&file);
        let mut line = String::new();
        let mut n = 0;
        while reader.by_ref().take(MAX_RECORD).read_line(&mut line)? > 0 {
            n += 1;
            let invalid = || {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Повреждён журнал Mortcord, строка {n}"),
                )
            };
            if !line.ends_with('\n') {
                return Err(invalid());
            }
            if engine.journal.protected {
                line = crate::privacy::decode_record(&line)?;
            }
            // Максимум три поля записи и пять аргументов команды.
            let fields: Vec<_> = line
                .strip_suffix('\n')
                .ok_or_else(invalid)?
                .splitn(9, '\t')
                .map(|s| {
                    s.replace("%0A", "\n")
                        .replace("%0D", "\r")
                        .replace("%09", "\t")
                        .replace("%25", "%")
                })
                .collect();
            let [actor, time, op, args @ ..] = fields.as_slice() else {
                return Err(invalid());
            };
            let mut op = op.as_str();
            let mut args: Vec<_> = args.iter().map(String::as_str).collect();
            if n == 1
                && let Some(beta) = &engine.beta
            {
                if !matches!((op, args.len()), ("beta_start", 2) | ("beta_first", 3)) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Для беты нужен отдельный журнал",
                    ));
                }
                if args[0] != beta.owner_key {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "Ключ владельца не совпадает с журналом беты",
                    ));
                }
                // До 0.7.0 первым всегда входил владелец. Если теперь первым
                // пришёл кто-то другой, в начале записи отдельно указан хеш владельца.
                if op == "beta_first" {
                    op = "beta_start";
                    args.remove(0);
                }
            }
            engine
                .replay(Entry {
                    actor: actor.parse().map_err(|_| invalid())?,
                    time: time.parse().map_err(|_| invalid())?,
                    op,
                    args: &args,
                })
                .map_err(|_| invalid())?;
            line.clear();
        }
        engine.journal.file = Some(file);
        Ok(engine)
    }

    pub fn execute(&mut self, token: &str, op: &str, args: &[&str]) -> Result<String, String> {
        self.voice.expire();
        if !valid_key(token, 64) {
            return Err(DENIED.into());
        }
        check_fields(op, args)?;
        let canonical;
        let token = if self.beta.is_some() {
            canonical = token.to_ascii_lowercase();
            &canonical
        } else {
            token
        };
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if op == "start" {
            let registration = match args {
                [nick] => vec![token, *nick],
                [nick, code] if self.beta.is_some() => vec![token, *nick, *code],
                _ => return Err(INVALID.into()),
            };
            self.change(Entry {
                actor: 0,
                time,
                op: if self.beta.is_some() {
                    "beta_start"
                } else {
                    "start"
                },
                args: &registration,
            })?;
        }
        let Some(&me) = self.profiles.get(token) else {
            return match op {
                "state" => Ok(r#"{"me":null}"#.into()),
                _ => Err(DENIED.into()),
            };
        };
        if matches!(op, "state" | "start") {
            self.users.get_mut(&me).unwrap().seen = Some(Instant::now());
        }
        match (op, args) {
            ("start", _) => Ok(self.state(me, None, time)),
            ("presence", [value]) => {
                let user = self.users.get_mut(&me).ok_or(DENIED)?;
                user.status = match *value {
                    "online" => "online",
                    "dnd" => "dnd",
                    "away" => "away",
                    _ => return Err(INVALID.into()),
                };
                user.seen = Some(Instant::now());
                Ok("{}".into())
            }
            ("banner_get", [kind, target]) => self.banner(me, kind, id(target)?),
            // Аргумент с постоянным кодом допустим лишь при чтении старого журнала.
            ("create_server", _) if args.len() != 1 => Err(INVALID.into()),
            ("state", [] | [_]) => {
                self.check_voice(me);
                let session = args.first().map(|value| id(value)).transpose()?;
                Ok(self.state(me, session, time))
            }
            ("voice_leave", [] | [_]) | ("voice_status", [_, _] | [_, _, _]) => {
                self.voice.execute(me, op, args)
            }
            ("magic_seek", [key]) => self.seek_magic(me, key),
            ("magic_grant", [session, target, key, envelope]) => {
                self.grant_magic(me, id(session)?, id(target)?, key, envelope)
            }
            ("magic_join", [key]) => self.join_magic(me, key, time),
            ("magic_admit" | "magic_grant" | "magic_seek" | "magic_join", _) => Err(INVALID.into()),
            ("voice_join", [channel, "v4" | "v5" | "v6" | "v7", key]) => {
                let channel = id(channel)?;
                let (i, _) = self.allowed(me, channel, ChannelAccess::JoinVoice)?;
                self.voice
                    .join_modern(me, channel, self.servers[i].muted(me).voice, key, args[1])
            }
            ("voice_join", [channel] | [channel, "v2"] | [channel, "v3", _]) => {
                let (i, _) = self.allowed(me, id(channel)?, ChannelAccess::JoinVoice)?;
                let muted = self.servers[i].muted(me).voice;
                if let Some(key) = args.get(2) {
                    self.voice.join_v3(me, channel, muted, key)
                } else {
                    self.voice.join(me, channel, args.len() == 2, muted)
                }
            }
            ("voice_signal", [channel, to, _]) | ("voice_fallback", [channel, _, to, _]) => {
                let channel = id(channel)?;
                self.allowed(me, channel, ChannelAccess::JoinVoice)?;
                self.allowed(id(to)?, channel, ChannelAccess::JoinVoice)?;
                self.voice.execute(me, op, args)
            }
            ("voice_media", [channel, _, _, _]) | ("voice_video", [channel, _, _, _, _]) => {
                let (i, j) = self.allowed(me, id(channel)?, ChannelAccess::JoinVoice)?;
                let server = &self.servers[i];
                let mute_status = |uid| {
                    server
                        .can_use(uid, &server.channels[j])
                        .then(|| server.muted(uid).voice)
                };
                if op == "voice_video" {
                    self.voice.video(me, args, mute_status)
                } else {
                    self.voice.media(me, args, mute_status)
                }
            }
            ("voice_media" | "voice_video" | "voice_fallback", _) => Err(INVALID.into()),
            ("disconnect", [server, target]) => {
                if let Some(beta) = &mut self.beta {
                    beta.admit(me, op)?;
                }
                let server = id(server)?;
                let target = id(target)?;
                let channel = self.voice.active(target).ok_or(DENIED)?;
                let (i, _) = self.allowed(me, channel, ChannelAccess::ViewVoice)?;
                let active_server = &self.servers[i];
                if active_server.id != server || !active_server.can_act(me, target, P::Kick) {
                    return Err(DENIED.into());
                }
                self.voice.leave(target);
                Ok("{}".into())
            }
            ("file_put" | "file_get", [raw, rest @ ..]) => {
                let channel = id(raw)?;
                let access = if op == "file_put" {
                    ChannelAccess::WriteText
                } else {
                    ChannelAccess::ReadText
                };
                let (i, _) = self.allowed(me, channel, access)?;
                if op == "file_put" {
                    self.servers[i].check_text_mute(me)?;
                }
                self.files
                    .as_mut()
                    .ok_or("Хранилище вложений не подключено")?
                    .execute(me, channel, op, rest)
                    .map_err(String::from)
            }
            _ => {
                if let Some(beta) = &mut self.beta {
                    beta.admit(me, op)?;
                }
                self.change(Entry {
                    actor: me,
                    time,
                    op,
                    args,
                })
            }
        }
    }

    fn allowed(
        &self,
        user: u64,
        channel: u64,
        access: ChannelAccess,
    ) -> Result<(usize, usize), String> {
        let voice = matches!(access, ChannelAccess::ViewVoice | ChannelAccess::JoinVoice);
        for (i, server) in self.servers.iter().enumerate() {
            if !server.members.contains_key(&user) {
                continue;
            }
            if let Some(j) = server.channels.iter().position(|c| {
                c.id == channel
                    && c.voice == voice
                    && match access {
                        ChannelAccess::ReadText | ChannelAccess::ViewVoice => {
                            server.can_view(user, c)
                        }
                        ChannelAccess::WriteText | ChannelAccess::JoinVoice => {
                            server.can_use(user, c)
                        }
                    }
            }) {
                return Ok((i, j));
            }
        }
        Err(DENIED.into())
    }

    fn check_voice(&mut self, user: u64) {
        let Some(channel) = self.voice.active(user) else {
            return;
        };
        match self.allowed(user, channel, ChannelAccess::JoinVoice) {
            Ok((i, _)) => self
                .voice
                .set_muted(user, self.servers[i].muted(user).voice),
            Err(_) => self.voice.leave(user),
        }
    }

    fn invitation(&self, code: &str, time: u64, user: u64) -> Result<usize, String> {
        let code = code.trim().to_ascii_lowercase();
        let index = self
            .servers
            .iter()
            .position(|s| {
                s.invites.get(&code).is_some_and(|invite| {
                    invite.valid_at(time)
                        && (invite.claimed.is_none()
                            || (invite.claimed == Some(user) && s.members.contains_key(&user)))
                })
            })
            .ok_or(BAD_INVITE)?;
        let server = &self.servers[index];
        if self.beta.is_some()
            && server.members.len() >= BETA_MEMBERS
            && !server.members.contains_key(&user)
        {
            return Err("Сервер заполнен (32 участника)".into());
        }
        Ok(index)
    }

    // Проверяется под той же блокировкой движка, что и регистрация.
    #[cfg(windows)]
    pub(crate) fn needs_signup_slot(&self, verifier: &str) -> bool {
        self.beta
            .as_ref()
            .is_some_and(|beta| beta.owner_key != verifier)
            && !self.profiles.contains_key(verifier)
    }

    fn creation_quota(&self, user: u64) -> Result<(), &'static str> {
        let Some(beta) = &self.beta else {
            return Ok(());
        };
        let owner = self.profiles.get(&beta.owner_key).copied();
        let mut limit = BETA_SERVERS;
        if owner != Some(user) {
            // Считаем автора при создании, а не текущего владельца. Передача
            // и архив не освобождают место. Первый сервер владельца резервируем.
            if self.servers.iter().filter(|s| s.created_by == user).count() >= SERVERS_PER_PROFILE {
                return Err("Можно создать не более двух серверов на профиль");
            }
            if !self.servers.iter().any(|s| Some(s.created_by) == owner) {
                limit -= 1;
            }
        }
        if self.servers.len() >= limit {
            return Err("Достигнут общий лимит серверов");
        }
        Ok(())
    }

    fn change(&mut self, e: Entry<'_>) -> Result<String, String> {
        // Здесь проходят все постоянные изменения, кроме прямого допуска
        // через Магию. Даже отклонённый send может включить временный мут.
        self.snapshots.clear();
        let me = e.actor;
        if me != 0 && !self.users.contains_key(&me) {
            return Err(DENIED.into());
        }
        match (e.op, e.args) {
            ("magic_set", [server, channel]) => return self.set_magic(&e, id(server)?, channel),
            ("magic_admit", [server, channel]) => {
                return self.admit_magic(&e, id(server)?, id(channel)?);
            }
            ("beta_start", [token, _] | [token, _, _]) if me == 0 && self.beta.is_some() => {
                if let Some(&profile) = self.profiles.get(*token)
                    && let Some(code) = e.args.get(2)
                    && self.users[&profile].name == e.args[1].trim()
                    && let Some(first) = self
                        .servers
                        .iter()
                        .find(|s| s.members.contains_key(&profile))
                    && first
                        .invites
                        .get(&code.trim().to_ascii_lowercase())
                        .is_some_and(|invite| {
                            invite.valid_at(e.time) && invite.claimed == Some(profile)
                        })
                {
                    return Ok("{}".into());
                }
                if !valid_key(token, 64) || self.profiles.contains_key(*token) {
                    return Err("Профиль уже существует".into());
                }
                let beta = self.beta.as_ref().ok_or(DENIED)?;
                let reserve =
                    *token != beta.owner_key && !self.profiles.contains_key(&beta.owner_key);
                if self.users.len() >= BETA_PROFILES - usize::from(reserve) {
                    return Err("Достигнут общий лимит профилей".into());
                }
                let nick = name(e.args[1], 32)?;
                let id = self.users.len() as u64 + FIRST_USER;
                let invited = e
                    .args
                    .get(2)
                    .map(|code| self.invitation(code, e.time, id))
                    .transpose()?;
                // Один подтверждённый факт регистрации включает вступление в сервер.
                // Восстановление сверяет приглашение на момент этой записи.
                if self.users.is_empty() && *token != beta.owner_key {
                    self.journal.append(&Entry {
                        op: "beta_first",
                        args: &[&beta.owner_key, token, nick],
                        ..e
                    })?;
                } else {
                    self.journal.append(&e)?;
                }
                self.profiles.insert((*token).into(), id);
                self.users.insert(
                    id,
                    User {
                        name: nick.to_owned(),
                        avatar: None,
                        bio: String::new(),
                        banner: Banner::default(),
                        status: "online",
                        needs_name: false,
                        seen: None,
                    },
                );
                if let Some(index) = invited {
                    let server = &mut self.servers[index];
                    let role = server.join_role(id);
                    server.members.insert(id, role);
                    server.claim(e.args[2], id, e.time);
                }
            }
            ("register", [token]) | ("start", [token, _]) if me == 0 && self.beta.is_none() => {
                if !valid_key(token, 64) || self.profiles.contains_key(*token) {
                    return Err("Профиль уже существует".into());
                }
                let legacy = e.op == "register";
                if legacy
                    && !self.profiles.is_empty()
                    && self.servers.first().is_none_or(|s| s.id != 1)
                {
                    return Err(INVALID.into());
                }
                let name = if legacy {
                    if self.profiles.is_empty() {
                        "Макс".into()
                    } else {
                        format!("Гость {}", self.profiles.len() + 1)
                    }
                } else {
                    name(e.args[1], 32)?.to_owned()
                };
                self.journal.append(&e)?;
                let id = self.users.len() as u64 + FIRST_USER;
                if legacy {
                    if self.profiles.is_empty() {
                        self.servers.push(Server::legacy(id));
                    } else {
                        self.servers[0].members.insert(id, Role::Member);
                    }
                }
                self.profiles.insert((*token).into(), id);
                self.users.insert(
                    id,
                    User {
                        name,
                        avatar: None,
                        bio: String::new(),
                        banner: Banner::default(),
                        status: "online",
                        needs_name: legacy,
                        seen: None,
                    },
                );
            }
            ("profile_save", [bio, banner]) => self.save_profile(&e, bio, banner)?,
            ("server_banner", [server, banner]) => self.save_banner(&e, id(server)?, banner)?,
            ("user_avatar", [value]) => {
                let user = self.users.get_mut(&me).ok_or(DENIED)?;
                if !value.is_empty() && (value.len() > PROFILE_AVATAR || !valid_avatar(value)) {
                    return Err("Некорректное изображение профиля".into());
                }
                if user.avatar.as_deref().unwrap_or_default() != *value {
                    self.journal.append(&e)?;
                    user.avatar = (!value.is_empty()).then(|| (*value).to_owned());
                }
            }
            ("rename", [value]) => {
                let name = name(value, 32)?;
                let user = self.users.get_mut(&me).ok_or(DENIED)?;
                // Первое подтверждение старого автоимени сохраняем даже без смены ника.
                if user.name == name && !user.needs_name {
                    return Ok("{}".into());
                }
                self.journal.append(&e)?;
                user.name = name.into();
                user.needs_name = false;
            }
            ("create_server", [value] | [value, _]) if me != 0 => {
                if self.beta.is_some() && e.args.len() != 1 {
                    return Err(INVALID.into());
                }
                self.creation_quota(me)?;
                let name = name(value, 48)?;
                let legacy_invite = e
                    .args
                    .get(1)
                    .map(|code| {
                        new_invite(&self.issued, code).map(|key| (key, code.to_ascii_lowercase()))
                    })
                    .transpose()?;
                self.journal.append(&e)?;
                let id = self.servers.last().map_or(2, |s| s.id + 1);
                let mut server = Server::new(
                    id,
                    name,
                    me,
                    vec![
                        Channel::new(self.next_channel, "общий", false, false),
                        Channel::new(self.next_channel + 1, "Лобби", true, false),
                    ],
                );
                self.next_channel += 2;
                if let Some((key, code)) = legacy_invite {
                    self.issued.insert(key);
                    server.invites.insert(code, Invite::default());
                }
                self.servers.push(server);
                return Ok(response(id));
            }
            ("invite" | "invite_once", [server, code] | [server, code, _])
            | ("revoke", [server, code]) => {
                let server_id = id(server)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server_id && s.has(me, P::Invite))
                    .ok_or(DENIED)?;
                let code = code.to_ascii_lowercase();
                if e.op != "revoke" {
                    let expires = invite_expiry(e.time, e.args.get(2).copied())?;
                    let key = new_invite(&self.issued, &code)?;
                    if server.active_invites(e.time).count() >= MAX_INVITES {
                        return Err("На сервере уже 10 действующих приглашений".into());
                    }
                    self.journal.append(&e)?;
                    server.invites.retain(|_, invite| invite.valid_at(e.time));
                    self.issued.insert(key);
                    server.invites.insert(
                        code,
                        Invite {
                            expires,
                            once: e.op == "invite_once",
                            claimed: None,
                        },
                    );
                } else {
                    if !server.invites.contains_key(&code) {
                        return Err(BAD_INVITE.into());
                    }
                    self.journal.append(&e)?;
                    server.invites.remove(&code);
                }
            }
            ("avatar", [server, value]) => {
                let server_id = id(server)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server_id && s.has(me, P::Avatar))
                    .ok_or(DENIED)?;
                if !value.is_empty() && !valid_avatar(value) {
                    return Err("Некорректное изображение сервера".into());
                }
                if server.avatar.as_deref().unwrap_or_default() == *value {
                    return Ok("{}".into());
                }
                self.journal.append(&e)?;
                server.avatar = (!value.is_empty()).then(|| (*value).to_owned());
            }
            ("join_server", [code]) if me != 0 => {
                let index = self.invitation(code, e.time, me)?;
                let server = &mut self.servers[index];
                if !server.members.contains_key(&me) {
                    self.journal.append(&e)?;
                    let role = server.join_role(me);
                    server.members.insert(me, role);
                    server.claim(code, me, e.time);
                }
                return Ok(response(server.id));
            }
            ("leave", [server, successor]) => {
                let server_id = id(server)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server_id)
                    .ok_or(DENIED)?;
                let role = *server.members.get(&me).ok_or(DENIED)?;
                let new_owner = if role == Role::Owner && server.members.len() > 1 {
                    let target = id(successor).map_err(|_| "Выберите нового владельца")?;
                    if target == me || !server.members.contains_key(&target) {
                        return Err("Выберите другого участника".into());
                    }
                    self.journal.append(&e)?;
                    server.members.insert(target, Role::Owner);
                    server.mutes.remove(&target);
                    Some(target)
                } else {
                    if !successor.is_empty() {
                        return Err(INVALID.into());
                    }
                    self.journal.append(&e)?;
                    if role == Role::Owner {
                        server.archived_for = Some(me);
                    }
                    None
                };
                if role == Role::Owner {
                    server.invites.clear();
                }
                if new_owner.is_some() || server.archived_for.is_some() {
                    server.magic = None;
                }
                server.depart(me);
                self.check_voice(me);
                if let Some(target) = new_owner {
                    self.check_voice(target);
                }
            }
            ("restore", [server]) => {
                let server_id = id(server)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server_id && s.archived_for == Some(me))
                    .ok_or(DENIED)?;
                self.journal.append(&e)?;
                server.members.insert(me, Role::Owner);
                server.archived_for = None;
                return Ok(response(server_id));
            }
            ("section_save" | "section_delete", _) => return self.section_change(e),
            ("channel_save" | "channel_delete", _) => return self.channel_change(e),
            ("create_channel", [server, kind, value, private]) => {
                let server = id(server)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server && s.has(me, P::Channels))
                    .ok_or(DENIED)?;
                if self.beta.is_some() && server.channels.len() >= BETA_CHANNELS {
                    return Err("На сервере уже 24 канала".into());
                }
                let name = name(value, 48)?;
                let voice = match *kind {
                    "voice" => true,
                    "text" => false,
                    _ => return Err(INVALID.into()),
                };
                let private = match *private {
                    "1" => true,
                    "0" => false,
                    _ => return Err(INVALID.into()),
                };
                if private && !server.has(me, P::Private) {
                    return Err(DENIED.into());
                }
                if server
                    .channels
                    .iter()
                    .any(|c| c.voice == voice && c.name.to_lowercase() == name.to_lowercase())
                {
                    return Err("Такой канал уже существует".into());
                }
                self.journal.append(&e)?;
                let id = self.next_channel;
                self.next_channel += 1;
                server.channels.push(Channel::new(id, name, voice, private));
                return Ok(response(id));
            }
            ("slow_mode", [channel, seconds]) => self.set_slow(&e, id(channel)?, seconds)?,
            ("send", [channel, text]) => {
                return self.send(&e, id(channel)?, text, Some(Instant::now()));
            }
            ("react", [channel, message, value]) => {
                let (i, j) = self.allowed(me, id(channel)?, ChannelAccess::WriteText)?;
                self.servers[i].check_text_mute(me)?;
                let emoji = EMOJI.into_iter().find(|e| e == value).ok_or(INVALID)?;
                let message = id(message)?;
                let m = self.servers[i].channels[j]
                    .messages
                    .iter_mut()
                    .find(|m| m.id == message)
                    .ok_or("Сообщение уже недоступно")?;
                self.journal.append(&e)?;
                let voters = m.reactions.entry(emoji).or_default();
                if !voters.insert(me) {
                    voters.remove(&me);
                    if voters.is_empty() {
                        m.reactions.remove(emoji);
                    }
                }
            }
            ("role_color", [server, role, color]) => {
                let server = id(server)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server && s.admin(me))
                    .ok_or(DENIED)?;
                let updated = server.roles.colored(role, color)?;
                if updated != server.roles {
                    self.journal.append(&e)?;
                    server.roles = updated;
                }
            }
            ("role_save", [server, role, title, permissions]) => {
                let server = id(server)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server && s.owned_by(me))
                    .ok_or(DENIED)?;
                let (updated, role) = server.roles.edited(role, name(title, 32)?, permissions)?;
                if updated != server.roles {
                    self.journal.append(&e)?;
                    server.roles = updated;
                    let affected = server
                        .members
                        .iter()
                        .filter_map(|(&user, &r)| (role == r).then_some(user))
                        .collect::<Vec<_>>();
                    for user in affected {
                        self.check_voice(user);
                    }
                }
                return Ok(format!(r#"{{"id":"{}"}}"#, role.id()));
            }
            ("role_delete" | "role_restore", [server, role]) => {
                let server = id(server)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server && s.owned_by(me))
                    .ok_or(DENIED)?;
                if e.op == "role_restore" {
                    // Возвращаем только определение, без назначений и списков каналов.
                    let (updated, role) = server.roles.restored(role)?;
                    self.journal.append(&e)?;
                    server.roles = updated;
                    return Ok(format!(r#"{{"id":"{}"}}"#, role.id()));
                }
                let role = server
                    .roles
                    .parse(role)
                    .filter(|&r| server.roles.can_delete(Role::Owner, r))
                    .ok_or("Нельзя удалить эту роль")?;
                self.journal.append(&e)?;
                server.roles.remove(role);
                if role == Role::Member {
                    server.magic = None;
                } else if role == Role::Guest {
                    server.left_unassigned.append(&mut server.left_guests);
                }
                for c in &mut server.channels {
                    c.rules.remove(role);
                }
                for (&user, r) in &mut server.members {
                    if *r == role {
                        *r = Role::Unassigned;
                        if self
                            .voice
                            .active(user)
                            .is_some_and(|id| server.channels.iter().any(|c| c.id == id))
                        {
                            self.voice.leave(user);
                        }
                    }
                }
            }
            ("role", [server, target, role]) => {
                let server = id(server)?;
                let target = id(target)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server)
                    .ok_or(DENIED)?;
                let actor = server.role(me).ok_or(DENIED)?;
                let member = server.members.get_mut(&target).ok_or(DENIED)?;
                if !server.roles.can_assign(actor, *member) {
                    return Err(DENIED.into());
                }
                let role = server.roles.parse(role).ok_or(INVALID)?;
                if !server.roles.can_assign(actor, role) {
                    return Err(DENIED.into());
                }
                if *member != role {
                    self.journal.append(&e)?;
                    *member = role;
                    self.check_voice(target);
                }
            }
            ("kick", [server, target]) => {
                let server = id(server)?;
                let target = id(target)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server && s.can_act(me, target, P::Kick))
                    .ok_or(DENIED)?;
                self.journal.append(&e)?;
                server.depart(target);
                self.magic.excluded.insert((server.id, target));
                self.check_voice(target);
            }
            ("mute", [server, target, kind, value]) => {
                let server = id(server)?;
                let target = id(target)?;
                let server = self
                    .servers
                    .iter_mut()
                    .find(|s| s.id == server && s.can_act(me, target, P::Mute))
                    .ok_or(DENIED)?;
                let mut mutes = server.muted(target);
                let current = match *kind {
                    "voice" => &mut mutes.voice,
                    "text" => &mut mutes.text,
                    _ => return Err(INVALID.into()),
                };
                let muted = match *value {
                    "1" => true,
                    "0" => false,
                    _ => return Err(INVALID.into()),
                };
                if *current != muted {
                    *current = muted;
                    self.journal.append(&e)?;
                    if mutes == Mutes::default() {
                        server.mutes.remove(&target);
                    } else {
                        server.mutes.insert(target, mutes);
                    }
                    self.check_voice(target);
                }
            }
            _ => return Err(INVALID.into()),
        }
        Ok("{}".into())
    }

    // 128 КиБ покрывают голос, 76 КиБ — первые 64 профиля без аватаров и архив.
    // Для остальных учитываем имя, описание, значок и поля JSON без аватара.
    // В строке mc1 нет экранирования. Из 320 байт на поля и 4 реакции
    // две кавычки уже учтены в text_json.
    fn beta_history(&self, me: u64) -> SnapshotBudget {
        let mut budget = BETA_STATE_BYTES - 204 * 1024;
        let mut members = BTreeSet::new();
        let mut channels = Vec::new();
        let mut avatars = Vec::new();
        for server in &self.servers {
            if server.role(me).is_none() {
                continue;
            }
            let metadata = 640
                + server.roles.json_budget()
                + server.members.len() * 160
                + server.channel_budget()
                + server.invites.len().min(MAX_INVITES) * 96;
            budget = budget.saturating_sub(metadata);
            if let Some(avatar) = &server.avatar {
                avatars.push((server.id, avatar.len()));
            }
            members.extend(server.members.keys().copied());
            for c in &server.channels {
                if server.can_view(me, c) && !c.messages.is_empty() {
                    channels.push((c, 0usize));
                }
            }
        }
        members.insert(me);
        budget = budget.saturating_sub(members.len().saturating_sub(64) * 1024);
        // Сначала учитываем обязательные метаданные всех серверов, включая
        // списки доступа. Картинки пропускаем, если они вытеснят историю.
        let mut server_avatars = BTreeSet::new();
        for (id, len) in avatars {
            if budget >= 200 * 1024 + len {
                budget -= len;
                server_avatars.insert(id);
            }
        }
        // Свой аватар отдаём первым. В предельном состоянии оставляем место для сообщений.
        let mut portraits = BTreeSet::new();
        for id in std::iter::once(me).chain(members.iter().copied().filter(|&id| id != me)) {
            if let Some(avatar) = &self.users[&id].avatar
                && budget >= 128 * 1024 + avatar.len()
            {
                budget -= avatar.len();
                portraits.insert(id);
            }
        }
        channels.sort_unstable_by_key(|(c, _)| std::cmp::Reverse(c.messages.back().unwrap().id));
        // По одному сообщению на канал за проход, всегда начиная с самого свежего.
        // Пропускать можно только старую часть истории, без дыр в середине.
        for depth in 0..HISTORY {
            let mut progress = false;
            for (c, kept) in &mut channels {
                if *kept != depth || c.messages.len() <= depth {
                    continue;
                }
                let next = &c.messages[c.messages.len() - depth - 1];
                let former = if members.contains(&next.author) {
                    0
                } else {
                    160
                };
                if let Some(left) = budget.checked_sub(next.text_json.len() + 318 + former) {
                    members.insert(next.author);
                    budget = left;
                    *kept += 1;
                    progress = true;
                }
            }
            if !progress {
                break;
            }
        }
        let history = channels
            .into_iter()
            .map(|(c, kept)| (c.id, c.messages.len() - kept))
            .collect();
        SnapshotBudget {
            skip: history,
            portraits,
            server_avatars,
        }
    }

    fn snapshot(&self, me: u64, now: u64) -> snapshots::Snapshot {
        let history = self.beta.as_ref().map(|_| self.beta_history(me));
        let mut expires = u64::MAX;
        let mut known = BTreeSet::from([me]);
        let mut shared = BTreeSet::from([me]);
        let mut visible = Vec::new();
        let mut servers = String::new();
        let mut archived = Vec::new();
        for s in &self.servers {
            if s.archived_for == Some(me) {
                archived.push(format!(r#"{{"id":{},"name":{}}}"#, s.id, quote(&s.name)));
            }
            let Some(role) = s.role(me) else {
                continue;
            };
            let invites = if s.roles.allows(role, P::Invite) {
                s.active_invites(now)
                    .map(|(code, invite)| {
                        if invite.expires != 0 {
                            expires = expires.min(invite.expires);
                        }
                        let once = if invite.once { r#","once":true"# } else { "" };
                        format!(
                            r#"{{"code":{},"expires":{}{once}}}"#,
                            quote(code),
                            invite.expires
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(",")
            } else {
                String::new()
            };
            let avatar = s
                .avatar
                .as_deref()
                .filter(|_| {
                    history
                        .as_ref()
                        .is_none_or(|h| h.server_avatars.contains(&s.id))
                })
                .map(quote)
                .unwrap_or_else(|| "null".into());
            let members = s
                .members
                .iter()
                .map(|(&id, &member)| {
                    shared.insert(id);
                    known.insert(id);
                    let muted = s.muted(id);
                    // До 0.9 клиент знает только прежние ID ролей.
                    let (key,base) = if member==Role::Unassigned { (Role::Guest, r#","unassigned":true"#) } else {(member,"")};
                    format!(r#"{{"id":{id},"role":"{}"{base},"voiceMuted":{},"textMuted":{},"canKick":{},"canMute":{},"canAssign":{}}}"#,
                        key.id(), muted.voice, muted.text, s.can_act(me,id,P::Kick), s.can_act(me,id,P::Mute), s.roles.can_assign(role,member))
                })
                .collect::<Vec<_>>()
                .join(",");
            if !servers.is_empty() {
                servers.push(',');
            }
            write!(
                servers,
                r#"{{"id":{},"name":{},"avatar":{avatar},"banner":{},"invites":[{invites}],"roles":[{}],"baseRole":{},"members":[{members}],"sections":[{}],"magic":{},"channels":["#,
                s.id,
                quote(&s.name),
                s.banner.version(),
                s.roles.json(role),
                s.roles.base_json(role),
                s.section_json(me),
                s.magic.map_or_else(||"null".to_owned(),|id|id.to_string())
            )
            .unwrap();
            for (index, c) in s.channels.iter().filter(|c| s.can_view(me, c)).enumerate() {
                if index != 0 {
                    servers.push(',');
                }
                if c.voice {
                    visible.push(c.id);
                }
                let skip = history
                    .as_ref()
                    .and_then(|h| h.skip.get(&c.id))
                    .copied()
                    .unwrap_or(0);
                known.extend(c.messages.iter().skip(skip).map(|m| m.author));
                if c.write_json(&mut servers, s, me, skip) {
                    // Секундные счётчики нельзя отдавать из кэша.
                    expires = 0;
                }
            }
            servers.push_str("]}");
        }
        let mut statuses = Vec::with_capacity(shared.len());
        let users = known
            .into_iter()
            .map(|id| {
                let user = &self.users[&id];
                // История сохраняет ID автора, но не открывает его текущий профиль.
                let visible = shared.contains(&id);
                let name = if visible {
                    user.name.as_str()
                } else {
                    "Бывший участник"
                };
                let avatar = user
                    .avatar
                    .as_deref()
                    .filter(|_| {
                        visible && history.as_ref().is_none_or(|h| h.portraits.contains(&id))
                    })
                    .map(quote)
                    .unwrap_or_else(|| "null".into());
                let status = if visible {
                    let status = user.current_status();
                    statuses.push((id, status));
                    status
                } else {
                    "offline"
                };
                let online = status != "offline";
                let bio=if visible {user.bio.as_str()} else {""};
                let banner=if visible {user.banner.version()} else {"null".into()};
                let badge = if visible && FIRST_THOUSAND.contains(&id) {
                    r#","pioneer":true"#
                } else {
                    ""
                };
                format!(
                    r#"{{"id":{id},"name":{},"online":{online},"avatar":{avatar},"status":"{status}","bio":{},"banner":{banner}{badge}}}"#,
                    quote(name), quote(bio)
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        snapshots::Snapshot {
            users,
            servers,
            archived: archived.join(","),
            visible,
            statuses,
            roles: self.servers.iter().map(|s| s.role(me)).collect(),
            created: now,
            expires,
        }
    }

    fn state(&mut self, me: u64, session: Option<u64>, now: u64) -> String {
        let transient = self.refresh_snapshot(me, now);
        let snapshot = transient.as_ref().unwrap_or_else(|| &self.snapshots[&me]);
        let snapshots::Snapshot {
            users,
            servers,
            archived,
            visible,
            ..
        } = snapshot;
        // Чтение сигналов и продление сессии обязательны и при попадании в кэш.
        let voice = self.voice.state(me, visible, session);
        let matches = self.magic_requests(me, session);
        let needs_name = if self.users[&me].needs_name {
            r#","needsName":true"#
        } else {
            ""
        };
        let create = if self.beta.is_some() {
            format!(r#","canCreateServer":{}"#, self.creation_quota(me).is_ok())
        } else {
            String::new()
        };
        let mut state =
            String::with_capacity(users.len() + servers.len() + archived.len() + voice.len() + 160);
        write!(
            state,
            r#"{{"me":{me}{needs_name}{create}{matches},"users":[{users}],"servers":[{servers}],"archived":[{archived}],"voice":{voice}}}"#
        )
        .unwrap();
        state
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    pub(super) const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    pub(super) const CODE: &str = "1234567890abcdef1234567890abcdef";
    pub(super) const FRAME: &str = "mc1.0123456789abcdef.0123456789abcdef012345+/_=-";

    pub(super) const C: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

    fn profiles() -> Engine {
        let mut engine = Engine::empty();
        engine.execute(A, "start", &["Лина"]).unwrap();
        engine.execute(B, "start", &["Тим"]).unwrap();
        engine
    }

    pub(super) fn setup() -> Engine {
        let mut e = profiles();
        e.execute(A, "create_server", &["Команда"]).unwrap();
        e.execute(A, "invite", &["2", CODE]).unwrap();
        e.execute(B, "join_server", &[CODE]).unwrap();
        e
    }

    #[test]
    fn one_time_registration_is_atomic_and_retries_only_for_the_same_member() {
        let path = temp_journal("once");
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            e.execute(A, "start", &["Лина"]).unwrap();
            e.execute(A, "create_server", &["Команда"]).unwrap();
            e.execute(A, "invite_once", &["2", CODE]).unwrap();
            assert!(
                e.execute(A, "state", &[])
                    .unwrap()
                    .contains(r#""once":true"#)
            );
            assert!(e.execute(B, "start", &[" ", CODE]).is_err());
            let remaining = e.journal.remaining.replace(1);
            assert_eq!(
                e.execute(B, "start", &["Тим", CODE]).unwrap_err(),
                BETA_FULL
            );
            e.journal.remaining = remaining;
            e.execute(B, "start", &["Тим", &CODE.to_ascii_uppercase()])
                .unwrap();
            assert!(!e.execute(A, "state", &[]).unwrap().contains(CODE));
            assert!(e.execute(C, "start", &["Ася", CODE]).is_err());
            assert!(!e.profiles.contains_key(C));
        }
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            let remaining = e.journal.remaining;
            assert!(
                e.execute(B, "start", &["Тим", CODE])
                    .unwrap()
                    .contains("Команда")
            );
            assert!(e.execute(B, "start", &["Другой ник", CODE]).is_err());
            assert_eq!(e.execute(B, "join_server", &[CODE]).unwrap(), response(2));
            assert_eq!(e.journal.remaining, remaining);
            assert!(e.execute(C, "start", &["Ася", CODE]).is_err());
            assert!(e.execute(A, "invite", &["2", CODE]).is_err());
            e.execute(B, "leave", &["2", ""]).unwrap();
            assert!(e.execute(B, "join_server", &[CODE]).is_err());
            assert!(e.execute(B, "start", &["Тим", CODE]).is_err());
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn one_time_join_replays_and_shares_the_active_code_limit() {
        let path = temp_journal("join-once");
        {
            let mut e = Engine::open(&path).unwrap();
            for token in [A, B, C] {
                e.execute(token, "start", &["Тест"]).unwrap();
            }
            e.execute(A, "create_server", &["Команда"]).unwrap();
            e.execute(A, "invite_once", &["2", CODE]).unwrap();
            for n in 1..MAX_INVITES {
                e.execute(A, "invite", &["2", &format!("{n:032x}")])
                    .unwrap();
            }
            let extra = "f".repeat(32);
            assert!(e.execute(A, "invite_once", &["2", &extra]).is_err());
            e.execute(B, "join_server", &[CODE]).unwrap();
            assert!(e.execute(B, "invite_once", &["2", &extra]).is_err());
            e.execute(A, "invite_once", &["2", &extra]).unwrap();
            assert!(e.execute(C, "join_server", &[CODE]).is_err());
            e.execute(A, "revoke", &["2", &extra]).unwrap();
            assert!(e.execute(C, "join_server", &[&extra]).is_err());
        }
        {
            let mut e = Engine::open(&path).unwrap();
            assert!(e.execute(C, "join_server", &[CODE]).is_err());
            assert_eq!(e.execute(B, "join_server", &[CODE]).unwrap(), response(2));
            let state = e.execute(A, "state", &[]).unwrap();
            assert!(!state.contains(CODE) && !state.contains(r#""once":true"#));
            assert_eq!(state.matches(r#""expires":"#).count(), MAX_INVITES - 1);
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn beta_start_and_join_are_a_single_durable_operation() {
        let path = temp_journal("beta");
        assert!(Engine::open_beta(&path, "bad").is_err());
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            assert_eq!(e.execute(A, "state", &[]).unwrap(), r#"{"me":null}"#);
            assert_eq!(e.execute(B, "state", &[]).unwrap(), r#"{"me":null}"#);
            assert!(e.execute(B, "start", &["Тим", CODE]).is_err());
            assert!(e.execute(B, "beta_start", &[B, "Тим"]).is_err());
            assert!(e.users.is_empty());
            let owner = e.execute(A, "start", &["Лина"]).unwrap();
            assert!(owner.contains(r#""canCreateServer":true"#));
            e.execute(A, "create_server", &["Закрытый"]).unwrap();
            e.execute(A, "create_server", &["Друзья"]).unwrap();
            e.execute(A, "invite", &["3", CODE]).unwrap();
            assert!(e.execute(B, "start", &[" ", CODE]).is_err());
            let prior = e.journal.remaining.replace(1);
            assert_eq!(
                e.execute(B, "start", &["Тим", CODE]).unwrap_err(),
                BETA_FULL
            );
            assert!(!e.profiles.contains_key(B) && e.servers[1].members.len() == 1);
            e.journal.remaining = prior;
            let member = e.execute(B, "start", &["Тим", CODE]).unwrap();
            assert!(member.contains(r#""canCreateServer":true"#));
            assert!(member.contains("Друзья") && !member.contains("Закрытый"));
            assert!(!member.contains(CODE) && !member.contains(A) && !member.contains(B));
            assert!(e.servers[1].members[&8] == Role::Member);
            assert!(e.execute(B, "start", &["Замена", CODE]).is_err());
            e.execute(B, "create_server", &["Личный"]).unwrap();
            assert!(!e.execute(A, "state", &[]).unwrap().contains("Личный"));
            assert!(e.execute(B, "avatar", &["3", ""]).is_err());
            assert!(e.execute(B, "role", &["3", "8", "admin"]).is_err());
            e.execute(A, "revoke", &["3", CODE]).unwrap();
            assert!(e.execute(C, "start", &["Анна", CODE]).is_err());
        }
        let log = std::fs::read_to_string(&path).unwrap();
        assert_eq!(log.matches(A).count(), 1);
        assert_eq!(log.matches(B).count(), 1);
        assert!(!log.contains(C) && !log.contains("join_server"));
        assert!(Engine::open(&path).is_err());
        assert!(
            matches!(Engine::open_beta(&path,C), Err(e) if e.kind()==io::ErrorKind::PermissionDenied)
        );
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            assert_eq!(e.journal.remaining, Some(BETA_BYTES - log.len() as u64));
            assert!(e.execute(B, "state", &[]).unwrap().contains("Друзья"));
            e.execute(B, "send", &["10", FRAME]).unwrap();
            assert!(e.execute(C, "start", &["Анна", CODE]).is_err());
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn first_signup_does_not_grant_installation_ownership_and_quota_follows_creator() {
        let path = temp_journal("first-signup");
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            #[cfg(windows)]
            {
                assert!(e.needs_signup_slot(B));
                assert!(!e.needs_signup_slot(A));
            }
            assert!(e.execute(B, "start", &[" "]).is_err());
            assert!(e.users.is_empty());
            let state = e.execute(B, "start", &["Первый"]).unwrap();
            assert!(
                state.contains(r#""servers":[]"#) && state.contains(r#""canCreateServer":true"#)
            );
            #[cfg(windows)]
            assert!(!e.needs_signup_slot(B));
            e.execute(B, "create_server", &["Сообщество"]).unwrap();
            e.execute(B, "invite", &["2", CODE, "0"]).unwrap();
            let newcomer = e.execute(C, "start", &["Второй"]).unwrap();
            assert!(!newcomer.contains("Первый") && !newcomer.contains("Сообщество"));
            assert!(e.execute(C, "send", &["8", FRAME]).is_err());
            e.execute(C, "join_server", &[CODE]).unwrap();
            e.execute(B, "leave", &["2", "8"]).unwrap();
            assert!(e.execute(B, "join_server", &[CODE]).is_err());
            e.execute(B, "create_server", &["Архив"]).unwrap();
            e.execute(B, "leave", &["3", ""]).unwrap();
            assert!(e.execute(B, "create_server", &["Третий"]).is_err());
            assert!(
                e.execute(B, "state", &[])
                    .unwrap()
                    .contains(r#""canCreateServer":false"#)
            );
            e.execute(C, "create_server", &["Для себя"]).unwrap();
            e.execute(C, "create_server", &["Ещё один"]).unwrap();
        }
        assert!(
            matches!(Engine::open_beta(&path, B), Err(err) if err.kind()==io::ErrorKind::PermissionDenied)
        );
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            assert!(e.execute(B, "create_server", &["Третий"]).is_err());
            e.execute(B, "restore", &["3"]).unwrap();
            assert_eq!(e.servers[0].created_by, 7);
            assert!(e.servers[0].owned_by(8));
            let owner = e.execute(A, "start", &["Владелец"]).unwrap();
            assert!(!owner.contains("Сообщество") && !owner.contains("Архив"));
            for name in ["Первый", "Второй", "Третий"] {
                e.execute(A, "create_server", &[name]).unwrap();
            }
            assert!(e.execute(A, "role", &["2", "8", "member"]).is_err());
        }
        assert_eq!(Engine::open_beta(&path, A).unwrap().servers.len(), 7);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn ordinary_signups_cannot_consume_the_last_owner_profile_or_first_server() {
        let mut e = Engine::empty();
        e.beta = Some(Beta {
            owner_key: A.into(),
            writes: HashMap::new(),
        });
        for n in 1..BETA_PROFILES {
            let key = format!("{n:064x}");
            if n == 1000 {
                assert!(e.execute(B, "start", &[" "]).is_err());
            }
            let state = e.execute(&key, "start", &["Друг"]).unwrap();
            assert_eq!(state.contains(r#""pioneer":true"#), n <= 1000);
            if n < BETA_SERVERS {
                e.execute(&key, "create_server", &["Сервер"]).unwrap();
            }
        }
        assert_eq!(e.servers.len(), BETA_SERVERS - 1);
        assert!(e.execute(B, "start", &["Лишний"]).is_err());
        let first = format!("{:064x}", 1);
        assert!(e.execute(&first, "create_server", &["Ещё сервер"]).is_err());
        let owner = e.execute(A, "start", &["Владелец"]).unwrap();
        assert!(!owner.contains(r#""pioneer":true"#));
        assert!(e.execute(&first, "create_server", &["Ещё сервер"]).is_err());
        e.execute(A, "create_server", &["Резерв"]).unwrap();
        assert_eq!(e.users.len(), BETA_PROFILES);
        assert_eq!(e.servers.len(), BETA_SERVERS);
        assert!(
            e.execute(A, "state", &[])
                .unwrap()
                .contains(r#""canCreateServer":false"#)
        );
    }

    #[test]
    fn invite_lifetimes_are_exact_and_permanent_links_can_be_revoked_after_replay() {
        let path = temp_journal("invite-ttl");
        let once = "f".repeat(32);
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            e.execute(A, "start", &["Лина"]).unwrap();
            e.execute(A, "create_server", &["Команда"]).unwrap();
            for bad in [
                "",
                "-1",
                "1",
                "+3600",
                "03600",
                "3600 ",
                "2592001",
                "18446744073709551615",
            ] {
                assert!(e.execute(A, "invite", &["2", CODE, bad]).is_err());
            }
            for (i, ttl) in [3600, 86400, 604800, 2592000].into_iter().enumerate() {
                let code = format!("{i:032x}");
                e.change(Entry {
                    actor: 7,
                    time: 123,
                    op: "invite",
                    args: &["2", &code, &ttl.to_string()],
                })
                .unwrap();
                assert!(e.invitation(&code, 122 + ttl, 8).is_ok());
                assert!(e.invitation(&code, 123 + ttl, 8).is_err());
            }
            e.execute(A, "invite", &["2", CODE, "0"]).unwrap();
            e.execute(A, "invite_once", &["2", &once, "0"]).unwrap();
            assert!(e.invitation(CODE, u64::MAX, 8).is_ok());
            assert_eq!(
                e.execute(A, "state", &[])
                    .unwrap()
                    .matches(r#""expires":0"#)
                    .count(),
                2
            );
            assert!(e.execute(A, "revoke", &["2", CODE, "0"]).is_err());
        }
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            e.execute(A, "revoke", &["2", CODE]).unwrap();
            assert_eq!(
                e.execute(B, "start", &["Тим", CODE]).unwrap_err(),
                BAD_INVITE
            );
            e.execute(B, "start", &["Тим", &once]).unwrap();
            assert!(e.execute(C, "start", &["Соня", &once]).is_err());
            let until = e.servers[0].invites[&once].expires;
            assert!(until > 0 && e.invitation(&once, until - 1, 8).is_ok());
            assert!(e.invitation(&once, until, 8).is_err());
            e.change(Entry {
                actor: 7,
                time: until,
                op: "invite",
                args: &["2", &"e".repeat(32)],
            })
            .unwrap();
            assert!(!e.servers[0].invites.contains_key(&once));
            assert!(e.execute(A, "invite", &["2", &once, "0"]).is_err());
        }
        let mut e = Engine::open_beta(&path, A).unwrap();
        assert!(e.execute(C, "start", &["Соня", CODE]).is_err());
        assert!(e.execute(C, "start", &["Соня", &once]).is_err());
        assert_eq!(e.servers[0].members[&8], Role::Member);
        drop(e);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn beta_rejects_local_journals_and_expired_codes() {
        let path = temp_journal("beta-local");
        Engine::open(&path)
            .unwrap()
            .execute(A, "start", &["Владелец"])
            .unwrap();
        assert!(Engine::open_beta(&path, A).is_err());
        std::fs::remove_file(path).unwrap();

        let mut e = beta();
        e.servers[0].invites.get_mut(CODE).unwrap().expires = 1;
        assert!(e.execute(B, "start", &["Тим", CODE]).is_err());
        assert_eq!(e.users.len(), 1);
        assert!(
            e.execute(A, "send", &["8", &format!("{}x", " ".repeat(8000))])
                .is_err()
        );
    }

    pub(super) fn beta() -> Engine {
        let mut e = Engine::empty();
        e.beta = Some(Beta {
            owner_key: A.into(),
            writes: HashMap::new(),
        });
        e.execute(A, "start", &["Владелец"]).unwrap();
        e.execute(A, "create_server", &["Первый"]).unwrap();
        e.execute(A, "invite", &["2", CODE]).unwrap();
        e
    }

    #[test]
    fn beta_only_accepts_bounded_ascii_frames_without_trimming() {
        let mut e = beta();
        let frame = |len: usize| format!("mc1.{}", "a".repeat(len - 4));
        for invalid in [
            "Обычный текст".to_owned(),
            "x".repeat(42),
            frame(41),
            frame(8201),
            format!(" {FRAME}"),
            format!("{FRAME}\n"),
            format!("{FRAME}:"),
            format!("{FRAME}я"),
        ] {
            assert!(e.execute(A, "send", &["8", &invalid]).is_err());
        }
        assert!(e.servers[0].channels[0].messages.is_empty());
        for valid in [frame(42), FRAME.to_owned(), frame(8200)] {
            e.execute(A, "send", &["8", &valid]).unwrap();
            assert_eq!(
                &*e.servers[0].channels[0].messages.back().unwrap().text_json,
                quote(&valid)
            );
        }
    }

    #[test]
    fn channel_json_preserves_escaping_history_and_personal_reactions() {
        let mut e = setup();
        let text = "Строка \"1\"\nПуть\\сюда\t\u{1} 👀";
        for value in ["раньше", text] {
            e.change(Entry {
                actor: 7,
                time: 123,
                op: "send",
                args: &["8", value],
            })
            .unwrap();
        }
        e.execute(B, "react", &["8", "7", "👀"]).unwrap();
        e.execute(A, "react", &["8", "7", "🔥"]).unwrap();
        for me in [7, 8] {
            let mut out = String::new();
            e.servers[0].channels[0].write_json(&mut out, &e.servers[0], me, 1);
            assert_eq!(
                out,
                format!(
                    concat!(
                        r#"{{"id":8,"name":"общий","kind":"text","private":false,"section":0,"visibleRoles":null,"useRoles":null,"canUse":true,"canManage":{},"slowMode":0,"retryAfter":0,"spamMuted":false,"messages":["#,
                        r#"{{"id":7,"author":7,"text":{},"time":123,"reactions":["#,
                        r#"{{"emoji":"🔥","count":1,"mine":{}}},{{"emoji":"👀","count":1,"mine":{}}}]}}]}}"#
                    ),
                    me == 7,
                    quote(text),
                    me == 7,
                    me == 8
                )
            );
        }
    }

    #[test]
    #[ignore = "Локальный замер сериализации state в release"]
    fn state_benchmark() {
        use std::{
            hash::{DefaultHasher, Hasher},
            hint::black_box,
        };
        for network in [false, true] {
            for rich in [false, true] {
                let mut e = if network { beta() } else { setup() };
                if network {
                    e.execute(B, "start", &["Тим", CODE]).unwrap();
                }
                e.servers[0].invites.clear();
                e.users.get_mut(&8).unwrap().seen = None;
                let send = |e: &mut Engine, op: &str, args: &[&str]| {
                    e.change(Entry {
                        actor: 7,
                        time: 1_800_000_000,
                        op,
                        args,
                    })
                    .unwrap();
                };
                if rich {
                    send(
                        &mut e,
                        "avatar",
                        &["2", &format!("/9j/{}2Q==", "/".repeat(12 * 1024 - 8))],
                    );
                    send(
                        &mut e,
                        "user_avatar",
                        &[&format!("/9j/{}2Q==", "/".repeat(4096 - 8))],
                    );
                }
                let text = if network {
                    FRAME
                } else {
                    "Привет, \"команда\"!\nКак дела?"
                }
                .repeat(if rich { 10 } else { 1 });
                for i in 0..if rich { 6 } else { 1 } {
                    if i > 0 {
                        send(
                            &mut e,
                            "create_channel",
                            &["2", "text", &format!("канал-{i}"), "0"],
                        );
                    }
                    let channel = if i == 0 { 8 } else { 9 + i }.to_string();
                    for j in 0..if rich { 80 } else { 20 } {
                        send(&mut e, "send", &[&channel, &text]);
                        if j % 5 == 0 {
                            let id = (e.next_message - 1).to_string();
                            send(&mut e, "react", &[&channel, &id, "🔥"]);
                        }
                    }
                }
                let sample = e.execute(A, "state", &[]).unwrap();
                let mut hash = DefaultHasher::new();
                hash.write(sample.as_bytes());
                let calls = if rich { 60 } else { 1000 };
                let mut times = [0; 7];
                for ns in &mut times {
                    let start = Instant::now();
                    for _ in 0..calls {
                        black_box(e.execute(A, "state", &[]).unwrap());
                    }
                    *ns = start.elapsed().as_nanos() / calls;
                }
                times.sort_unstable();
                eprintln!(
                    "beta={network} rich={rich} bytes={} hash={:x} median={} ns",
                    sample.len(),
                    hash.finish(),
                    times[3]
                );
            }
        }
    }

    #[test]
    fn beta_state_reserves_avatar_space_and_keeps_recent_messages_across_channels() {
        let mut e = beta();
        for n in 1..BETA_SERVERS {
            e.execute(A, "create_server", &[&format!("Сервер {n}")])
                .unwrap();
        }
        for server in &mut e.servers {
            server.avatar = Some(format!("/9j/{}2Q==", "a".repeat(60 * 1024 - 8)));
            let messages = &mut server.channels[0].messages;
            for label in ["old", "new"] {
                let mut text = format!("mc1.{label}.{}.", server.id);
                text.push_str(&"A".repeat(BETA_MESSAGE_BYTES - text.len()));
                messages.push_back(Message {
                    id: e.next_message,
                    author: FIRST_USER,
                    time: 1,
                    text_json: quote(&text).into_boxed_str(),
                    reactions: BTreeMap::new(),
                });
                e.next_message += 1;
            }
            for _ in 2..BETA_CHANNELS {
                server
                    .channels
                    .push(Channel::new(e.next_channel, &"🦀".repeat(48), false, false));
                e.next_channel += 1;
            }
        }
        let state = e.execute(A, "state", &[]).unwrap();
        assert!(state.len() <= BETA_STATE_BYTES);
        assert_eq!(state.matches("mc1.new.").count(), BETA_SERVERS);
        assert!(state.matches("mc1.old.").count() < BETA_SERVERS);
        assert!(e.servers.iter().all(|s| s.channels[0].messages.len() == 2));
        // Заполняем справочники по максимуму, проверяем резерв для сигналов WebRTC.
        for n in 1..BETA_MEMBERS {
            e.execute(&format!("{n:064x}"), "start", &[&"🦀".repeat(32), CODE])
                .unwrap();
        }
        for server in &mut e.servers {
            server.name = "🦀".repeat(48);
            server.invites.clear();
            for i in 0..12 {
                let title = format!("{}{:02}", "🦀".repeat(30), i);
                server.roles = server
                    .roles
                    .edited(
                        "",
                        &title,
                        "write,voice,private,channels,avatar,kick,mute,invite",
                    )
                    .unwrap()
                    .0;
            }
            for i in 0..MAX_INVITES {
                server.invites.insert(
                    format!("{i:032x}"),
                    Invite {
                        expires: u64::MAX,
                        once: true,
                        claimed: None,
                    },
                );
            }
            for n in 1..BETA_MEMBERS {
                server
                    .members
                    .insert(FIRST_USER + n as u64, Role::Custom(12));
            }
        }
        let state = e.execute(A, "state", &[]).unwrap();
        assert!(state.len() + 128 * 1024 <= BETA_STATE_BYTES);
        assert!(state.contains("mc1.new."));
        // Заполняем все списки ролей и разделы, оставляя один общий чат.
        let all = "admin,moderator,member,guest,r1,r2,r3,r4,r5,r6,r7,r8,r9,r10,r11,r12";
        let rules = format!("{all};{all}");
        for i in 0..e.servers.len() {
            let server = e.servers[i].id.to_string();
            for n in 1..=12 {
                let title = format!("{}{:02}", "🦀".repeat(46), n);
                e.change(Entry {
                    actor: 7,
                    time: 1,
                    op: "section_save",
                    args: &[&server, "", &title],
                })
                .unwrap();
            }
            for n in 1..BETA_CHANNELS {
                let channel = e.servers[i].channels[n].id.to_string();
                let title = format!("{}{:02}", "🦀".repeat(46), n);
                e.change(Entry {
                    actor: 7,
                    time: 1,
                    op: "channel_save",
                    args: &[&server, &channel, &title, "12", &rules],
                })
                .unwrap();
            }
        }
        let state = e.execute(A, "state", &[]).unwrap();
        assert!(state.len() + 128 * 1024 <= BETA_STATE_BYTES);
        assert!(state.contains("mc1.new."));
        // Разные собеседники на каждом сервере, с максимальными описаниями.
        for i in 1..BETA_SERVERS {
            e.servers[i].members.retain(|id, _| *id == FIRST_USER);
            for n in 0..BETA_MEMBERS - 1 {
                let key = format!("{:064x}", i * BETA_MEMBERS + n);
                e.execute(&key, "start", &[&"🦀".repeat(32)]).unwrap();
                let id = e.profiles[&key];
                e.users.get_mut(&id).unwrap().bio = "🦀".repeat(180);
                e.servers[i].members.insert(id, Role::Custom(12));
            }
        }
        let state = e.execute(A, "state", &[]).unwrap();
        assert!(state.len() + 128 * 1024 <= BETA_STATE_BYTES);
        assert_eq!(
            state.matches(r#""pioneer":true"#).count(),
            1 + BETA_SERVERS * (BETA_MEMBERS - 1)
        );
    }

    #[test]
    fn moderation_caps_and_failed_writes_do_not_mutate_members_or_calls() {
        let mut e = beta();
        e.execute(B, "start", &["Тим", CODE]).unwrap();
        e.execute(B, "voice_join", &["9"]).unwrap();
        for _ in 0..20 {
            e.execute(A, "mute", &["2", "8", "text", "0"]).unwrap();
        }
        assert!(
            e.execute(A, "disconnect", &["2", "8"])
                .unwrap_err()
                .contains("минуту")
        );
        assert_eq!(e.voice.active(8), Some(9));
        let path = temp_journal("full-moderation");
        e.beta.as_mut().unwrap().writes.clear();
        e.journal.file = Some(File::options().append(true).open(&path).unwrap());
        e.journal.remaining = Some(0);
        assert_eq!(e.execute(A, "kick", &["2", "8"]).unwrap_err(), BETA_FULL);
        assert_eq!(
            e.execute(A, "mute", &["2", "8", "voice", "1"]).unwrap_err(),
            BETA_FULL
        );
        assert_eq!(
            e.execute(A, "role_save", &["2", "", "Новая", "write"])
                .unwrap_err(),
            BETA_FULL
        );
        assert_eq!(e.voice.active(8), Some(9));
        assert!(e.servers[0].roles.parse("r1").is_none());
        assert_eq!(e.servers[0].members[&8], Role::Member);
        assert!(e.servers[0].mutes.is_empty());
        drop(e);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn beta_caps_mutations_and_preserves_role_and_avatar_on_rejection() {
        let mut e = beta();
        e.execute(B, "start", &["Тим", CODE]).unwrap();
        for i in 0..10 {
            let role = if i % 2 == 0 { "member" } else { "admin" };
            e.execute(A, "role", &["2", "8", role]).unwrap();
        }
        assert!(e.execute(A, "role", &["2", "8", "guest"]).is_err());
        assert!(e.servers[0].members[&8] == Role::Admin);
        for _ in 0..3 {
            e.execute(A, "avatar", &["2", ""]).unwrap();
        }
        assert!(
            e.execute(A, "avatar", &["2", "/9j/2Q=="])
                .unwrap_err()
                .contains("минуту")
        );
        assert!(e.servers[0].avatar.is_none());
        for n in 2..BETA_CHANNELS {
            e.execute(
                B,
                "create_channel",
                &["2", "text", &format!("Канал {n}"), "0"],
            )
            .unwrap();
        }
        assert!(
            e.execute(B, "create_channel", &["2", "voice", "Нет", "0"])
                .is_err()
        );
        for _ in 0..60 {
            let _ = e.execute(B, "send", &["8", FRAME]);
        }
        assert!(e.execute(B, "send", &["8", FRAME]).is_err());
        assert!(e.execute(B, "state", &[]).is_ok());
        assert!(e.execute(A, "send", &["8", FRAME]).is_ok());
    }

    #[test]
    fn pioneer_tracks_successful_profiles_across_restarts() {
        let path = temp_journal("pioneer");
        let badge = r#""pioneer":true"#;
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            assert!(e.execute(B, "start", &["Друг"]).unwrap().contains(badge));
            e.execute(B, "rename", &["Новый ник"]).unwrap();
            assert!(e.execute(B, "start", &["Другое имя"]).is_err());
        }
        let mut e = Engine::open_beta(&path, A).unwrap();
        let state = e.execute(B, "state", &[]).unwrap();
        assert!(state.contains("Новый ник") && state.contains(badge));
        drop(e);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn beta_caps_members_servers_and_profiles() {
        let mut e = beta();
        for n in 1..BETA_SERVERS {
            e.execute(A, "create_server", &[&format!("Сервер {n}")])
                .unwrap();
        }
        assert!(e.execute(A, "create_server", &["Лишний"]).is_err());
        let second = "2".repeat(32);
        let third = "3".repeat(32);
        e.execute(A, "invite", &["3", &second]).unwrap();
        e.execute(A, "invite", &["4", &third]).unwrap();
        for n in 1..BETA_PROFILES {
            let key = format!("{n:064x}");
            if let Some(code) = [CODE, &second, &third].get((n - 1) / (BETA_MEMBERS - 1)) {
                e.execute(&key, "start", &["Тим", code]).unwrap();
            } else {
                e.execute(&key, "start", &["Тим"]).unwrap();
            }
            if n == BETA_MEMBERS - 1 {
                assert!(e.execute(B, "start", &["Ася", CODE]).is_err());
                assert!(!e.profiles.contains_key(B));
            }
        }
        assert!(e.execute(C, "start", &["Ася"]).is_err());
        let last = format!("{:064x}", BETA_PROFILES - 1);
        assert!(e.execute(&last, "join_server", &[CODE]).is_err());
        assert_eq!(e.users.len(), BETA_PROFILES);
    }

    #[test]
    fn registration_requires_a_name_and_starts_without_servers() {
        let mut e = Engine::empty();
        assert_eq!(e.execute(A, "state", &[]).unwrap(), r#"{"me":null}"#);
        assert!(e.execute(A, "register", &[A]).is_err());
        assert!(e.execute(A, "create_server", &["Чат"]).is_err());
        assert!(e.execute(A, "start", &["  "]).is_err());
        assert!(e.users.is_empty());
        let state = e.execute(A, "start", &["  Лина  "]).unwrap();
        assert!(state.contains(r#""me":7"#) && state.contains(r#""servers":[]"#));
        assert!(state.contains("Лина") && !state.contains("needsName"));
        assert!(e.execute(A, "start", &["Другое имя"]).is_err());
        assert_eq!(e.users[&7].name, "Лина");
        assert!(e.execute(A, "create_server", &["Команда", CODE]).is_err());
        assert_eq!(
            e.execute(A, "create_server", &["Команда"]).unwrap(),
            response(2)
        );
        let other = e.execute(B, "start", &["Тим"]).unwrap();
        assert!(!other.contains("Лина") && !other.contains("Команда"));
    }

    #[test]
    fn membership_is_scoped_and_rejoining_cannot_reset_roles() {
        let mut e = profiles();
        e.execute(A, "create_server", &["Команда"]).unwrap();
        e.execute(A, "invite", &["2", CODE]).unwrap();
        assert!(e.execute(A, "state", &[]).unwrap().contains(CODE));
        assert!(!e.execute(B, "state", &[]).unwrap().contains("Команда"));
        assert!(e.execute(B, "join_server", &["bad"]).is_err());
        assert!(e.execute(B, "send", &["8", "чужой сервер"]).is_err());
        assert!(e.execute(B, "voice_join", &["9"]).is_err());
        assert_eq!(e.execute(B, "join_server", &[CODE]).unwrap(), response(2));
        assert!(!e.execute(B, "state", &[]).unwrap().contains(CODE));
        e.execute(B, "send", &["8", "Привет"]).unwrap();
        e.execute(A, "role", &["2", "8", "guest"]).unwrap();
        e.execute(B, "join_server", &[CODE]).unwrap();
        assert!(e.execute(B, "send", &["8", "запрещено"]).is_err());
        e.execute(B, "leave", &["2", ""]).unwrap();
        e.execute(B, "join_server", &[CODE]).unwrap();
        assert!(e.execute(B, "send", &["8", "запрещено"]).is_err());
        assert!(e.execute(B, "voice_join", &["9"]).is_err());
        assert!(e.execute(B, "state", &[]).unwrap().contains("Привет"));
        e.execute(B, "create_server", &["Свой сервер"]).unwrap();
        e.execute(B, "send", &["10", "другой сервер"]).unwrap();
    }

    #[test]
    fn custom_role_edits_apply_immediately_to_channels_and_survive_restart() {
        let path = temp_journal("custom-roles");
        {
            let mut e = Engine::open(&path).unwrap();
            e.execute(A, "start", &["Лина"]).unwrap();
            e.execute(B, "start", &["Тим"]).unwrap();
            e.execute(A, "create_server", &["Команда"]).unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(B, "join_server", &[CODE]).unwrap();
            let permissions = "channels,private,write,voice,avatar,invite";
            let create = ["2", "", "Архитектор", permissions];
            assert!(e.execute(B, "role_save", &create).is_err());
            assert!(
                e.execute(A, "role_save", &["2", "", &"я".repeat(33), ""])
                    .is_err()
            );
            assert_eq!(
                e.execute(A, "role_save", &create).unwrap(),
                r#"{"id":"r1"}"#
            );
            e.execute(A, "role", &["2", "8", "r1"]).unwrap();
            assert!(e.execute(B, "role_delete", &["2", "r1"]).is_err());
            assert!(
                e.execute(B, "role_save", &["2", "r1", "Изменена", ""])
                    .is_err()
            );
            assert!(e.execute(B, "role", &["2", "8", "admin"]).is_err());
            assert!(e.execute(B, "state", &[]).unwrap().contains(CODE));
            e.execute(B, "avatar", &["2", "/9j/2Q=="]).unwrap();
            e.execute(B, "create_channel", &["2", "text", "штаб", "1"])
                .unwrap();
            e.execute(B, "send", &["10", "тайна"]).unwrap();
            e.execute(B, "create_channel", &["2", "voice", "Совет", "1"])
                .unwrap();
            e.execute(B, "voice_join", &["11", "v2"]).unwrap();
            e.execute(
                A,
                "role_save",
                &["2", "r1", "Редактор", "channels,write,voice"],
            )
            .unwrap();
            assert_eq!(e.voice.active(8), None);
            let state = e.execute(B, "state", &[]).unwrap();
            assert!(state.contains("Редактор") && !state.contains(CODE));
            assert!(!state.contains("Совет") && !state.contains("тайна"));
            assert!(e.execute(B, "voice_join", &["11", "v2"]).is_err());
            assert!(e.execute(B, "send", &["10", "нет"]).is_err());
            assert!(e.execute(B, "avatar", &["2", ""]).is_err());
            assert!(e.execute(B, "revoke", &["2", CODE]).is_err());
            assert!(
                e.execute(B, "create_channel", &["2", "voice", "Закрытый", "1"])
                    .is_err()
            );
            e.execute(B, "create_channel", &["2", "voice", "Открытый", "0"])
                .unwrap();
            e.execute(B, "voice_join", &["12", "v2"]).unwrap();
            e.execute(A, "role_save", &["2", "r1", "Редактор", "write"])
                .unwrap();
            assert_eq!(e.voice.active(8), None);
        }
        {
            let mut e = Engine::open(&path).unwrap();
            assert_eq!(e.servers[0].members[&8], Role::Custom(1));
            assert!(e.execute(B, "voice_join", &["9", "v2"]).is_err());
            e.execute(B, "send", &["8", "открытый"]).unwrap();
            e.execute(B, "leave", &["2", ""]).unwrap();
            e.execute(A, "role_delete", &["2", "r1"]).unwrap();
            e.execute(B, "join_server", &[CODE]).unwrap();
            assert_eq!(e.servers[0].members[&8], Role::Guest);
            assert!(e.execute(A, "role", &["2", "8", "r1"]).is_err());
        }
        assert!(
            Engine::open(&path).unwrap().servers[0]
                .roles
                .parse("r1")
                .is_none()
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn admin_and_moderator_actions_follow_the_same_hierarchy_as_state() {
        let mut e = setup();
        let d = &"d".repeat(64);
        for token in [C, d] {
            e.execute(token, "start", &["Ещё участник"]).unwrap();
            e.execute(token, "join_server", &[CODE]).unwrap();
        }
        e.execute(A, "role", &["2", "8", "admin"]).unwrap();
        e.execute(A, "role", &["2", "9", "admin"]).unwrap();
        for target in ["7", "8", "9"] {
            assert!(e.execute(B, "kick", &["2", target]).is_err());
            assert!(e.execute(B, "mute", &["2", target, "voice", "1"]).is_err());
            assert!(e.execute(B, "role", &["2", target, "member"]).is_err());
        }
        assert!(e.execute(B, "role", &["2", "10", "admin"]).is_err());
        assert!(
            e.execute(B, "role_save", &["2", "", "Помощник", "kick"])
                .is_err()
        );
        e.execute(A, "role_save", &["2", "", "Помощник", "kick"])
            .unwrap();
        e.execute(A, "role", &["2", "9", "member"]).unwrap();
        e.execute(B, "role", &["2", "9", "moderator"]).unwrap();
        let state = e.execute(C, "state", &[]).unwrap();
        assert!(state.contains(r#""id":10,"role":"member","voiceMuted":false,"textMuted":false,"canKick":true,"canMute":true,"canAssign":false"#));
        assert!(!state.contains(CODE));
        assert!(e.execute(C, "role", &["2", "10", "guest"]).is_err());
        assert!(e.execute(C, "mute", &["2", "8", "text", "1"]).is_err());
        e.execute(C, "mute", &["2", "10", "text", "1"]).unwrap();
        e.execute(B, "role", &["2", "10", "r1"]).unwrap();
        assert!(e.execute(C, "kick", &["2", "10"]).is_err());
        assert!(e.execute(d, "kick", &["2", "9"]).is_err());
        e.execute(B, "role", &["2", "9", "member"]).unwrap();
        assert!(e.execute(d, "mute", &["2", "9", "text", "1"]).is_err());
        e.execute(d, "kick", &["2", "9"]).unwrap();
        assert!(!e.servers[0].members.contains_key(&9));
        e.execute(B, "kick", &["2", "10"]).unwrap();
        assert!(!e.servers[0].members.contains_key(&10));
        assert!(e.execute(B, "role_delete", &["2", "r1"]).is_err());
    }

    #[test]
    fn mutes_and_disconnect_are_scoped_to_the_server_and_owner_is_never_muted() {
        let mut e = setup();
        e.execute(B, "create_server", &["Личный"]).unwrap();
        e.execute(B, "voice_join", &["11", "v2"]).unwrap();
        assert!(e.execute(A, "disconnect", &["2", "8"]).is_err());
        e.execute(A, "mute", &["2", "8", "voice", "1"]).unwrap();
        e.execute(A, "mute", &["2", "8", "text", "1"]).unwrap();
        assert!(
            e.execute(B, "state", &[])
                .unwrap()
                .contains(r#""channel":11,"session":1,"muted":false"#)
        );
        e.execute(B, "send", &["10", "Личный чат"]).unwrap();
        assert!(e.execute(B, "voice_join", &["9"]).is_err());
        assert_eq!(e.voice.active(8), Some(11));
        let join = e.execute(B, "voice_join", &["9", "v2"]).unwrap();
        assert!(join.contains(r#""muted":true"#));
        e.execute(A, "disconnect", &["2", "8"]).unwrap();
        assert_eq!(e.voice.active(8), None);
        e.execute(B, "voice_join", &["9", "v2"]).unwrap();
        e.execute(A, "leave", &["2", "8"]).unwrap();
        assert_eq!(e.servers[0].members[&8], Role::Owner);
        assert!(e.servers[0].mutes.is_empty());
        assert!(
            e.execute(B, "state", &[])
                .unwrap()
                .contains(r#""channel":9,"session":3,"muted":false"#)
        );
        e.execute(B, "send", &["8", "Доступен"]).unwrap();
        assert!(e.execute(B, "mute", &["2", "8", "voice", "1"]).is_err());
        assert!(e.execute(A, "kick", &["2", "8"]).is_err());
    }

    #[test]
    fn beta_replays_mutes_kick_and_rejoin_without_restoring_a_live_call() {
        let path = temp_journal("beta-moderation");
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            e.execute(A, "start", &["Лина"]).unwrap();
            e.execute(A, "create_server", &["Команда"]).unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(B, "start", &["Тим", CODE]).unwrap();
            e.execute(C, "start", &["Дина", CODE]).unwrap();
            e.execute(A, "role_save", &["2", "", "Дежурный", "mute,kick"])
                .unwrap();
            e.execute(A, "role", &["2", "9", "r1"]).unwrap();
            e.execute(B, "voice_join", &["9"]).unwrap();
            e.execute(C, "mute", &["2", "8", "voice", "1"]).unwrap();
            assert_eq!(e.voice.active(8), None);
            e.execute(B, "send", &["8", FRAME]).unwrap();
            e.execute(C, "mute", &["2", "8", "text", "1"]).unwrap();
            assert!(e.execute(B, "send", &["8", FRAME]).is_err());
            assert!(e.execute(B, "react", &["8", "6", "🔥"]).is_err());
            let before = e.journal.remaining;
            e.execute(C, "mute", &["2", "8", "text", "1"]).unwrap();
            e.execute(A, "role_save", &["2", "r1", "Дежурный", "kick,mute"])
                .unwrap();
            assert_eq!(e.journal.remaining, before);
            e.execute(B, "voice_join", &["9", "v2"]).unwrap();
            e.execute(C, "kick", &["2", "8"]).unwrap();
            assert_eq!(e.voice.active(8), None);
            assert!(!e.execute(B, "state", &[]).unwrap().contains(FRAME));
            e.execute(B, "join_server", &[CODE]).unwrap();
            e.execute(B, "leave", &["2", ""]).unwrap();
            e.execute(B, "join_server", &[CODE]).unwrap();
            e.execute(B, "voice_join", &["9", "v2"]).unwrap();
        }
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            assert!(e.voice.active(8).is_none());
            assert!(
                e.execute(B, "state", &[])
                    .unwrap()
                    .contains(r#""id":8,"role":"member","voiceMuted":true,"textMuted":true"#)
            );
            assert!(e.execute(B, "send", &["8", FRAME]).is_err());
            assert!(e.execute(B, "voice_join", &["9"]).is_err());
            assert!(
                e.execute(B, "voice_join", &["9", "v2"])
                    .unwrap()
                    .contains(r#""muted":true"#)
            );
            e.execute(C, "mute", &["2", "8", "text", "0"]).unwrap();
            e.execute(B, "react", &["8", "6", "🔥"]).unwrap();
            e.execute(C, "mute", &["2", "8", "voice", "0"]).unwrap();
            assert!(
                e.execute(B, "state", &[])
                    .unwrap()
                    .contains(r#""muted":false"#)
            );
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn changing_roles_revokes_private_access_and_disconnects_voice() {
        let mut e = setup();
        e.execute(A, "create_channel", &["2", "text", "штаб", "1"])
            .unwrap();
        assert!(!e.execute(B, "state", &[]).unwrap().contains("штаб"));
        assert!(e.execute(B, "send", &["10", "скрыто"]).is_err());
        let private = ["2", "voice", "Совет", "1"];
        assert!(e.execute(B, "create_channel", &private).is_err());
        e.execute(A, "role", &["2", "8", "admin"]).unwrap();
        assert!(e.execute(B, "role", &["2", "7", "guest"]).is_err());
        assert!(e.execute(A, "role", &["2", "7", "admin"]).is_err());
        assert!(e.execute(A, "role", &["2", "8", "owner"]).is_err());
        assert!(e.execute(B, "state", &[]).unwrap().contains(CODE));
        e.execute(B, "revoke", &["2", CODE]).unwrap();
        e.execute(B, "invite", &["2", &"a".repeat(32)]).unwrap();
        e.execute(B, "avatar", &["2", "/9j/2Q=="]).unwrap();
        assert!(!e.execute(B, "state", &[]).unwrap().contains(CODE));
        e.execute(B, "send", &["10", "скрыто"]).unwrap();
        e.execute(B, "create_channel", &private).unwrap();
        e.execute(B, "voice_join", &["11"]).unwrap();
        assert_eq!(e.voice.active(8), Some(11));
        e.execute(A, "role", &["2", "8", "member"]).unwrap();
        assert_eq!(e.voice.active(8), None);
        assert!(e.execute(B, "voice_join", &["11"]).is_err());
        assert!(e.execute(B, "voice_signal", &["11", "7", "offer"]).is_err());
        let state = e.execute(B, "state", &[]).unwrap();
        assert!(!state.contains("Совет") && !state.contains("скрыто"));
        e.execute(B, "voice_join", &["9"]).unwrap();
        e.execute(A, "role", &["2", "8", "guest"]).unwrap();
        assert_eq!(e.voice.active(8), None);
        e.execute(A, "send", &["8", "сообщение"]).unwrap();
        assert!(e.execute(B, "react", &["8", "7", "🔥"]).is_err());
    }

    #[test]
    fn invitations_expire_at_event_time_and_revocation_is_final() {
        let mut e = profiles();
        e.execute(A, "create_server", &["Тест"]).unwrap();
        let code = |n| format!("{n:032x}");
        for n in 0..MAX_INVITES {
            e.change(Entry {
                actor: 7,
                time: 100,
                op: "invite",
                args: &["2", &code(n)],
            })
            .unwrap();
        }
        let extra = code(MAX_INVITES);
        assert!(
            e.change(Entry {
                actor: 7,
                time: 101,
                op: "invite",
                args: &["2", &extra]
            })
            .is_err()
        );
        e.execute(A, "revoke", &["2", &code(0)]).unwrap();
        assert!(
            e.change(Entry {
                actor: 8,
                time: 101,
                op: "join_server",
                args: &[&code(0)]
            })
            .is_err()
        );
        assert!(e.execute(A, "invite", &["2", &code(0)]).is_err());
        let expires = 100 + INVITE_TTL;
        assert!(e.state(7, None, expires - 1).contains(&code(1)));
        assert!(!e.state(7, None, expires).contains(&code(1)));
        assert!(
            e.change(Entry {
                actor: 8,
                time: expires,
                op: "join_server",
                args: &[&code(1)]
            })
            .is_err()
        );
        e.change(Entry {
            actor: 8,
            time: expires - 1,
            op: "join_server",
            args: &[&code(1)],
        })
        .unwrap();
        e.change(Entry {
            actor: 7,
            time: expires,
            op: "invite",
            args: &["2", &extra],
        })
        .unwrap();
        assert_eq!(e.servers[0].invites.len(), 1);
    }

    #[test]
    fn transfer_archive_restore_and_restricted_history() {
        let mut e = setup();
        e.execute(C, "start", &["Ася"]).unwrap();
        e.execute(C, "join_server", &[CODE]).unwrap();
        e.execute(A, "create_channel", &["2", "text", "тайны", "1"])
            .unwrap();
        e.execute(A, "role", &["2", "9", "admin"]).unwrap();
        e.execute(C, "send", &["10", "Для админов"]).unwrap();
        e.execute(C, "leave", &["2", ""]).unwrap();
        let restricted = e.execute(B, "state", &[]).unwrap();
        assert!(!restricted.contains("Ася") && !restricted.contains("Для админов"));
        assert!(!restricted.contains(r#""id":9,"name":"Бывший участник""#));
        e.execute(A, "voice_join", &["9"]).unwrap();
        e.execute(A, "send", &["8", "До встречи"]).unwrap();
        for invalid in ["", "7", "9", "99"] {
            assert!(e.execute(A, "leave", &["2", invalid]).is_err());
        }
        assert!(e.execute(B, "leave", &["2", "7"]).is_err());
        e.execute(A, "leave", &["2", "8"]).unwrap();
        assert!(e.voice.active(7).is_none());
        assert!(e.execute(A, "join_server", &[CODE]).is_err());
        assert!(e.execute(A, "send", &["8", "нет"]).is_err());
        let state = e.execute(B, "state", &[]).unwrap();
        assert!(state.contains("До встречи") && state.contains("Для админов"));
        assert!(!state.contains("Лина") && !state.contains("Ася"));
        for id in [7, 9] {
            assert!(state.contains(&format!(r#""id":{id},"name":"Бывший участник""#)));
        }
        assert!(!state.contains(CODE));
        let fresh = "1".repeat(32);
        e.execute(B, "invite", &["2", &fresh]).unwrap();
        e.execute(B, "leave", &["2", ""]).unwrap();
        let archive = e.execute(B, "state", &[]).unwrap();
        assert!(archive.contains(r#""archived":[{"id":2,"name":"Команда"}]"#));
        assert!(archive.contains(r#""servers":[]"#) && !archive.contains("До встречи"));
        assert!(!e.execute(A, "state", &[]).unwrap().contains("Команда"));
        assert!(e.execute(A, "join_server", &[&fresh]).is_err());
        assert!(e.execute(A, "restore", &["2"]).is_err());
        assert_eq!(e.execute(B, "restore", &["2"]).unwrap(), response(2));
        assert!(e.execute(B, "state", &[]).unwrap().contains("До встречи"));
        assert!(e.execute(A, "join_server", &[&fresh]).is_err());
    }

    #[test]
    fn profile_avatars_follow_the_profile_and_are_not_disclosed_after_departure() {
        let path = temp_journal("avatars");
        let jpeg = format!("/9j/{}AP/Z", "a".repeat(PROFILE_AVATAR - 8));
        {
            let mut e = Engine::open(&path).unwrap();
            e.execute(A, "start", &["Лина"]).unwrap();
            e.execute(B, "start", &["Тим"]).unwrap();
            e.execute(A, "user_avatar", &[&jpeg]).unwrap();
            assert!(!e.execute(B, "state", &[]).unwrap().contains(&jpeg));
            e.execute(A, "create_server", &["Команда"]).unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(B, "join_server", &[CODE]).unwrap();
            e.execute(A, "send", &["8", "От автора"]).unwrap();
            assert!(e.execute(B, "user_avatar", &["7", ""]).is_err());
            assert!(
                e.execute(
                    A,
                    "user_avatar",
                    &[&format!("/9j/{}2Q==", "a".repeat(PROFILE_AVATAR))]
                )
                .is_err()
            );
            assert!(e.execute(A, "user_avatar", &["/9j/AAAA"]).is_err());
        }
        {
            let mut e = Engine::open(&path).unwrap();
            assert!(e.execute(B, "state", &[]).unwrap().contains(&jpeg));
            assert!(e.servers[0].avatar.is_none());
            e.execute(A, "leave", &["2", "8"]).unwrap();
            let former = e.execute(B, "state", &[]).unwrap();
            assert!(former.contains("От автора") && !former.contains(&jpeg));
            e.execute(A, "user_avatar", &[""]).unwrap();
        }
        assert!(Engine::open(&path).unwrap().users[&7].avatar.is_none());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn attachments_recheck_membership_channel_and_role_and_do_not_enter_the_journal() {
        let path = temp_journal("file-auth");
        let dir = path.with_extension("files");
        let chunk = "AAAAAAAAAAAAAAAAAAAAAAA";
        let private = "1".repeat(32);
        let public = "2".repeat(32);
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            e.enable_files(&dir).unwrap();
            e.execute(A, "start", &["Лина"]).unwrap();
            e.execute(A, "create_server", &["Сервер"]).unwrap();
            e.execute(A, "create_channel", &["2", "text", "штаб", "1"])
                .unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(B, "start", &["Тим", CODE]).unwrap();
            let put = ["8", &public, "0", "1", chunk];
            let get = ["8", &public, "0"];
            let closed = ["10", &private, "0"];
            assert!(e.execute(C, "file_put", &put).is_err());
            assert!(
                e.execute(A, "file_put", &["9", &private, "0", "1", chunk])
                    .is_err()
            );
            assert!(
                e.execute(B, "file_put", &["10", &private, "0", "1", chunk])
                    .is_err()
            );
            e.execute(B, "file_put", &put).unwrap();
            e.execute(A, "file_put", &["10", &private, "0", "1", chunk])
                .unwrap();
            assert!(e.execute(B, "file_get", &closed).is_err());
            assert!(e.execute(A, "file_get", &["10", &public, "0"]).is_err());
            assert!(e.execute(A, "file_get", &get).unwrap().contains(chunk));
            e.execute(A, "role_save", &["2", "", "Доступ", "private,write"])
                .unwrap();
            e.execute(A, "role", &["2", "8", "r1"]).unwrap();
            assert!(e.execute(B, "file_get", &closed).is_ok());
            e.execute(A, "mute", &["2", "8", "text", "1"]).unwrap();
            assert!(e.execute(B, "file_get", &closed).is_ok());
            let upload = ["10", &"3".repeat(32), "0", "1", chunk];
            assert!(e.execute(B, "file_put", &upload).is_err());
            e.execute(A, "mute", &["2", "8", "text", "0"]).unwrap();
            e.execute(B, "file_put", &upload).unwrap();
            e.execute(A, "role_save", &["2", "r1", "Доступ", "write"])
                .unwrap();
            assert!(e.execute(B, "file_get", &closed).is_err());
            e.execute(A, "role", &["2", "8", "admin"]).unwrap();
            assert!(e.execute(B, "file_get", &closed).is_ok());
            e.execute(A, "role", &["2", "8", "guest"]).unwrap();
            assert!(e.execute(B, "file_get", &closed).is_err());
            assert!(
                e.execute(B, "file_put", &["8", &private, "0", "1", chunk])
                    .is_err()
            );
            assert!(e.execute(B, "file_get", &get).is_ok());
            assert!(!e.execute(B, "state", &[]).unwrap().contains(chunk));
            e.execute(B, "leave", &["2", ""]).unwrap();
            assert!(e.execute(B, "file_get", &get).is_err());
            e.files.as_mut().unwrap().cleanup_at(u64::MAX);
        }
        let log = std::fs::read_to_string(&path).unwrap();
        assert!(!log.contains(chunk) && !log.contains("file_") && !log.contains(&public));
        std::fs::remove_dir(dir).unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn server_avatar_requires_permission_and_a_bounded_jpeg() {
        let mut e = setup();
        for jpeg in ["/9j/2Q==", "/9j//9k=", "/9j/AP/Z"] {
            e.execute(A, "avatar", &["2", jpeg]).unwrap();
            assert!(e.execute(B, "state", &[]).unwrap().contains(jpeg));
        }
        assert!(e.execute(B, "avatar", &["2", ""]).is_err());
        let too_large = format!("/9j/{}2Q==", "A".repeat(60 * 1024));
        for invalid in [
            "abc", "/9j/!Q==", "/9j/2Q=", "/9j/2Q=A", "/9j/2R==", "/9j/AAAA", &too_large,
        ] {
            assert!(e.execute(A, "avatar", &["2", invalid]).is_err());
        }
        e.execute(A, "avatar", &["2", ""]).unwrap();
        assert!(
            e.execute(A, "state", &[])
                .unwrap()
                .contains(r#""avatar":null"#)
        );
    }

    #[test]
    fn relay_mute_removes_pending_audio_and_cannot_be_changed_by_another_channel() {
        let mut e = setup();
        e.execute(B, "create_server", &["Личный"]).unwrap();
        let key_a = format!("04{}", "aa".repeat(64));
        let key_b = format!("04{}", "bb".repeat(64));
        e.execute(A, "voice_join", &["9", "v3", &key_a]).unwrap();
        e.execute(B, "voice_join", &["9", "v3", &key_b]).unwrap();
        e.execute(A, "voice_fallback", &["9", "1", "8", "2"])
            .unwrap();
        let data = "A".repeat(40);
        let outgoing = format!("1:{data}");
        let incoming = format!("2:{data}");
        e.execute(B, "voice_media", &["9", "2", "1", &outgoing])
            .unwrap();
        e.execute(A, "mute", &["2", "8", "voice", "1"]).unwrap();
        assert_eq!(
            e.execute(A, "voice_media", &["9", "1", "1", &incoming])
                .unwrap(),
            r#"{"frames":[]}"#
        );

        // Канал 11 тоже доступен участнику, но там нет мута и нет активной сессии.
        for stale in [
            ["11", "2", "2", ""],
            ["11", "3", "2", ""],
            ["9", "1", "2", ""],
        ] {
            assert!(e.execute(B, "voice_media", &stale).is_err());
        }
        assert!(
            e.execute(A, "state", &["1"])
                .unwrap()
                .contains(r#""channel":9,"session":2,"muted":true"#)
        );
        let heard = e
            .execute(B, "voice_media", &["9", "2", "2", &outgoing])
            .unwrap();
        assert!(heard.contains(&data));
        e.execute(A, "mute", &["2", "8", "voice", "0"]).unwrap();
        assert_eq!(
            e.execute(A, "voice_media", &["9", "1", "2", ""]).unwrap(),
            r#"{"frames":[]}"#
        );
        e.execute(B, "voice_media", &["9", "2", "3", &outgoing])
            .unwrap();
        assert!(
            e.execute(A, "voice_media", &["9", "1", "3", ""])
                .unwrap()
                .contains(&data)
        );
        e.execute(A, "disconnect", &["2", "8"]).unwrap();
        assert!(e.execute(B, "voice_media", &["9", "2", "4", ""]).is_err());
        assert!(
            e.execute(A, "voice_media", &["9", "1", "4", &incoming])
                .is_err()
        );
    }

    #[test]
    fn video_relay_is_ephemeral_and_stops_with_channel_permissions() {
        let path = temp_journal("video");
        let mut e = Engine::open_beta(&path, A).unwrap();
        e.voice = Voice::default();
        e.execute(A, "start", &["Лина"]).unwrap();
        e.execute(A, "create_server", &["Команда"]).unwrap();
        e.execute(A, "invite", &["2", CODE]).unwrap();
        e.execute(B, "start", &["Тим", CODE]).unwrap();
        e.execute(A, "create_channel", &["2", "voice", "Закрытый", "1"])
            .unwrap();
        let key = format!("04{}", "ab".repeat(64));
        assert!(e.execute(B, "voice_join", &["10", "v6", &key]).is_err());
        e.execute(A, "role", &["2", "8", "admin"]).unwrap();
        let remaining = e.journal.remaining;
        for token in [A, B] {
            e.execute(token, "voice_join", &["10", "v6", &key]).unwrap();
        }
        e.execute(A, "voice_status", &["1", "on", "screen"])
            .unwrap();
        let target = format!("2:{}", "a".repeat(80));
        let data = "T".repeat(60_000);
        let send = ["10", "1", "1", &target, &data];
        assert!(e.execute(A, "voice_video", &send).is_err());
        e.execute(A, "voice_fallback", &["10", "1", "8", "2"])
            .unwrap();
        let seen = e.users[&7].seen;
        e.execute(A, "voice_video", &send).unwrap();
        assert_eq!(e.users[&7].seen, seen);
        assert!(
            e.execute(B, "voice_video", &["10", "2", "1", "", ""])
                .unwrap()
                .contains(&data)
        );
        assert!(
            e.execute(
                A,
                "voice_video",
                &["10", "1", "2", &target, &"T".repeat(60_004)]
            )
            .is_err()
        );
        assert!(e.execute(A, "voice_video", &["10", "1", "2", ""]).is_err());
        e.execute(A, "voice_video", &["10", "1", "2", &target, &data])
            .unwrap();
        assert_eq!(e.journal.remaining, remaining);
        e.execute(A, "role", &["2", "8", "member"]).unwrap();
        assert!(
            e.execute(B, "voice_video", &["10", "2", "2", "", ""])
                .is_err()
        );
        assert!(
            e.execute(A, "voice_video", &["10", "1", "3", &target, &data])
                .is_err()
        );
        drop(e);
        let log = std::fs::read_to_string(path).unwrap();
        for value in ["voice_video", key.as_str(), &target, &data] {
            assert!(!log.contains(value));
        }
    }

    #[test]
    fn relay_rechecks_private_access_and_never_enters_the_beta_journal() {
        let path = temp_journal("relay");
        let key_a = format!("04{}", "ab".repeat(64));
        let key_b = format!("04{}", "cd".repeat(64));
        let data = "D".repeat(2048);
        let packet = format!("2:{data}");
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            e.voice = Voice::default();
            e.execute(A, "start", &["Лина"]).unwrap();
            e.execute(A, "create_server", &["Команда"]).unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(B, "start", &["Тим", CODE]).unwrap();
            e.execute(A, "create_channel", &["2", "voice", "Закрытый", "1"])
                .unwrap();
            assert!(e.execute(B, "voice_join", &["10", "v3", &key_b]).is_err());
            e.execute(A, "role", &["2", "8", "admin"]).unwrap();
            let remaining = e.journal.remaining;
            e.execute(A, "voice_join", &["10", "v3", &key_a]).unwrap();
            e.execute(B, "voice_join", &["10", "v3", &key_b]).unwrap();
            let seen = e.users[&7].seen;
            e.execute(A, "voice_fallback", &["10", "1", "8", "2"])
                .unwrap();
            e.execute(A, "voice_media", &["10", "1", "1", &packet])
                .unwrap();
            assert_eq!(e.users[&7].seen, seen);
            assert!(
                e.execute(B, "voice_media", &["10", "2", "1", ""])
                    .unwrap()
                    .contains(&data)
            );
            e.execute(A, "voice_media", &["10", "1", "2", &packet])
                .unwrap();
            assert_eq!(e.journal.remaining, remaining);
            e.execute(A, "role", &["2", "8", "member"]).unwrap();
            assert!(e.execute(B, "voice_media", &["10", "2", "2", ""]).is_err());
            assert!(
                e.execute(A, "voice_media", &["10", "1", "3", &packet])
                    .is_err()
            );
            assert!(
                e.execute(A, "voice_fallback", &["10", "1", "8", "2"])
                    .is_err()
            );
            assert!(!e.execute(B, "state", &["2"]).unwrap().contains(&key_a));
        }
        let log = std::fs::read_to_string(&path).unwrap();
        assert!(!log.contains(&key_a) && !log.contains(&key_b) && !log.contains(&data));
        assert!(!log.contains("voice_media") && !log.contains("voice_fallback"));
        assert!(
            Engine::open_beta(&path, A)
                .unwrap()
                .voice
                .active(7)
                .is_none()
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn channel_access_is_rechecked_against_both_participants_current_roles() {
        let mut e = setup();
        e.execute(A, "voice_join", &["9", "v2"]).unwrap();
        e.execute(B, "voice_join", &["9", "v2"]).unwrap();
        let offer = crate::voice::test_offer(1, 2);
        // Сессия ещё есть, но у получателя уже нет права участвовать.
        e.servers[0].members.insert(8, Role::Guest);
        assert!(e.execute(A, "voice_signal", &["9", "8", &offer]).is_err());
        assert!(e.allowed(8, 8, ChannelAccess::ReadText).is_ok());
        assert!(e.allowed(8, 8, ChannelAccess::WriteText).is_err());
        assert!(e.allowed(8, 9, ChannelAccess::ReadText).is_err());
        assert!(!e.execute(B, "state", &["2"]).unwrap().contains("offer"));
        assert_eq!(e.voice.active(8), None);

        // Неизвестная роль не даёт даже доступа для чтения.
        e.servers[0].members.insert(8, Role::Custom(1));
        assert!(e.allowed(8, 8, ChannelAccess::ReadText).is_err());
        assert!(
            e.execute(B, "state", &[])
                .unwrap()
                .contains(r#""servers":[]"#)
        );
        assert!(e.execute(A, "role", &["2", "8", "member"]).is_err());
        assert!(e.execute(A, "kick", &["2", "8"]).is_err());
    }

    #[test]
    fn other_tabs_do_not_consume_signals_or_drop_the_active_session() {
        let mut e = setup();
        e.execute(A, "voice_join", &["9"]).unwrap();
        e.execute(B, "voice_join", &["9"]).unwrap();
        e.execute(
            A,
            "voice_signal",
            &["9", "8", &crate::voice::test_offer(1, 2)],
        )
        .unwrap();
        assert!(!e.execute(B, "state", &[]).unwrap().contains("offer"));
        assert!(!e.execute(B, "state", &["1"]).unwrap().contains("offer"));
        e.execute(B, "voice_leave", &["1"]).unwrap();
        assert!(e.execute(B, "state", &["2"]).unwrap().contains("offer"));
        assert!(!e.execute(B, "state", &["2"]).unwrap().contains("offer"));
        e.execute(B, "voice_leave", &["2"]).unwrap();
        assert_eq!(e.voice.active(8), None);
    }

    #[test]
    fn input_and_message_history_are_bounded() {
        let mut e = setup();
        assert!(e.execute(A, "register", &[B]).is_err());
        assert!(e.execute(A, "rename", &["  "]).is_err());
        assert!(e.execute(A, "voice_join", &["8"]).is_err());
        assert!(e.execute(A, "send", &["9", "не тот канал"]).is_err());
        assert!(e.execute(A, "send", &["8", &"ю".repeat(2001)]).is_err());
        assert!(
            e.execute(A, "create_channel", &["2", "text", "Общий", "1"])
                .is_err()
        );
        assert!(
            e.execute(A, "create_channel", &["2", "video", "Фильм", "0"])
                .is_err()
        );
        e.execute(A, "send", &["8", "Старт"]).unwrap();
        assert!(e.execute(A, "react", &["8", "6", "?"]).is_err());
        e.execute(A, "react", &["8", "6", "🔥"]).unwrap();
        assert!(
            e.execute(A, "state", &[])
                .unwrap()
                .contains(r#""count":1,"mine":true"#)
        );
        assert!(
            e.execute(B, "state", &[])
                .unwrap()
                .contains(r#""count":1,"mine":false"#)
        );
        e.execute(A, "react", &["8", "6", "🔥"]).unwrap();
        assert!(
            e.execute(A, "state", &[])
                .unwrap()
                .contains(r#""reactions":[]"#)
        );
        for i in 0..HISTORY {
            e.execute(A, "send", &["8", &i.to_string()]).unwrap();
        }
        let messages = &e.servers[0].channels[0].messages;
        assert_eq!(messages.len(), HISTORY);
        assert_eq!(&*messages[0].text_json, quote("0"));
        assert!(e.execute(A, "react", &["8", "6", "🔥"]).is_err());
    }

    pub(super) fn temp_journal(ext: &str) -> std::path::PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("engine-test-{stamp}-{}.{ext}", std::process::id()));
        File::create_new(&path).unwrap();
        path
    }

    #[test]
    fn journal_rolls_back_partial_writes_and_sync_errors_without_charging_quota() {
        let path = temp_journal("beta-write-error");
        Engine::open_beta(&path, A)
            .unwrap()
            .execute(A, "start", &["Лина"])
            .unwrap();
        let original = std::fs::read(&path).unwrap();
        for written in [3, usize::MAX] {
            let mut e = Engine::open_beta(&path, A).unwrap();
            let before = e.journal.remaining;
            let entry = Entry {
                actor: 7,
                time: 2,
                op: "rename",
                args: &["Новый ник"],
            };
            let result = e.journal.append_with(&entry, |file, record| {
                file.write_all(&record[..written.min(record.len())])?;
                Err(io::Error::other("Имитация ошибки диска"))
            });
            assert!(result.is_err() && e.journal.failed);
            assert_eq!(e.journal.remaining, before);
            assert!(e.execute(A, "rename", &["Другой ник"]).is_err());
            assert_eq!(e.users[&7].name, "Лина");
            drop(e);
            assert_eq!(std::fs::read(&path).unwrap(), original);
        }
        let mut reopened = Engine::open_beta(&path, A).unwrap();
        assert_eq!(reopened.users[&7].name, "Лина");
        reopened
            .execute(A, "rename", &["После перезапуска"])
            .unwrap();
        drop(reopened);
        assert_eq!(
            Engine::open_beta(&path, A).unwrap().users[&7].name,
            "После перезапуска"
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn new_field_limits_preserve_old_local_entries_and_reject_oversized_records() {
        let path = temp_journal("local-limits");
        let padded = format!("{}Лина", " ".repeat(512));
        let legacy = format!("0\t1\tstart\t{A}\t{padded}\n");
        std::fs::write(&path, &legacy).unwrap();
        {
            let mut e = Engine::open(&path).unwrap();
            assert_eq!(e.users[&7].name, "Лина");
            assert!(e.execute(A, "rename", &[&padded]).is_err());
            assert!(e.execute(A, "create_server", &[&padded]).is_err());
            assert!(e.execute(A, "send", &["8", &" ".repeat(9000)]).is_err());
            assert!(e.execute(A, "state", &[""; 6]).is_err());
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), legacy);
        let oversize = format!(
            "{legacy}7\t2\trename\t{}Другой\n",
            " ".repeat(MAX_RECORD as usize)
        );
        std::fs::write(&path, &oversize).unwrap();
        assert!(matches!(Engine::open(&path),Err(err) if err.kind()==io::ErrorKind::InvalidData));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), oversize);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn repeating_saved_values_does_not_consume_journal_space_or_bypass_permissions() {
        let path = temp_journal("beta-noop");
        {
            let mut e = Engine::open_beta(&path, A).unwrap();
            e.execute(A, "start", &["Лина"]).unwrap();
            e.execute(A, "create_server", &["Команда"]).unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(B, "start", &["Тим", CODE]).unwrap();
            e.execute(A, "avatar", &["2", "/9j/2Q=="]).unwrap();
            let remaining = e.journal.remaining;
            e.execute(A, "rename", &[" Лина "]).unwrap();
            e.execute(A, "avatar", &["2", "/9j/2Q=="]).unwrap();
            e.execute(A, "role", &["2", "8", "member"]).unwrap();
            assert!(e.execute(B, "avatar", &["2", "/9j/2Q=="]).is_err());
            assert!(e.execute(B, "role", &["2", "8", "member"]).is_err());
            assert_eq!(e.journal.remaining, remaining);
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn legacy_journal_discards_examples_but_preserves_real_data_and_ids() {
        let path = temp_journal("log");
        let fixture = format!(
            "0\t1\tregister\t{A}\n0\t2\tregister\t{B}\n\
             7\t3\trole\t1\t1\tmember\n8\t4\treact\t1\t3\t🔥\n\
             7\t5\tsend\t1\tНастоящее\n8\t6\treact\t1\t6\t💜\n\
             8\t7\trename\tЛев\n7\t8\tcreate_server\tКлуб\t{CODE}\n\
             8\t9\tjoin_server\t{CODE}\n7\t10\trole\t2\t8\tguest\n"
        );
        std::fs::write(&path, fixture).unwrap();
        {
            let mut e = Engine::open(&path).unwrap();
            assert_eq!(e.users.len(), 2);
            assert_eq!(e.servers[0].members.len(), 2);
            assert_eq!(e.servers[0].channels[0].messages.len(), 1);
            let one = e.execute(A, "state", &[]).unwrap();
            assert!(one.contains(r#""needsName":true"#) && one.contains(r#""expires":0"#));
            assert!(one.contains("Настоящее") && !one.contains("Mira") && !one.contains("🔥"));
            let two = e.execute(B, "state", &[]).unwrap();
            assert!(!two.contains("needsName") && two.contains("Лев"));
            assert!(two.contains(r#""emoji":"💜","count":1,"mine":true"#));
            assert!(e.execute(B, "send", &["8", "нарушение"]).is_err());
            let old_name = e.users[&7].name.clone();
            e.execute(A, "rename", &[&old_name]).unwrap();
            e.execute(A, "send", &["8", "Следующее"]).unwrap();
            assert_eq!(e.servers[1].channels[0].messages[0].id, 7);
            assert!(
                e.execute(C, "start", &["Ася"])
                    .unwrap()
                    .contains(r#""servers":[]"#)
            );
            assert!(e.execute(C, "send", &["1", "не участник"]).is_err());
            e.execute(C, "join_server", &[CODE]).unwrap();
        }
        {
            let mut e = Engine::open(&path).unwrap();
            assert!(!e.execute(A, "state", &[]).unwrap().contains("needsName"));
            let state = e.execute(C, "state", &[]).unwrap();
            assert!(state.contains("Следующее") && !state.contains("Полярис"));
            assert_eq!(e.profiles[C], 9);
        }
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn protected_journal_reopens_the_same_profile() {
        let path = temp_journal("secure");
        Engine::open(&path)
            .unwrap()
            .execute(A, "start", &["Профиль"])
            .unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("Профиль") && !raw.contains(A));
        let state = Engine::open(&path)
            .unwrap()
            .execute(A, "state", &[])
            .unwrap();
        assert!(state.contains("Профиль"));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn journal_restores_persistent_data_without_voice_or_failed_operations() {
        let path = temp_journal("log");
        let text = "один\nдва\r\n100%\t%0A";
        {
            let mut e = Engine::open(&path).unwrap();
            for token in [A, B] {
                e.execute(token, "start", &["Пользователь"]).unwrap();
            }
            e.execute(B, "rename", &["Гость №2"]).unwrap();
            e.execute(A, "create_server", &["Команда"]).unwrap();
            e.execute(A, "invite", &["2", CODE]).unwrap();
            e.execute(B, "join_server", &[CODE]).unwrap();
            e.execute(A, "create_channel", &["2", "text", "третий", "0"])
                .unwrap();
            e.execute(B, "send", &["10", text]).unwrap();
            e.execute(B, "react", &["10", "6", "👍"]).unwrap();
            e.execute(A, "role", &["2", "8", "guest"]).unwrap();
            e.execute(A, "voice_join", &["9"]).unwrap();
            assert!(e.execute(B, "send", &["10", "отказ"]).is_err());
        }
        let journal = std::fs::read_to_string(&path).unwrap();
        assert_eq!(journal.matches(B).count(), 1);
        assert!(!journal.contains("voice_join") && !journal.contains("отказ"));
        {
            let mut e = Engine::open(&path).unwrap();
            assert!(e.voice.active(7).is_none());
            assert!(e.users[&8].seen.is_none());
            let state = e.execute(B, "state", &[]).unwrap();
            assert!(!state.contains(A) && !state.contains(B));
            assert!(state.contains("Гость №2") && state.contains(&quote(text)));
            assert!(state.contains(r#""emoji":"👍","count":1,"mine":true"#));
            assert!(e.execute(B, "send", &["10", "отказ"]).is_err());
        }
        File::options()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"partial")
            .unwrap();
        assert!(matches!(Engine::open(&path), Err(e) if e.kind() == io::ErrorKind::InvalidData));
        std::fs::remove_file(path).unwrap();
    }
}
