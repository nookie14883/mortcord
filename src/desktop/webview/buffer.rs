//! One native BGRA mapping per generation. WebView2 exposes only a read-only
//! view of it to the main document. The owner waits for the frame ACK before reuse.
use super::{
    E_ACCESSDENIED, E_INVALIDARG, E_POINTER, ENV, GUID, HRESULT, IUnknown_Vtbl, PCWSTR, Raw, View,
    check, null_mut, trusted_page, wide, with_controller,
};

const ENVIRONMENT12: GUID = GUID::from_u128(0xf503db9b_739f_48dd_b151_fdfcf253f54e);
const VIEW17: GUID = GUID::from_u128(0x702e75d4_fd44_434d_9d70_1a68a6b1192a);
const READ_ONLY: i32 = 0;
const MAX_BYTES: usize = 2560 * 1440 * 4;

#[repr(C)]
struct Environment12 {
    base: IUnknown_Vtbl,
    _environment_1_to_11: [usize; 21],
    create_shared: unsafe extern "system" fn(Raw, u64, *mut Raw) -> HRESULT,
}

#[repr(C)]
struct View17 {
    base: IUnknown_Vtbl,
    _view_1_to_16: [usize; 113],
    post_shared: unsafe extern "system" fn(Raw, Raw, i32, PCWSTR) -> HRESULT,
}

#[repr(C)]
struct SharedBuffer {
    base: IUnknown_Vtbl,
    size: unsafe extern "system" fn(Raw, *mut u64) -> HRESULT,
    buffer: unsafe extern "system" fn(Raw, *mut *mut u8) -> HRESULT,
    _stream_and_handle: [usize; 2],
    close: unsafe extern "system" fn(Raw) -> HRESULT,
}

// Each successful COM getter or QueryInterface transfers one reference.
struct Owned(Raw);

impl Owned {
    fn new(ptr: Raw) -> Result<Self, HRESULT> {
        if ptr.is_null() {
            Err(E_POINTER)
        } else {
            Ok(Self(ptr))
        }
    }

    unsafe fn query(ptr: Raw, iid: &GUID) -> Result<Self, HRESULT> {
        if ptr.is_null() {
            return Err(E_POINTER);
        }
        let mut out = null_mut();
        unsafe {
            let api = &**ptr.cast::<*const IUnknown_Vtbl>();
            check((api.QueryInterface)(ptr, iid, &mut out))?;
        }
        Self::new(out)
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            ((**self.0.cast::<*const IUnknown_Vtbl>()).Release)(self.0);
        }
    }
}

pub(in crate::desktop) struct Shared {
    object: Owned,
    data: *mut u8,
    len: usize,
}

impl Shared {
    pub(in crate::desktop) fn new(len: usize) -> Result<Self, HRESULT> {
        if len == 0 || len > MAX_BYTES || !len.is_multiple_of(4) {
            return Err(E_INVALIDARG);
        }
        unsafe {
            let environment = Owned::query(ENV.get(), &ENVIRONMENT12)?;
            let api = &**environment.0.cast::<*const Environment12>();
            let mut raw = null_mut();
            check((api.create_shared)(environment.0, len as u64, &mut raw))?;
            let mut shared = Self {
                object: Owned::new(raw)?,
                data: null_mut(),
                len,
            };
            let methods = &**raw.cast::<*const SharedBuffer>();
            let mut size = 0;
            check((methods.size)(raw, &mut size))?;
            if size != len as u64 {
                return Err(E_INVALIDARG);
            }
            check((methods.buffer)(raw, &mut shared.data))?;
            if shared.data.is_null() {
                return Err(E_POINTER);
            }
            Ok(shared)
        }
    }

    pub(in crate::desktop) fn bytes(&mut self) -> &mut [u8] {
        // The mapping stays open for this borrow and never leaves the UI thread.
        unsafe { std::slice::from_raw_parts_mut(self.data, self.len) }
    }

    pub(in crate::desktop) fn send(&self, id: u32, generation: u32) -> Result<(), HRESULT> {
        let mut result = Err(E_POINTER);
        with_controller(|ptr, controller| unsafe {
            let mut raw = null_mut();
            result = check((controller.view)(ptr, &mut raw))
                .and_then(|_| Owned::new(raw))
                .and_then(|view| {
                    let methods = &**view.0.cast::<*const View>();
                    if !trusted_page(view.0, methods.source) {
                        return Err(E_ACCESSDENIED);
                    }
                    let target = Owned::query(view.0, &VIEW17)?;
                    let api = &**target.0.cast::<*const View17>();
                    let json = metadata(id, generation);
                    check((api.post_shared)(
                        target.0,
                        self.object.0,
                        READ_ONLY,
                        json.as_ptr(),
                    ))
                });
        });
        result
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        unsafe {
            let raw = self.object.0;
            ((**raw.cast::<*const SharedBuffer>()).close)(raw);
        }
    }
}

fn metadata(id: u32, generation: u32) -> Vec<u16> {
    wide(format!(r#"{{"kind":"mortcord-screen","id":{id},"generation":{generation}}}"#).as_ref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::{offset_of, size_of};

    #[test]
    fn shared_buffer_vtables_match_webview2_sdk() {
        let slot = size_of::<usize>();
        assert_eq!(offset_of!(Environment12, create_shared), 24 * slot);
        assert_eq!(offset_of!(View17, post_shared), 116 * slot);
        assert_eq!(offset_of!(SharedBuffer, size), 3 * slot);
        assert_eq!(offset_of!(SharedBuffer, buffer), 4 * slot);
        assert_eq!(offset_of!(SharedBuffer, close), 7 * slot);
        assert_eq!(READ_ONLY, 0);
    }

    #[test]
    fn reject_invalid_bgra_sizes_and_missing_environment() {
        for len in [0, 3, MAX_BYTES + 4, usize::MAX] {
            assert!(matches!(Shared::new(len), Err(E_INVALIDARG)));
        }
        assert!(matches!(Shared::new(MAX_BYTES), Err(E_POINTER)));
    }

    #[test]
    fn metadata_contains_only_numeric_identifiers() {
        let text = String::from_utf16(&metadata(7, u32::MAX)).unwrap();
        assert_eq!(
            text,
            "{\"kind\":\"mortcord-screen\",\"id\":7,\"generation\":4294967295}\0"
        );
    }
}
