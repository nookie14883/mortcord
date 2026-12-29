// One VP8 encoder and one upload per call. The service forwards ciphertext
// and only the recipient's wrapped packet key. No use of the chat/file API.
import {encodeScreen, decodeScreen, SCREEN_FPS} from './screencodec.js';
import {packet64, unbase64} from './base64.js';
export {screenCodecAvailable} from './screencodec.js';

const CAP = 44500, HEADER = 17, MAX_FRAME = 126000;
const utf8 = new TextEncoder();
function raw(value, min, max) {
  if (typeof value !== 'string' || value.length < min || value.length > max) throw Error();
  return unbase64(value);
}
const aes = bytes => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt','decrypt']);
async function encrypt(key, bytes, label) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:utf8.encode(label)}, key, bytes);
  return packet64(iv, data);
}
async function decrypt(key, bytes, label) {
  const data = await crypto.subtle.decrypt({name:'AES-GCM', iv:bytes.subarray(0,12),
    additionalData:utf8.encode(label)}, key, bytes.subarray(12));
  return new Uint8Array(data);
}
async function seal(bytes, targets, label) {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const [data, keys] = await Promise.all([
    aes(secret).then(key => encrypt(key, bytes, label)),
    Promise.all(targets.map(async p => p.session+':'+await encrypt(p.route.videoKey, secret, label+':'+p.session))),
  ]);
  return [keys.join(','), data];
}

// A newer keyframe and everything after it can be decoded independently.
// Only the first item of the upload queue can have a nonzero offset.
function keepLatestKey(queue) {
  for (let i=queue.length-1; i>0; i--) {
    if (!queue[i].key) continue;
    queue.splice(0,i);
    return true;
  }
  return false;
}

// Each POST may contain several small frames or a slice of a large keyframe.
// The header is authenticated together with the picture. Never queue a long
// recording behind slow HTTPS. Skip to a new keyframe instead.
export function publisher(intent, fail, encode = encodeScreen, clock = globalThis) {
  const queue = [];
  let serial = 0, closed = false, encoder, waitingKey = true;
  let carry = 0, stalled = false, pressure = 0;
  const clearQueue = () => {
    queue.length = 0;
    carry = pressure = 0;
    stalled = false;
    waitingKey = true;
  };
  const restart = () => {
    clearQueue();
    encoder?.adapt(true);
    encoder?.keyframe();
  };
  const output = (bytes, key) => {
    // A requested keyframe can take several ticks. Intermediate deltas
    // depend on discarded frames and would only consume upload credit.
    if (closed || (waitingKey && !key)) return;
    if (queue.length >= 12) {
      if (key) queue.length = 0;
      else if (keepLatestKey(queue)) encoder?.adapt(true);
    }
    if (queue.length >= 12 || bytes.length > MAX_FRAME) {
      restart();
      return;
    }
    waitingKey = false;
    queue.push({bytes, key, id:++serial, offset:0, time:clock.performance.now()});
  };
  encoder = encode(intent.track, {...intent.profile, kind:intent.kind}, output, fail);
  return {
    intent, restart,
    reconfigure() {
      if (closed || intent.kind !== 'screen') return;
      clearQueue();
      encoder.reconfigure(intent.profile);
    },
    adapt(slow, lowCredit) {
      // One large keyframe can spend most of the allowance on its own.
      // React immediately to high RTT but give a short burst time to drain.
      const partialKey = queue[0]?.key && queue[0].offset > 0;
      pressure = (stalled || lowCredit) && !partialKey ? Math.min(3,pressure+1) : 0;
      encoder.adapt(slow || pressure >= 3);
    },
    close() {closed = true; encoder.close(); queue.length = 0;},
    take(limit, now) {
      if (!queue.length || limit < HEADER + 64) {
        stalled = false;
        carry = 0;
        return;
      }
      if (now - queue[0].time > 600) {
        keepLatestKey(queue);
        if (now - queue[0].time > 600) { restart(); return; }
      }
      // Small deltas should not retain a full upload budget until encryption.
      let needed = 1;
      for (let i=0; i<4 && i<queue.length && needed<limit; i++)
        needed += HEADER + queue[i].bytes.length - queue[i].offset;
      const buffer = new Uint8Array(Math.min(limit,needed));
      const view = new DataView(buffer.buffer);
      let pos = 0;
      buffer[pos++] = intent.kind === 'screen' ? 1 : 2;
      // Older viewers can queue four frames. Spread larger bursts over
      // regular polls, stepping down only after repeated spillover.
      for (let i=0; i<4 && queue.length && pos + HEADER < limit; i++) {
        const row = queue[0];
        view.setUint8(pos++, row.key ? 1 : 0);
        view.setUint32(pos, row.id); pos += 4;
        view.setUint32(pos, row.time); pos += 4;
        view.setUint32(pos, row.bytes.length); pos += 4;
        view.setUint32(pos, row.offset); pos += 4;
        const n = Math.min(row.bytes.length - row.offset, limit - pos);
        buffer.set(row.bytes.subarray(row.offset, row.offset + n), pos);
        row.offset += n;
        pos += n;
        if (row.offset === row.bytes.length) queue.shift();
      }
      stalled = queue.length > 0 && queue.length >= carry;
      carry = queue.length;
      return pos === buffer.length ? buffer : buffer.subarray(0,pos);
    }
  };
}

export function subscriber(peer, show, remove, fail, decode = decodeScreen, clock = globalThis) {
  const kind = peer.videoKind;
  const interval = 1000/(kind === 'camera' ? 20 : SCREEN_FPS);
  let decoder, part, last, visible = false, at = clock.performance.now();
  let previous = -Infinity, cadence = 0, timestamp, timer, queued = 0;
  const pending = [];
  function reset() {
    clock.clearTimeout(timer);
    pending.length = 0;
    previous = -Infinity;
    queued = cadence = 0;
    timestamp = null;
    last = part = null;
    decoder?.reset();
  }
  function close() {
    reset();
    if (visible) remove(peer.id);
    decoder?.close();
    decoder = part = last = null;
    visible = false;
  }
  // Several polls can arrive together. Keep VP8 dependencies intact and
  // shorten the intervals only as much as the queued deadlines require.
  function play() {
    clock.clearTimeout(timer);
    const now = clock.performance.now();
    while (pending.length) {
      let step = Math.max(interval,cadence);
      for (let i=0; i<pending.length; i++) {
        step = Math.min(step, (pending[i].deadline-previous)/(i+1));
      }
      // Don't flood the decoder in a single callback after a delayed timer.
      const delay = previous + Math.max(8,step) - now;
      if (delay > 0) {
        timer = clock.setTimeout(play, Math.ceil(delay));
        return;
      }
      // Do not lose an entire chain of dependent frames to a short decoder
      // stall. Use only the time left in this frame's existing playout budget.
      const head = pending[0];
      if (!head.key && decoder.busy && head.deadline > now) {
        timer = clock.setTimeout(play, Math.min(8, Math.ceil(head.deadline-now)));
        return;
      }
      const {frame,key} = pending.shift();
      queued -= frame.length;
      if (!decoder.push(frame,key)) return reset();
      previous = at = now;
      if (!visible) {
        visible = true;
        show(peer.id, decoder.track, kind);
      }
    }
  }
  return {
    peer, kind, close, reset,
    expire(now) {
      if (part && now-part.started > 1000) part = null;
      if (!visible || now-at <= 3000) return;
      // Hide the stale picture on time. A replacement keyframe may
      // already be arriving across several polls on this same route.
      const fresh = part?.key ? part : null;
      close();
      part = fresh;
    },
    push(bytes) {
      if (bytes[0] !== (kind === 'screen' ? 1 : 2)) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let pos = 1, count = 0;
      while (pos < bytes.length) {
        if (++count > 12 || bytes.length - pos <= HEADER) return reset();
        const key = view.getUint8(pos++);
        const id = view.getUint32(pos); pos += 4;
        const time = view.getUint32(pos); pos += 4;
        const size = view.getUint32(pos); pos += 4;
        const offset = view.getUint32(pos); pos += 4;
        if (key > 1 || !id || size < 3 || size > MAX_FRAME || offset >= size) return reset();
        const n = Math.min(size-offset, bytes.length-pos);
        if (!offset) {
          if (last && id !== last+1) reset();
          part = key || last ? {id, key, offset, time, started:clock.performance.now(), data:new Uint8Array(size)} : null;
        }
        if (part && part.id === id && (part.time !== time || part.key !== key ||
            part.data.length !== size || offset < part.offset)) return reset();
        if (!part || part.id !== id || part.offset !== offset) {
          // A lost fragment invalidates this frame, not the next complete
          // keyframe that may already follow its tail in the same packet.
          reset();
          pos += n;
          continue;
        }
        part.data.set(bytes.subarray(pos,pos+n),offset);
        part.offset += n;
        pos += n;
        if (part.offset < size) break;
        const frame = part.data;
        part = null;
        // More small deltas, same memory ceiling as four large keyframes.
        if (pending.length >= 12 || queued + frame.length > 4*MAX_FRAME) {
          if (!key && keepLatestKey(pending)) {
            queued = pending.reduce((total,row) => total + row.frame.length,0);
            if (queued + frame.length > 4*MAX_FRAME) reset();
          } else reset();
        }
        if (!key && !last) continue;
        decoder ??= decode(fail);
        const now = clock.performance.now();
        const gap = last ? (time-timestamp)>>>0 : 0;
        if (gap >= 12 && gap <= 100) cadence = cadence ? .75*cadence + .25*gap : gap;
        timestamp = time;
        last = id;
        pending.push({deadline:now+100,frame,key:!!key});
        queued += frame.length;
      }
      if (pending.length) play();
    }
  };
}

// The voice and screen uploads share the same path. Compare the smoothed
// voice RTT to this call's own floor, so a long but steady route is fine.
export function voicePressure() {
  let floor, previous, rising = 0, until = 0;
  return {
    sample(now, rtt, occupied, idle) {
      if (previous === undefined || now-previous > 2000 || rtt === undefined) {
        floor = undefined;
        rising = until = 0;
      }
      previous = now;
      if (rtt !== undefined) {
        floor = floor === undefined ? rtt : Math.min(rtt, floor + (rtt-floor)*.005);
        rising = rtt-floor >= 55 ? Math.min(3,rising+1) : 0;
      }
      // Three busy slots already threaten the next 100 ms of speech.
      if (occupied >= 3 || idle > 300 || rising >= 3) until = now + 1200;
    },
    active: now => now < until,
    limit: now => now < until ? 24576 : CAP,
  };
}

export function createScreenRelay({session, channel, exchange, notify,streamAudio}) {
  const incoming = new Map(), seen = new WeakMap(), failed = new WeakSet();
  const pressure = voicePressure();
  let sender, targets = [], closed = false, flight, timer, next = 0, sequence = 0;
  let failures = 0, credit = 80000, updated = performance.now(), stopVideo;
  const label = (from,seq) => `mc-video1:${channel}:${from}:${seq}`;
  function drop(peer) {
    const sub = incoming.get(peer.session);
    if (sub?.peer === peer) { incoming.delete(peer.session); sub.close(); }
  }
  function end() {
    sender?.close();
    sender = null;
    targets = [];
    flight?.abort();
  }
  // The pending exchange can carry audio and incoming frames for others.
  // Finish it, then use the next poll for the updated keyframe.
  function reconfigure(intent) {
    if (sender && sender.intent === intent) sender.reconfigure();
  }
  function close() {
    closed = true;
    clearTimeout(timer);
    end();
    for (const sub of incoming.values()) sub.close();
    incoming.clear();
  }
  function sync(peers, intent, show, remove, cancel) {
    if (closed) return;
    stopVideo = cancel;
    const viewers = [];
    for (const sub of incoming.values()) {
      const p = sub.peer;
      if (peers.get(p.id)!==p || !p.route || p.serverMuted || sub.kind!==p.videoKind) drop(p);
    }
    for (const p of peers.values()) {
      if (!p.v6 || !p.route?.videoKey || p.failed || p.retryAt) continue;
      if (intent?.live && intent.room.has(p.session)) viewers.push(p);
      if (!p.videoKind || p.serverMuted) {failed.delete(p);continue;}
      if (incoming.has(p.session) || failed.has(p)) continue;
      const sub = subscriber(p,show,remove,()=>{
        if (incoming.get(p.session)!==sub) return;
        failed.add(p);
        drop(p);
        notify('Не удалось воспроизвести трансляцию. Проверьте обновления WebView2.');
      });
      incoming.set(p.session,sub);
    }
    if (sender && (sender.intent !== intent || !viewers.length)) end();
    if (viewers.length) {
      if (!sender) {
        const fail = () => {
          if (!closed && sender?.intent===intent) cancel('Не удалось закодировать видео. Попробуйте выбрать другое окно.');
        };
        try { sender = publisher(intent, () => queueMicrotask(fail)); }
        catch {return cancel('В этой версии WebView2 недоступна передача видео.');}
      } else if (viewers.some(p=>!targets.includes(p))) sender.restart();
      targets = viewers;
    }
    pulse();
  }
  async function receive(frame, signal) {
    const sub = incoming.get(frame?.from), seq = frame?.seq;
    if (!sub || !Number.isSafeInteger(seq) || seq <= (seen.get(sub.peer)||0)) return;
    const {peer} = sub;
    const tag = label(frame.from,seq);
    try {
      const secret = await decrypt(peer.route.videoKey, raw(frame.key,80,80), tag+':'+session);
      const bytes = await decrypt(await aes(secret), raw(frame.data,40,60000), tag);
      if (signal.aborted || incoming.get(frame.from)!==sub) return;
      seen.set(peer,seq);
      if (bytes[0]!==3) return sub.push(bytes);
      if (!peer.v7 || sub.kind!=='screen' || bytes.length<4) return;
      const length=(bytes[1]<<8)|bytes[2];
      if (length<8 || length>2560 || length+3>bytes.length) return;
      if (bytes.length>length+3) sub.push(bytes.subarray(3+length));
      streamAudio?.packet(peer,bytes.subarray(3,3+length));
    } catch { if (incoming.get(frame.from)===sub) sub.reset(); }
  }
  // The audio clock also wakes this loop while the window is in the tray.
  // No concurrent video POSTs. Their latency cannot stall voice or chat.
  function pulse(rtt, occupied, idle) {
    if (!closed && occupied !== undefined) pressure.sample(performance.now(),rtt,occupied,idle);
    if (closed || flight || (!sender && !incoming.size)) return;
    const now = performance.now();
    if (now < next) return;
    clearTimeout(timer);
    next = now + 102;
    for (const sub of incoming.values()) sub.expire(now);
    const request = flight = new AbortController();
    tick(request.signal,now).finally(()=>{
      flight = null;
      if (!closed && (sender || incoming.size)) timer = setTimeout(pulse, Math.max(1,Math.ceil(next-performance.now())));
    });
  }
  async function tick(signal, now) {
    const source = sender, audience = targets;
    const seq = ++sequence;
    try {
      // 220 kB/s including base64, with a small allowance for keyframes.
      credit = Math.min(80000, credit + (now-updated)*220);
      updated = now;
      // Reserve headroom for speech without throttling the receive polls.
      // Even at this cap a 126 kB keyframe fits in six normal uploads.
      const limit=Math.min(pressure.limit(now), Math.floor(credit*.74));
      // v7 batches stereo Opus and VP8 inside the same authenticated packet.
      // In a mixed room give legacy viewers ordinary VP8 on alternate ticks.
      const mixed=audience.some(p=>!p.v7);
      const sound=source?.intent.sound && (!mixed || seq%2) && streamAudio?.take(limit-3);
      let bytes;
      if (sound) {
        const picture=mixed ? null : source.take(limit-3-sound.length,now);
        bytes=new Uint8Array(3+sound.length+(picture?.length||0));
        bytes[0]=3;
        bytes[1]=sound.length>>8;
        bytes[2]=sound.length&255;
        bytes.set(sound,3);
        if (picture) bytes.set(picture,3+sound.length);
      } else bytes=source?.take(limit,now);
      const recipients=mixed && sound ? audience.filter(p=>p.v7) : audience;
      const [to,data] = bytes ? await seal(bytes,recipients,label(session,seq)) : ['',''];
      if (signal.aborted) return;
      if (bytes && audience.some(p=>!targets.includes(p) || !p.route)) return source.restart();
      credit -= data.length;
      const result = await exchange(channel,session,seq,to,data,signal);
      if (signal.aborted) return;
      if (!Array.isArray(result?.frames) || result.frames.length>8) throw Error();
      failures = 0;
      if (source) source.adapt(pressure.active(performance.now()) || performance.now()-now>215, credit<10000);
      for (const frame of result.frames) {
        if (signal.aborted) return;
        await receive(frame,signal);
      }
    } catch (error) {
      if (signal.aborted) return;
      source?.restart();
      next = performance.now() + Math.min(1500, 150 * 2**Math.min(failures,4));
      if (error?.status===403 || error?.status===401) {
        close();
        if (source) stopVideo('Сервер остановил показ. Проверьте доступ к звонку.');
        else notify('Видео недоступно. Для повторного подключения перезайдите в звонок.');
      } else if (++failures >= 5 && source) {
        stopVideo('Не удалось передать видео. Попробуйте снова, когда связь улучшится.');
      }
    }
  }
  return {sync, reconfigure, end, drop, close, pulse, get ready() {return !closed;}};
}
