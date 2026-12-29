//! Native screen sharing. COM and the shared WebView2 buffer stay on the
//! window thread. The capture thread has one bounded, reusable frame slot.
use super::{call_active, capture, loopback, picker, webview, window};
use std::{
    cell::RefCell,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, IsIconic, IsWindowVisible, KillTimer, PostMessageW, SetTimer, WM_APP,
};

pub(super) const PICK: u32 = WM_APP + 6;
pub(super) const FRAME: u32 = WM_APP + 7;
pub(super) const SOUND: u32 = WM_APP + 8;
pub(super) const TIMER: usize = 0x4d45;
type Profile = (u32, u32, u32);
const MAX_PIXELS: usize = 2560 * 1440;

fn frame_limit((w, h, _): Profile) -> usize {
    w as usize * h as usize * 4
}

struct Frame {
    profile: Profile,
    paused: bool,
    queued: bool,
    size: (u32, u32),
    bytes: Vec<u8>,
    ended: Option<&'static str>,
}

impl Frame {
    // The mapped buffer can outlive a pause until WebView confirms the
    // frame. Don't resize or unmap either side during that handoff.
    fn idle_limit(&self) -> Option<usize> {
        if self.queued {
            None
        } else if self.paused {
            Some(0)
        } else {
            Some(frame_limit(self.profile))
        }
    }
}

pub(super) struct Target {
    id: u32,
    hwnd: usize,
    live: AtomicBool,
    frame: Mutex<Frame>,
}

impl Target {
    fn new(id: u32, profile: Profile) -> Self {
        Self {
            id,
            hwnd: window() as usize,
            live: AtomicBool::new(true),
            frame: Mutex::new(Frame {
                profile,
                paused: false,
                queued: false,
                size: (0, 0),
                bytes: Vec::new(),
                ended: None,
            }),
        }
    }

    pub(super) fn active(&self) -> bool {
        self.live.load(Ordering::Acquire)
    }

    pub(super) fn paused(&self) -> bool {
        self.frame.lock().is_ok_and(|f| f.paused)
    }

    pub(super) fn request(&self) -> Option<Profile> {
        let frame = self.frame.try_lock().ok()?;
        (self.active() && !frame.paused && !frame.queued).then_some(frame.profile)
    }

    fn wake(&self, message: u32) -> bool {
        unsafe { PostMessageW(self.hwnd as _, message, self.id as usize, 0) != 0 }
    }

    pub(super) fn frame(&self, pixels: &capture::Mapped<'_>) {
        let Ok(mut frame) = self.frame.try_lock() else {
            return;
        };
        if !self.active() || frame.paused || frame.queued {
            return;
        }
        let profile = frame.profile;
        let Some(size) = scale_rows(
            &mut frame.bytes,
            pixels.size(),
            pixels.packed(),
            |y| pixels.row(y),
            profile,
        ) else {
            return;
        };
        frame.size = size;
        frame.queued = true;
        drop(frame);
        if !self.wake(FRAME) {
            self.ended("error");
        }
    }

    pub(super) fn ended(&self, reason: &'static str) {
        if let Ok(mut frame) = self.frame.lock()
            && self.live.swap(false, Ordering::AcqRel)
        {
            frame.ended = Some(reason);
            drop(frame);
            self.wake(FRAME);
        }
    }
}

// Four independent 16-bit lanes hold sums of the BGRA bytes of a 2×2 block.
fn box_pixel(top: &[u8], bottom: &[u8]) -> [u8; 4] {
    const MASK: u64 = 0x00ff_00ff_00ff_00ff;
    let a = u64::from_le_bytes(top[..8].try_into().unwrap());
    let b = u64::from_le_bytes(bottom[..8].try_into().unwrap());
    let br = (a & MASK) + (b & MASK);
    let ga = ((a >> 8) & MASK) + ((b >> 8) & MASK);
    let br = ((br + (br >> 32) + 0x0002_0002) >> 2) & MASK;
    let ga = ((ga + (ga >> 32) + 0x0002_0002) >> 2) & MASK;
    ((br | (ga << 8)) as u32).to_le_bytes()
}

// Respect the row pitch of the mapped D3D texture. Never include padding
// or pixels outside ContentSize, including while a window is shrinking.
fn scale_rows<'a>(
    out: &mut Vec<u8>,
    (w, h): (u32, u32),
    packed: Option<&[u8]>,
    row: impl Fn(usize) -> &'a [u8],
    (mw, mh, fps): Profile,
) -> Option<(u32, u32)> {
    if !(2..=16384).contains(&w) || !(2..=16384).contains(&h) {
        return None;
    }
    let width = w.min(mw).min(mh * w / h) & !1;
    let height = h.min(mh).min(mw * h / w) & !1;
    let pixels = width as usize * height as usize;
    if pixels == 0 || pixels > MAX_PIXELS {
        return None;
    }
    let len = pixels * 4;
    if len > out.capacity() {
        // Retain geometric growth while dragging a window, capped at the
        // selected resolution. Vec::resize alone can overshoot that limit.
        let capacity = len.max((2 * out.capacity()).min(frame_limit((mw, mh, fps))));
        out.reserve_exact(capacity - out.len());
    }
    out.resize(len, 0);
    if (w, h) == (width, height) {
        if let Some(src) = packed {
            out.copy_from_slice(&src[..pixels * 4]);
        } else {
            for (y, dest) in out.chunks_exact_mut(width as usize * 4).enumerate() {
                dest.copy_from_slice(row(y));
            }
        }
    } else if fps <= 30 && mh <= 720 && 3 * width <= 2 * w && 3 * height <= 2 * h {
        // Average the nearest pair of rows and columns around each output
        // centre. At a ratio of at least 1.5 both fit inside ContentSize.
        let step = (u64::from(w) << 20) / u64::from(width);
        for (y, dest) in out.chunks_exact_mut(width as usize * 4).enumerate() {
            let start = ((2 * y + 1) * h as usize - height as usize) / (2 * height as usize);
            let top = row(start);
            let bottom = row(start + 1);
            if w == width * 2 {
                // A 1440p source at 720p reads consecutive, disjoint pairs.
                let pairs = top.as_chunks::<8>().0.iter().zip(bottom.as_chunks::<8>().0);
                for (pixel, (a, b)) in dest.as_chunks_mut::<4>().0.iter_mut().zip(pairs) {
                    *pixel = box_pixel(a, b);
                }
                continue;
            }
            let mut x = (step - (1 << 20)) / 2;
            for pixel in dest.as_chunks_mut::<4>().0 {
                let i = (x >> 20) as usize * 4;
                *pixel = box_pixel(&top[i..], &bottom[i..]);
                x += step;
            }
        }
    } else {
        let step = (u64::from(w) << 20) / u64::from(width);
        for (y, dest) in out.chunks_exact_mut(width as usize * 4).enumerate() {
            let line = row((2 * y + 1) * h as usize / (2 * height as usize));
            if w == width {
                dest.copy_from_slice(line);
                continue;
            }
            if w == width * 2 {
                for (pixel, pair) in dest
                    .as_chunks_mut::<4>()
                    .0
                    .iter_mut()
                    .zip(line.as_chunks::<8>().0)
                {
                    pixel.copy_from_slice(&pair[4..]);
                }
                continue;
            }
            let source = line.as_chunks::<4>().0;
            let mut x = step / 2;
            for pixel in dest.as_chunks_mut::<4>().0 {
                *pixel = source[(x >> 20) as usize];
                x += step;
            }
        }
    }
    Some((width, height))
}

struct Slot {
    target: Arc<Target>,
    sound_allowed: bool,
    audio_source: Option<Arc<loopback::Source>>,
    sound: Option<Sound>,
    buffer: Option<webview::Shared>,
    used: usize,
    generation: u32,
    sequence: u32,
    waiting: Option<Instant>,
}

// Only the explicitly selected screen may start loopback. A slow renderer
// cannot accumulate a recording. Silence, pause and stream teardown are local.
struct Sound {
    live: Arc<AtomicBool>,
    packets: std::sync::mpsc::Receiver<loopback::Packet>,
    message: webview::AudioMessage,
    epoch: u32,
    waiting: Option<Instant>,
}

impl Drop for Sound {
    fn drop(&mut self) {
        self.live.store(false, Ordering::Release);
    }
}

fn sound_error(id: u32, epoch: u32) {
    webview::post_screen(&format!("screen:audio-error:{id}:{epoch}"));
}

fn start_sound(target: Arc<Target>, epoch: u32, app: Arc<loopback::Source>) -> Option<Sound> {
    let live = Arc::new(AtomicBool::new(true));
    let (send, packets) = std::sync::mpsc::sync_channel(3);
    let done = Arc::clone(&target);
    let enabled = Arc::clone(&live);
    let stopped = Arc::clone(&live);
    let message = webview::AudioMessage::new(target.id, epoch);
    loopback::start(
        app,
        Arc::clone(&live),
        move |bytes| {
            if !enabled.load(Ordering::Acquire) || !target.active() {
                return false;
            }
            if send.try_send(*bytes).is_ok() {
                return target.wake(SOUND);
            }
            true
        },
        move || {
            stopped.store(false, Ordering::Release);
            done.wake(SOUND);
        },
    )
    .ok()?;
    Some(Sound {
        live,
        packets,
        message,
        epoch,
        waiting: None,
    })
}

pub(super) fn audio(id: u32) {
    SLOTS.with_borrow_mut(|slots| {
        let Some(slot) = slots.iter_mut().find(|s| s.target.id == id) else {
            return;
        };
        let Some(source) = slot.sound.as_mut() else {
            return;
        };
        let epoch = source.epoch;
        if !slot.target.active() || !call_active() {
            slot.sound = None;
        } else if !source.live.load(Ordering::Acquire)
            || source
                .waiting
                .is_some_and(|t| t.elapsed() > Duration::from_secs(2))
        {
            slot.sound = None;
            sound_error(id, epoch);
        } else if source.waiting.is_none()
            && let Ok(packet) = source.packets.try_recv()
        {
            if source.message.send(&packet) {
                source.waiting = Some(Instant::now());
            } else {
                slot.sound = None;
            }
        }
    });
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.target.live.store(false, Ordering::Release);
    }
}

thread_local! {
    static SLOTS: RefCell<Vec<Slot>> = const { RefCell::new(Vec::new()) };
}

fn notify(id: u32, why: &str) {
    webview::post_screen(&format!("screen:end:{id}:{why}"));
}

fn remove(id: u32) {
    picker::dismiss(Some(id));
    SLOTS.with_borrow_mut(|slots| {
        slots.retain(|slot| slot.target.id != id);
        if slots.is_empty() {
            unsafe {
                KillTimer(window(), TIMER);
            }
        }
    });
}

pub(super) fn clear() {
    picker::dismiss(None);
    SLOTS.with_borrow_mut(Vec::clear);
    if !window().is_null() {
        unsafe {
            KillTimer(window(), TIMER);
        }
    }
}

pub(super) fn expire() {
    let sounds = SLOTS.with_borrow(|slots| {
        slots
            .iter()
            .filter(|s| s.sound.is_some())
            .map(|s| s.target.id)
            .collect::<Vec<_>>()
    });
    for id in sounds {
        audio(id);
    }
    let stale = SLOTS.with_borrow(|slots| {
        slots
            .iter()
            .filter_map(|s| {
                let timeout = if s.sequence == 0 { 120 } else { 12 };
                s.waiting
                    .filter(|t| t.elapsed() > Duration::from_secs(timeout))
                    .map(|_| s.target.id)
            })
            .collect::<Vec<_>>()
    });
    for id in stale {
        remove(id);
        notify(id, "error");
    }
}

fn profile(w: &str, h: &str, fps: &str) -> Option<Profile> {
    let p = (w.parse().ok()?, h.parse().ok()?, fps.parse().ok()?);
    matches!(
        p,
        (854, 480, 12 | 20 | 30 | 60 | 120)
            | (960, 540, 12 | 20 | 30)
            | (1280, 720, 12 | 20 | 30 | 60 | 120)
            | (1920, 1080, 30 | 60 | 120)
            | (2560, 1440, 30 | 60 | 120)
    )
    .then_some(p)
}

fn visible() -> bool {
    let hwnd = window();
    call_active()
        && !hwnd.is_null()
        && unsafe {
            IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 && GetForegroundWindow() == hwnd
        }
}

pub(super) fn command(message: &str) {
    if message == "screen:capabilities" {
        if loopback::supported() {
            webview::post_screen("screen:loopback");
        }
        return;
    }
    // Frame and sound acknowledgements run up to 170 times a second.
    let mut parts = [""; 6];
    let mut count = 0;
    for part in message.split(':') {
        if count == parts.len() {
            return;
        }
        parts[count] = part;
        count += 1;
    }
    let ["screen", op, id, args @ ..] = &parts[..count] else {
        return;
    };
    let Ok(id) = id.parse::<u32>() else { return };
    if id == 0 {
        return;
    }
    if *op == "stop" && args.is_empty() {
        remove(id);
        return;
    }
    if let ("pick" | "pick-sound", [w, h, fps]) = (*op, args) {
        let Some(profile) = profile(w, h, fps) else {
            notify(id, "error");
            return;
        };
        // A live stream may coexist with a pending source change. No
        // second selection while a picker is already outstanding.
        let allowed = visible()
            && SLOTS.with_borrow(|slots| {
                slots.len() < 2 && slots.iter().all(|s| s.target.id != id && s.sequence != 0)
            });
        if !allowed || unsafe { SetTimer(window(), TIMER, 1000, None) } == 0 {
            notify(id, "cancel");
            return;
        }
        let target = Arc::new(Target::new(id, profile));
        if !target.wake(PICK) {
            notify(id, "error");
            remove(id);
            return;
        }
        SLOTS.with_borrow_mut(|slots| {
            slots.push(Slot {
                target,
                sound_allowed: *op == "pick-sound" && loopback::supported(),
                audio_source: None,
                sound: None,
                buffer: None,
                used: 0,
                generation: 0,
                sequence: 0,
                waiting: Some(Instant::now()),
            })
        });
        return;
    }
    SLOTS.with_borrow_mut(|slots| {
        let Some(slot) = slots.iter_mut().find(|s| s.target.id == id) else {
            return;
        };
        if let ("sound", [epoch]) = (*op, args)
            && let Ok(epoch) = epoch.parse::<u32>()
        {
            slot.sound = None;
            if epoch != 0 {
                if slot.sound_allowed
                    && slot.sequence > 0
                    && call_active()
                    && slot.target.active()
                    && !slot.target.paused()
                    && let Some(app) = slot.audio_source.clone()
                {
                    slot.sound = start_sound(Arc::clone(&slot.target), epoch, app);
                }
                if slot.sound.is_none() {
                    sound_error(id, epoch);
                }
            }
            return;
        }
        if let ("heard", [epoch]) = (*op, args)
            && let Some(sound) = slot.sound.as_mut()
            && epoch.parse() == Ok(sound.epoch)
        {
            sound.waiting = None;
            if !slot.target.wake(SOUND) {
                slot.sound = None;
            }
            return;
        }
        let Ok(mut frame) = slot.target.frame.lock() else {
            return;
        };
        match (*op, args) {
            ("pause", ["1"]) => {
                frame.paused = true;
                // Discard an unpublished frame even on a fast pause/resume.
                // A frame already sent to WebView still needs its own ACK.
                frame.bytes = Vec::new();
                if slot.sequence == 0 || slot.waiting.is_none() {
                    frame.queued = false;
                }
                slot.sound = None;
            }
            ("pause", ["0"]) => frame.paused = false,
            ("size", [w, h, fps]) => {
                if let Some(p) = profile(w, h, fps) {
                    frame.profile = p;
                }
            }
            ("ack", [generation, sequence])
                if slot.sequence != 0
                    && slot.waiting.is_some()
                    && generation.parse() == Ok(slot.generation)
                    && sequence.parse() == Ok(slot.sequence) =>
            {
                frame.queued = false;
                slot.waiting = None;
            }
            _ => return,
        }
        let Some(limit) = frame.idle_limit() else {
            return;
        };
        if frame.bytes.capacity() > limit {
            frame.bytes = Vec::new();
        }
        drop(frame);
        if slot
            .buffer
            .as_mut()
            .is_some_and(|b| b.bytes().len() > limit)
        {
            slot.buffer = None;
            slot.used = 0;
            webview::post_screen(&format!("screen:release:{id}:{}", slot.generation));
        }
    });
}

pub(super) fn pick(id: u32) {
    let Some((target, sound)) = SLOTS.with_borrow(|slots| {
        slots
            .iter()
            .find(|s| s.target.id == id && s.sequence == 0)
            .map(|s| (Arc::clone(&s.target), s.sound_allowed))
    }) else {
        return;
    };
    if !visible() {
        target.ended("cancel");
    } else if loopback::build() == 17763 {
        if capture::legacy_pick(window(), Arc::clone(&target)).is_err() {
            target.ended("error");
        }
    } else if !capture::available() || picker::show(id, sound).is_err() {
        target.ended("error");
    }
}

// Called only by the foreground Win32 picker. The WebView may request
// a picker but cannot name a source or opt into another audio process.
pub(super) fn selected(id: u32, selection: Option<picker::Source>) {
    let Some((target, sound)) = SLOTS.with_borrow(|slots| {
        slots
            .iter()
            .find(|s| s.target.id == id && s.sequence == 0 && s.target.active())
            .map(|s| (s.target.clone(), s.sound_allowed))
    }) else {
        return;
    };
    let Some(choice) = selection.filter(|_| call_active()) else {
        target.ended("cancel");
        return;
    };
    let Some(item) = choice.item() else {
        target.ended("error");
        return;
    };
    if sound {
        let source = choice.sound();
        let status = match (source.is_some(), choice) {
            (true, picker::Source::Window { .. }) => "app-audio",
            (true, picker::Source::Display { .. }) => "desktop-audio",
            _ => "unavailable",
        };
        SLOTS.with_borrow_mut(|slots| {
            if let Some(slot) = slots.iter_mut().find(|s| s.target.id == id) {
                slot.audio_source = source;
            }
        });
        webview::post_screen(&format!("screen:{status}:{id}"));
    }
    if capture::start(item, target.clone()).is_err() {
        target.ended("error");
    }
}

pub(super) fn deliver(id: u32) {
    let result = SLOTS.with_borrow_mut(|slots| {
        let Some(slot) = slots.iter_mut().find(|s| s.target.id == id) else {
            return Ok(());
        };
        let mut frame = slot.target.frame.lock().map_err(|_| "error")?;
        if let Some(reason) = frame.ended {
            return Err(reason);
        }
        if !call_active() {
            return Err("ended");
        }
        if !frame.queued || (slot.sequence != 0 && slot.waiting.is_some()) {
            return Ok(());
        }
        if frame.paused {
            frame.queued = false;
            return Ok(());
        }
        let len = frame.bytes.len();
        let resize = slot.buffer.as_mut().is_none_or(|b| b.bytes().len() < len);
        if resize {
            slot.generation += 1;
            slot.buffer = Some(webview::Shared::new(len).map_err(|_| "error")?);
            slot.used = 0;
        }
        let shared = slot.buffer.as_mut().ok_or("error")?;
        let pixels = shared.bytes();
        pixels[..len].copy_from_slice(&frame.bytes);
        if len < slot.used {
            pixels[len..slot.used].fill(0);
        }
        slot.used = len;
        let (w, h) = frame.size;
        drop(frame);
        if resize {
            shared.send(id, slot.generation).map_err(|_| "error")?;
        }
        slot.sequence = slot.sequence.wrapping_add(1).max(1);
        slot.waiting = Some(Instant::now());
        if !webview::post_screen(&format!(
            "screen:frame:{id}:{}:{}:{w}:{h}",
            slot.generation, slot.sequence
        )) {
            return Err("error");
        }
        Ok(())
    });
    if let Err(why) = result {
        remove(id);
        notify(id, why);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scale(
        out: &mut Vec<u8>,
        size: (u32, u32),
        src: &[u8],
        pitch: usize,
        profile: Profile,
    ) -> Option<(u32, u32)> {
        let row = size.0 as usize * 4;
        if capture::visible_len(row, size.1 as usize, pitch)? > src.len() {
            return None;
        }
        scale_rows(
            out,
            size,
            (pitch == row).then_some(src),
            |y| &src[y * pitch..y * pitch + row],
            profile,
        )
    }

    #[test]
    fn capture_never_copies_outside_source() {
        let source = (0..96).collect::<Vec<u8>>();
        let mut out = Vec::new();
        assert_eq!(
            scale(&mut out, (4, 4), &source, 24, (2, 2, 60)),
            Some((2, 2))
        );
        assert_eq!(
            out,
            [
                28, 29, 30, 31, 36, 37, 38, 39, 76, 77, 78, 79, 84, 85, 86, 87
            ]
        );
        assert_eq!(
            scale(&mut out, (4, 4), &source, 24, (4, 4, 30)),
            Some((4, 4))
        );
        assert_eq!(&out[16..32], &source[24..40]);
        assert!(scale(&mut out, (4, 4), &source[..87], 24, (4, 4, 30)).is_none());
        assert!(scale(&mut out, (4, 4), &source, 12, (4, 4, 30)).is_none());
        assert!(scale(&mut out, (4, 4), &source, usize::MAX, (4, 4, 30)).is_none());
    }

    #[test]
    fn padded_rows_match_packed_pixels_and_skip_unused_lines() {
        let size = (33, 23);
        let packed: Vec<u8> = (0..33 * 23 * 4).map(|n| (n % 197) as u8).collect();
        let mut padded = vec![255; 23 * 160];
        for (line, data) in padded
            .as_chunks_mut::<160>()
            .0
            .iter_mut()
            .zip(packed.as_chunks::<132>().0)
        {
            line[..132].copy_from_slice(data);
        }
        for profile in [(32, 22, 60), (14, 10, 30), (14, 10, 60)] {
            let mut actual = Vec::new();
            let mut expected = Vec::new();
            let dimensions = scale(&mut expected, size, &packed, 132, profile).unwrap();
            let reads = std::cell::Cell::new(0);
            let got = scale_rows(
                &mut actual,
                size,
                None,
                |y| {
                    reads.set(reads.get() + 1);
                    &padded[y * 160..y * 160 + 132]
                },
                profile,
            );
            assert_eq!(got, Some(dimensions));
            assert_eq!(actual, expected);
            let lines = if profile.2 == 30 { 2 } else { 1 };
            assert_eq!(reads.get(), dimensions.1 * lines);
        }
    }
    #[test]
    fn downsample_keeps_thin_lines_at_both_pixel_phases() {
        let mut out = Vec::new();
        for side in [3, 4, 6] {
            let pitch = side * 4 + 8;
            let mut source = vec![255; pitch * (side - 1) + side * 4];
            for phase in [0, 1] {
                for y in 0..side {
                    for x in 0..side {
                        let at = y * pitch + x * 4;
                        let line = if (x + phase) & 1 == 0 { 255 } else { 0 };
                        source[at..at + 4].copy_from_slice(&[line, 17, 255 - line, 255]);
                    }
                }
                let size = (side as u32, side as u32);
                assert_eq!(
                    scale(&mut out, size, &source, pitch, (2, 2, 30)),
                    Some((2, 2))
                );
                assert_eq!(out, [128, 17, 128, 255].repeat(4));
            }
        }
    }

    #[test]
    fn downsample_averages_channels_without_carry_or_padding() {
        let mut out = Vec::new();
        let src = (0..88).collect::<Vec<u8>>();
        assert_eq!(scale(&mut out, (4, 4), &src, 24, (2, 2, 12)), Some((2, 2)));
        assert_eq!(
            out,
            [
                14, 15, 16, 17, 22, 23, 24, 25, 62, 63, 64, 65, 70, 71, 72, 73
            ]
        );
        assert_eq!(box_pixel(&[255; 8], &[255; 8]), [255; 4]);
    }

    #[test]
    fn frame_capacity_tracks_profile_without_doubling_past_it() {
        let profile = (2560, 1440, 60);
        let row = vec![25; 2560 * 4];
        let mut out = Vec::new();
        for (w, h) in [(1920, 1080), (1922, 1082), (2560, 1440), (1280, 720)] {
            let size = scale_rows(&mut out, (w, h), None, |_| &row[..w as usize * 4], profile);
            assert_eq!(size, Some((w, h)));
            assert_eq!(out.len(), w as usize * h as usize * 4);
            assert!(out.capacity() <= frame_limit(profile));
            assert_eq!(out.last(), Some(&25));
        }
    }

    #[test]
    fn capture_profiles_match_direct_and_relay_choices() {
        let relay = [(854, 480), (960, 540), (1280, 720)];
        let direct = [(854, 480), (1280, 720), (1920, 1080), (2560, 1440)];
        for (w, h) in relay.into_iter().chain(direct) {
            for fps in [0, 12, 20, 24, 30, 60, 120, 121] {
                let allowed = relay.contains(&(w, h)) && [12, 20, 30].contains(&fps)
                    || direct.contains(&(w, h)) && [30, 60, 120].contains(&fps);
                assert_eq!(
                    profile(&w.to_string(), &h.to_string(), &fps.to_string()),
                    allowed.then_some((w, h, fps))
                );
            }
        }
        assert!(profile("3840", "2160", "30").is_none());
        assert!(profile("854", "720", "20").is_none());
        assert!(profile("1280", "720", "30.5").is_none());
    }

    #[test]
    fn native_capture_is_bounded_and_stops() {
        let p = profile("2560", "1440", "120").unwrap();
        let target = Target::new(1, p);
        assert_eq!(target.request(), Some(p));
        target.frame.lock().unwrap().paused = true;
        assert_eq!(target.request(), None);
        target.frame.lock().unwrap().paused = false;
        target.frame.lock().unwrap().queued = true;
        assert_eq!(target.request(), None);
        target.frame.lock().unwrap().queued = false;
        target.live.store(false, Ordering::Release);
        assert_eq!(target.request(), None);
    }

    #[test]
    fn only_a_matching_ack_releases_the_frame() {
        let initial = (1280, 720, 30);
        let target = Arc::new(Target::new(4, initial));
        target.frame.lock().unwrap().queued = true;
        SLOTS.with_borrow_mut(|slots| {
            slots.push(Slot {
                target: Arc::clone(&target),
                sound_allowed: false,
                audio_source: None,
                sound: None,
                buffer: None,
                used: 0,
                sequence: 19,
                generation: 2,
                waiting: Some(Instant::now()),
            })
        });
        for stale in ["3:2:19", "4:1:19", "4:2:18", "4:2:19:0", "4:2:19:0:0"] {
            command(&format!("screen:ack:{stale}"));
            assert_eq!(target.request(), None);
        }
        target.frame.lock().unwrap().bytes.resize(8192, 42);
        command("screen:pause:4:1");
        {
            let frame = target.frame.lock().unwrap();
            assert_eq!(frame.bytes.capacity(), 0);
            assert!(frame.queued);
            assert_eq!(frame.idle_limit(), None);
        }
        command("screen:ack:4:2:18");
        assert_eq!(target.frame.lock().unwrap().idle_limit(), None);
        command("screen:ack:4:2:19");
        assert_eq!(target.frame.lock().unwrap().idle_limit(), Some(0));
        assert_eq!(target.request(), None);
        command("screen:size:4:1920:1080:60");
        command("screen:pause:4:0");
        assert_eq!(target.request(), Some((1920, 1080, 60)));
        for _ in 0..32 {
            {
                let mut frame = target.frame.lock().unwrap();
                frame.queued = true;
                frame.bytes.resize(8192, 42);
            }
            command("screen:pause:4:1");
            command("screen:pause:4:0");
            let frame = target.frame.lock().unwrap();
            assert!(!frame.queued);
            assert_eq!(frame.bytes.capacity(), 0);
        }
        // A smaller profile while a frame is in flight waits for its ACK.
        {
            let mut frame = target.frame.lock().unwrap();
            frame.queued = true;
            frame.bytes = vec![17; 1920 * 1080 * 4];
        }
        SLOTS.with_borrow_mut(|slots| {
            slots[0].sequence = 20;
            slots[0].waiting = Some(Instant::now());
        });
        command("screen:size:4:854:480:12");
        command("screen:ack:4:2:19");
        assert_eq!(target.frame.lock().unwrap().bytes.len(), 1920 * 1080 * 4);
        command("screen:ack:4:2:20");
        {
            let frame = target.frame.lock().unwrap();
            assert_eq!(frame.bytes.capacity(), 0);
            assert_eq!(frame.idle_limit(), Some(854 * 480 * 4));
        }
        command("screen:size:4:1280:720:30:extra");
        command("screen:size:4:960:540:120");
        assert_eq!(target.request(), Some((854, 480, 12)));
        command("screen:size:4:1280:720:20");
        assert_eq!(target.request(), Some((1280, 720, 20)));
        clear();
        assert!(!target.active());
    }
}
