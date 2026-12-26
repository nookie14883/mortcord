//! Синхронно скачивает в память один публичный EXE. Сверку SHA-256 делает вызывающий код.
use std::{
    ffi::c_void,
    ptr::{null, null_mut},
    time::{Duration, Instant},
};
use windows_sys::{Win32::Networking::WinHttp::*, core::w};

const GITHUB: &str = "github.com";
const ASSETS: &str = "release-assets.githubusercontent.com";
const LIMIT: usize = 16 * 1024 * 1024;
const NETWORK: &str = "Не удалось получить обновление с GitHub";
const LENGTH: &str = "Размер обновления не совпадает с релизом";
const REDIRECT: &str = "Недопустимый адрес загрузки GitHub";
const CANCELLED: &str = "Загрузка отменена";
type Result<T> = std::result::Result<T, &'static str>;

pub(super) fn valid_version(version: &str) -> bool {
    let mut parts = version.split('.');
    (0..3).all(|_| {
        parts.next().is_some_and(|s| {
            (1..=6).contains(&s.len())
                && (s == "0" || !s.starts_with('0'))
                && s.bytes().all(|b| b.is_ascii_digit())
        })
    }) && parts.next().is_none()
}

fn asset_path(location: &str) -> Result<&str> {
    // В WinHttpConnect уходит константа ASSETS. Подписанный путь передаём
    // только как имя объекта, не разбираем токены и не выводим URL в ошибки.
    let path = location
        .strip_prefix("https://")
        .and_then(|s| s.strip_prefix(ASSETS))
        .ok_or(REDIRECT)?;
    if !path.starts_with("/github-production-release-asset/")
        || !path
            .bytes()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b'\\' | b'#' | b'"'))
        || path
            .split('?')
            .next()
            .unwrap()
            .split('/')
            .any(|p| matches!(p, "." | ".."))
    {
        return Err(REDIRECT);
    }
    Ok(path)
}

struct Handle(*mut c_void);

impl Drop for Handle {
    fn drop(&mut self) {
        // Синхронные запросы завершены, дочерние дескрипторы закрываются первыми.
        unsafe { WinHttpCloseHandle(self.0) };
    }
}

impl Handle {
    fn checked(raw: *mut c_void) -> Result<Self> {
        if raw.is_null() {
            Err(NETWORK)
        } else {
            Ok(Self(raw))
        }
    }

    fn option(&self, key: u32, value: u32) -> Result<()> {
        // Используем только параметры WinHTTP типа DWORD.
        if unsafe { WinHttpSetOption(self.0, key, (&raw const value).cast(), 4) } == 0 {
            return Err(NETWORK);
        }
        Ok(())
    }

    fn header<const N: usize>(&self, key: u32) -> Result<String> {
        let mut buf = [0u16; N];
        let mut len = size_of_val(&buf) as u32;
        // До вызова len задаёт ёмкость в байтах, после — длину без завершающего NUL.
        if unsafe {
            WinHttpQueryHeaders(
                self.0,
                key,
                null(),
                buf.as_mut_ptr().cast(),
                &mut len,
                null_mut(),
            )
        } == 0
            || !len.is_multiple_of(2)
            || len as usize > size_of_val(&buf)
        {
            return Err(NETWORK);
        }
        String::from_utf16(&buf[..len as usize / 2]).map_err(|_| NETWORK)
    }

    fn read(&self, buf: &mut [u8]) -> Result<usize> {
        let mut n = 0;
        if unsafe { WinHttpReadData(self.0, buf.as_mut_ptr().cast(), buf.len() as u32, &mut n) }
            == 0
        {
            return Err(NETWORK);
        }
        Ok(n as usize)
    }
}

fn body(
    size: usize,
    mut read: impl FnMut(&mut [u8]) -> Result<usize>,
    check: impl Fn(usize) -> Result<()>,
) -> Result<Vec<u8>> {
    let mut data = Vec::with_capacity(size);
    let mut chunk = [0; 32 * 1024];
    loop {
        let n = read(&mut chunk)?;
        if n == 0 {
            if data.len() != size {
                return Err(LENGTH);
            }
            // Сигнализируем 100% только после EOF, с последней проверкой отмены.
            check(size)?;
            return Ok(data);
        }
        if n > chunk.len() || n > size - data.len() {
            return Err(LENGTH);
        }
        data.extend_from_slice(&chunk[..n]);
        if data.len() < size {
            check(data.len())?;
        }
    }
}

pub(super) fn download(
    version: &str,
    size: usize,
    progress: impl Fn(usize) -> bool,
) -> Result<Vec<u8>> {
    if !valid_version(version) {
        return Err("Неверная версия обновления");
    }
    let path = format!(
        "/nookie14883/mortcord/releases/download/v{version}/Mortcord-{version}-win-x64.exe"
    );
    transfer(path, size, progress)
}

fn transfer(mut path: String, size: usize, progress: impl Fn(usize) -> bool) -> Result<Vec<u8>> {
    if !(1..=LIMIT).contains(&size) {
        return Err("Неверный размер обновления");
    }
    let started = Instant::now();
    let check = |received| {
        if !progress(received) {
            Err(CANCELLED)
        } else if started.elapsed() > Duration::from_secs(120) {
            Err("Истекло время загрузки обновления")
        } else {
            Ok(())
        }
    };
    check(0)?;
    // Системный прокси и штатная проверка сертификатов Windows.
    let session = Handle::checked(unsafe {
        WinHttpOpen(
            w!("Mortcord"),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            null(),
            null(),
            0,
        )
    })?;
    if unsafe { WinHttpSetTimeouts(session.0, 5_000, 10_000, 10_000, 15_000) } == 0 {
        return Err(NETWORK);
    }
    let mut host = GITHUB;
    loop {
        let hostname = super::wide(host.as_ref());
        let object = super::wide(path.as_ref());
        let connection = Handle::checked(unsafe {
            WinHttpConnect(session.0, hostname.as_ptr(), INTERNET_DEFAULT_HTTPS_PORT, 0)
        })?;
        let request = Handle::checked(unsafe {
            WinHttpOpenRequest(
                connection.0,
                w!("GET"),
                object.as_ptr(),
                null(),
                null(),
                null(),
                WINHTTP_FLAG_SECURE,
            )
        })?;
        request.option(
            WINHTTP_OPTION_DISABLE_FEATURE,
            WINHTTP_DISABLE_AUTHENTICATION | WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_REDIRECTS,
        )?;
        request.option(
            WINHTTP_OPTION_AUTOLOGON_POLICY,
            WINHTTP_AUTOLOGON_SECURITY_LEVEL_HIGH,
        )?;
        if unsafe { WinHttpSendRequest(request.0, null(), 0, null(), 0, 0, 0) } == 0
            || unsafe { WinHttpReceiveResponse(request.0, null_mut()) } == 0
        {
            return Err(NETWORK);
        }
        check(0)?;
        match request.header::<8>(WINHTTP_QUERY_STATUS_CODE)?.as_str() {
            "200" => {
                if request.header::<32>(WINHTTP_QUERY_CONTENT_LENGTH)? != size.to_string() {
                    return Err(LENGTH);
                }
                return body(size, |buf| request.read(buf), check);
            }
            "301" | "302" | "303" | "307" | "308" if host == GITHUB => {
                path = asset_path(&request.header::<8192>(WINHTTP_QUERY_LOCATION)?)?.to_owned();
                host = ASSETS;
            }
            "404" => return Err("Файл обновления не найден в релизе GitHub"),
            _ => return Err(NETWORK),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, io::Read};

    #[test]
    fn version_size_and_cancellation_are_checked_before_connecting() {
        assert!(valid_version("0.6.0") && valid_version("999999.0.12"));
        for bad in [
            "",
            "1.2",
            "1.2.",
            "1.2.3.4",
            "01.2.3",
            "v1.2.3",
            "1.2.+3",
            "1.٢.3",
            "1.2.3/..",
            "1.2.3\0",
            "1.2.1000000",
        ] {
            assert!(!valid_version(bad));
        }
        for size in [0, LIMIT + 1, usize::MAX] {
            assert!(download("0.6.0", size, |_| panic!()).is_err());
        }
        assert_eq!(download("0.6.0", LIMIT, |_| false), Err(CANCELLED));
    }

    #[test]
    fn redirects_cannot_change_scheme_authority_or_asset_path() {
        let path = "/github-production-release-asset/1/asset?sig=example%2B%3D&x=1";
        assert_eq!(asset_path(&format!("https://{ASSETS}{path}")), Ok(path));
        for bad in [
            format!("http://{ASSETS}{path}"),
            format!("https://{ASSETS}:80{path}"),
            format!("https://{ASSETS}.invalid{path}"),
            format!("https://{ASSETS}@example.invalid{path}"),
            format!("https://x@{ASSETS}{path}"),
            format!("https://{ASSETS}//example.invalid"),
            format!("https://{ASSETS}{path}\r\nX: y"),
            format!("https://{ASSETS}{path}#x"),
            format!("https://{ASSETS}/github-production-release-asset/../other"),
        ] {
            assert_eq!(asset_path(&bad), Err(REDIRECT));
        }
    }

    #[test]
    fn body_checks_actual_length_and_can_abort_between_reads() {
        let bytes = vec![1u8; 50_000];
        for size in [bytes.len() - 1, bytes.len() + 1] {
            let mut input = bytes.as_slice();
            assert_eq!(
                body(size, |buf| Ok(input.read(buf).unwrap()), |_| Ok(())),
                Err(LENGTH)
            );
        }
        let mut input = bytes.as_slice();
        let last = Cell::new(0);
        let full = body(
            bytes.len(),
            |buf| Ok(input.read(buf).unwrap()),
            |n| {
                assert!(last.replace(n) < n && n <= bytes.len());
                Ok(())
            },
        )
        .unwrap();
        assert!(full == bytes && last.get() == bytes.len());
        let mut input = bytes.as_slice();
        assert_eq!(
            body(
                bytes.len(),
                |buf| Ok(input.read(buf).unwrap()),
                |_| Err(CANCELLED)
            ),
            Err(CANCELLED)
        );
        assert!(!input.is_empty());
    }

    #[test]
    #[ignore = "Ручная проверка WinHTTP на публичном ZIP Mortcord v0.5.0"]
    fn published_zip() {
        let path = "/nookie14883/mortcord/releases/download/v0.5.0/Mortcord-0.5.0-win-x64.zip";
        let expected = "53b820ae40dab464bae3eb187330819477f6853150292d8c4e1d8e6cd86a117b";
        let bytes = transfer(path.into(), 507_713, |_| true).unwrap();
        assert_eq!(crate::privacy::sha256(&bytes).unwrap(), expected);
    }

    #[test]
    #[ignore = "Только вручную после публикации EXE на GitHub"]
    fn published_executable() {
        let version = std::env::var("MORTCORD_TEST_VERSION").unwrap();
        let size = std::env::var("MORTCORD_TEST_SIZE")
            .unwrap()
            .parse()
            .unwrap();
        let expected = std::env::var("MORTCORD_TEST_SHA256").unwrap();
        let bytes = download(&version, size, |_| true).unwrap();
        assert!(bytes.len() == size && bytes.starts_with(b"MZ"));
        assert!(
            crate::privacy::sha256(&bytes)
                .unwrap()
                .eq_ignore_ascii_case(&expected)
        );
    }
}
