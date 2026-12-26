//! Только локальные черновики привязанного профиля. JSON разбирает клиент.
use super::{install::open_locked, wide};
use crate::privacy::protect;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::Path;
use windows_sys::Win32::Storage::FileSystem::{
    MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
};

const MAX_BYTES: usize = 150 * 1024;
pub(super) const MAX_COMMAND: usize = MAX_BYTES + "drafts:save:".len();
const INVALID: io::ErrorKind = io::ErrorKind::InvalidData;

fn validate(json: &str) -> io::Result<()> {
    if json.is_empty() || json.len() > MAX_BYTES || json.contains('\0') {
        return Err(INVALID.into());
    }
    Ok(())
}

fn load(path: &Path, tag: &str) -> io::Result<Option<String>> {
    let mut file = match open_locked(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    // Включая заголовок, привязку к серверу и профилю и накладные расходы DPAPI.
    if file.metadata()?.len() > (MAX_BYTES + 16 * 1024) as u64 {
        return Err(INVALID.into());
    }
    let mut blob = Vec::new();
    file.read_to_end(&mut blob)?;
    let value = String::from_utf8(protect(&blob, false)?).map_err(|_| INVALID)?;
    let json = value.strip_prefix(tag).ok_or(INVALID)?;
    validate(json)?;
    Ok(Some(json.to_owned()))
}

fn save(path: &Path, tag: &str, json: &str) -> io::Result<()> {
    validate(json)?;
    let blob = protect(format!("{tag}{json}").as_bytes(), true)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = path.with_extension(format!("{}-{stamp}.tmp", std::process::id()));
    let mut file = File::create_new(&tmp)?;
    let result = (|| {
        file.write_all(&blob)?;
        file.sync_all()?;
        drop(file);
        // Разрешаем замену только после успешной проверки существующей записи.
        // При создании не затираем файл, появившийся между проверкой и переносом.
        let mut flags = MOVEFILE_WRITE_THROUGH;
        if load(path, tag)?.is_some() {
            flags |= MOVEFILE_REPLACE_EXISTING;
        }
        let from = wide(tmp.as_os_str());
        let to = wide(path.as_os_str());
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), flags) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub(crate) fn reply(directory: &Path, tag: &str, command: &str) -> io::Result<String> {
    let path = directory.join("drafts.bin");
    if command == "drafts:load" {
        return Ok(match load(&path, tag)? {
            Some(json) => format!("drafts:data:{json}"),
            None => "drafts:empty".into(),
        });
    }
    let json = command.strip_prefix("drafts:save:").ok_or(INVALID)?;
    save(&path, tag, json)?;
    Ok("drafts:ok".into())
}
