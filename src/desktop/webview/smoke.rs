//! Opt-in test using a hidden controller, no HTTP server, devices or capture.
use super::*;
use std::time::{Duration, Instant, SystemTime};
use windows::{
    Graphics::Capture::{GraphicsCapturePicker, GraphicsCaptureSession},
    Win32::{
        System::WinRT::{RO_INIT_SINGLETHREADED, RoInitialize, RoUninitialize},
        UI::Shell::IInitializeWithWindow,
    },
    core::Interface,
};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

// NavigateToString uses about:blank. Exercise the same source with an isolated
// origin check only inside this test. Production must reject this document.
#[expect(
    clippy::duplicate_mod,
    reason = "Test-only origin binding for NavigateToString"
)]
#[path = "buffer.rs"]
mod transport;

const HTML: &str = r#"<!doctype html>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
<script>
const host = chrome.webview;
host.addEventListener('sharedbufferreceived', async e => {
    const b = e.getBuffer(), meta = e.additionalData;
    const ok = meta.kind === 'mortcord-screen' && meta.id === 7 && meta.generation === 3 &&
        b.byteLength === 16 && new Uint8Array(b).every((x, i) => x === [11,33,88,255][i%4]);
    try {
        const track = new MediaStreamTrackGenerator({kind:'video'});
        const writer = track.writable.getWriter();
        const frame = new VideoFrame(new Uint8Array(b), {format:'BGRA',codedWidth:2,codedHeight:2,timestamp:1000});
        await writer.write(frame);
        frame.close();
        await writer.close();
        track.stop();
        host.postMessage(ok ? 'ok' : 'error');
    } catch { host.postMessage('error'); }
    finally { host.releaseBuffer(b); }
});
host.postMessage('ready');
</script>"#;

thread_local! {
    static RESULT: Cell<i32> = const { Cell::new(0) };
}
static CREATED: Handler<Completion> =
    handler!(Completion, 0x6c4819f3_c9b7_4260_8127_c9f5bde7f68c, created);
static MESSAGE: Handler<Event> = handler!(Event, 0x57213f19_00e6_49fa_8e07_898ea01ecbd2, message);

unsafe fn read(ptr: Raw, get: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT) -> String {
    let mut value = null_mut();
    unsafe {
        if get(ptr, &mut value) < 0 || value.is_null() {
            return String::new();
        }
        let len = (0..32).take_while(|i| *value.add(*i) != 0).count();
        let text = String::from_utf16_lossy(std::slice::from_raw_parts(value, len));
        CoTaskMemFree(value.cast());
        text
    }
}

unsafe fn trusted_page(
    ptr: Raw,
    get: unsafe extern "system" fn(Raw, *mut PWSTR) -> HRESULT,
) -> bool {
    unsafe { read(ptr, get) == "about:blank" }
}

unsafe extern "system" fn message(_: Raw, view: Raw, args: Raw) -> HRESULT {
    unsafe {
        let event = &**args.cast::<*const WebMessage>();
        if trusted_page(view, (**view.cast::<*const View>()).source) {
            RESULT.set(match read(args, event.as_string).as_str() {
                "ready" => 1,
                "ok" => 2,
                _ => -1,
            });
        }
    }
    S_OK
}

unsafe extern "system" fn created(_: Raw, hr: HRESULT, controller: Raw) -> HRESULT {
    if hr < 0 || controller.is_null() {
        RESULT.set(-2);
        return S_OK;
    }
    unsafe {
        let methods = &**controller.cast::<*const Controller>();
        (methods.base.AddRef)(controller);
        ACTIVE.set(controller);
        let mut view = null_mut();
        if (methods.view)(controller, &mut view) < 0 || view.is_null() {
            RESULT.set(-3);
            return S_OK;
        }
        let api = &**view.cast::<*const View>();
        let mut token = 0;
        let navigate: unsafe extern "system" fn(Raw, PCWSTR) -> HRESULT =
            std::mem::transmute(api._navigate_string);
        if (api.on_message)(view, MESSAGE.raw(), &mut token) < 0
            || navigate(view, wide(HTML.as_ref()).as_ptr()) < 0
        {
            RESULT.set(-4);
        }
        (api.base.Release)(view);
    }
    S_OK
}

fn pump(done: impl Fn() -> bool) {
    let start = Instant::now();
    let mut msg = MSG::default();
    while !done() {
        assert!(RESULT.get() >= 0, "WebView2 error {}", RESULT.get());
        assert!(
            start.elapsed() < Duration::from_secs(30),
            "WebView2 timeout"
        );
        unsafe {
            if PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            } else {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

struct Host(HWND);
impl Drop for Host {
    fn drop(&mut self) {
        close();
        shutdown();
        unsafe {
            DestroyWindow(self.0);
            RoUninitialize();
        }
    }
}

#[test]
#[ignore = "Requires installed WebView2 Runtime and loader"]
fn synthetic_bgra_roundtrip() {
    assert!(window().is_null() && ENV.get().is_null() && ACTIVE.get().is_null());
    let root = std::fs::canonicalize(env!("CARGO_MANIFEST_DIR")).unwrap();
    let target = root.join("target");
    assert_eq!(target.canonicalize().unwrap(), target);
    let profile = target.join(format!(
        "webview-test-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir(&profile).unwrap();
    unsafe {
        RoInitialize(RO_INIT_SINGLETHREADED).unwrap();
        let host = Host(CreateWindowExW(
            0,
            w!("STATIC"),
            null(),
            WS_POPUP,
            0,
            0,
            64,
            64,
            null_mut(),
            null_mut(),
            null_mut(),
            null(),
        ));
        assert!(!host.0.is_null());
        // Check window ownership without displaying the picker or choosing a source.
        assert!(GraphicsCaptureSession::IsSupported().unwrap());
        let picker = GraphicsCapturePicker::new().unwrap();
        let owner = picker.cast::<IInitializeWithWindow>().unwrap();
        owner
            .Initialize(windows::Win32::Foundation::HWND(host.0))
            .unwrap();
        drop((owner, picker));
        init(&profile).unwrap();
        pump(|| !ENV.get().is_null());
        let env = ENV.get();
        check(((**env.cast::<*const Environment>()).create)(
            env,
            host.0,
            CREATED.raw(),
        ))
        .unwrap();
        pump(|| RESULT.get() == 1);
        assert_eq!(Shared::new(16).unwrap().send(7, 3), Err(E_ACCESSDENIED));
        let mut frame = transport::Shared::new(16).unwrap();
        frame.bytes().copy_from_slice(&[11, 33, 88, 255].repeat(4));
        frame.send(7, 3).unwrap();
        pump(|| RESULT.get() == 2);
    }
}
