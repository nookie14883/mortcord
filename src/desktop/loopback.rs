//! WASAPI process loopback. A display excludes the Mortcord process tree.
//! Window capture only includes the selected application's process tree.
use std::{
    mem::{ManuallyDrop, size_of},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{RecvTimeoutError, SyncSender, sync_channel},
    },
    thread,
    time::{Duration, Instant},
};
use windows::{
    Wdk::System::SystemServices::RtlGetVersion,
    Win32::{
        Foundation::{E_FAIL, WAIT_OBJECT_0, WAIT_TIMEOUT},
        Media::Audio::*,
        System::{
            Com::{BLOB, StructuredStorage::*},
            SystemInformation::OSVERSIONINFOW,
            Threading::{CreateEventW, WaitForSingleObject},
            Variant::VT_BLOB,
            WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
        },
    },
    core::{Interface, Owned, Ref, Result, implement},
};

const RATE: u32 = 48_000;
const ALIGN: usize = 4;
const PACKET: usize = RATE as usize / 50 * ALIGN; // 20 ms, interleaved stereo PCM16
pub(super) type Packet = [u8; PACKET];
const FORMAT: WAVEFORMATEX = WAVEFORMATEX {
    wFormatTag: WAVE_FORMAT_PCM as u16,
    nChannels: 2,
    nSamplesPerSec: RATE,
    nAvgBytesPerSec: RATE * ALIGN as u32,
    nBlockAlign: ALIGN as u16,
    wBitsPerSample: 16,
    cbSize: 0,
};

pub(super) fn build() -> u32 {
    let mut version = OSVERSIONINFOW {
        dwOSVersionInfoSize: size_of::<OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    if unsafe { RtlGetVersion(&mut version) }.is_ok() {
        version.dwBuildNumber
    } else {
        0
    }
}

pub(super) fn supported() -> bool {
    build() >= 20348
}

// Keep the process object alive across pauses. A reused window handle
// or PID must never switch an existing share to a different application.
pub(super) struct Source {
    window: Option<(usize, u32)>,
    process: usize,
}

impl Drop for Source {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.process as _);
        }
    }
}

fn related(parents: &std::collections::HashMap<u32, u32>, mut pid: u32, other: u32) -> bool {
    for _ in 0..64 {
        if pid == other {
            return true;
        }
        let Some(&parent) = parents.get(&pid) else {
            return false;
        };
        if parent == 0 {
            return false;
        }
        pid = parent;
    }
    true // invalid or cyclic chain
}

// Also reject launchers that are parents of Mortcord. Only retain IDs
// during this check. No process names or window titles leave the picker.
fn eligible(pid: u32, browser: bool) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::*,
    };
    let own = std::process::id();
    if pid == 0 || pid == own {
        return false;
    }
    let mut parents = std::collections::HashMap::new();
    let mut allowed = false;
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut item = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut more = Process32FirstW(snapshot, &mut item);
        while more != 0 {
            parents.insert(item.th32ProcessID, item.th32ParentProcessID);
            if item.th32ProcessID == pid {
                let len = item
                    .szExeFile
                    .iter()
                    .position(|&v| v == 0)
                    .unwrap_or_default();
                let name = String::from_utf16_lossy(&item.szExeFile[..len]).to_ascii_lowercase();
                if browser {
                    // A shared or detached browser could leak the call into the mix.
                    allowed = name == "msedgewebview2.exe" && item.th32ParentProcessID == own;
                } else {
                    allowed = !matches!(
                        name.as_str(),
                        "" | "mortcord.exe"
                            | "msedgewebview2.exe"
                            | "explorer.exe"
                            | "applicationframehost.exe"
                            | "shellexperiencehost.exe"
                    );
                }
            }
            more = Process32NextW(snapshot, &mut item);
        }
        CloseHandle(snapshot);
    }
    allowed
        && parents.contains_key(&own)
        && (browser || (!related(&parents, pid, own) && !related(&parents, own, pid)))
}

impl Source {
    pub(super) fn application(hwnd: usize, pid: u32) -> Option<Arc<Self>> {
        Self::open(Some(hwnd), pid)
    }

    pub(super) fn desktop() -> Option<Arc<Self>> {
        // Never take the exclusion PID from a renderer message. Hold the
        // browser handle so a browser restart also terminates the capture.
        Self::open(None, super::webview::browser_pid()?)
    }

    fn open(hwnd: Option<usize>, pid: u32) -> Option<Arc<Self>> {
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE};
        let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        if process.is_null() {
            return None;
        }
        let app = Arc::new(Self {
            window: hwnd.map(|h| (h, pid)),
            process: process as usize,
        });
        (app.current() && eligible(pid, hwnd.is_none())).then_some(app)
    }

    fn current(&self) -> bool {
        use windows_sys::Win32::{
            System::Threading, UI::WindowsAndMessaging::GetWindowThreadProcessId,
        };
        let mut owner = 0;
        unsafe {
            Threading::WaitForSingleObject(self.process as _, 0) == WAIT_TIMEOUT.0
                && self.window.is_none_or(|(hwnd, pid)| {
                    GetWindowThreadProcessId(hwnd as _, &mut owner) != 0 && owner == pid
                })
        }
    }
}

pub(super) fn start(
    app: Arc<Source>,
    live: Arc<AtomicBool>,
    mut emit: impl FnMut(&Packet) -> bool + Send + 'static,
    ended: impl FnOnce() + Send + 'static,
) -> std::result::Result<(), ()> {
    if !supported() || !app.current() || !live.load(Ordering::Acquire) {
        return Err(());
    }
    thread::Builder::new()
        .name("screen-audio".into())
        .spawn(move || {
            if !live.load(Ordering::Acquire) {
                return;
            }
            let result = unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.and_then(|_| {
                let result = capture(&live, &app, &mut emit);
                unsafe { RoUninitialize() };
                result
            });
            if result.is_err() && live.load(Ordering::Acquire) {
                ended();
            }
        })
        .map(|_| ())
        .map_err(|_| ())
}

// Only signal readiness across threads. COM interfaces, including the
// activation result, are acquired and released on the same MTA worker.
#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Ready(SyncSender<()>);

impl IActivateAudioInterfaceCompletionHandler_Impl for Ready_Impl {
    fn ActivateCompleted(&self, _: Ref<IActivateAudioInterfaceAsyncOperation>) -> Result<()> {
        let _ = self.0.try_send(());
        Ok(())
    }
}

fn activation(window_pid: Option<u32>) -> AUDIOCLIENT_ACTIVATION_PARAMS {
    let (pid, mode) = match window_pid {
        Some(pid) => (pid, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE),
        None => (
            std::process::id(),
            PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
        ),
    };
    AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: pid,
                ProcessLoopbackMode: mode,
            },
        },
    }
}

fn activate(live: &AtomicBool, pid: Option<u32>) -> Result<IAudioClient> {
    let mut params = activation(pid);
    // Both the union field and its containing variant must be non-owning.
    // windows-rs drops PROPVARIANT with PropVariantClear, which would try
    // to free our stack-backed activation parameters as a COM allocation.
    let input = ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                        pBlobData: std::ptr::from_mut(&mut params).cast(),
                    },
                },
                ..Default::default()
            }),
        },
    });
    let (signal, ready) = sync_channel(1);
    let callback: IActivateAudioInterfaceCompletionHandler = Ready(signal).into();
    let operation = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&*input),
            &callback,
        )?
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match ready.recv_timeout(Duration::from_millis(50)) {
            Ok(()) => break,
            Err(RecvTimeoutError::Timeout)
                if live.load(Ordering::Acquire) && Instant::now() < deadline => {}
            _ => return Err(E_FAIL.into()),
        }
    }
    let mut result = E_FAIL;
    let mut object = None;
    unsafe { operation.GetActivateResult(&mut result, &mut object)? };
    result.ok()?;
    object.ok_or(E_FAIL)?.cast()
}

struct Packets {
    bytes: Packet,
    used: usize,
}

impl Packets {
    fn new() -> Self {
        Self {
            bytes: [0; PACKET],
            used: 0,
        }
    }

    fn push(
        &mut self,
        mut bytes: &[u8],
        flags: u32,
        mut emit: impl FnMut(&Packet) -> bool,
    ) -> bool {
        if flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32 != 0 {
            self.used = 0;
        }
        while !bytes.is_empty() {
            let n = (PACKET - self.used).min(bytes.len());
            let out = &mut self.bytes[self.used..self.used + n];
            if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                out.fill(0);
            } else {
                out.copy_from_slice(&bytes[..n]);
            }
            bytes = &bytes[n..];
            self.used += n;
            if self.used == PACKET {
                self.used = 0;
                if !emit(&self.bytes) {
                    return false;
                }
            }
        }
        true
    }
}

fn prepare(live: &AtomicBool, pid: Option<u32>) -> Result<(IAudioClient, IAudioCaptureClient)> {
    let client = activate(live, pid)?;
    let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
        | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
        | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM;
    unsafe { client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &FORMAT, None)? };
    let input: IAudioCaptureClient = unsafe { client.GetService()? };
    Ok((client, input))
}

fn capture(live: &AtomicBool, app: &Source, emit: &mut impl FnMut(&Packet) -> bool) -> Result<()> {
    // Declare the event first so the client never outlives its event handle.
    let event = unsafe { Owned::new(CreateEventW(None, false, false, None)?) };
    if !app.current() {
        return Err(E_FAIL.into());
    }
    let (client, input) = prepare(live, app.window.map(|(_, pid)| pid))?;
    let mut scratch = Vec::with_capacity(PACKET * 2);
    let mut packets = Packets::new();
    if !live.load(Ordering::Acquire) {
        return Ok(());
    }
    if !app.current() {
        return Err(E_FAIL.into());
    }
    unsafe {
        client.SetEventHandle(*event)?;
        client.Start()?;
    }
    let result = (|| {
        while live.load(Ordering::Acquire) {
            if !app.current() {
                return Err(E_FAIL.into());
            }
            match unsafe { WaitForSingleObject(*event, 50) } {
                WAIT_TIMEOUT => continue,
                WAIT_OBJECT_0 => {}
                _ => return Err(E_FAIL.into()),
            }
            while live.load(Ordering::Acquire) {
                // Process loopback may report zero endpoint capacity before
                // Start. Query the actual packet on this same WASAPI thread.
                let size = unsafe { input.GetNextPacketSize()? };
                if size == 0 {
                    break;
                }
                if size > RATE {
                    return Err(E_FAIL.into());
                }
                scratch.resize(size as usize * ALIGN, 0u8);
                let mut ptr = std::ptr::null_mut();
                let (mut frames, mut flags) = (0, 0);
                unsafe { input.GetBuffer(&mut ptr, &mut frames, &mut flags, None, None)? };
                if frames == 0 {
                    break;
                }
                let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
                if frames > size || (!silent && ptr.is_null()) {
                    unsafe { input.ReleaseBuffer(frames)? };
                    return Err(E_FAIL.into());
                }
                let data = &mut scratch[..frames as usize * ALIGN];
                // A silent packet may have a null or undefined data pointer.
                // Release WASAPI's memory before invoking any downstream code.
                if !silent {
                    unsafe { std::ptr::copy_nonoverlapping(ptr, data.as_mut_ptr(), data.len()) };
                }
                unsafe { input.ReleaseBuffer(frames)? };
                if !packets.push(data, flags, |block| {
                    live.load(Ordering::Acquire) && app.current() && emit(block)
                }) {
                    return if app.current() {
                        Ok(())
                    } else {
                        Err(E_FAIL.into())
                    };
                }
            }
        }
        Ok(())
    })();
    let _ = unsafe { client.Stop() };
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "Checks the Windows virtual endpoint without starting it or reading samples"]
    fn virtual_endpoint_format_only() {
        assert!(supported());
        unsafe { RoInitialize(RO_INIT_MULTITHREADED).unwrap() };
        let result = (|| -> Result<()> {
            for pid in [Some(std::process::id()), None] {
                let event = unsafe { Owned::new(CreateEventW(None, false, false, None)?) };
                let (client, _input) = prepare(&AtomicBool::new(true), pid)?;
                unsafe {
                    client.SetEventHandle(*event)?;
                }
            }
            Ok(())
        })();
        unsafe { RoUninitialize() };
        result.unwrap();
    }

    #[test]
    fn pcm_layout_matches_twenty_ms_on_the_wire() {
        let WAVEFORMATEX {
            wFormatTag: format,
            nChannels: channels,
            nSamplesPerSec: rate,
            nAvgBytesPerSec: bytes,
            nBlockAlign: align,
            wBitsPerSample: bits,
            cbSize: extra,
        } = FORMAT;
        assert_eq!((format, channels, rate, bits, extra), (1, 2, 48_000, 16, 0));
        assert_eq!((align, bytes), (4, 192_000));
        assert_eq!(PACKET * 50, bytes as usize);
    }

    #[test]
    fn includes_only_the_chosen_process_tree() {
        let params = activation(Some(8129));
        assert_eq!(
            params.ActivationType,
            AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
        );
        let request = unsafe { params.Anonymous.ProcessLoopbackParams };
        assert_eq!(request.TargetProcessId, 8129);
        assert_eq!(
            request.ProcessLoopbackMode,
            PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
        );
    }

    #[test]
    fn desktop_excludes_host_and_audio_workers() {
        let params = activation(None);
        let request = unsafe { params.Anonymous.ProcessLoopbackParams };
        assert_eq!(request.TargetProcessId, std::process::id());
        assert_eq!(
            request.ProcessLoopbackMode,
            PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
        );
        assert!(Source::desktop().is_none(), "no connected WebView");
    }

    #[test]
    fn call_host_renderers_and_launchers_are_not_audio_sources() {
        let tree = [(10, 0), (11, 10), (12, 11), (13, 12), (21, 10)]
            .into_iter()
            .collect();
        assert!(related(&tree, 11, 11));
        assert!(related(&tree, 13, 11));
        assert!(related(&tree, 13, 10));
        assert!(!related(&tree, 21, 11));
        assert!(!related(&tree, 11, 21));
        assert!(!eligible(0, false));
        assert!(!eligible(std::process::id(), false));
        assert!(!eligible(std::process::id(), true));
        assert!(Source::application(0, std::process::id()).is_none());
    }

    #[test]
    fn joins_and_splits_stereo_without_crossing_channels() {
        let mut packets = Packets::new();
        let data = (0..1920i16)
            .flat_map(|i| [i.to_le_bytes(), (-i).to_le_bytes()].concat())
            .collect::<Vec<_>>();
        let mut result = Vec::new();
        for bytes in data.chunks(149 * ALIGN) {
            assert!(packets.push(bytes, 0, |block| {
                assert_eq!(block.len(), 3840);
                result.extend_from_slice(block);
                true
            }));
        }
        assert_eq!(result, data);
        assert_eq!(packets.used, 0);
    }

    #[test]
    fn drops_a_partial_packet_on_gap_and_never_replays_silence() {
        let mut packets = Packets::new();
        packets.push(&[11; 40], 0, |_| unreachable!());
        let flags = AUDCLNT_BUFFERFLAGS_SILENT.0 | AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0;
        let mut seen = 0;
        assert!(!packets.push(&[77; 2 * PACKET], flags as u32, |block| {
            assert!(block.iter().all(|v| *v == 0));
            seen += 1;
            false
        }));
        assert_eq!(seen, 1);
        assert_eq!(packets.used, 0);
    }
}
