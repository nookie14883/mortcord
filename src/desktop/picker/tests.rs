use super::*;

const APP: Source = Source::Window { hwnd: 0, pid: 202 };
const DISPLAY: Source = Source::Display {
    monitor: 0,
    number: 1,
    bounds: [0, 0, 1920, 1080],
};

fn fixture(sound: bool, count: usize) -> Picker {
    let mut p = Picker::new(null_mut(), 1, sound, 1.);
    p.entries = (0..count)
        .map(|_| Entry {
            name: "Приложение".into(),
            source: APP,
        })
        .collect();
    p
}

#[test]
fn audio_follows_only_an_explicit_window() {
    let mut p = fixture(false, 1);
    assert!(p.action(Action::Confirm).is_none());
    assert!(p.action(Action::Tile(0)).is_none());
    let picked = p.action(Action::Confirm).unwrap().unwrap();
    assert_eq!((picked.video, picked.audio), (APP, None));
    p.sound = true;
    let picked = p.action(Action::Confirm).unwrap().unwrap();
    assert_eq!((picked.video, picked.audio), (APP, Some(APP)));
    p.tab = Tab::Sound(DISPLAY);
    let picked = p.action(Action::Confirm).unwrap().unwrap();
    assert_eq!((picked.video, picked.audio), (DISPLAY, Some(APP)));
    let silent = p.action(Action::Silent).unwrap().unwrap();
    assert_eq!((silent.video, silent.audio), (DISPLAY, None));
    assert!(p.action(Action::Cancel).unwrap().is_none());
    assert!(APP.item().is_none() && APP.application().is_none());
    assert!(DISPLAY.application().is_none());
}

#[test]
fn pages_clear_stale_clicks_and_keyboard_selection() {
    let mut p = fixture(true, 8);
    p.scale = 1.5;
    assert!(p.hit((990, 675)).is_none());
    assert!(p.hit((180, 180)) == Some(Action::Tile(0)));
    p.key(VK_RIGHT);
    assert!(p.hit((990, 675)) == Some(Action::Confirm));
    p.pressed = Some(Action::Confirm);
    p.action(Action::Next);
    assert_eq!(p.page, 1);
    assert!(p.pressed.is_none() && p.action(Action::Confirm).is_none());
    p.key(VK_LEFT);
    p.key(VK_LEFT);
    assert_eq!((p.page, p.selection), (0, Some(5)));
    p.key(VK_RIGHT);
    assert_eq!((p.page, p.selection), (1, Some(0)));
    p.action(Action::Tile(2));
    assert_eq!(p.selection, Some(0));
    assert!(p.key(VK_ESCAPE) == Some(Action::Cancel));
    assert!(p.key(VK_TAB) == Some(Action::Displays));
}

#[test]
#[ignore = "Requires desktop composition. No user window or screen is captured."]
fn local_picker_composition() {
    use windows::Win32::System::WinRT::{RO_INIT_SINGLETHREADED, RoInitialize, RoUninitialize};
    unsafe {
        RoInitialize(RO_INIT_SINGLETHREADED).unwrap();
        let hidden = || {
            CreateWindowExW(
                0,
                w!("STATIC"),
                w!("Mortcord test"),
                WS_POPUP,
                0,
                0,
                768,
                496,
                null_mut(),
                null_mut(),
                null_mut(),
                null(),
            )
        };
        let host = hidden();
        let source = hidden();
        assert!(!host.is_null() && !source.is_null());
        assert!(owner(source).is_none());
        // Windows refuses invisible windows. Keep this owned fixture
        // outside the virtual desktop and never open a capture session.
        SetWindowLongPtrW(source, GWLP_HWNDPARENT, host as isize);
        assert_ne!(
            SetWindowPos(
                source,
                null_mut(),
                GetSystemMetrics(SM_XVIRTUALSCREEN) - 1024,
                0,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW
            ),
            0
        );
        assert_ne!(IsWindowVisible(source), 0);
        assert!(owner(source).is_none());
        let item: GraphicsCaptureItem = capture::interop()
            .unwrap()
            .CreateForWindow(windows::Win32::Foundation::HWND(source))
            .unwrap();
        assert!(item.Size().is_ok());
        drop(item);
        let mut p = fixture(true, 1);
        p.hwnd = host;
        p.entries[0].source = Source::Window {
            hwnd: source as usize,
            pid: std::process::id(),
        };
        p.previews();
        assert_eq!(p.thumbs.len(), 1);
        p.entries.clear();
        p.set_page(0);
        assert!(p.thumbs.is_empty());
        DestroyWindow(source);
        DestroyWindow(host);
        RoUninitialize();
    }
}

#[test]
#[ignore = "Render only synthetic sources to a memory bitmap"]
fn render_picker_fixture() {
    let dir = std::fs::canonicalize("target").unwrap();
    assert_eq!(dir, std::fs::canonicalize(".").unwrap().join("target"));
    let path = dir.join(format!("picker-fixture-{}", std::process::id()));
    std::fs::create_dir(&path).unwrap();
    unsafe {
        let dc = CreateCompatibleDC(null_mut());
        let mut pixels = null_mut();
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as _,
                biWidth: WIDTH,
                biHeight: -HEIGHT,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        let image = CreateDIBSection(dc, &bmi, DIB_RGB_COLORS, &mut pixels, null_mut(), 0);
        assert!(!dc.is_null() && !pixels.is_null() && !image.is_null());
        let saved = SelectObject(dc, image);
        for (name, n, tab) in [
            ("display", 2, Tab::Displays),
            ("windows", 7, Tab::Windows),
            ("audio", 1, Tab::Sound(DISPLAY)),
        ] {
            let mut p = fixture(true, n);
            p.tab = tab;
            p.selection = Some(0);
            if tab == Tab::Displays {
                p.entries[0] = Entry {
                    name: "Основной экран  ·  1920 × 1080".into(),
                    source: DISPLAY,
                };
                p.entries[1] = Entry {
                    name: "Экран 2  ·  2560 × 1440".into(),
                    source: Source::Display {
                        monitor: 0,
                        number: 2,
                        bounds: [1920, 0, 4480, 1440],
                    },
                };
            }
            LIGHT.set(tab == Tab::Windows);
            p.content(dc);
            GdiFlush();
            let surface =
                std::slice::from_raw_parts(pixels.cast::<u8>(), (WIDTH * HEIGHT * 4) as usize);
            std::fs::write(path.join(format!("{name}.bgra")), surface).unwrap();
        }
        SelectObject(dc, saved);
        DeleteObject(image);
        DeleteDC(dc);
    }
}
