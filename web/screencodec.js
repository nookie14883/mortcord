// One visible VP8 frame per packet. Check the dimensions in the actual
// key frame before allowing the decoder to allocate its reference buffers.
const MAX_KEY = 126000, MAX_DELTA = 16000, KEY_MS = 1200;
export const SCREEN_FPS = 30;

export function screenCodecAvailable() {
  return typeof VideoEncoder === 'function' && typeof VideoDecoder === 'function' &&
    typeof EncodedVideoChunk === 'function' && typeof VideoFrame === 'function' &&
    typeof MediaStreamTrackProcessor === 'function' && typeof MediaStreamTrackGenerator === 'function';
}

function valid(bytes, key) {
  if (!(bytes instanceof Uint8Array) || typeof key !== 'boolean' ||
      bytes.length < (key ? 11 : 4) || bytes.length > (key ? MAX_KEY : MAX_DELTA)) return false;
  const tag = bytes[0] | bytes[1] << 8 | bytes[2] << 16;
  // Only versions 0–3, a visible frame, and a complete first partition.
  if ((tag & 25) !== (key ? 16 : 17) || !(tag >> 5) ||
      (key ? 10 : 3) + (tag >> 5) >= bytes.length) return false;
  if (!key) return true;
  if (bytes[3] !== 0x9d || bytes[4] !== 1 || bytes[5] !== 0x2a) return false;
  // Including both scale bits here also rejects non-zero scale hints.
  const w = bytes[6] | bytes[7] << 8, h = bytes[8] | bytes[9] << 8;
  return w >= 2 && h >= 2 && w <= 1280 && h <= 720 && !(w & 1) && !(h & 1);
}

// Reduce cadence before sacrificing text resolution. Let WebCodecs scale
// directly from the source VideoFrame without a CPU canvas readback.
// Width, height, base FPS, bitrate, optional screen FPS. Retain the base
// rate for camera capture and for the per-pixel budget on small windows.
const profiles = [
  [1280,720,20,1100000,SCREEN_FPS], [1280,720,13,800000,20], [960,540,12,580000],
  [768,432,10,380000], [512,288,8,235000], [320,180,6,130000],
];

export function encodeScreen(track, settings, output, fail) {
  const screen = settings.kind === 'screen';
  const bound = (value, max) => Number.isFinite(value) && value > 0 ? Math.min(value,max) : max;
  let maxW, maxH, maxFps, maxRate;
  function limits(profile) {
    maxW = bound(profile.width,screen ? 1280 : 960);
    maxH = bound(profile.height,screen ? 720 : 540);
    maxFps = Math.max(1,bound(profile.fps,screen ? SCREEN_FPS : 20));
    maxRate = screen ? bound(profile.bitrate,1100000) : 1100000;
  }
  limits(settings);
  let encoder, reader, retained, timer, deferred, format, closed = false;
  let level = 0, next = 0, request = true, lastKey = -Infinity, timestamp = 0;
  let changed = -Infinity, lastOverflow = -Infinity, stableSince = 0, lastSuccess = 0, overload = 0;
  const active = () => !closed && track.readyState === 'live' && track.enabled && !track.muted;

  function resetEncoder() {
    clearTimeout(timer);
    clearTimeout(deferred);
    deferred = null;
    if (!closed && format && encoder.state === 'configured') encoder.reset();
    format = null;
    next = overload = 0;
    request = true;
  }
  function discard() {
    resetEncoder();
    retained?.close();
    retained = null;
  }
  // Keep the capture reader and congestion history. A static desktop may
  // not deliver another frame, so encode the latest picture as a new key.
  function reconfigure(profile) {
    if (closed || !screen) return;
    limits(profile);
    resetEncoder();
    if (retained) refresh();
  }
  function close() {
    if (closed) return;
    closed = true;
    discard();
    track.removeEventListener('mute', discard);
    track.removeEventListener('ended', error);
    reader?.cancel().catch(() => {});
    if (encoder && encoder.state !== 'closed') encoder.close();
  }
  function error() {
    if (closed) return;
    close();
    fail(new Error('Не удалось подготовить видео для передачи через сервер.'));
  }

  function change(target, now) {
    changed = now;
    stableSince = 0;
    level = Math.min(profiles.length-1, Math.max(0,target));
    request = true;
  }
  function adapt(congested) {
    if (closed) return;
    const now = performance.now();
    if (congested) {
      stableSince = 0;
      if (level < profiles.length-1 && now-changed > 1500) change(level+1,now);
    } else if (level) {
      if (!stableSince || now-lastSuccess > 2000) stableSince = now;
      lastSuccess = now;
      if (now-stableSince > 10000) change(level-1,now);
    }
    // The transport can still wake us via the call's audio clock when
    // background JS timers are throttled and the desktop hasn't changed.
    if (retained && (now-lastKey >= KEY_MS || (request && now-lastKey >= 250))) refresh();
    else if (deferred && now >= next) refresh(false);
  }

  // Static desktop tracks may stop producing frames. Keep one latest
  // reference for late joiners. Never own or stop the user's capture track.
  function refresh(periodic = true) {
    if (!active()) return discard();
    try { submit(retained,periodic); } catch { error(); }
  }
  // A desktop may stop producing frames immediately after a mouse click.
  // Keep the latest change for the next slot, not the next keyframe.
  function defer(delay) {
    if (!screen || deferred) return;
    deferred = setTimeout(() => {
      deferred = null;
      refresh(false);
    }, Math.ceil(delay));
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (screen && retained && !closed) timer = setTimeout(refresh,delay);
  }
  function keyframe() {
    if (closed) return;
    request = true;
    if (retained) schedule(Math.max(0, lastKey + 250 - performance.now()));
  }

  function encoded(chunk) {
    if (!active()) return;
    const key = chunk.type === 'key';
    if (chunk.byteLength > (key ? MAX_KEY : MAX_DELTA)) {
      // Discard dependent frames, too. A very noisy intra frame must
      // immediately step down in dimensions, not just lower its FPS.
      encoder.reset();
      format = null;
      const now = performance.now();
      // VP8 can overshoot on the first delta after a periodic keyframe
      // even on a static page. Retry at the same size once per second.
      if (key || !screen || now-lastOverflow < 1000)
        change(key ? Math.max(2,level+1) : level+1,now);
      lastOverflow = now;
      schedule(90);
      return;
    }
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    if (!valid(bytes,key)) return error();
    if (key) {
      lastKey = performance.now();
      schedule(KEY_MS);
    }
    try { output(bytes,key); } catch { error(); }
  }

  function submit(frame, periodic = false) {
    const now = performance.now();
    if (!periodic && now < next) return defer(next-now);
    clearTimeout(deferred);
    deferred = null;
    if (encoder.encodeQueueSize >= 2) {
      if (++overload >= 3 && level < profiles.length-1 && now-changed > 1500) change(level+1,now);
      if (periodic) schedule(100);
      else defer(50);
      return;
    }
    overload = 0;
    const [w,h,baseFps,rate,screenFps=baseFps] = profiles[level];
    const scale = Math.min(1, maxW/frame.displayWidth, maxH/frame.displayHeight,
      w/frame.displayWidth, h/frame.displayHeight);
    const width = Math.max(2,2*Math.floor(frame.displayWidth*scale/2));
    const height = Math.max(2,2*Math.floor(frame.displayHeight*scale/2));
    const framerate = Math.min(screen ? screenFps : baseFps,maxFps);
    // On dense text VP8 can overspend its budget after *every* periodic
    // key. Reinitialize at the usual key boundaries for a few seconds so
    // the next delta fits. Leave camera and uncomplicated screens alone.
    const periodicKey = periodic || now-lastKey >= KEY_MS;
    const guard = screen && !level && now-lastOverflow < 8000;
    if (!format || width !== format.width || height !== format.height || level !== format.level ||
        (periodicKey && (guard || format.guard))) {
      if (format) encoder.reset();
      const cap = guard ? Math.min(rate,800000) : rate;
      const bitrate = Math.min(cap, maxRate, Math.max(130000, Math.round(width*height*Math.min(baseFps,maxFps)*.18)));
      encoder.configure({codec:'vp8', width,height,framerate,bitrate,bitrateMode:'constant',
        latencyMode:'realtime', contentHint:screen ? 'text' : 'motion'});
      format = {width,height,level,guard};
      request = true;
    }
    const keyFrame = !format.sent || periodicKey || (request && now-lastKey >= 250);
    timestamp = Math.max(timestamp+1, Math.round(now*1000));
    const timed = new VideoFrame(frame,{timestamp});
    try { encoder.encode(timed,{keyFrame}); }
    finally { timed.close(); }
    format.sent = true;
    if (keyFrame) {
      lastKey = now;
      request = false;
      // Realtime encoders can skip frames without producing an output.
      if (screen) schedule(KEY_MS);
    }
    // Keep fractional cadence for 30/60 Hz sources, never catch up in bursts.
    const period = 1000/framerate;
    if (screen && (!next || now-next > period)) next = now + period;
    else next = Math.max(next + period, now + period*.55);
  }

  async function pump() {
    try {
      encoder = new VideoEncoder({output:encoded,error});
      reader = new MediaStreamTrackProcessor({track,maxBufferSize:1}).readable.getReader();
      track.addEventListener('mute',discard);
      track.addEventListener('ended',error);
      while (!closed) {
        const {done,value} = await reader.read();
        if (done) return error();
        try {
          if (!active()) { discard(); continue; }
          if (screen) {
            retained?.close();
            retained = value.clone();
          }
          submit(value);
        } finally { value.close(); }
      }
    } catch { error(); }
    finally { reader?.releaseLock(); }
  }
  pump();
  return {close,keyframe,adapt,reconfigure};
}

export function decodeScreen(fail) {
  const track = new MediaStreamTrackGenerator({kind:'video'});
  const writer = track.writable.getWriter();
  let decoder, latest, closed = false, writing = false, timestamp = 0;
  function reset() {
    latest?.close();
    latest = null;
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = null;
  }
  function close() {
    if (closed) return;
    closed = true;
    reset();
    track.stop();
    writer.abort().catch(() => {}).finally(() => writer.releaseLock());
  }
  function error() {
    if (closed) return;
    close();
    fail(new Error('Не удалось воспроизвести видео через сервер.'));
  }
  async function display(frame) {
    if (closed) return frame.close();
    if (writing) {
      latest?.close();
      latest = frame;
      return;
    }
    writing = true;
    while (frame) {
      try { await writer.write(frame); }
      catch { error(); }
      finally { frame.close(); }
      frame = latest;
      latest = null;
    }
    writing = false;
  }
  const busy = () => decoder?.decodeQueueSize >= 4;
  function push(bytes,key) {
    if (closed) return false;
    if (!valid(bytes,key)) { reset(); return false; }
    if (busy()) reset();
    try {
      if (!decoder) {
        if (!key) return false;
        const run = decoder = new VideoDecoder({
          output:frame => decoder === run ? display(frame) : frame.close(),
          error:() => { if (decoder === run) error(); },
        });
        decoder.configure({codec:'vp8',optimizeForLatency:true});
      }
      timestamp = Math.max(timestamp+1, Math.round(performance.now()*1000));
      decoder.decode(new EncodedVideoChunk({type:key?'key':'delta',timestamp,data:bytes}));
      return true;
    } catch { reset(); return false; }
  }
  return {track,push,reset,close,get busy() {return busy();}};
}
