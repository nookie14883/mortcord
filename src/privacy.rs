//! Windows desktop uses per-user DPAPI. No machine serials or global identifiers.
use std::fs::{self, File};
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

#[cfg(windows)]
fn protect(data: &[u8], encrypt: bool) -> io::Result<Vec<u8>> {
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
pub fn identity(folder: &Path, index: usize, legacy: &str) -> io::Result<String> {
    use windows_sys::Win32::Security::Cryptography::{
        BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
    };
    let path = folder.join(format!("profile-{}.bin", index + 1));
    fn valid(text: &str, len: usize) -> bool {
        text.len() == len && text.bytes().all(|b| b.is_ascii_hexdigit())
    }
    if !path.try_exists()? {
        let mut bytes = [0u8; 40];
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status < 0 {
            return Err(io::Error::other("Не удалось создать ключ профиля"));
        }
        let key = if valid(legacy, 64) {
            legacy.to_owned()
        } else {
            hex(&bytes[..32])
        };
        // The visible profile number is independent of the private key.
        let profile = format!("{}:{}", key, hex(&bytes[32..]));
        write_new(&path, |f| f.write_all(&protect(profile.as_bytes(), true)?))?;
        return Ok(profile);
    }
    let profile = String::from_utf8(protect(&fs::read(path)?, false)?)
        .map_err(|_| io::ErrorKind::InvalidData)?;
    if !profile
        .split_once(':')
        .is_some_and(|(key, id)| valid(key, 64) && valid(id, 16))
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(profile)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn protected_identity_survives_restart_and_corruption_does_not_replace_it() {
        let folder = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "privacy-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
        fs::create_dir(&folder).unwrap();
        let legacy = "a".repeat(64);
        let one = identity(&folder, 0, &legacy).unwrap();
        assert!(one.starts_with(&legacy));
        assert!(identity(&folder, 0, "").unwrap() == one);
        assert!(identity(&folder, 1, "").unwrap() != one);
        let log = "0\t1\tregister\t".to_owned() + &legacy + "\n";
        fs::write(folder.join("mortcord.log"), &log).unwrap();
        let protected = protected_journal(&folder).unwrap();
        let encoded = fs::read_to_string(&protected).unwrap();
        assert!(!encoded.contains(&legacy));
        assert!(decode_record(&encoded).unwrap() == log);
        assert!(decode_record(encoded.trim()).is_err());
        assert!(crate::Engine::open(&protected).is_ok());
        fs::write(folder.join("profile-1.bin"), b"invalid").unwrap();
        assert!(identity(&folder, 0, "").is_err());
    }
}
