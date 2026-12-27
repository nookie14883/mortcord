//! Проверка установленной службы перед чтением конфигурации и открытием API.
//! Права задаёт администратор. При расхождении служба ничего не исправляет сама.
use std::ffi::c_void;
use std::fs::File;
use std::io;
use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::{
    Win32::{
        Foundation::{CloseHandle, LocalFree},
        Security::{Authorization::*, *},
        Storage::FileSystem::{
            DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_EXECUTE,
            FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_READ_ATTRIBUTES, READ_CONTROL,
        },
        System::{
            SystemServices::{ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE},
            Threading::{GetCurrentProcess, OpenProcessToken},
        },
    },
    core::w,
};

struct Local(*mut c_void);
impl Drop for Local {
    fn drop(&mut self) {
        // SAFETY: только буферы, выделенные Win32 и переданные во владение вызывающему.
        unsafe { LocalFree(self.0) };
    }
}

fn require(valid: bool) -> io::Result<()> {
    valid
        .then_some(())
        .ok_or(io::ErrorKind::PermissionDenied.into())
}

const SID_WORDS: usize = SECURITY_MAX_SID_SIZE as usize / 4;
struct ServiceSid([u32; SID_WORDS]);

impl ServiceSid {
    fn current() -> io::Result<Self> {
        let mut service = Self([0; SID_WORDS]);
        let mut size = SECURITY_MAX_SID_SIZE;
        let mut domain = [0u16; 256];
        let mut len = domain.len() as u32;
        let mut kind = 0;
        let mut token = null_mut();
        // SAFETY: размеры SID указаны в байтах, домена — в элементах UTF-16.
        // Буфер TokenUser выровнен под TOKEN_USER и вмещает максимальный SID.
        unsafe {
            if LookupAccountNameW(
                null(),
                w!("NT SERVICE\\MortcordBeta"),
                service.0.as_mut_ptr().cast(),
                &mut size,
                domain.as_mut_ptr(),
                &mut len,
                &mut kind,
            ) == 0
                || OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0
            {
                return Err(io::Error::last_os_error());
            }
            let mut user = [0usize;
                (size_of::<TOKEN_USER>() + SECURITY_MAX_SID_SIZE as usize)
                    .div_ceil(size_of::<usize>())];
            let valid = IsTokenRestricted(token) != 0
                && GetTokenInformation(
                    token,
                    TokenUser,
                    user.as_mut_ptr().cast(),
                    size_of_val(&user) as u32,
                    &mut size,
                ) != 0
                && EqualSid(
                    (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid,
                    service.ptr(),
                ) != 0;
            CloseHandle(token);
            require(valid)?;
        }
        Ok(service)
    }

    fn ptr(&self) -> PSID {
        self.0.as_ptr().cast_mut().cast()
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Area {
    Root,
    Program,
    State,
}

fn trusted_admin(sid: PSID) -> bool {
    // SAFETY: получаем SID из проверенного дескриптора Windows либо его ACL.
    unsafe {
        IsWellKnownSid(sid, WinLocalSystemSid) != 0
            || IsWellKnownSid(sid, WinBuiltinAdministratorsSid) != 0
    }
}

impl ServiceSid {
    fn check(&self, descriptor: &Local, area: Area) -> io::Result<()> {
        let mut owner = null_mut();
        let mut acl = null_mut();
        let (mut present, mut defaulted) = (0, 0);
        let (mut flags, mut revision) = (0, 0);
        // SAFETY: дескриптор Windows владеет owner и acl до конца проверки.
        // GetAce возвращает выровненные записи внутри ACL, включая унаследованные.
        unsafe {
            require(
                !descriptor.0.is_null()
                    && GetSecurityDescriptorOwner(descriptor.0, &mut owner, &mut defaulted) != 0
                    && !owner.is_null()
                    && IsValidSid(owner) != 0
                    && (trusted_admin(owner)
                        || (area == Area::State && EqualSid(owner, self.ptr()) != 0)),
            )?;
            if area == Area::Root {
                require(
                    GetSecurityDescriptorControl(descriptor.0, &mut flags, &mut revision) != 0
                        && flags & SE_DACL_PROTECTED != 0,
                )?;
            }
            require(
                GetSecurityDescriptorDacl(descriptor.0, &mut present, &mut acl, &mut defaulted)
                    != 0
                    && present != 0
                    && !acl.is_null()
                    && IsValidAcl(acl) != 0
                    && (*acl).AceCount != 0,
            )?;
            let mut allowed = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
            if area == Area::State {
                allowed |= FILE_GENERIC_WRITE | DELETE;
            }
            for index in 0..u32::from((*acl).AceCount) {
                let mut raw = null_mut();
                require(GetAce(acl, index, &mut raw) != 0 && !raw.is_null())?;
                let header = &*raw.cast::<ACE_HEADER>();
                if u32::from(header.AceType) == ACCESS_DENIED_ACE_TYPE {
                    continue;
                }
                // Только стандартный разрешающий ACE. SID начинается с 8 байт
                // фиксированной части, затем идут 32-битные подчинённые RID.
                let start = std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart);
                let length = usize::from(header.AceSize);
                require(
                    u32::from(header.AceType) == ACCESS_ALLOWED_ACE_TYPE && length >= start + 8,
                )?;
                let sid = raw.byte_add(start);
                let count = usize::from(*sid.cast::<u8>().add(1));
                require(length == start + 8 + count * 4 && IsValidSid(sid) != 0)?;
                let mask = (*raw.cast::<ACCESS_ALLOWED_ACE>()).Mask;
                require(
                    trusted_admin(sid) || (EqualSid(sid, self.ptr()) != 0 && mask & !allowed == 0),
                )?;
            }
        }
        Ok(())
    }

    fn inspect(&self, path: &Path, area: Area) -> io::Result<()> {
        self.check(&Self::descriptor(path)?, area)
    }

    fn descriptor(path: &Path) -> io::Result<Local> {
        let file = File::options()
            .access_mode(READ_CONTROL | FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        require(!crate::files::linked(&file.metadata()?))?;
        let mut raw = null_mut();
        // SAFETY: дескриптор файла жив, Windows выделяет отдельную копию данных.
        let error = unsafe {
            GetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
                &mut raw,
            )
        };
        if error != 0 {
            return Err(io::Error::from_raw_os_error(error as i32));
        }
        Ok(Local(raw))
    }
}

pub(super) fn verify(root: &Path, exe: &Path) -> io::Result<()> {
    let sid = ServiceSid::current()?;
    sid.inspect(root, Area::Root)?;
    sid.inspect(exe, Area::Program)?;
    sid.inspect(&root.join("owner.sha256"), Area::Program)?;
    sid.inspect(&root.join("state"), Area::State)?;
    for (name, area) in [
        ("route.host", Area::Program),
        ("state/protection.check", Area::State),
        ("state/mortcord.secure", Area::State),
        ("state/attachments", Area::State),
        ("state/route.status", Area::State),
    ] {
        let path = root.join(name);
        if path.try_exists()? {
            sid.inspect(&path, area)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Проверяем настоящие дескрипторы Windows в памяти без изменения прав на ПК.
    fn allowed(sddl: &str, area: Area) -> bool {
        let policy = ServiceSid({
            let mut sid = [0; SID_WORDS];
            // Синтетический S-1-5-80-1-2-3-4-5.
            sid[..8].copy_from_slice(&[0x0601, 0x05000000, 80, 1, 2, 3, 4, 5]);
            sid
        });
        let text = sddl.encode_utf16().chain([0]).collect::<Vec<_>>();
        let mut raw = null_mut();
        // SAFETY: текст завершается нулём, Local владеет созданным дескриптором.
        unsafe {
            assert_ne!(
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    text.as_ptr(),
                    SDDL_REVISION_1,
                    &mut raw,
                    null_mut()
                ),
                0
            );
        }
        policy.check(&Local(raw), area).is_ok()
    }

    #[test]
    fn requires_specific_principals_and_protected_root() {
        let root = "O:BAD:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;S-1-5-80-1-2-3-4-5)";
        assert!(allowed(root, Area::Root));
        assert!(!allowed(&root.replace("D:P", "D:"), Area::Root));
        assert!(allowed(&root.replace("D:P", "D:"), Area::Program));
        assert!(!allowed(&root.replace("O:BA", "O:BU"), Area::Root));
        assert!(!allowed(&root.replace("4-5", "4-6"), Area::Root));
        for extra in ["(A;;FR;;;WD)", "(A;OICIIO;FR;;;BU)", "(A;;FW;;;AU)"] {
            assert!(!allowed(&format!("{root}{extra}"), Area::Root));
        }
        for missing in ["O:SY", "O:SYD:", "O:SYD:NO_ACCESS_CONTROL"] {
            assert!(!allowed(missing, Area::State));
        }
    }

    #[test]
    fn reads_descriptor_from_running_executable_and_parent() {
        let exe = std::env::current_exe().unwrap();
        for path in [exe.as_path(), exe.parent().unwrap()] {
            let descriptor = ServiceSid::descriptor(path).unwrap();
            assert!(!descriptor.0.is_null());
        }
    }

    #[test]
    fn service_can_modify_only_state_and_cannot_grant_permissions() {
        let state = "O:S-1-5-80-1-2-3-4-5D:(A;ID;FA;;;SY)(A;ID;0x1301bf;;;S-1-5-80-1-2-3-4-5)";
        assert!(allowed(&state.replace(";ID;", ";;"), Area::State));
        assert!(allowed(state, Area::State));
        assert!(!allowed(&format!("{state}(A;ID;FR;;;BU)"), Area::State));
        assert!(!allowed(state, Area::Program));
        assert!(!allowed(&state.replace("0x1301bf", "FA"), Area::State));
        assert!(!allowed(&state.replace("0x1301bf", "WD"), Area::State));
        assert!(!allowed(
            &state.replace("O:S-1-5-80-1-2-3-4-5", "O:BA"),
            Area::Program
        ));
    }
}
