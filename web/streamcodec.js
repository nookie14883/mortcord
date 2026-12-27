// Stereo Opus for screen audio only. The video transport authenticates the
// entire packet before delivery. No microphone processing or voice gain here.
const RATE = 48000, FRAME = 960, US = 20000, MAX = 10, HEADER = 5;
const config = {codec:'opus', sampleRate:RATE, numberOfChannels:2};
const encode = {...config, bitrate:96000, bitrateMode:'constant',
  opus:{format:'opus', frameDuration:US}};

// Single 20 ms frame. The Opus encoder can use mono coding for centred audio.
function valid(toc) {
  const mode = toc >> 3;
  return (toc & 3) === 0 && (mode < 12 ? mode % 4 === 1 :
    mode < 16 ? mode % 2 === 1 : mode % 4 === 3);
}

export function streamEncoder(fail) {
  const queue = [], pending = new Map();
  let codec, closed = false, serial = 0;
  function close() {
    closed = true;
    queue.length = 0;
    pending.clear();
    if (codec && codec.state !== 'closed') codec.close();
  }
  function error() {
    if (closed) return;
    close();
    fail(new Error('Не удалось подготовить звук трансляции.'));
  }
  function output(chunk) {
    const id = Math.round(chunk.timestamp / US);
    const at = pending.get(id);
    if (closed || at === undefined) return;
    pending.delete(id);
    if (chunk.byteLength < 2 || chunk.byteLength > 255) return error();
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    if (!valid(data[0])) return error();
    if (queue.length && queue.at(-1).id+1 !== id) queue.length = 0;
    if (queue.length === MAX) queue.shift();
    queue.push({id,at,data});
  }
  function push(pcm) {
    if (closed || !(pcm instanceof Int16Array) || pcm.length !== FRAME*2) return false;
    const id = ++serial;
    if (pending.size >= MAX) return false;
    try {
      if (!codec) {
        codec = new AudioEncoder({output,error});
        codec.configure(encode);
      }
      pending.set(id,performance.now());
      const data = new AudioData({format:'s16',sampleRate:RATE,numberOfChannels:2,
        numberOfFrames:FRAME,timestamp:id*US,data:pcm});
      try { codec.encode(data); } finally { data.close(); }
      return true;
    } catch { error(); return false; }
  }
  // First frame number (u32), count (u8), one length per frame, then Opus.
  // Under pressure prefer the latest complete frames over stale audio.
  function take(maxBytes = 2560) {
    if (!queue.length || !Number.isFinite(maxBytes)) return null;
    let size = HEADER, start = queue.length;
    const cutoff = performance.now()-250;
    while (start) {
      const row = queue[start-1];
      if (row.at < cutoff || size + 1 + row.data.length > maxBytes) break;
      size += 1 + row.data.length;
      start--;
    }
    if (start === queue.length) return null;
    const packet = new Uint8Array(size);
    new DataView(packet.buffer).setUint32(0,queue[start].id);
    const count = packet[4] = queue.length - start;
    let offset = HEADER + count;
    for (let i=0; i<count; i++) {
      const {data} = queue[start+i];
      packet[HEADER+i] = data.length;
      packet.set(data,offset);
      offset += data.length;
    }
    queue.length = 0;
    return packet;
  }
  return {push,take,close};
}

function unpack(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < HEADER + 3 || bytes.length > HEADER + MAX*256) return;
  const count = bytes[4], frames = [];
  if (!count || count > MAX) return;
  let offset = HEADER + count;
  for (let i=0; i<count; i++) {
    const length = bytes[HEADER+i];
    if (length < 2 || offset + length > bytes.length || !valid(bytes[offset])) return;
    frames.push(bytes.subarray(offset,offset+length));
    offset += length;
  }
  if (offset !== bytes.length) return;
  return {frames,id:new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(0)};
}

// Recover only the extra delay from an underrun. Join similar waveforms
// at the same sample on both channels instead of changing playback pitch.
function shorten(buffer, spare) {
  const width = 288, limit = Math.floor(Math.min(spare*RATE, buffer.length*.035, 288));
  if (limit < 80) return 0;
  const left = buffer.getChannelData(0), right = buffer.getChannelData(1);
  const start = (buffer.length-width-limit) >> 1;
  let best = .5, skip = 0;
  for (let shift = Math.max(80,limit >> 1); shift <= limit; shift++) {
    let error = 0, power = 1e-8;
    for (let i=start; i<start+width; i+=3) {
      const a = left[i], b = left[i+shift], c = right[i], d = right[i+shift];
      error += (a-b)**2 + (c-d)**2;
      power += a*a + b*b + c*c + d*d;
    }
    const cost = error/power + (limit-shift)*.0001;
    if (cost < best) { best = cost; skip = shift; }
  }
  if (!skip) return 0;
  for (const samples of [left,right]) {
    for (let i=start; i<start+width; i++) {
      samples[i] += (samples[i+skip]-samples[i]) * ((i-start)/width);
    }
    samples.copyWithin(start+width,start+width+skip);
  }
  return skip/RATE;
}

export function streamDecoder(context, destination, fail) {
  const gate = context.createGain();
  gate.connect(destination);
  const pending = [], playing = new Set();
  let codec, closed = false, timestamp = 0, queued = 0, end = 0, next, extra = 0;
  function close() {
    if (closed) return;
    closed = true;
    if (codec && codec.state !== 'closed') codec.close();
    pending.length = 0;
    gate.disconnect();
    for (const source of playing) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    playing.clear();
  }
  function error() {
    if (closed) return;
    close();
    fail(new Error('Не удалось воспроизвести звук трансляции.'));
  }
  function play({buffer,id}) {
    const now = context.currentTime;
    const ahead = end > now+.005, recent = end && now-end < .3;
    const contiguous = next === id && ahead;
    // A late batch has already used up the startup lead. Resume promptly,
    // then remove the delay gradually only once the network catches up.
    const start = ahead ? end : now + (recent ? .010 : .08);
    if (!recent || next !== id) extra = 0;
    else if (!ahead) extra = Math.min(.2,extra+start-end);
    const cut = shorten(buffer,Math.min(extra,start-now-.08));
    extra -= cut;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(gate);
    source.onended = () => { playing.delete(source); source.disconnect(); };
    playing.add(source);
    if (contiguous) gate.gain.cancelScheduledValues(end-.003);
    else {
      gate.gain.setValueAtTime(0,start);
      gate.gain.linearRampToValueAtTime(1,start+.003);
    }
    end = start+buffer.duration-cut;
    next = (id+buffer.length/FRAME)>>>0;
    gate.gain.setValueAtTime(1,end-.003);
    gate.gain.linearRampToValueAtTime(0,end);
    source.start(start);
    if (cut) source.stop(end);
  }
  function output(data) {
    try {
      if (closed) return;
      const block = pending[0];
      if (!block || Math.abs(data.timestamp-block.timestamp-block.offset*US) > 1 ||
          data.numberOfFrames !== FRAME || data.sampleRate !== RATE || data.numberOfChannels !== 2) return error();
      for (let i=0; i<2; i++) {
        const samples = block.buffer.getChannelData(i).subarray(block.offset*FRAME);
        data.copyTo(samples,{format:'f32-planar',planeIndex:i});
      }
      if (++block.offset*FRAME === block.buffer.length) {
        queued -= block.offset;
        play(pending.shift());
      }
    } catch { error(); }
    finally { data.close(); }
  }
  function push(packet) {
    if (closed || playing.size+pending.length >= 12) return false;
    const row = unpack(packet);
    if (!row || Math.max(0,end-context.currentTime)+(queued+row.frames.length)*.02 > .4) return false;
    try {
      if (!codec) {
        codec = new AudioDecoder({output,error});
        codec.configure(config);
      }
      queued += row.frames.length;
      pending.push({id:row.id,timestamp,offset:0,buffer:context.createBuffer(2,row.frames.length*FRAME,RATE)});
      for (const data of row.frames) {
        codec.decode(new EncodedAudioChunk({type:'key',timestamp,duration:US,data}));
        timestamp += US;
      }
      return true;
    } catch { error(); return false; }
  }
  return {push,close};
}
