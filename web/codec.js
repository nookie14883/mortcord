// One packet contains five mono Opus frames. Keeping their lengths separate
// lets Opus switch modes between frames without repacketizing incompatible TOCs.
const RATE = 48000, FRAME = 960, COUNT = 5, SAMPLES = FRAME * COUNT;
const FRAME_US = 20000, HEADER = 1 + COUNT, MAX_BYTES = HEADER + COUNT * 255;
const decoderConfig = {codec:'opus', sampleRate:RATE, numberOfChannels:1};
const encoderConfig = {...decoderConfig, bitrate:32000, bitrateMode:'constant',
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
      this.position = 0;
      this.ready = true;
      this.port.onmessage = ({data}) => {
        if (data === 'stop') this.closed = true;
        else this.ready = true;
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
          if (pcm) this.pcm = new Float32Array(Math.round(sampleRate / 10));
        }
        this.position = 0;
        this.signal = false;
      }
      return true;
    }
  });
}

// Keep complete 100 ms blocks even at 44.1 kHz. A streaming resampler inside
// AudioEncoder would hold back the final frame until another block arrives.
function at48k(pcm) {
  if (pcm.length === SAMPLES) return pcm;
  const result = new Float32Array(SAMPLES);
  for (let i = 0; i < SAMPLES; i++) {
    const x = i * pcm.length / SAMPLES, j = Math.floor(x);
    result[i] = pcm[j] + ((pcm[j + 1] ?? pcm[j]) - pcm[j]) * (x - j);
  }
  return result;
}

// Opus TOC: single frame, mono, exactly 20 ms (SILK, hybrid or CELT).
function validFrame(toc) {
  const config = toc >> 3;
  return (toc & 7) === 0 && (config < 12 ? config % 4 === 1 :
    config < 16 ? config % 2 === 1 : config % 4 === 3);
}

export function encodeVoice(context, processedStream, onPacket, onError, epoch = () => 0) {
  const [track] = processedStream.getAudioTracks();
  let closed = false, source, worklet, encoder, packet, count, offset, capturedAt, revision, timestamp = 0;
  const enabled = () => track.enabled && !track.muted && track.readyState === 'live';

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
      if (!bytes) encoder.reset();
      onPacket(bytes);
    }
  }

  function tick({data:{pcm, time}}) {
    if (closed) return;
    worklet.port.postMessage('ready');
    timestamp += COUNT * FRAME_US;
    // Drop stale or unfinished audio. Never flush a tail across mute/PTT.
    if (!pcm || !enabled() || packet || context.currentTime - time > 0.2) {
      if (encoder.state === 'configured') encoder.reset();
      packet = null;
      onPacket(null);
      return;
    }
    try {
      if (encoder.state === 'unconfigured') encoder.configure(encoderConfig);
      capturedAt = time;
      revision = epoch();
      packet = new Uint8Array(MAX_BYTES);
      packet[0] = 1;
      count = 0;
      offset = HEADER;
      const data = new AudioData({format:'f32', sampleRate:RATE, numberOfFrames:SAMPLES,
        numberOfChannels:1, timestamp, data:at48k(pcm)});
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

export function decodeVoice(context, onError) {
  const node = context.createGain();
  const playing = new Set(), pending = [];
  let decoder, closed = false, timestamp = 0, end = 0;
  let lastPacket = 0, lastTime = 0, jitter = 0;

  function reset() {
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = null;
    pending.length = 0;
    end = lastPacket = lastTime = jitter = 0;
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
      data.copyTo(block.samples.subarray(block.count * FRAME), {planeIndex:0, format:'f32-planar'});
      if (++block.count !== COUNT) return;
      pending.shift();
      const buffer = context.createBuffer(1, SAMPLES, RATE);
      buffer.copyToChannel(block.samples, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(node);
      source.onended = () => { playing.delete(source); source.disconnect(); };
      playing.add(source);
      const now = context.currentTime;
      // Rebuild the playout cushion after an underrun. Stable links stay
      // near 60 ms while variable delivery may use up to 140 ms.
      const start = end > now ? end : now + Math.min(0.14, 0.06 + jitter * 2);
      source.start(start);
      end = start + buffer.duration;
    } catch { fail(); }
    finally { data.close(); }
  }

  function push(bytes, seq) {
    if (closed || !(bytes instanceof Uint8Array) || bytes.length < HEADER + COUNT * 2
      || bytes.length > MAX_BYTES || bytes[0] !== 1) return false;
    // Bound both the decoder queue and audio scheduled ahead of playback.
    if (pending.length + playing.size >= 4 || pending.length >= 3
      || Math.max(0, end - context.currentTime) + pending.length * 0.1 > 0.26) return false;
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
    if (seq === lastPacket + 1 && lastPacket && now - lastTime < 0.4) {
      jitter += (Math.abs(now - lastTime - 0.1) - jitter) / 8;
    }
    lastPacket = seq;
    lastTime = now;
    try {
      if (!decoder) {
        decoder = new AudioDecoder({output, error:fail});
        decoder.configure(decoderConfig);
      }
      pending.push({timestamp, count:0, samples:new Float32Array(SAMPLES)});
      for (const data of frames) {
        decoder.decode(new EncodedAudioChunk({type:'key', timestamp, duration:FRAME_US, data}));
        timestamp += FRAME_US;
      }
      return true;
    } catch { fail(); return false; }
  }
  return {node, push, reset, close};
}
