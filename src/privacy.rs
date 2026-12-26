//! Windows desktop uses per-user DPAPI. No machine serials or global identifiers.
use std::fs::{self, File};
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

#[cfg(windows)]
pub(crate) fn protect(data: &[u8], encrypt: bool) -> io::Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    let input = CRYPT_INTEGER_BLOB {
        cbData: data
            .len()
            .try_into()
            .map_err(|_| io::ErrorKind::InvalidInput)?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // DPAPI reads input, allocates the result with LocalAlloc and never prompts.
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}

#[cfg(not(windows))]
fn protect(_: &[u8], _: bool) -> io::Result<Vec<u8>> {
    Err(io::ErrorKind::Unsupported.into())
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut result = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        result.push(DIGITS[(byte >> 4) as usize] as char);
        result.push(DIGITS[(byte & 15) as usize] as char);
    }
    result
}

#[cfg(windows)]
pub fn sha256(bytes: &[u8]) -> io::Result<String> {
    use windows_sys::Win32::Security::Cryptography::{BCRYPT_SHA256_ALG_HANDLE, BCryptHash};
    let len = bytes
        .len()
        .try_into()
        .map_err(|_| io::ErrorKind::InvalidInput)?;
    let mut digest = [0; 32];
    // CNG SHA-256 pseudo-handle, unkeyed. Both slices remain live for this call.
    let status = unsafe {
        BCryptHash(
            BCRYPT_SHA256_ALG_HANDLE,
            std::ptr::null(),
            0,
            bytes.as_ptr(),
            len,
            digest.as_mut_ptr(),
            32,
        )
    };
    if status < 0 {
        return Err(io::Error::other("Windows CNG не выполнила SHA-256"));
    }
    Ok(hex(&digest))
}

pub fn encode_record(line: &str) -> io::Result<String> {
    Ok(hex(&protect(line.as_bytes(), true)?) + "\n")
}

pub fn decode_record(line: &str) -> io::Result<String> {
    let text = line.strip_suffix('\n').ok_or(io::ErrorKind::InvalidData)?;
    if text.is_empty() || !text.len().is_multiple_of(2) || !text.is_ascii() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let bytes = (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| io::ErrorKind::InvalidData)?;
    String::from_utf8(protect(&bytes, false)?).map_err(|_| io::ErrorKind::InvalidData.into())
}

fn write_new(path: &Path, write: impl FnOnce(&mut File) -> io::Result<()>) -> io::Result<()> {
    // A previous interrupted conversion must never replace a complete file.
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pending = path.with_extension(format!("pending-{stamp}"));
    let mut file = File::create_new(&pending)?;
    write(&mut file)?;
    file.sync_all()?;
    drop(file);
    if path.try_exists()? {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    fs::rename(pending, path)
}

pub fn protected_journal(data: &Path) -> io::Result<PathBuf> {
    let path = data.join("mortcord.secure");
    let previous = data.join("mortcord.log");
    if !path.try_exists()? && previous.try_exists()? {
        let old = File::open(previous)?;
        write_new(&path, |file| {
            let mut reader = io::BufReader::new(old);
            let mut line = String::new();
            while reader.read_line(&mut line)? > 0 {
                if !line.ends_with('\n') {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                file.write_all(encode_record(&line)?.as_bytes())?;
                line.clear();
            }
            Ok(())
        })?;
    }
    Ok(path)
}

#[cfg(windows)]
pub(crate) use profiles::desktop_reply;

#[cfg(windows)]
mod profiles {
    use super::*;
    use std::ffi::OsString;
    use std::os::windows::{ffi::OsStringExt, fs::MetadataExt};
    use std::ptr::null_mut;
    use windows_sys::Win32::{
        Security::Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom},
        System::Com::CoTaskMemFree,
        UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath},
    };

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    const INVALID: io::ErrorKind = io::ErrorKind::InvalidData;
    const CONFLICT: io::ErrorKind = io::ErrorKind::AlreadyExists;

    fn local_data() -> io::Result<PathBuf> {
        let mut path = null_mut();
        // Windows allocates the NUL-terminated known-folder path for this user.
        unsafe {
            let hr = SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, null_mut(), &mut path);
            if hr < 0 || path.is_null() {
                CoTaskMemFree(path.cast());
                return Err(io::Error::other("Не удалось открыть LocalAppData"));
            }
            let mut end = 0;
            while *path.add(end) != 0 {
                end += 1;
            }
            let result = OsString::from_wide(std::slice::from_raw_parts(path, end));
            CoTaskMemFree(path.cast());
            Ok(PathBuf::from(result))
        }
    }

    fn folder(parent: &Path, name: &str) -> io::Result<PathBuf> {
        let path = parent.join(name);
        if let Err(e) = fs::create_dir(&path)
            && e.kind() != CONFLICT
        {
            return Err(e);
        }
        let info = fs::symlink_metadata(&path)?;
        if !info.is_dir() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(INVALID.into());
        }
        Ok(path)
    }

    fn load(path: &Path) -> io::Result<Option<String>> {
        let info = match fs::symlink_metadata(path) {
            Ok(info) => info,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        if !info.is_file()
            || info.len() > 16384
            || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(INVALID.into());
        }
        let bytes = protect(&fs::read(path)?, false)?;
        Ok(Some(String::from_utf8(bytes).map_err(|_| INVALID)?))
    }

    // Never truncate an existing profile or key, even after an interrupted write.
    fn persist(path: &Path, value: &str) -> io::Result<()> {
        if let Some(saved) = load(path)? {
            if saved != value {
                return Err(CONFLICT.into());
            }
            return Ok(());
        }
        let encrypted = protect(value.as_bytes(), true)?;
        let mut file = File::create_new(path)?;
        file.write_all(&encrypted)?;
        file.sync_all()
    }

    fn valid(text: &str, len: usize) -> bool {
        text.len() == len
            && text
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    }

    fn validate(profile: &str) -> io::Result<&str> {
        if !profile
            .split_once(':')
            .is_some_and(|(key, id)| valid(key, 64) && valid(id, 16))
        {
            return Err(INVALID.into());
        }
        Ok(profile)
    }

    fn new_identity(legacy: &str) -> io::Result<String> {
        let mut bytes = [0u8; 40];
        let status = unsafe {
            BCryptGenRandom(
                null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status < 0 {
            return Err(io::Error::other("Не удалось создать ключ профиля"));
        }
        let key = if legacy.is_empty() {
            hex(&bytes[..32])
        } else {
            legacy.to_owned()
        };
        // The visible profile number is independent of the private key.
        Ok(format!("{}:{}", key, hex(&bytes[32..])))
    }

    pub(super) fn local_identity(data: &Path, legacy: &str) -> io::Result<String> {
        if !legacy.is_empty() && !valid(legacy, 64) {
            return Err(INVALID.into());
        }
        let path = data.join("profile-1.bin");
        if let Some(saved) = load(&path)? {
            validate(&saved)?;
            if !legacy.is_empty() && !saved.starts_with(legacy) {
                return Err(CONFLICT.into());
            }
            return Ok(saved);
        }
        let profile = new_identity(legacy)?;
        persist(&path, &profile)?;
        Ok(profile)
    }

    pub(super) fn beta_reply(
        data: &Path,
        root: &Path,
        origin: &str,
        command: &str,
    ) -> io::Result<String> {
        let origin = origin.to_ascii_lowercase();
        let scope = sha256(origin.strip_suffix(":443").unwrap_or(&origin).as_bytes())?;
        let directory = folder(root, &scope)?;
        let path = directory.join("profile.bin");
        let prefix = format!("profile-v1:{scope}:");
        let stored = load(&path)?;
        let saved = stored
            .as_deref()
            .map(|value| validate(value.strip_prefix(&prefix).ok_or(INVALID)?))
            .transpose()?;
        // Opening a fresh ZIP before the old folder must not block migration.
        let pending = directory.join("pending.bin");
        if matches!(command, "identity:" | "identity:bind") {
            let old = load(&data.join("profile-1.bin"))?;
            let profile = if let Some(previous) = old.as_deref() {
                validate(previous)?;
                if saved.is_some_and(|value| value != previous) {
                    return Err(CONFLICT.into());
                }
                // Old profiles did not record an endpoint. Bind a migration to one origin.
                let marker = root.join(format!("import-{}.bin", sha256(previous.as_bytes())?));
                persist(&marker, &scope)?;
                previous.to_owned()
            } else if let Some(current) = saved {
                current.to_owned()
            } else {
                if directory.join("keys").try_exists()? {
                    return Err(INVALID.into());
                }
                match load(&pending)? {
                    Some(value) => {
                        validate(value.strip_prefix(&prefix).ok_or(INVALID)?)?.to_owned()
                    }
                    None => new_identity("")?,
                }
            };
            if saved.is_none() {
                let bind = command == "identity:bind" || old.is_some();
                persist(
                    if bind { &path } else { &pending },
                    &format!("{prefix}{profile}"),
                )?;
            }
            return Ok(profile);
        }
        if command.starts_with("drafts:") {
            if command == "drafts:load"
                && saved.is_none()
                && pending.try_exists()?
                && !directory.join("drafts.bin").try_exists()?
            {
                return Ok("drafts:empty".into());
            }
            let profile = saved.ok_or(INVALID)?;
            let tag = format!("drafts-v1:{scope}:{}:", sha256(profile.as_bytes())?);
            return crate::desktop::drafts::reply(&directory, &tag, command);
        }
        if command == "keys:load"
            && saved.is_none()
            && pending.try_exists()?
            && !directory.join("keys").try_exists()?
        {
            return Ok("keys:data:".into());
        }
        let profile = saved.ok_or(INVALID)?;
        let key_folder = folder(&directory, "keys")?;
        keys(&key_folder, profile, command)
    }

    fn id_number(id: &str) -> io::Result<u64> {
        let number = id.parse::<u64>().map_err(|_| INVALID)?;
        if number == 0 || number > 9_007_199_254_740_991 || number.to_string() != id {
            return Err(INVALID.into());
        }
        Ok(number)
    }

    fn check_wrap(value: &str) -> io::Result<()> {
        if value.len() != 84
            || !value.strip_prefix("mc1.").is_some_and(|s| {
                s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/'))
            })
        {
            return Err(INVALID.into());
        }
        Ok(())
    }

    fn keys(folder: &Path, profile: &str, command: &str) -> io::Result<String> {
        // Wrapped AES-GCM keys only. One immutable DPAPI record per server.
        let tag = format!("key-v1:{}:", sha256(profile.as_bytes())?);
        if command == "keys:load" {
            let mut rows = Vec::new();
            for entry in fs::read_dir(folder)? {
                let entry = entry?;
                if rows.len() >= 256 {
                    return Err(INVALID.into());
                }
                let name = entry.file_name();
                let id = id_number(
                    name.to_str()
                        .and_then(|s| s.strip_suffix(".bin"))
                        .ok_or(INVALID)?,
                )?;
                let record = load(&entry.path())?.ok_or(INVALID)?;
                let wrapped = record.strip_prefix(&format!("{tag}{id}:")).ok_or(INVALID)?;
                check_wrap(wrapped)?;
                rows.push(format!("{id}:{wrapped}"));
            }
            return Ok(format!("keys:data:{}", rows.join(",")));
        }
        let (id, wrapped) = command
            .strip_prefix("keys:add:")
            .and_then(|value| value.split_once(':'))
            .ok_or(INVALID)?;
        let id = id_number(id)?;
        check_wrap(wrapped)?;
        let path = folder.join(format!("{id}.bin"));
        if !path.try_exists()? && fs::read_dir(folder)?.take(256).count() >= 256 {
            return Err(INVALID.into());
        }
        persist(&path, &format!("{tag}{id}:{wrapped}"))?;
        Ok(format!("keys:ok:{id}"))
    }

    pub(crate) fn desktop_reply(
        data: &Path,
        origin: Option<&str>,
        command: &str,
    ) -> io::Result<String> {
        match origin {
            Some(url) => {
                let root = folder(&folder(&local_data()?, "Mortcord")?, "beta")?;
                beta_reply(data, &root, url, command)
            }
            None => local_identity(data, command.strip_prefix("identity:").ok_or(INVALID)?),
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use profiles::{beta_reply, local_identity};
    fn scratch() -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let folder = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "privacy-{}-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir(&folder).unwrap();
        folder
    }
    #[test]
    fn drafts_follow_the_bound_beta_profile_across_installations() {
        let root = scratch();
        let app = scratch();
        let other = scratch();
        let origin = "https://first.invalid";
        let run = |cmd: &str| beta_reply(&app, &root, origin, cmd);
        assert!(desktop_reply(&app, None, "drafts:load").is_err());
        assert!(run("drafts:save:{}").is_err());
        let pending = run("identity:").unwrap();
        assert_eq!(run("drafts:load").unwrap(), "drafts:empty");
        assert!(run("drafts:save:{}").is_err());
        assert!(run("identity:bind").unwrap() == pending);
        let primary = root.join(sha256(origin.as_bytes()).unwrap());
        let profile = fs::read(primary.join("profile.bin")).unwrap();
        let data = r#"{"7":"Привет 🧭\nвторая строка"}"#;
        assert_eq!(run(&format!("drafts:save:{data}")).unwrap(), "drafts:ok");
        let file = primary.join("drafts.bin");
        let blob = fs::read(&file).unwrap();
        assert!(!blob.windows(data.len()).any(|part| part == data.as_bytes()));
        assert_eq!(
            beta_reply(&other, &root, "https://FIRST.invalid:443", "drafts:load").unwrap(),
            format!("drafts:data:{data}")
        );
        let second = "https://second.invalid";
        let other_run = |cmd: &str| beta_reply(&other, &root, second, cmd);
        other_run("identity:bind").unwrap();
        assert_eq!(other_run("drafts:load").unwrap(), "drafts:empty");
        let foreign = root
            .join(sha256(second.as_bytes()).unwrap())
            .join("drafts.bin");
        fs::write(&foreign, &blob).unwrap();
        assert!(other_run("drafts:load").is_err());
        assert!(other_run("drafts:save:{}").is_err());
        assert_eq!(fs::read(foreign).unwrap(), blob);
        assert_eq!(run("drafts:save:{}").unwrap(), "drafts:ok");
        assert_eq!(run("drafts:load").unwrap(), "drafts:data:{}");
        assert_eq!(fs::read(primary.join("profile.bin")).unwrap(), profile);
        assert!(!primary.join("keys").exists());
    }

    #[test]
    fn drafts_never_replace_invalid_or_unreadable_data() {
        let root = scratch();
        let app = scratch();
        let origin = "https://drafts.invalid";
        let run = |cmd: &str| beta_reply(&app, &root, origin, cmd);
        let profile = run("identity:bind").unwrap();
        let scope = sha256(origin.as_bytes()).unwrap();
        let dir = root.join(&scope);
        let file = dir.join("drafts.bin");
        let full = format!(r#""{}""#, "я".repeat(75 * 1024 - 1));
        run(&format!("drafts:save:{full}")).unwrap();
        assert_eq!(run("drafts:load").unwrap(), format!("drafts:data:{full}"));
        for invalid in ["", "{}\0", &format!("{full}x")] {
            assert!(run(&format!("drafts:save:{invalid}")).is_err());
        }
        // Запрет замены на уровне ОС имитирует сбой последнего шага записи.
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
        let held = File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&file)
            .unwrap();
        assert!(run("drafts:save:{}").is_err());
        drop(held);
        assert_eq!(run("drafts:load").unwrap(), format!("drafts:data:{full}"));
        let tag = format!("drafts-v1:{scope}:{}:", sha256(profile.as_bytes()).unwrap());
        for bad in [
            b"damaged".to_vec(),
            vec![1; 200 * 1024],
            protect(b"other-v1:{}", true).unwrap(),
            protect(format!("{tag}{{}}\0").as_bytes(), true).unwrap(),
            protect(&[tag.as_bytes(), &[0xff]].concat(), true).unwrap(),
        ] {
            fs::write(&file, &bad).unwrap();
            assert!(run("drafts:load").is_err());
            assert!(run("drafts:save:{}").is_err());
            assert_eq!(fs::read(&file).unwrap(), bad);
        }
        assert!(fs::read_dir(dir).unwrap().all(|entry| {
            entry
                .unwrap()
                .path()
                .extension()
                .is_some_and(|ext| ext != "tmp")
        }));
    }

    #[test]
    fn protected_identity_survives_restart_and_corruption_does_not_replace_it() {
        let folder = scratch();
        let legacy = "a".repeat(64);
        let one = local_identity(&folder, &legacy).unwrap();
        assert!(one.starts_with(&legacy));
        assert!(local_identity(&folder, "").unwrap() == one);
        assert!(local_identity(&folder, &"b".repeat(64)).is_err());
        let log = "0\t1\tregister\t".to_owned() + &legacy + "\n";
        fs::write(folder.join("mortcord.log"), &log).unwrap();
        let protected = protected_journal(&folder).unwrap();
        let encoded = fs::read_to_string(&protected).unwrap();
        assert!(!encoded.contains(&legacy));
        assert!(decode_record(&encoded).unwrap() == log);
        assert!(decode_record(encoded.trim()).is_err());
        assert!(crate::Engine::open(&protected).is_ok());
        fs::write(folder.join("profile-1.bin"), b"invalid").unwrap();
        assert!(local_identity(&folder, "").is_err());
    }

    #[test]
    fn migrated_profile_survives_unpacking_and_refuses_conflicts() {
        let first = scratch();
        let fresh = scratch();
        let root = scratch();
        let origin = "https://first.invalid";
        let old = local_identity(&first, "").unwrap();
        let original = fs::read(first.join("profile-1.bin")).unwrap();
        fs::write(first.join("profile-2.bin"), b"ignored").unwrap();
        assert!(beta_reply(&first, &root, origin, "identity:").unwrap() == old);
        assert!(
            beta_reply(&fresh, &root, "https://FIRST.invalid:443", "identity:").unwrap() == old
        );
        assert!(beta_reply(&fresh, &root, "https://other.invalid", "identity:").unwrap() != old);
        assert!(beta_reply(&first, &root, "https://third.invalid", "identity:").is_err());
        assert!(beta_reply(&fresh, &root, origin, "identity:2").is_err());
        assert_eq!(fs::read(first.join("profile-1.bin")).unwrap(), original);
        assert_eq!(fs::read(first.join("profile-2.bin")).unwrap(), b"ignored");
        let other = scratch();
        let conflict = local_identity(&other, "").unwrap();
        assert!(beta_reply(&other, &root, origin, "identity:").is_err());
        assert!(local_identity(&other, "").unwrap() == conflict);
        assert!(beta_reply(&fresh, &root, origin, "identity:").unwrap() == old);
        let durable = root
            .join(sha256(origin.as_bytes()).unwrap())
            .join("profile.bin");
        fs::write(&durable, b"corrupt").unwrap();
        assert!(beta_reply(&first, &root, origin, "identity:").is_err());
        assert_eq!(fs::read(durable).unwrap(), b"corrupt");
    }

    #[test]
    fn opening_downloads_before_migration_does_not_replace_the_old_account() {
        let root = scratch();
        let downloads = scratch();
        let installed = scratch();
        let old = local_identity(&installed, "").unwrap();
        let origin = "https://first.invalid";
        let run = |cmd: &str| beta_reply(&downloads, &root, origin, cmd);
        assert!(run("identity:").unwrap() != old);
        assert_eq!(run("keys:load").unwrap(), "keys:data:");
        assert!(beta_reply(&installed, &root, origin, "identity:").unwrap() == old);
        assert!(run("identity:").unwrap() == old);
    }

    #[test]
    fn wrapped_keys_are_scoped_immutable_and_checked() {
        let root = scratch();
        let app = scratch();
        let origin = "https://first.invalid";
        let run = |cmd: &str| beta_reply(&app, &root, origin, cmd);
        assert!(run("keys:load").is_err());
        let pending = run("identity:").unwrap();
        assert!(run("identity:bind").unwrap() == pending);
        assert!(run("identity:").unwrap() == pending);
        assert_eq!(run("keys:load").unwrap(), "keys:data:");
        let value = format!("mc1.{}", "A".repeat(80));
        let add = format!("keys:add:2:{value}");
        assert_eq!(run(&add).unwrap(), "keys:ok:2");
        assert!(run(&add).is_ok());
        assert!(run(&add.replace('A', "B")).is_err());
        assert!(run(&format!("keys:add:../2:{value}")).is_err());
        assert!(run("keys:add:2:invalid").is_err());
        assert_eq!(run("keys:load").unwrap(), format!("keys:data:2:{value}"));
        let keys = root.join(sha256(origin.as_bytes()).unwrap()).join("keys");
        let bytes = fs::read(keys.join("2.bin")).unwrap();
        assert!(
            !bytes
                .windows(value.len())
                .any(|part| part == value.as_bytes())
        );
        fs::write(keys.join("3.bin"), bytes).unwrap();
        assert!(run("keys:load").is_err());
    }
}
