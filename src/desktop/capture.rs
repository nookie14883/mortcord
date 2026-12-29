//! Windows Graphics Capture. Only the native picker can supply an item.
//! Neither the HWND of the source nor its title goes to JS.
use super::screen::Target;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{RecvTimeoutError, sync_channel},
    },
    thread,
    time::Duration,
};
use windows::{
    Foundation::{TimeSpan, TypedEventHandler},
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
            GraphicsCapturePicker, GraphicsCaptureSession,
        },
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        SizeInt32,
    },
    Win32::{
        Foundation::{E_ABORT, E_FAIL, ERROR_CANCELLED, HMODULE, HWND, S_OK},
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP},
            Direct3D11::*,
            Dxgi::{Common::DXGI_FORMAT_B8G8R8A8_UNORM, IDXGIDevice},
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
            RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize,
        },
        UI::Shell::IInitializeWithWindow,
    },
    core::{HRESULT, Interface, Result},
};

const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;
const CHECK_STOP: Duration = Duration::from_millis(80);

pub(super) fn available() -> bool {
    GraphicsCaptureSession::IsSupported().unwrap_or(false)
}

pub(super) fn interop() -> Result<IGraphicsCaptureItemInterop> {
    windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
}

pub(super) fn start(item: GraphicsCaptureItem, target: Arc<Target>) -> std::result::Result<(), ()> {
    thread::Builder::new()
        .name("screen".into())
        .spawn(move || {
            if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
                target.ended("error");
                return;
            }
            let result = capture(item, &target);
            unsafe { RoUninitialize() };
            if target.active() {
                target.ended(if result.is_ok() { "ended" } else { "error" });
            }
        })
        .map(|_| ())
        .map_err(|_| ())
}

// Only Windows 10 1809 lacks CreateForWindow and CreateForMonitor.
pub(super) fn legacy_pick(
    hwnd: windows_sys::Win32::Foundation::HWND,
    target: Arc<Target>,
) -> std::result::Result<(), ()> {
    if hwnd.is_null() || !target.active() || !GraphicsCaptureSession::IsSupported().unwrap_or(false)
    {
        return Err(());
    }
    // The STA only starts the picker. Receive the agile item on the MTA;
    // never pump a nested message loop or block the main window.
    let picker = GraphicsCapturePicker::new().map_err(|_| ())?;
    let owner = picker.cast::<IInitializeWithWindow>().map_err(|_| ())?;
    unsafe { owner.Initialize(HWND(hwnd)) }.map_err(|_| ())?;
    let selection = picker.PickSingleItemAsync().map_err(|_| ())?;
    let (send, receive) = sync_channel(1);
    selection
        .when(move |item| {
            let _ = send.try_send(item);
        })
        .map_err(|_| ())?;
    thread::Builder::new()
        .name("screen".into())
        .spawn(move || {
            if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
                target.ended("error");
                return;
            }
            let reason = loop {
                if !target.active() {
                    let _ = selection.Cancel();
                    break "ended";
                }
                match receive.recv_timeout(CHECK_STOP) {
                    Ok(Ok(item)) => {
                        break if capture(item, &target).is_ok() {
                            "ended"
                        } else {
                            "error"
                        };
                    }
                    // A dismissed picker normally returns a null WinRT item.
                    Ok(Err(e))
                        if matches!(e.code(), S_OK | E_ABORT)
                            || e.code() == HRESULT::from_win32(ERROR_CANCELLED.0) =>
                    {
                        break "cancel";
                    }
                    Err(RecvTimeoutError::Timeout) => continue,
                    _ => break "error",
                }
            };
            drop((selection, picker, receive));
            unsafe { RoUninitialize() };
            if target.active() {
                target.ended(reason);
            }
        })
        .map(|_| ())
        .map_err(|_| ())
}

fn valid_size(size: SizeInt32) -> bool {
    (2..=16_384).contains(&size.Width)
        && (2..=16_384).contains(&size.Height)
        && size.Width * size.Height <= 8_192 * 4_320
}

// Size through the last visible pixel. No trailing alignment bytes required.
pub(super) fn visible_len(row: usize, height: usize, pitch: usize) -> Option<usize> {
    if row == 0 || pitch < row {
        return None;
    }
    pitch
        .checked_mul(height.checked_sub(1)?)?
        .checked_add(row)
        .filter(|len| *len <= isize::MAX as usize)
}

fn capture(item: GraphicsCaptureItem, target: &Target) -> Result<()> {
    // The item survives a pause, the session and its pixels do not.
    // On resume Windows supplies a fresh first frame even for a static window.
    let closed = Arc::new(AtomicBool::new(false));
    let flag = closed.clone();
    let done = item.Closed(&TypedEventHandler::new(move |_, _| {
        flag.store(true, Ordering::Release);
        Ok(())
    }))?;
    let mut result = Ok(());
    while target.active() && !closed.load(Ordering::Acquire) {
        if target.paused() {
            thread::sleep(CHECK_STOP);
            continue;
        }
        result = stream(&item, target, &closed);
        if result.is_err() {
            break;
        }
    }
    let _ = item.RemoveClosed(done);
    if closed.load(Ordering::Acquire) {
        Ok(())
    } else {
        result
    }
}

fn stream(item: &GraphicsCaptureItem, target: &Target, closed: &AtomicBool) -> Result<()> {
    let running = || target.active() && !closed.load(Ordering::Acquire) && !target.paused();
    let mut size = item.Size()?;
    if !valid_size(size) {
        return Err(E_FAIL.into());
    }
    let mut gpu =
        Readback::new(D3D_DRIVER_TYPE_HARDWARE).or_else(|_| Readback::new(D3D_DRIVER_TYPE_WARP))?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&gpu.winrt, FORMAT, 2, size)?;
    let session = pool.CreateCaptureSession(item)?;
    // Wakeups are bounded by the two buffers. Never queue decoded frames.
    let (notify, events) = sync_channel(2);
    let arrived = pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
        let _ = notify.try_send(());
        Ok(())
    }))?;
    let result = (|| {
        let mut clock = FrameClock::default();
        if running() {
            session.StartCapture()?;
        }
        while running() {
            match events.recv_timeout(CHECK_STOP) {
                Ok(()) if running() => {}
                Err(RecvTimeoutError::Timeout) => continue,
                Ok(()) => break,
                Err(RecvTimeoutError::Disconnected) => return Err(E_FAIL.into()),
            }
            let frame = match pool.TryGetNextFrame() {
                Ok(frame) => frame,
                // A notification can outlive its frame during Recreate.
                Err(e) if e.code() == S_OK => continue,
                Err(e) => return Err(e),
            };
            let actual = frame.ContentSize()?;
            if actual != size {
                // Never read a clipped frame or padding left over after a resize.
                frame.Close()?;
                if actual.Width < 2 || actual.Height < 2 {
                    continue;
                }
                if !valid_size(actual) {
                    return Err(E_FAIL.into());
                }
                gpu.staging = None;
                pool.Recreate(&gpu.winrt, FORMAT, 2, actual)?;
                size = actual;
                clock = FrameClock::default();
                continue;
            }
            if let Some((_, _, fps)) = target.request() {
                if clock.fps != fps {
                    // Best effort on recent Windows. The local clock below
                    // also works when the driver cannot cap the source rate.
                    let _ = session.SetMinUpdateInterval(TimeSpan {
                        Duration: 9_000_000 / i64::from(fps.clamp(1, 120)),
                    });
                }
                if !clock.due(frame.SystemRelativeTime()?.Duration, fps) {
                    frame.Close()?;
                    continue;
                }
                let source = source_texture(&frame)?;
                let pixels = gpu.read(&source, size)?;
                if running() {
                    target.frame(&pixels);
                }
            }
            frame.Close()?;
        }
        Ok(())
    })();
    let _ = pool.RemoveFrameArrived(arrived);
    let _ = session.Close();
    let _ = pool.Close();
    result
}

#[derive(Default)]
struct FrameClock {
    next: i64,
    fps: u32,
}

impl FrameClock {
    fn due(&mut self, now: i64, fps: u32) -> bool {
        // WGC timestamps use 100 ns units. Preserve the cadence on a
        // 59.94 Hz display and reset after a pause instead of catching up.
        let step = 10_000_000 / i64::from(fps.clamp(1, 120));
        if self.fps != fps || now - self.next >= step {
            self.next = now;
            self.fps = fps;
        }
        if now + step / 8 < self.next {
            return false;
        }
        self.next += step;
        true
    }
}

struct Readback {
    winrt: IDirect3DDevice,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    staging: Option<(SizeInt32, ID3D11Texture2D)>,
}

// The mapping borrows the staging texture until the last row has been read.
// Do not expose the driver's uninitialised padding as part of a byte slice.
pub(super) struct Mapped<'a> {
    context: &'a ID3D11DeviceContext,
    texture: &'a ID3D11Texture2D,
    map: D3D11_MAPPED_SUBRESOURCE,
    size: (u32, u32),
}

impl Drop for Mapped<'_> {
    fn drop(&mut self) {
        unsafe { self.context.Unmap(self.texture, 0) };
    }
}

impl Mapped<'_> {
    pub(super) fn size(&self) -> (u32, u32) {
        self.size
    }

    pub(super) fn row(&self, y: usize) -> &[u8] {
        assert!(y < self.size.1 as usize);
        let offset = y * self.map.RowPitch as usize;
        // SAFETY: read() checked the pitch and mapped the exact content area.
        // The shared borrow keeps the texture mapped for the slice's lifetime.
        unsafe {
            std::slice::from_raw_parts(
                self.map.pData.cast::<u8>().add(offset),
                self.size.0 as usize * 4,
            )
        }
    }

    pub(super) fn packed(&self) -> Option<&[u8]> {
        if self.map.RowPitch != self.size.0 * 4 {
            return None;
        }
        let len = self.map.RowPitch as usize * self.size.1 as usize;
        // SAFETY: the rows are contiguous, with no padding between them.
        Some(unsafe { std::slice::from_raw_parts(self.map.pData.cast::<u8>(), len) })
    }
}

fn source_texture(frame: &Direct3D11CaptureFrame) -> Result<ID3D11Texture2D> {
    let surface = frame.Surface()?.cast::<IDirect3DDxgiInterfaceAccess>()?;
    unsafe { surface.GetInterface() }
}

impl Readback {
    fn new(driver: D3D_DRIVER_TYPE) -> Result<Self> {
        let mut device = None;
        let mut context = None;
        unsafe {
            D3D11CreateDevice(
                None,
                driver,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
            let device = device.ok_or(E_FAIL)?;
            let context = context.ok_or(E_FAIL)?;
            let _ = context
                .cast::<ID3D11Multithread>()?
                .SetMultithreadProtected(true);
            let winrt =
                CreateDirect3D11DeviceFromDXGIDevice(&device.cast::<IDXGIDevice>()?)?.cast()?;
            Ok(Self {
                winrt,
                device,
                context,
                staging: None,
            })
        }
    }

    fn read(&mut self, source: &ID3D11Texture2D, size: SizeInt32) -> Result<Mapped<'_>> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { source.GetDesc(&mut desc) };
        if !valid_size(size)
            || desc.Width < size.Width as u32
            || desc.Height < size.Height as u32
            || desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
            || desc.SampleDesc.Count != 1
            || desc.MipLevels != 1
            || desc.ArraySize != 1
        {
            return Err(E_FAIL.into());
        }
        // A texture can be larger than the valid area. Copy exactly the
        // source rectangle into a matching staging allocation, never the rest.
        desc.Width = size.Width as u32;
        desc.Height = size.Height as u32;
        if self.staging.as_ref().is_none_or(|(old, _)| *old != size) {
            desc.Usage = D3D11_USAGE_STAGING;
            desc.BindFlags = 0;
            desc.MiscFlags = 0;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            let mut staging = None;
            unsafe {
                self.device
                    .CreateTexture2D(&desc, None, Some(&mut staging))?
            };
            self.staging = Some((size, staging.ok_or(E_FAIL)?));
        }
        let (_, staging) = self.staging.as_ref().ok_or(E_FAIL)?;
        let bounds = D3D11_BOX {
            right: desc.Width,
            bottom: desc.Height,
            back: 1,
            ..Default::default()
        };
        let mut map = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            self.context
                .CopySubresourceRegion(staging, 0, 0, 0, 0, source, 0, Some(&bounds));
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut map))?;
        }
        let pixels = Mapped {
            context: &self.context,
            texture: staging,
            map,
            size: (desc.Width, desc.Height),
        };
        if pixels.map.pData.is_null()
            || visible_len(
                desc.Width as usize * 4,
                desc.Height as usize,
                pixels.map.RowPitch as usize,
            )
            .is_none()
        {
            return Err(E_FAIL.into());
        }
        Ok(pixels)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_capture_surfaces() {
        let allowed = |w, h| {
            valid_size(SizeInt32 {
                Width: w,
                Height: h,
            })
        };
        assert!(allowed(7680, 4320) && allowed(1080, 1920));
        assert!(!allowed(0, 480) && !allowed(-1, 720) && !allowed(i32::MAX, i32::MAX));
        assert!(!allowed(8192, 8192));
    }

    #[test]
    fn capture_clock_skips_extra_frames_and_resumes_without_a_burst() {
        let mut clock = FrameClock::default();
        let delivered = (0..120).filter(|i| clock.due(i * 166_833, 30)).count();
        assert_eq!(delivered, 60);
        assert!(clock.due(45_000_000, 30));
        assert!(!clock.due(45_010_000, 30));
        assert!(clock.due(45_020_000, 60));
    }

    #[test]
    #[ignore = "Checks the Windows software D3D11 device with synthetic pixels only"]
    fn software_readback_roundtrip() {
        use windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC;
        unsafe { RoInitialize(RO_INIT_MULTITHREADED).unwrap() };
        {
            let mut reader = Readback::new(D3D_DRIVER_TYPE_WARP).unwrap();
            let size = SizeInt32 {
                Width: 3,
                Height: 2,
            };
            let pixels = [
                0xff1100ffu32,
                0xff224466,
                0xff0000ff,
                0xffabcdef,
                0xffffcc22,
                0xff000000,
            ];
            let bytes = pixels.map(u32::to_le_bytes);
            let desc = D3D11_TEXTURE2D_DESC {
                Width: 3,
                Height: 2,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
                ..Default::default()
            };
            let data = D3D11_SUBRESOURCE_DATA {
                pSysMem: bytes.as_ptr().cast(),
                SysMemPitch: 12,
                SysMemSlicePitch: 24,
            };
            let mut texture = None;
            unsafe {
                reader
                    .device
                    .CreateTexture2D(&desc, Some(&data), Some(&mut texture))
                    .unwrap()
            };
            let source = texture.unwrap();
            for _ in 0..2 {
                let data = reader.read(&source, size).unwrap();
                assert_eq!(data.row(0), bytes[..3].as_flattened());
                assert_eq!(data.row(1), bytes[3..].as_flattened());
                if let Some(packed) = data.packed() {
                    assert_eq!(packed, bytes.as_flattened());
                }
            }
            let crop = SizeInt32 {
                Width: 2,
                Height: 2,
            };
            {
                let data = reader.read(&source, crop).unwrap();
                assert_eq!(data.size(), (2, 2));
                assert_eq!(data.row(0), bytes[..2].as_flattened());
                assert_eq!(data.row(1), bytes[3..5].as_flattened());
            }
            let mismatch = SizeInt32 {
                Width: 4,
                Height: 2,
            };
            assert!(reader.read(&source, mismatch).is_err());
        }
        unsafe { RoUninitialize() };
    }
}
