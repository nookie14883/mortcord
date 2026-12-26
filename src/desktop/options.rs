//! Неизменяемые параметры WebView2. Обе таблицы COM живут до выхода приложения.
use std::{ffi::c_void, ptr};
use windows_sys::{
    Win32::{
        Foundation::{E_NOINTERFACE, E_NOTIMPL, E_OUTOFMEMORY, E_POINTER, S_OK},
        System::Com::CoTaskMemAlloc,
    },
    core::{BOOL, GUID, HRESULT, IID_IUnknown, IUnknown_Vtbl, PCWSTR, PWSTR},
};

const IID_OPTIONS: GUID = GUID::from_u128(0x2fde08a8_1e9a_4766_8c05_95a9ceb9d1c5);
const IID_OPTIONS3: GUID = GUID::from_u128(0x4a5c436e_a9e3_4a2e_89c3_910d3513f5cc);
const ARGUMENTS: &str = "--disable-background-networking --disable-component-update \
    --disable-background-timer-throttling --disable-renderer-backgrounding \
    --disable-sync --metrics-recording-only --disable-breakpad --no-first-run";

type This = *mut c_void;
type GetText = unsafe extern "system" fn(This, *mut PWSTR) -> HRESULT;
type PutText = unsafe extern "system" fn(This, PCWSTR) -> HRESULT;
type GetFlag = unsafe extern "system" fn(This, *mut BOOL) -> HRESULT;
type PutFlag = unsafe extern "system" fn(This, BOOL) -> HRESULT;

#[repr(C)]
struct Options {
    base: IUnknown_Vtbl,
    arguments: GetText,
    put_arguments: PutText,
    language: GetText,
    put_language: PutText,
    version: GetText,
    put_version: PutText,
    sso: GetFlag,
    put_sso: PutFlag,
}

#[repr(C)]
struct Options3 {
    base: IUnknown_Vtbl,
    custom_crash_reporting: GetFlag,
    put_custom_crash_reporting: PutFlag,
}

const UNKNOWN: IUnknown_Vtbl = IUnknown_Vtbl {
    QueryInterface: query,
    AddRef: add_ref,
    Release: release,
};

static OPTIONS: &Options = &Options {
    base: UNKNOWN,
    arguments,
    put_arguments: read_only_text,
    language,
    put_language: read_only_text,
    version,
    put_version: read_only_text,
    sso: flag::<0>,
    put_sso: read_only_flag,
};

static OPTIONS3: &Options3 = &Options3 {
    base: UNKNOWN,
    custom_crash_reporting: flag::<1>,
    put_custom_crash_reporting: read_only_flag,
};

// Первый указатель объекта COM направлен на таблицу методов.
pub(super) fn environment_options() -> *mut c_void {
    (&raw const OPTIONS).cast_mut().cast()
}

unsafe extern "system" fn query(_: This, iid: *const GUID, out: *mut This) -> HRESULT {
    let Some(out) = (unsafe { out.as_mut() }) else {
        return E_POINTER;
    };
    *out = ptr::null_mut();
    let Some(iid) = (unsafe { iid.as_ref() }) else {
        return E_POINTER;
    };
    let matches = |id: GUID| {
        iid.data1 == id.data1
            && iid.data2 == id.data2
            && iid.data3 == id.data3
            && iid.data4 == id.data4
    };
    *out = if matches(IID_IUnknown) || matches(IID_OPTIONS) {
        environment_options()
    } else if matches(IID_OPTIONS3) {
        (&raw const OPTIONS3).cast_mut().cast()
    } else {
        return E_NOINTERFACE;
    };
    add_ref(*out);
    S_OK
}

// Статический экземпляр всегда сохраняет собственную ссылку.
extern "system" fn add_ref(_: This) -> u32 {
    2
}
extern "system" fn release(_: This) -> u32 {
    1
}
extern "system" fn read_only_text(_: This, _: PCWSTR) -> HRESULT {
    E_NOTIMPL
}
extern "system" fn read_only_flag(_: This, _: BOOL) -> HRESULT {
    E_NOTIMPL
}

unsafe extern "system" fn flag<const VALUE: BOOL>(_: This, out: *mut BOOL) -> HRESULT {
    let Some(out) = (unsafe { out.as_mut() }) else {
        return E_POINTER;
    };
    *out = VALUE;
    S_OK
}

unsafe fn text(out: *mut PWSTR, value: &str) -> HRESULT {
    let Some(out) = (unsafe { out.as_mut() }) else {
        return E_POINTER;
    };
    let wide: Vec<u16> = value.encode_utf16().chain([0]).collect();
    // Буфер вместе с завершающим нулём переходит вызывающему коду WebView2.
    *out = unsafe { CoTaskMemAlloc(size_of_val(wide.as_slice())).cast() };
    if out.is_null() {
        return E_OUTOFMEMORY;
    }
    unsafe { ptr::copy_nonoverlapping(wide.as_ptr(), *out, wide.len()) };
    S_OK
}

unsafe extern "system" fn arguments(_: This, out: *mut PWSTR) -> HRESULT {
    unsafe { text(out, ARGUMENTS) }
}

unsafe extern "system" fn language(_: This, out: *mut PWSTR) -> HRESULT {
    unsafe { text(out, "ru-RU") }
}

unsafe extern "system" fn version(_: This, out: *mut PWSTR) -> HRESULT {
    unsafe { text(out, "139.0.3485.44") }
}

#[test]
fn options_preserve_com_identity_and_local_reporting() {
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    let obj = environment_options();
    let mut extra = ptr::null_mut();
    let mut identity = ptr::null_mut();
    let mut value = -1;
    let mut args = ptr::null_mut();
    unsafe {
        let base = *obj.cast::<&Options>();
        assert_eq!((base.sso)(obj, &mut value), S_OK);
        assert_eq!(value, 0);
        assert_eq!((base.arguments)(obj, &mut args), S_OK);
        let expected: Vec<u16> = ARGUMENTS.encode_utf16().chain([0]).collect();
        assert_eq!(std::slice::from_raw_parts(args, expected.len()), expected);
        CoTaskMemFree(args.cast());
        assert_eq!(
            (base.base.QueryInterface)(obj, &IID_OPTIONS3, &mut extra),
            S_OK
        );
        let crash = *extra.cast::<&Options3>();
        assert_eq!((crash.custom_crash_reporting)(extra, &mut value), S_OK);
        assert_eq!(value, 1);
        assert_eq!(
            (crash.base.QueryInterface)(extra, &IID_IUnknown, &mut identity),
            S_OK
        );
        assert_eq!(identity, obj);
        (base.base.Release)(identity);
        (crash.base.Release)(extra);
        assert_eq!(
            (base.base.QueryInterface)(obj, &GUID::default(), &mut extra),
            E_NOINTERFACE
        );
        assert!(extra.is_null());
        assert_eq!((base.sso)(obj, ptr::null_mut()), E_POINTER);
    }
}
