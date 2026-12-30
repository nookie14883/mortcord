// One packet contains five mono Opus frames. Keeping their lengths separate
// lets Opus switch modes between frames without repacketizing incompatible TOCs.
const RATE = 48000, FRAME = 960, COUNT = 5, SAMPLES = FRAME * COUNT;
const FRAME_US = 20000, HEADER = 1 + COUNT, MAX_BYTES = HEADER + COUNT * 255;
const decoderConfig = {codec:'opus', sampleRate:RATE, numberOfChannels:1};
// 5 × 100 bytes at 40 kb/s. Even a repair packet fits the original envelope.
const encoderConfig = {...decoderConfig, bitrate:40000, bitrateMode:'constant',
  opus:{format:'opus', frameDuration:FRAME_US}};

export async function codecAvailable() {
  try {
    if (!globalThis.AudioWorkletNode || !globalThis.AudioData || !globalThis.EncodedAudioChunk) return false;
    const [encoder, decoder] = await Promise.all([
      AudioEncoder.isConfigSupported(encoderConfig), AudioDecoder.isConfigSupported(decoderConfig),
    ]);
    return encoder.supported && decoder.supported;
  } catch { return false; }
}

// Keep polling on the audio clock even when the processed track is disabled.
// One outstanding message at most, including when the UI thread is suspended.
if (typeof registerProcessor === 'function') {
  registerProcessor('mortcord-voice-frame', class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.pcm = new Float32Array(Math.round(sampleRate / 10));
      this.spare = null;
      this.position = 0;
      this.ready = true;
      this.port.onmessage = ({data}) => {
        if (data === 'stop') {
          this.closed = true;
          this.pcm = this.spare = null;
        } else if (!this.closed) {
          if (data instanceof Float32Array && data.length === this.pcm.length) this.spare = data;
          this.ready = true;
        }
      };
    }

    process(inputs) {
      if (this.closed) return false;
      const input = inputs[0][0];
      for (let i = 0; i < (input?.length ?? 128); i++) {
        const value = input?.[i] ?? 0;
        this.pcm[this.position++] = value;
        if (Math.abs(value) > 0.00001) this.signal = true;
        if (this.position !== this.pcm.length) continue;
        if (this.ready) {
          this.ready = false;
          const pcm = this.signal ? this.pcm : null;
          this.port.postMessage({pcm, time:currentTime}, pcm ? [pcm.buffer] : []);
          if (pcm) {
            this.pcm = this.spare ?? new Float32Array(Math.round(sampleRate / 10));
            this.spare = null;
          }
        }
        this.position = 0;
        this.signal = false;
      }
      return true;
    }
  });
}

// Keep each 100 ms block complete without waiting for a future packet.
// Band-limit against the lower of the two rates. This also suppresses
// spectral images when converting 44.1 to 48 kHz (160 fractional phases).
function resampler(size) {
  const scale = Math.max(1, size / SAMPLES), radius = Math.ceil(12 * scale);
  const cutoff = .85 / scale, phases = [];
  const input = new Float32Array(size + 2 * radius);
  // AudioData copies the converted block before convert runs again.
  const result = new Float32Array(SAMPLES);
  function kernel(phase) {
    const weights = new Float32Array(2 * radius + 1);
    let sum = 0;
    for (let k = 0; k < weights.length; k++) {
      const x = Math.PI * (k - radius - phase / 160);
      const window = .42 + .5 * Math.cos(x / radius) + .08 * Math.cos(2 * x / radius);
      sum += weights[k] = window * (x ? Math.sin(cutoff * x) / x : cutoff);
    }
    for (let k = 0; k < weights.length; k++) weights[k] /= sum;
    return weights;
  }
  function convert(pcm) {
    input.set(pcm, 2 * radius);
    for (let i = 0; i < SAMPLES; i++) {
      const pos = i * size / SAMPLES, start = Math.floor(pos);
      const phase = Math.round((pos - start) * 160);
      const weights = phases[phase] ??= kernel(phase);
      let sum = 0;
      for (let k = 0; k < weights.length; k++) sum += input[start + k] * weights[k];
      result[i] = sum;
    }
    input.copyWithin(0, size);
    input.fill(0, 2 * radius);
    return result;
  }
  // Keep the coefficient cache across pauses, never the preceding audio.
  return {size, convert, clear() { input.fill(0); result.fill(0); }};
}

// Opus TOC: single frame, mono, exactly 20 ms (SILK, hybrid or CELT).
function validFrame(toc) {
  const config = toc >> 3;
  return (toc & 7) === 0 && (config < 12 ? config % 4 === 1 :
    config < 16 ? config % 2 === 1 : config % 4 === 3);
}

export function encodeVoice(context, processedStream, onPacket, onError, epoch = () => 0, needSilence) {
  const [track] = processedStream.getAudioTracks();
  let closed = false, source, worklet, encoder, packet, count, offset, capturedAt, revision, timestamp = 0;
  const enabled = () => track.enabled && !track.muted && track.readyState === 'live';
  let lastEpoch = epoch(), wasEnabled = enabled(), filter, silence;

  function close() {
    if (closed) return;
    closed = true;
    if (worklet) {
      worklet.port.onmessage = worklet.onprocessorerror = null;
      worklet.port.postMessage('stop');
      worklet.port.close();
      worklet.disconnect();
    }
    source?.disconnect();
    if (encoder && encoder.state !== 'closed') encoder.close();
    filter = null;
    packet = null;
  }

  function fail() {
    if (closed) return;
    close();
    onError(new Error('Не удалось подготовить звук для резервной связи.'));
  }

  function output(chunk) {
    // Chromium rounds some Opus timestamps down by one microsecond.
    if (closed || !packet || chunk.timestamp < timestamp - 1) return;
    if (Math.abs(chunk.timestamp - timestamp - count * FRAME_US) > 1 || chunk.byteLength < 2 || chunk.byteLength > 255) return fail();
    chunk.copyTo(packet.subarray(offset));
    if (!validFrame(packet[offset])) return fail();
    packet[++count] = chunk.byteLength;
    offset += chunk.byteLength;
    if (count === COUNT) {
      const fresh = enabled() && revision === epoch() && context.currentTime - capturedAt <= 0.2;
      const bytes = fresh ? packet.slice(0, offset) : null;
      packet = null;
      if (!bytes) {
        encoder.reset();
        filter?.clear();
      }
      onPacket(bytes, silence);
    }
  }

  function tick({data}) {
    if (closed) return;
    try {
      encode(data);
    } finally {
      // AudioData has copied its input. Return one cleared block in the ACK
      // so the audio thread can alternate buffers without allocating at 10 Hz.
      if (!closed) {
        if (data.pcm) {
          data.pcm.fill(0);
          worklet.port.postMessage(data.pcm,[data.pcm.buffer]);
        } else worklet.port.postMessage('ready');
      }
    }
  }

  function encode({pcm, time}) {
    timestamp += COUNT * FRAME_US;
    // A rapid mute/unmute can fit inside a single worklet block. Discard its
    // pre-mute samples even if the track has already reopened by delivery.
    const active = enabled(), current = epoch();
    const interrupted = wasEnabled && lastEpoch !== current;
    wasEnabled = active;
    lastEpoch = current;
    // Drop stale or unfinished audio. Never flush a tail across mute/PTT.
    if (!active || interrupted || packet || context.currentTime - time > 0.2 || (!pcm && !needSilence?.())) {
      if (encoder.state === 'configured') encoder.reset();
      filter?.clear();
      packet = null;
      onPacket(null);
      return;
    }
    try {
      // One normal Opus packet for a new listener when the open input
      // happens to be quiet. Never carry resampler or Opus history into it.
      silence = !pcm;
      if (silence) {
        if (encoder.state === 'configured') encoder.reset();
        pcm = new Float32Array(SAMPLES);
      }
      if (encoder.state === 'unconfigured') encoder.configure(encoderConfig);
      if (pcm.length === SAMPLES) filter = null;
      else if (filter?.size !== pcm.length) filter = resampler(pcm.length);
      else if (time - capturedAt > .15) filter.clear();
      capturedAt = time;
      revision = current;
      packet = new Uint8Array(MAX_BYTES);
      packet[0] = 1;
      count = 0;
      offset = HEADER;
      const data = new AudioData({format:'f32', sampleRate:RATE, numberOfFrames:SAMPLES,
        numberOfChannels:1, timestamp, data:filter ? filter.convert(pcm) : pcm});
      try { encoder.encode(data); } finally { data.close(); }
    } catch { fail(); }
  }

  async function start() {
    await context.audioWorklet.addModule(import.meta.url);
    if (closed) return;
    encoder = new AudioEncoder({output, error:fail});
    source = context.createMediaStreamSource(processedStream);
    worklet = new AudioWorkletNode(context, 'mortcord-voice-frame', {
      numberOfOutputs:0, channelCount:1, channelCountMode:'explicit',
    });
    worklet.onprocessorerror = fail;
    worklet.port.onmessage = tick;
    source.connect(worklet);
  }
  start().catch(fail);
  return {close};
}

// Correct drift inside a block, keeping playback at the original sample rate.
// Find a nearby matching waveform, then overlap 5 ms to repeat or skip a few
// milliseconds without changing pitch or cutting at an arbitrary sample.
function playoutBuffer(context, samples, error, missed, pressure) {
  if (Math.abs(error) < .008) {
    const buffer = context.createBuffer(1, SAMPLES, RATE);
    buffer.copyToChannel(samples, 0);
    return buffer;
  }
  const width = 240, search = 144;
  // After one lost packet allow up to 4 ms more correction to refill the
  // buffer, avoiding a second underrun on the next slightly late packet.
  // Only a late batch with more audio ready can spend up to 18 ms
  // catching up. Keep the normal 8.5 ms target during conversation.
  const limit = pressure && error < -.018 ? 864 : missed && error > 0 ? 600 : 408;
  const target = Math.min(limit, Math.round(Math.abs(error) * RATE / 2));
  const direction = Math.sign(error);
  // Avoid cutting out a short consonant or repeating its attack. Compare
  // the entire span the edit can touch, including the overlap and search.
  // Keep the usual midpoint unless a side is at least 6 dB quieter.
  const center = (SAMPLES - width) / 2, step = SAMPLES / 4;
  const reach = target + search;
  const from = direction > 0 ? center - reach : center;
  let left = 0, middle = 0, right = 0;
  for (let i = from; i < from + width + reach; i++) {
    left += samples[i - step] ** 2;
    middle += samples[i] ** 2;
    right += samples[i + step] ** 2;
  }
  const mid = Math.min(left, right) * 4 < middle ? center + (left < right ? -step : step) : center;
  let best = Infinity, shift = 0;
  for (let distance = Math.max(120, target - search); distance <= reach; distance++) {
    const offset = direction * distance;
    let diff = 0, power = 1e-8;
    for (let i = mid; i < mid + width; i += 3) {
      const a = samples[i], b = samples[i - offset];
      diff += (a - b) ** 2;
      power += a * a + b * b;
    }
    const cost = diff / power + Math.abs(target - distance) * .00002;
    if (cost < best) { best = cost; shift = offset; }
  }
  // Splice directly into the final, independently scheduled audio buffer.
  const buffer = context.createBuffer(1, SAMPLES + shift, RATE);
  const result = buffer.getChannelData(0);
  result.set(samples.subarray(0, mid));
  for (let i = 0; i < width; i++) {
    const a = samples[mid + i], b = samples[mid + i - shift];
    result[mid + i] = a + (b - a) * (i / width);
  }
  result.set(samples.subarray(mid + width - shift), mid + width);
  return buffer;
}

export function decodeVoice(context, onError, onPlayed) {
  const node = context.createGain();
  const playing = new Set(), pending = [];
  let decoder, scratch, closed = false, timestamp = 0, end = 0;
  let lastPacket = 0, nominal = 0, jitter = 0, holdUntil = 0;
  let smooth = 0, extended = false, played = false, deadline;

  function reset() {
    clearTimeout(deadline);
    deadline = undefined;
    played = extended = false;
    smooth = 0;
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = scratch = null;
    pending.length = 0;
    end = lastPacket = nominal = jitter = holdUntil = 0;
    node.gain.cancelScheduledValues(0);
    node.gain.value = 0;
    for (const source of playing) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    playing.clear();
  }

  function close() {
    closed = true;
    reset();
    node.disconnect();
  }

  function fail() {
    if (closed) return;
    reset();
    onError(new Error('Не удалось воспроизвести резервный голосовой канал.'));
  }

  function output(data) {
    try {
      const block = pending[0];
      if (!block || data.timestamp < block.timestamp - 1) return;
      if (Math.abs(data.timestamp - block.timestamp - block.count * FRAME_US) > 1 || data.sampleRate !== RATE
        || data.numberOfFrames !== FRAME || data.numberOfChannels !== 1) return fail();
      // Only the validated head of the queue may write. All five frames
      // must arrive in order before the scratch space can be played.
      data.copyTo(scratch.subarray(block.count * FRAME), {planeIndex:0, format:'f32-planar'});
      if (++block.count !== COUNT) return;
      pending.shift();
      const now = context.currentTime;
      const start = end > now ? end : now + (block.resume ? .006 : block.lead);
      const missed = block.resume && !block.contiguous;
      // When the network settles at a higher delay, each new block may
      // already be due. Shortening it then creates a gap on every tick.
      const offset = start - block.nominal;
      const pressure = (pending.length > 0 || start > now + .080) && offset > .260;
      let drift = block.target - offset;
      if (!pending.length && start < now + .055 && offset > .175) {
        // Rebuild a small scheduling margin on a rising path. Leave room
        // for a returning batch under the 260 ms queue limit.
        const refill = offset < .235 && start < now + .020;
        drift = Math.max(refill ? .016 : 0, drift);
      }
      const buffer = playoutBuffer(context, scratch, drift, missed, pressure);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(node);
      source.onended = () => {
        source.disconnect();
        if (!playing.delete(source) || played) return;
        played = true;
        clearTimeout(deadline);
        onPlayed?.();
      };
      playing.add(source);
      // Only fade at a real break. The next timely block cancels the tail
      // before it starts, avoiding a periodic dip at every packet boundary.
      if (block.contiguous && end > now + .005) {
        node.gain.cancelScheduledValues(end - .003);
      } else {
        node.gain.setValueAtTime(0, start);
        node.gain.linearRampToValueAtTime(1, start + .003);
      }
      end = start + buffer.duration;
      node.gain.setValueAtTime(1, end - .003);
      node.gain.linearRampToValueAtTime(0, end);
      source.start(start);
      // Match the next start exactly. At 44.1 kHz resampling can otherwise
      // overlap the two 48 kHz buffers for a single output sample.
      source.stop(end);
    } catch { fail(); }
    finally { data.close(); }
  }

  // A returning batch can be a few milliseconds early. Let the transport
  // retry inside its existing reorder window, without extending either queue.
  function retryMs() {
    const ahead = Math.max(0, end - context.currentTime) + pending.length * .1;
    if (ahead > .26) return Math.max(8, Math.ceil((ahead - .26) * 1000));
    return pending.length + playing.size >= 4 || pending.length >= 3 ? 8 : 0;
  }

  function push(bytes, seq) {
    if (closed || !(bytes instanceof Uint8Array) || bytes.length < HEADER + COUNT * 2
      || bytes.length > MAX_BYTES || bytes[0] !== 1) return false;
    // Bound both the decoder queue and audio scheduled ahead of playback.
    if (retryMs()) return false;
    const frames = [];
    let offset = HEADER;
    for (let i = 1; i <= COUNT; i++) {
      const size = bytes[i];
      if (size < 2 || offset + size > bytes.length || !validFrame(bytes[offset])) return false;
      frames.push(bytes.subarray(offset, offset + size));
      offset += size;
    }
    if (offset !== bytes.length) return false;
    const now = context.currentTime;
    // Follow the earliest arrival clock with a little room for clock skew.
    // React quickly to late bursts and drain the cushion gradually afterwards.
    // A single missing packet is not a fresh call. Keep the delivery clock
    // but fade across the break. Only received audio is scheduled.
    const distance = seq - lastPacket;
    const resume = lastPacket > 0 && (distance === 1 || distance === 2) && now - nominal < .4;
    const recent = lastPacket > 0 && distance > 0 && distance <= 16 && now - nominal <= 1.8;
    // A longer network path can exceed the resume window for every
    // packet. Keep adjacent audio joined while the previous block is
    // still playing. output() checks the actual playback deadline.
    const contiguous = recent && distance === 1;
    // Keep the arrival clock across a short break, even if the first
    // packet of the next phrase is late. Do not replay the missing audio.
    // A long wait is mostly network delay. Don't let it move the clock
    // so far that a returning burst appears to be on time.
    const step = jitter > .2 && now - nominal - distance * .100 > .2 ? .10005 : .1005;
    nominal = recent ? Math.min(now, nominal + distance * step) : now;
    // Keep a peak across short pauses and recurring bursts, then decay
    // quickly once the path settles. Never carry audio across a reset.
    const late = now - nominal;
    if (late >= jitter * .9) {
      // Mid-sized stalls often recur a few seconds apart. Keep their peak
      // longer than ordinary jitter, but drain a very deep queue sooner.
      holdUntil = now + (late > .18 ? 2.55 : late >= .065 ? 2.9 : 1.5);
      extended = false;
    } else if (!resume && !extended) {
      // Extend once per peak. A series of short phrases must not keep
      // renewing a large reserve after the connection has recovered.
      holdUntil = Math.max(holdUntil, now + 1.5);
      extended = true;
    }
    // Leave 18 ms below the 260 ms queue guard for drift correction
    // and audio clock rounding when several packets arrive together.
    const maxTarget = .242;
    jitter = recent ? Math.min(maxTarget, Math.max(late, now <= holdUntil ? jitter : jitter * .78)) : 0;
    const ceiling = Math.min(maxTarget, Math.max(.17, jitter + .012));
    const quick = recent && distance <= 7 && jitter < .025 && smooth >= 10;
    smooth = contiguous && jitter < .035 ? smooth + 1 : 0;
    const target = Math.min(ceiling, (smooth >= 36 ? .030 : .045) + jitter * 1.25);
    // Credit time already spent waiting for the first packet of a phrase.
    const lead = quick ? .006 + jitter : Math.min(jitter > .18 ? .22 : .14, Math.max(.010, target - late));
    lastPacket = seq;
    try {
      if (!decoder) {
        scratch = new Float32Array(SAMPLES);
        const current = decoder = new AudioDecoder({
          output:data => decoder === current ? output(data) : data.close(),
          error:() => { if (decoder === current) fail(); },
        });
        decoder.configure(decoderConfig);
        // A quiet or muted peer has no deadline. Once a valid first
        // packet arrives, a wedged decoder must not stay pending forever.
        if (onPlayed) deadline = setTimeout(fail, 2500);
      }
      pending.push({timestamp, count:0, contiguous, resume, nominal, target, lead});
      for (const data of frames) {
        decoder.decode(new EncodedAudioChunk({type:'key', timestamp, duration:FRAME_US, data}));
        timestamp += FRAME_US;
      }
      return true;
    } catch { fail(); return false; }
  }
  return {node, push, retryMs, reset, close};
}
