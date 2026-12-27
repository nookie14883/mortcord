//! WASAPI process loopback. Only the virtual device which excludes our
//! entire process tree may be opened. Never fall back to endpoint loopback.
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
const FORMAT: WAVEFORMATEX = WAVEFORMATEX {
    wFormatTag: WAVE_FORMAT_PCM as u16,
    nChannels: 2,
    nSamplesPerSec: RATE,
    nAvgBytesPerSec: RATE * ALIGN as u32,
    nBlockAlign: ALIGN as u16,
    wBitsPerSample: 16,
    cbSize: 0,
};

pub(super) fn supported() -> bool {
    let mut version = OSVERSIONINFOW {
        dwOSVersionInfoSize: size_of::<OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    unsafe { RtlGetVersion(&mut version).is_ok() && version.dwBuildNumber >= 20348 }
}

pub(super) fn start(
    live: Arc<AtomicBool>,
    mut emit: impl FnMut(&[u8]) -> bool + Send + 'static,
    ended: impl FnOnce() + Send + 'static,
) -> std::result::Result<(), ()> {
    if !supported() || !live.load(Ordering::Acquire) {
        return Err(());
    }
    thread::Builder::new()
        .name("screen-audio".into())
        .spawn(move || {
            if !live.load(Ordering::Acquire) {
                return;
            }
            let result = unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.and_then(|_| {
                let result = capture(&live, &mut emit);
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

fn exclusion() -> AUDIOCLIENT_ACTIVATION_PARAMS {
    AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: std::process::id(),
                ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
            },
        },
    }
}

fn activate(live: &AtomicBool) -> Result<IAudioClient> {
    let mut params = exclusion();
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
    bytes: [u8; PACKET],
    used: usize,
}

impl Packets {
    fn new() -> Self {
        Self {
            bytes: [0; PACKET],
            used: 0,
        }
    }

    fn push(&mut self, mut bytes: &[u8], flags: u32, mut emit: impl FnMut(&[u8]) -> bool) -> bool {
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

fn prepare(live: &AtomicBool) -> Result<(IAudioClient, IAudioCaptureClient)> {
    let client = activate(live)?;
    let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
        | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
        | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM;
    unsafe { client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &FORMAT, None)? };
    let input: IAudioCaptureClient = unsafe { client.GetService()? };
    Ok((client, input))
}

fn capture(live: &AtomicBool, emit: &mut impl FnMut(&[u8]) -> bool) -> Result<()> {
    // Declare the event first so the client never outlives its event handle.
    let event = unsafe { Owned::new(CreateEventW(None, false, false, None)?) };
    let (client, input) = prepare(live)?;
    let mut scratch = Vec::with_capacity(PACKET * 2);
    let mut packets = Packets::new();
    if !live.load(Ordering::Acquire) {
        return Ok(());
    }
    unsafe {
        client.SetEventHandle(*event)?;
        client.Start()?;
    }
    let result = (|| {
        while live.load(Ordering::Acquire) {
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
                    live.load(Ordering::Acquire) && emit(block)
                }) {
                    return Ok(());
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
            for _ in 0..3 {
                let event = unsafe { Owned::new(CreateEventW(None, false, false, None)?) };
                let (client, _input) = prepare(&AtomicBool::new(true))?;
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
    fn excludes_the_mortcord_process_tree() {
        let params = exclusion();
        assert_eq!(
            params.ActivationType,
            AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
        );
        let request = unsafe { params.Anonymous.ProcessLoopbackParams };
        assert_eq!(request.TargetProcessId, std::process::id());
        assert_eq!(
            request.ProcessLoopbackMode,
            PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
        );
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
