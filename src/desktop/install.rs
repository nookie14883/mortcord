//! Установка только после подтверждения в окне. Пути вычисляются из текущего EXE.
use super::wide;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::Command,
    ptr::null_mut,
};
use windows_sys::{Win32::Storage::FileSystem::*, core::w};

const WRITE_ERROR: &str = "Не удалось обновить Mortcord. Проверьте доступ на запись в папку приложения и повторите попытку.";
const INVALID: &str = "Не удалось проверить версию Mortcord.exe. Установка отменена.";
const ROLLBACK: &str = "Не удалось восстановить EXE. Закройте приложение и верните прежний Mortcord.exe из файла .bak.";

pub(super) fn destination() -> Option<PathBuf> {
    if cfg!(debug_assertions) || crate::endpoint().is_none() {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    if !exe.file_name()?.eq_ignore_ascii_case("Mortcord.exe")
        || super::data_dir(&exe) != dir.join("data/beta")
        || fs::symlink_metadata(&exe).ok()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return None;
    }
    Some(exe)
}

pub(super) fn x64(bytes: &[u8]) -> bool {
    if !bytes.starts_with(b"MZ") || bytes.len() < 64 {
        return false;
    }
    let offset = u32::from_le_bytes(bytes[60..64].try_into().unwrap()) as usize;
    let Some(pe) = bytes.get(offset..) else {
        return false;
    };
    if offset < 64 || pe.len() < 26 || !pe.starts_with(b"PE\0\0\x64\x86") {
        return false;
    }
    // COFF: исполняемый образ без признака DLL, заголовок PE32+ и таблица секций.
    let word = |i: usize| u16::from_le_bytes([pe[i], pe[i + 1]]);
    let sections = usize::from(word(6));
    let optional = usize::from(word(20));
    const EXECUTABLE: u16 = 0x0002;
    const DLL: u16 = 0x2000;
    word(22) & (EXECUTABLE | DLL) == EXECUTABLE
        && word(24) == 0x020b
        && optional >= 112
        && sections > 0
        && pe.len() >= 24 + optional + 40 * sections
}

// Проверяем ресурсы, добавленные build.rs, без загрузки EXE как библиотеки.
fn matches_version(path: &Path, version: &str) -> bool {
    let path = wide(path.as_os_str());
    unsafe {
        let size = GetFileVersionInfoSizeW(path.as_ptr(), null_mut());
        if !(1..=128 * 1024).contains(&size) {
            return false;
        }
        let mut data = vec![0u32; (size as usize).div_ceil(4)];
        if GetFileVersionInfoW(path.as_ptr(), 0, size, data.as_mut_ptr().cast()) == 0 {
            return false;
        }
        for (field, expected) in [
            (w!("\\StringFileInfo\\040904B0\\ProductName"), "Mortcord"),
            (w!("\\StringFileInfo\\040904B0\\FileVersion"), version),
        ] {
            let mut value = null_mut();
            let mut length = 0;
            let expected = wide(expected.as_ref());
            if VerQueryValueW(data.as_ptr().cast(), field, &mut value, &mut length) == 0
                || value.is_null()
                || length as usize != expected.len()
                || std::slice::from_raw_parts(value.cast::<u16>(), expected.len()) != expected
            {
                return false;
            }
        }
        true
    }
}

// Не используем REPLACE_EXISTING. Существующую копию или чужой файл не перезаписываем.
fn move_new(from: &Path, to: &Path) -> bool {
    let from = wide(from.as_os_str());
    let to = wide(to.as_os_str());
    unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) != 0 }
}

// Держать дескриптор до конца проверки и использования EXE или DLL.
pub(super) fn open_locked(path: &Path) -> io::Result<File> {
    let file = File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

fn locked_copy(path: &Path, expected: &[u8]) -> io::Result<File> {
    let mut file = open_locked(path)?;
    if file.metadata()?.len() != expected.len() as u64 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    // Проверенный EXE уже в памяти. Сверяем файл под блокировкой без второй копии.
    let mut buffer = [0; 32 * 1024];
    for part in expected.chunks(buffer.len()) {
        let chunk = &mut buffer[..part.len()];
        file.read_exact(chunk)?;
        if chunk != part {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    Ok(file)
}

fn replace(
    exe: &Path,
    stage: &Path,
    backup: &Path,
    bytes: &[u8],
    launch: impl FnOnce() -> io::Result<()>,
) -> Result<(), &'static str> {
    if !move_new(exe, backup) {
        return Err(WRITE_ERROR);
    }
    if move_new(stage, exe) {
        // Между повторной сверкой байтов и запуском запрещаем запись и смену файла.
        if locked_copy(exe, bytes).and_then(|_lock| launch()).is_ok() {
            return Ok(());
        }
        if !move_new(exe, stage) {
            return Err(ROLLBACK);
        }
    }
    if !move_new(backup, exe) {
        return Err(ROLLBACK);
    }
    Err("Не удалось запустить обновление. Прежняя версия восстановлена.")
}

pub(super) fn apply(version: &str, bytes: &[u8]) -> Result<(), &'static str> {
    let exe = destination().ok_or(WRITE_ERROR)?;
    let installed = env!("CARGO_PKG_VERSION");
    if !matches_version(&exe, installed) {
        return Err(INVALID);
    }
    let pid = std::process::id();
    let stage = exe.with_file_name(format!("Mortcord-{pid}.part"));
    let backup = exe.with_file_name(format!("Mortcord-{installed}-{pid}.bak"));
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(&stage)
        .map_err(|_| WRITE_ERROR)?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = if written.is_err() {
        Err(WRITE_ERROR)
    } else if !locked_copy(&stage, bytes).is_ok_and(|_lock| matches_version(&stage, version)) {
        Err(INVALID)
    } else {
        replace(&exe, &stage, &backup, bytes, || {
            Command::new(&exe)
                .arg("--after-update")
                .arg(pid.to_string())
                .spawn()?;
            Ok(())
        })
    };
    if result.is_err() && result != Err(ROLLBACK) {
        let _ = fs::remove_file(stage);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn test_dir(case: &str) -> PathBuf {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .canonicalize()
            .unwrap();
        let target = root.join("target").canonicalize().unwrap();
        assert_eq!(target.parent(), Some(root.as_path()));
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        // Parallel tests may observe the same Windows clock tick.
        let dir = target.join(format!("test-update-{case}-{}-{nonce}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn requires_a_complete_x64_executable_header() {
        let mut bytes = vec![0; 64 + 24 + 112 + 40];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[60] = 64;
        bytes[64..70].copy_from_slice(b"PE\0\0\x64\x86");
        bytes[70] = 1; // одна секция
        bytes[84] = 112;
        bytes[86] = 2;
        bytes[88..90].copy_from_slice(&0x020bu16.to_le_bytes());
        assert!(x64(&bytes));
        for end in 0..bytes.len() {
            assert!(!x64(&bytes[..end]));
        }
        for (index, value) in [(70, 0), (86, 0), (87, 0x20), (89, 1), (63, 0xff)] {
            let mut other = bytes.clone();
            other[index] = value;
            assert!(!x64(&other));
        }
    }

    #[test]
    fn locked_copy_checks_length_and_partial_last_block() {
        let dir = test_dir("blocks");
        let path = dir.join("synthetic.part");
        let mut bytes = vec![0x5a; 64 * 1024 + 3];
        fs::write(&path, &bytes).unwrap();
        drop(locked_copy(&path, &bytes).unwrap());
        for index in [0, 32 * 1024 - 1, 32 * 1024, bytes.len() - 1] {
            bytes[index] ^= 1;
            assert!(locked_copy(&path, &bytes).is_err());
            bytes[index] ^= 1;
        }
        assert!(locked_copy(&path, &bytes[1..]).is_err());
        bytes.push(0x5a);
        assert!(locked_copy(&path, &bytes).is_err());
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn verified_file_stays_readable_but_locked_until_release() {
        let dir = test_dir("lock");
        let path = dir.join("synthetic.part");
        fs::write(&path, b"test").unwrap();
        let lock = locked_copy(&path, b"test").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"test");
        assert!(File::options().write(true).open(&path).is_err());
        assert!(!move_new(&path, &dir.join("moved.part")));
        drop(lock);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn collision_failure_tampering_and_success() {
        let dir = test_dir("replace");
        let exe = dir.join("Mortcord.exe");
        let stage = dir.join("new.part");
        let backup = dir.join("saved.bak");
        fs::write(&exe, b"old").unwrap();
        fs::write(&stage, b"new").unwrap();
        fs::write(&backup, b"existing").unwrap();
        assert!(replace(&exe, &stage, &backup, b"new", || panic!()).is_err());
        assert_eq!(fs::read(&backup).unwrap(), b"existing");
        let backup = dir.join("second.bak");
        assert!(replace(&exe, &stage, &backup, b"changed", || panic!()).is_err());
        assert_eq!(fs::read(&exe).unwrap(), b"old");
        assert!(
            replace(&exe, &stage, &backup, b"new", || Err(
                io::ErrorKind::PermissionDenied.into()
            ))
            .is_err()
        );
        assert_eq!(fs::read(&exe).unwrap(), b"old");
        replace(&exe, &stage, &backup, b"new", || Ok(())).unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"new");
        assert_eq!(fs::read(&backup).unwrap(), b"old");
    }

    #[test]
    fn replace_running_process_and_launch_verified_copy() {
        // Запускаем копию самого теста в новом каталоге, без профиля и сетевых запросов.
        let exe = std::env::current_exe().unwrap();
        if exe.file_name().unwrap() != "Mortcord.exe" {
            let dir = test_dir("launch");
            let child = dir.join("Mortcord.exe");
            fs::copy(&exe, &child).unwrap();
            let status = Command::new(&child)
                .args([
                    "--exact",
                    "desktop::install::tests::replace_running_process_and_launch_verified_copy",
                ])
                .status()
                .unwrap();
            assert!(status.success());
            assert!(dir.join("old.test").is_file());
            assert!(child.is_file());
            for file in [child, dir.join("old.test")] {
                // Windows may briefly retain the image mapping after the child exits.
                for attempt in 0..=20 {
                    match fs::remove_file(&file) {
                        Ok(()) => break,
                        Err(e) if attempt < 20 && matches!(e.raw_os_error(), Some(5 | 32)) => {
                            std::thread::sleep(std::time::Duration::from_millis(100));
                        }
                        Err(e) => panic!("test executable cleanup failed: {e}"),
                    }
                }
            }
            fs::remove_dir(dir).unwrap();
            return;
        }
        let dir = exe.parent().unwrap().canonicalize().unwrap();
        assert!(
            dir.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("test-update-")
        );
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .canonicalize()
            .unwrap();
        assert_eq!(dir.parent(), Some(root.join("target").as_path()));
        let stage = dir.join("test.part");
        let backup = dir.join("old.test");
        let bytes = fs::read(&exe).unwrap();
        File::create_new(&stage).unwrap().write_all(&bytes).unwrap();
        assert!(matches_version(&stage, env!("CARGO_PKG_VERSION")));
        replace(&exe, &stage, &backup, &bytes, || {
            let result = Command::new(&exe)
                .args([
                    "--exact",
                    "desktop::install::tests::windows_resources_match_the_running_build",
                ])
                .status()?;
            assert!(result.success());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn windows_resources_match_the_running_build() {
        let exe = std::env::current_exe().unwrap();
        assert!(x64(&fs::read(&exe).unwrap()));
        assert!(!x64(b"MZ"));
        assert!(matches_version(&exe, env!("CARGO_PKG_VERSION")));
        assert!(!matches_version(&exe, "99.9.9"));
    }
}
