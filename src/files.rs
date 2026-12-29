//! Канал и права проверяет Engine для каждого запроса. Здесь хранятся только
//! зашифрованные куски и служебный заголовок, без имён файлов и ключей.
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const CHUNK: usize = 32 * 1024;
const TAG: usize = 16;
const MIB: usize = 1024 * 1024;
const MAX_FILE: usize = 5 * MIB;
const MAX_FILES: usize = 1024;
const TTL: u64 = 48 * 3600;
const PARTIAL_TTL: u64 = 15 * 60;
const HEADER: usize = 72;
const MAGIC: &[u8; 8] = b"MCFILE01";
const BASE64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const DIGITS: [u8; 256] = {
    let mut table = [u8::MAX; 256];
    let mut i = 0;
    while i < BASE64.len() {
        table[BASE64[i] as usize] = i as u8;
        i += 1;
    }
    table
};
const BAD: &str = "Некорректный фрагмент вложения";
const MISSING: &str = "Вложение недоступно или срок хранения истёк";
const STORAGE: &str = "Не удалось записать вложение";
const QUOTA: &str = "Лимит временного хранилища исчерпан. Попробуйте позже";

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn number(s: &str) -> Result<usize, &'static str> {
    if s.len() > 7 || !s.bytes().all(|b| b.is_ascii_digit()) || (s.starts_with('0') && s.len() > 1)
    {
        return Err(BAD);
    }
    s.parse().map_err(|_| BAD)
}

fn decode(value: &str, expected: usize) -> Result<Vec<u8>, &'static str> {
    if value.len() != (8 * expected).div_ceil(6) {
        return Err(BAD);
    }
    let mut bytes = vec![0; expected];
    let (input, tail) = value.as_bytes().as_chunks::<4>();
    let (output, last) = bytes.as_chunks_mut::<3>();
    let digit = |n: u8| DIGITS[n as usize];
    for (&[a, b, c, d], dest) in input.iter().zip(output) {
        let (a, b, c, d) = (digit(a), digit(b), digit(c), digit(d));
        if a | b | c | d > 63 {
            return Err(BAD);
        }
        *dest = [a << 2 | b >> 4, b << 4 | c >> 2, c << 6 | d];
    }
    if !tail.is_empty() {
        let a = digit(tail[0]);
        let b = digit(tail[1]);
        let c = tail.get(2).copied().map_or(0, digit);
        if a | b | c > 63 || (last.len() == 1 && b & 15 != 0) || c & 3 != 0 {
            return Err(BAD);
        }
        last[0] = a << 2 | b >> 4;
        if last.len() == 2 {
            last[1] = b << 4 | c >> 2;
        }
    }
    Ok(bytes)
}

// Encode into the final byte string or directly into a WebView2 UTF-16 message.
pub(crate) fn encode_into<T: From<u8>>(bytes: &[u8], out: &mut [T]) {
    assert_eq!(out.len(), (8 * bytes.len()).div_ceil(6));
    let digit = |n: u8| T::from(BASE64[(n & 63) as usize]);
    let (input, tail) = bytes.as_chunks::<3>();
    let (output, last) = out.as_chunks_mut::<4>();
    for (&[a, b, c], dest) in input.iter().zip(output) {
        *dest = [
            digit(a >> 2),
            digit(a << 4 | b >> 4),
            digit(b << 2 | c >> 6),
            digit(c),
        ];
    }
    if let Some(&a) = tail.first() {
        let b = tail.get(1).copied().unwrap_or(0);
        last[0] = digit(a >> 2);
        last[1] = digit(a << 4 | b >> 4);
        if tail.len() == 2 {
            last[2] = digit(b << 2);
        }
    }
}

pub(crate) fn encode_base64url(bytes: &[u8]) -> String {
    let mut out = vec![0; (8 * bytes.len()).div_ceil(6)];
    encode_into(bytes, &mut out);
    String::from_utf8(out).expect("ASCII alphabet")
}

pub(crate) fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        } // точки повторной обработки
    }
    meta.is_symlink()
}

#[derive(Clone, Copy, PartialEq)]
enum Access {
    Create,
    Read,
    Write,
    Remove,
    State,
}

// Не обрезаем и не читаем содержимое до проверки открытого дескриптора.
pub(crate) fn open_state(path: &Path) -> io::Result<File> {
    open_file(path, Access::State)
}

#[cfg(windows)]
pub(crate) fn read_config(path: &Path, limit: u64) -> io::Result<String> {
    let file = open_file(path, Access::Read)?;
    let mut value = String::new();
    file.take(limit + 1).read_to_string(&mut value)?;
    if value.len() as u64 > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(value)
}

#[cfg(windows)]
pub(crate) fn hold_state_dir(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    // Удерживаем каталог без FILE_SHARE_DELETE на весь срок работы службы.
    let dir = File::options()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .open(path)?;
    let meta = dir.metadata()?;
    if !meta.is_dir() || linked(&meta) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(dir)
}

fn open_file(path: &Path, access: Access) -> io::Result<File> {
    let create = access == Access::Create;
    if !create && access != Access::State {
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_file() || linked(&meta) {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(matches!(
            access,
            Access::Create | Access::Write | Access::State
        ))
        .create(access == Access::State)
        .create_new(create);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
            FILE_SHARE_READ,
        };
        // До завершения операции не разрешаем подмену и параллельную запись.
        options
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ);
        if create || access == Access::Remove {
            options.access_mode(
                FILE_GENERIC_READ | DELETE | if create { FILE_GENERIC_WRITE } else { 0 },
            );
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || linked(&meta) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: дескриптор принадлежит file, info доступен до конца вызова.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if info.nNumberOfLinks != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    #[cfg(unix)]
    check_identity(path, &file)?;
    Ok(file)
}

#[cfg(unix)]
fn check_identity(path: &Path, file: &File) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let named = fs::symlink_metadata(path)?;
    let opened = file.metadata()?;
    if opened.nlink() != 1 || named.dev() != opened.dev() || named.ino() != opened.ino() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

#[cfg(windows)]
fn remove_opened(_path: &Path, file: &File) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_DISPOSITION_INFO, FileDispositionInfo, SetFileInformationByHandle,
    };
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: удаляем проверенный файл по живому дескриптору, без повторного открытия по имени.
    let result = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn remove_opened(path: &Path, _file: &File) -> io::Result<()> {
    #[cfg(unix)]
    check_identity(path, _file)?;
    fs::remove_file(path)
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

struct Entry {
    channel: u64,
    id: String,
    owner: u64,
    total: usize,
    created: u64,
    written: usize,
}

impl Entry {
    fn name(channel: u64, id: &str) -> String {
        format!("mc-{channel}-{id}.mcf")
    }

    fn header(&self) -> [u8; HEADER] {
        let mut data = [0; HEADER];
        data[..8].copy_from_slice(MAGIC);
        data[8..40].copy_from_slice(self.id.as_bytes());
        data[40..48].copy_from_slice(&self.channel.to_le_bytes());
        data[48..56].copy_from_slice(&self.owner.to_le_bytes());
        data[56..64].copy_from_slice(&(self.total as u64).to_le_bytes());
        data[64..].copy_from_slice(&self.created.to_le_bytes());
        data
    }

    fn size(&self) -> usize {
        self.total + TAG * self.total.div_ceil(CHUNK)
    }

    fn expired(&self, time: u64) -> bool {
        let ttl = if self.written == self.size() {
            TTL
        } else {
            PARTIAL_TTL
        };
        time.saturating_sub(self.created) >= ttl
    }

    fn read(path: &Path) -> Option<Self> {
        let mut file = open_file(path, Access::Read).ok()?;
        let mut data = [0; HEADER];
        file.read_exact(&mut data).ok()?;
        if &data[..8] != MAGIC {
            return None;
        }
        let value = |start: usize| u64::from_le_bytes(data[start..start + 8].try_into().unwrap());
        let id = std::str::from_utf8(&data[8..40]).ok()?;
        let channel = value(40);
        let total = usize::try_from(value(56)).ok()?;
        if !valid_id(id)
            || !(1..=MAX_FILE).contains(&total)
            || path.file_name()?.to_str()? != Self::name(channel, id)
        {
            return None;
        }
        let written = usize::try_from(file.metadata().ok()?.len())
            .ok()?
            .checked_sub(HEADER)?;
        let entry = Self {
            id: id.into(),
            channel,
            owner: value(48),
            total,
            created: value(64),
            written,
        };
        (written <= entry.size()).then_some(entry)
    }

    // Никогда не продолжаем запись и не удаляем файл только по его имени.
    fn checked(&self, path: &Path, access: Access) -> io::Result<File> {
        let mut file = open_file(path, access)?;
        let mut header = [0; HEADER];
        file.read_exact(&mut header)?;
        if header != self.header() || file.metadata()?.len() != (HEADER + self.written) as u64 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(file)
    }

    fn write_chunk(&mut self, file: &mut File, data: &[u8]) -> io::Result<()> {
        let before = (HEADER + self.written) as u64;
        file.seek(SeekFrom::Start(before))?;
        let next = self.written + data.len();
        // Скачивание доступно только после успешной записи и синхронизации.
        let result = file.write_all(data).and_then(|_| {
            if next == self.size() {
                file.sync_data()?;
            }
            Ok(())
        });
        if let Err(error) = result {
            let _ = file.set_len(before);
            return Err(error);
        }
        self.written = next;
        Ok(())
    }
}

pub struct Store {
    root: PathBuf,
    entries: HashMap<String, Entry>,
    rates: HashMap<u64, (Instant, u16)>,
}

impl Store {
    pub fn open(path: &Path) -> io::Result<Self> {
        let parent = path
            .parent()
            .ok_or(io::ErrorKind::InvalidInput)?
            .canonicalize()?;
        match fs::create_dir(path) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            other => other?,
        }
        let meta = fs::symlink_metadata(path)?;
        let root = path.canonicalize()?;
        if !meta.is_dir() || linked(&meta) || root.parent() != Some(&parent) {
            return Err(io::Error::other("Некорректный каталог временных вложений"));
        }
        let mut entries = HashMap::new();
        for item in fs::read_dir(&root)? {
            let item = item?;
            let Some(name) = item.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name.starts_with("mc-")
                && name.ends_with(".mcf")
                && let Some(entry) = Entry::read(&item.path())
            {
                if entries.len() >= MAX_FILES {
                    return Err(io::Error::other(QUOTA));
                }
                entries.insert(name, entry);
            }
        }
        let mut store = Self {
            root,
            entries,
            rates: HashMap::new(),
        };
        store.cleanup();
        Ok(store)
    }

    fn root_valid(&self) -> bool {
        fs::symlink_metadata(&self.root).is_ok_and(|m| m.is_dir() && !linked(&m))
            && self.root.canonicalize().is_ok_and(|p| p == self.root)
    }

    pub fn cleanup(&mut self) {
        self.cleanup_at(now());
    }

    pub(crate) fn cleanup_at(&mut self, time: u64) {
        self.rates
            .retain(|_, (start, _)| start.elapsed().as_secs() < 10);
        if !self.root_valid() {
            return;
        }
        self.entries.retain(|name, entry| {
            if !entry.expired(time) {
                return true;
            }
            let path = self.root.join(name);
            if matches!(fs::symlink_metadata(&path), Err(e) if e.kind() == io::ErrorKind::NotFound)
            {
                return false;
            }
            entry
                .checked(&path, Access::Remove)
                .and_then(|file| remove_opened(&path, &file))
                .is_err()
        });
    }

    // Резервируем весь размер при первом фрагменте. Нельзя обойти лимит,
    // начав несколько больших загрузок одновременно.
    fn reserve(&self, new: &Entry) -> Result<(), &'static str> {
        let (mut bytes, mut user_bytes, mut user_files, mut partial) = (0usize, 0usize, 0, 0);
        for item in self.entries.values().chain([new]) {
            let reserved = (HEADER + item.size()).next_multiple_of(4096);
            bytes = bytes.saturating_add(reserved);
            if item.owner == new.owner {
                user_bytes = user_bytes.saturating_add(reserved);
                user_files += 1;
                if item.written != item.size() {
                    partial += 1;
                }
            }
        }
        if bytes > 128 * MIB
            || user_bytes > 24 * MIB
            || self.entries.len() >= MAX_FILES
            || user_files > 128
            || partial > 4
        {
            return Err(QUOTA);
        }
        Ok(())
    }

    pub fn execute(
        &mut self,
        user: u64,
        channel: u64,
        op: &str,
        args: &[&str],
    ) -> Result<String, &'static str> {
        let rate = self.rates.entry(user).or_insert((Instant::now(), 0));
        if rate.0.elapsed() >= Duration::from_secs(10) {
            *rate = (Instant::now(), 0);
        }
        if rate.1 >= 480 {
            return Err("Много запросов вложений. Подождите 10 секунд");
        }
        rate.1 += 1;
        let [id, index, tail @ ..] = args else {
            return Err(BAD);
        };
        if !valid_id(id) || !self.root_valid() {
            return Err(BAD);
        }
        let index = number(index)?;
        if index >= MAX_FILE / CHUNK {
            return Err(BAD);
        }
        let offset = index * (CHUNK + TAG);
        let name = Entry::name(channel, id);
        let path = self.root.join(&name);
        let time = now();
        match (op, tail) {
            ("file_put", [total, chunk]) => {
                let total = number(total)?;
                if !(1..=MAX_FILE).contains(&total) || index * CHUNK >= total {
                    return Err("Недопустимый размер файла или номер фрагмента");
                }
                let expected = (total - index * CHUNK).min(CHUNK) + TAG;
                if index == 0 {
                    if self.entries.contains_key(&name) {
                        return Err("Вложение уже существует");
                    }
                    let mut entry = Entry {
                        channel,
                        id: (*id).into(),
                        owner: user,
                        total,
                        created: time,
                        written: 0,
                    };
                    self.reserve(&entry)?;
                    let data = decode(chunk, expected)?;
                    let mut file = open_file(&path, Access::Create).map_err(|_| STORAGE)?;
                    if file
                        .write_all(&entry.header())
                        .and_then(|_| entry.write_chunk(&mut file, &data))
                        .is_err()
                    {
                        let _ = remove_opened(&path, &file);
                        return Err(STORAGE);
                    }
                    self.entries.insert(name, entry);
                } else {
                    let entry = self.entries.get_mut(&name).ok_or(MISSING)?;
                    if entry.owner != user
                        || entry.total != total
                        || entry.written != offset
                        || entry.expired(time)
                    {
                        return Err(BAD);
                    }
                    let data = decode(chunk, expected)?;
                    let mut file = entry.checked(&path, Access::Write).map_err(|_| STORAGE)?;
                    entry.write_chunk(&mut file, &data).map_err(|_| STORAGE)?;
                }
                Ok("{}".into())
            }
            ("file_get", []) => {
                let entry = self.entries.get(&name).ok_or(MISSING)?;
                if entry.written != entry.size() || entry.expired(time) || offset >= entry.size() {
                    return Err(MISSING);
                }
                let mut file = entry.checked(&path, Access::Read).map_err(|_| MISSING)?;
                let mut chunk = vec![0; (entry.size() - offset).min(CHUNK + TAG)];
                file.seek(SeekFrom::Start((HEADER + offset) as u64))
                    .map_err(|_| MISSING)?;
                file.read_exact(&mut chunk).map_err(|_| MISSING)?;
                Ok(format!(r#"{{"chunk":"{}"}}"#, encode_base64url(&chunk)))
            }
            _ => Err(BAD),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::encode_base64url as encode;
    use super::*;

    const ID: &str = "0123456789abcdef0123456789abcdef";

    fn store(label: &str) -> Store {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("files-{label}-{stamp}"));
        fs::create_dir(&path).unwrap();
        Store::open(&path).unwrap()
    }

    #[test]
    fn canonical_url_encoding_and_exact_sizes() {
        assert_eq!(encode(&[0xfb, 0xff]), "-_8");
        assert_eq!(decode("-_8", 2).unwrap(), [0xfb, 0xff]);
        for bad in ["-_9", "-_8=", "+/8", "-_", "-界"] {
            assert!(decode(bad, 2).is_err());
        }
        for size in [1, 2, 3, 17, CHUNK + TAG] {
            let bytes: Vec<_> = (0..size).map(|i| i as u8).collect();
            assert_eq!(decode(&encode(&bytes), size).unwrap(), bytes);
        }
    }

    #[test]
    fn canonical_tail_bits_and_alphabet_in_every_position() {
        for (raw, encoded) in [
            ("", ""),
            ("f", "Zg"),
            ("fo", "Zm8"),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg"),
            ("fooba", "Zm9vYmE"),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(encode(raw.as_bytes()), encoded);
            assert_eq!(decode(encoded, raw.len()).unwrap(), raw.as_bytes());
            for at in 0..encoded.len() {
                let mut bad = encoded.to_owned();
                bad.replace_range(at..at + 1, "/");
                assert!(decode(&bad, raw.len()).is_err());
            }
        }
        for (n, &ch) in BASE64.iter().enumerate() {
            assert_eq!(decode(&format!("A{}", ch as char), 1).is_ok(), n & 15 == 0);
            assert_eq!(decode(&format!("AA{}", ch as char), 2).is_ok(), n & 3 == 0);
        }
    }

    #[test]
    fn upload_is_ordered_bound_to_owner_and_resumes_after_restart() {
        let mut files = store("sequence");
        let start = encode(&vec![0xfb; CHUNK + TAG]);
        let tail = encode(&[63; 1 + TAG]);
        let initial = [ID, "0", "32769", start.as_str()];
        let last = [ID, "1", "32769", tail.as_str()];
        assert!(files.execute(7, 8, "file_put", &last).is_err());
        files.execute(7, 8, "file_put", &initial).unwrap();
        assert!(files.execute(7, 8, "file_get", &[ID, "0"]).is_err());
        assert!(files.execute(7, 8, "file_put", &initial).is_err());
        assert!(files.execute(8, 8, "file_put", &last).is_err());
        assert!(files.execute(7, 9, "file_put", &last).is_err());
        files = Store::open(&files.root).unwrap();
        files.execute(7, 8, "file_put", &last).unwrap();
        assert!(files.execute(7, 8, "file_put", &last).is_err());
        assert!(files.execute(7, 9, "file_get", &[ID, "0"]).is_err());
        files = Store::open(&files.root).unwrap();
        for (index, data) in [("0", start), ("1", tail)] {
            assert_eq!(
                files.execute(8, 8, "file_get", &[ID, index]).unwrap(),
                format!(r#"{{"chunk":"{data}"}}"#)
            );
        }
        assert!(files.execute(8, 8, "file_get", &[ID, "2"]).is_err());
        files.cleanup_at(u64::MAX);
        fs::remove_dir(files.root).unwrap();
    }

    #[test]
    fn cleanup_skips_non_owned_files_and_expires_partial_uploads_first() {
        let mut files = store("expiry");
        let partial = "1".repeat(32);
        let unrelated = files.root.join(Entry::name(8, &"2".repeat(32)));
        File::create_new(&unrelated)
            .unwrap()
            .write_all(b"other")
            .unwrap();
        files
            .execute(7, 8, "file_put", &[ID, "0", "1", &encode(&[3; 17])])
            .unwrap();
        files
            .execute(
                7,
                8,
                "file_put",
                &[&partial, "0", "32769", &encode(&vec![0; CHUNK + TAG])],
            )
            .unwrap();
        files = Store::open(&files.root).unwrap();
        assert_eq!(files.entries.len(), 2);
        let created = files.entries[&Entry::name(8, ID)].created;
        files.cleanup_at(now() + PARTIAL_TTL);
        assert_eq!(files.entries.len(), 1);
        files.cleanup_at(created + TTL - 1);
        files.execute(7, 8, "file_get", &[ID, "0"]).unwrap();
        files.cleanup_at(created + TTL);
        assert!(files.entries.is_empty());
        assert_eq!(fs::read(&unrelated).unwrap(), b"other");
        fs::remove_file(unrelated).unwrap();
        fs::remove_dir(files.root).unwrap();
    }

    #[test]
    fn invalid_arguments_do_not_create_paths_and_transfers_are_rate_limited() {
        let mut files = store("validation");
        let chunk = encode(&[0; 17]);
        for args in [
            ["../other", "0", "1", chunk.as_str()],
            [&ID.to_uppercase(), "0", "1", &chunk],
            [ID, "01", "1", &chunk],
            [ID, "0", "0", &chunk],
            [ID, "0", "5242881", &chunk],
            [ID, "0", "1", "invalid"],
        ] {
            assert!(files.execute(7, 8, "file_put", &args).is_err());
        }
        assert!(fs::read_dir(&files.root).unwrap().next().is_none());
        files.rates.insert(7, (Instant::now(), 480));
        assert!(
            files
                .execute(7, 8, "file_put", &[ID, "0", "1", &chunk])
                .is_err()
        );
        files.rates.get_mut(&7).unwrap().0 -= Duration::from_secs(10);
        files
            .execute(7, 8, "file_put", &[ID, "0", "1", &chunk])
            .unwrap();
        files.cleanup_at(u64::MAX);
        fs::remove_dir(files.root).unwrap();
    }

    #[test]
    fn changed_or_linked_files_are_not_read_updated_or_removed() {
        let mut files = store("identity");
        let name = Entry::name(8, ID);
        let path = files.root.join(&name);
        let second_name = files.root.join("copy");
        let initial = encode(&vec![4; CHUNK + TAG]);
        let tail = encode(&[8; 1 + TAG]);
        let last = [ID, "1", "32769", tail.as_str()];
        files
            .execute(7, 8, "file_put", &[ID, "0", "32769", &initial])
            .unwrap();
        let original = fs::read(&path).unwrap();
        fs::hard_link(&path, &second_name).unwrap();
        assert!(files.execute(7, 8, "file_put", &last).is_err());
        files.cleanup_at(u64::MAX);
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read(&second_name).unwrap(), original);
        fs::remove_file(second_name).unwrap();

        let entry = files.entries.get_mut(&name).unwrap();
        let mut readonly = entry.checked(&path, Access::Read).unwrap();
        assert!(entry.write_chunk(&mut readonly, &[8; 1 + TAG]).is_err());
        drop(readonly);
        assert_eq!(entry.written, CHUNK + TAG);
        assert!(files.execute(7, 8, "file_get", &[ID, "0"]).is_err());
        files.execute(7, 8, "file_put", &last).unwrap();
        let data = fs::read(&path).unwrap();
        let mut changed = data.clone();
        changed[48] ^= 1;
        for bytes in [&data[..data.len() - 1], &changed] {
            fs::write(&path, bytes).unwrap();
            assert!(files.execute(7, 8, "file_get", &[ID, "0"]).is_err());
            files.cleanup_at(u64::MAX);
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }
        fs::write(path, data).unwrap();
        files.cleanup_at(u64::MAX);
        fs::remove_dir(files.root).unwrap();
    }

    #[test]
    fn quota_counts_reserved_bytes_and_small_files() {
        let mut files = store("quota");
        let record = |owner: u64, total: usize| Entry {
            id: ID.into(),
            channel: 8,
            owner,
            total,
            created: now(),
            written: 0,
        };
        for n in 0..4 {
            files.entries.insert(n.to_string(), record(7, MAX_FILE));
        }
        assert_eq!(files.reserve(&record(7, MAX_FILE)), Err(QUOTA));
        assert_eq!(files.reserve(&record(7, 1)), Err(QUOTA));
        assert!(files.reserve(&record(8, MAX_FILE)).is_ok());
        for n in 4..25 {
            files
                .entries
                .insert(n.to_string(), record(n + 100, MAX_FILE));
        }
        assert_eq!(files.reserve(&record(8, MAX_FILE)), Err(QUOTA));
        files.entries.clear();
        for n in 0..MAX_FILES {
            let mut item = record((n / 128) as u64 + 7, 1);
            item.written = item.size();
            files.entries.insert(n.to_string(), item);
            if n == 127 {
                assert_eq!(files.reserve(&record(7, 1)), Err(QUOTA));
            }
        }
        assert_eq!(files.reserve(&record(100, 1)), Err(QUOTA));
        fs::remove_dir(files.root).unwrap();
    }
}
