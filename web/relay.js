// Резервный маршрут для конкретной пары. Вне звонка ключи не сохраняются.
import {codecAvailable, encodeVoice, decodeVoice} from './codec.js';
import {packet64, unbase64} from './base64.js';

const curve = {name:'ECDH', namedCurve:'P-256'};
const utf8 = new TextEncoder();
const validId = n => Number.isSafeInteger(n) && n > 0;
export const temporary = error => Number.isInteger(error?.status)
  ? error.status >= 500 && error.status < 600
  : error?.name === 'TypeError' || error?.name === 'TimeoutError';

export async function voiceKeys() {
  try {
    if (!await codecAvailable()) return null;
    const pair = await crypto.subtle.generateKey(curve, false, ['deriveKey']);
    const bytes = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const publicKey = Array.from(bytes, b => b.toString(16).padStart(2,'0')).join('');
    return {publicKey, privateKey:pair.privateKey};
  } catch {
    // Older runtimes can still use the ordinary WebRTC route.
    return null;
  }
}

async function sharedKey(privateKey, value) {
  if (typeof value !== 'string' || !/^04[0-9a-f]{128}$/.test(value)) throw new Error();
  const raw = Uint8Array.from(value.match(/../g), hex => parseInt(hex,16));
  const publicKey = await crypto.subtle.importKey('raw', raw, curve, false, []);
  return crypto.subtle.deriveKey({name:'ECDH', public:publicKey}, privateKey,
    {name:'AES-GCM', length:256}, false, ['encrypt','decrypt']);
}

function params(iv, channel, from, to, seq) {
  return {name:'AES-GCM', iv, additionalData:utf8.encode(`mc-voice1:${channel}:${from}:${to}:${seq}`)};
}

async function seal(key, data, channel, from, to, seq) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt(params(iv, channel, from, to, seq), key, data);
  return packet64(iv, bytes);
}

async function open(key, data, channel, from, to, seq) {
  if (typeof data !== 'string' || data.length < 40 || data.length > 2048) throw new Error();
  const raw = unbase64(data);
  return new Uint8Array(await crypto.subtle.decrypt(
    params(raw.subarray(0,12), channel, from, to, seq), key, raw.subarray(12)));
}

// Only v4 recipients understand a repair packet. Both frames travel inside
// the same authenticated envelope. There is no separate retry request.
function withPrevious(previous, current) {
  const size = 3 + previous.length + current.length;
  if (size > 1450) return;
  const packet = new Uint8Array(size);
  packet.set([2, previous.length >> 8, previous.length & 255]);
  packet.set(previous, 3);
  packet.set(current, 3 + previous.length);
  return packet;
}

// The server drains each inbox in ascending request order. A stalled
// request before the last played batch cannot fill a later audio gap.
function drain(route, pending) {
  clearTimeout(route.timer);
  while (route.queue.size) {
    const seq = Math.min(...route.queue.keys());
    const item = route.queue.get(seq);
    const wait = item.until - performance.now();
    const first = item.previous ? seq - 1 : seq;
    if (wait > 0 && first > route.last + 1 && (!route.last || first <= route.last + 3) && route.queue.size < 3 &&
        [...pending].some(id => id > route.ignoreThrough && id > route.lastRequest && id < item.request)) {
      route.timer = setTimeout(() => drain(route,pending), Math.ceil(wait));
      break;
    }
    // If a batch fills the playback queue, keep its next block here for
    // the remainder of the same 55 ms. A repair pair can straddle this
    // wait. Advance one sequence at a time so neither half plays twice.
    if (wait > 0 && route.queue.size <= 3) {
      const retry = route.decoder.retryMs();
      if (retry) {
        route.timer = setTimeout(() => drain(route,pending), Math.min(retry,Math.ceil(wait)));
        break;
      }
    }
    route.lastRequest = item.request;
    if (item.previous && seq === route.last + 2) {
      route.decoder.push(item.previous, ++route.last);
      continue;
    }
    route.queue.delete(seq);
    route.last = seq;
    route.decoder.push(item.bytes, seq);
  }
}

function clearQueue(route) {
  clearTimeout(route.timer);
  route.queue.clear();
}

// Один кодер на звонок. Каждые 100 мс отправляем разные шифротексты только
// нужным адресатам. Даже с закрытым микрофоном забираем звук собеседников.
export function createRelay({session, channel, privateKey, context, stream, exchange, onStatus, onPulse, epoch = () => 0}) {
  const routes = new Map();
  const track = stream.getAudioTracks()[0];
  const pending = new Set();
  let encoder, controller, sequence = 0, failures = 0, resume = 0, waiting, wake;
  let nextTick = 0, closed = false, healthy = false;
  let settled = 0, outageThrough = 0, lastReply = 0, started = 0, rejected, responseMs;
  let repair, nextRepair = 0;

  function stop() {
    controller?.abort();
    encoder?.close();
    encoder = controller = null;
    clearWaiting();
    pending.clear();
    repair = null;
    rejected = null;
    lastReply = 0;
    responseMs = undefined;
    healthy = false;
    failures = resume = nextTick = 0;
  }

  function interrupt(recoverable) {
    // The encoder and HTTP channel are shared. Each route owns its decoder
    // and is rebuilt only after the next matching room snapshot.
    for (const route of [...routes.values()]) route.fail(recoverable);
  }

  function offline() {
    const changed = healthy;
    healthy = false;
    responseMs = undefined;
    // Keep requests sent after the first failure. Retire only failed requests
    // and the batch already in flight at the start of the outage.
    settled = failures ? Math.max(settled, outageThrough) : sequence;
    clearWaiting();
    repair = null;
    for (const route of routes.values()) {
      route.ignoreThrough = Math.max(route.ignoreThrough, settled);
      route.confirmed = route.played = route.sent = false;
      clearQueue(route);
      route.decoder.reset();
    }
    if (changed) onStatus(false);
  }

  // Use the ordinary room updates as a second clock if the worklet stalls.
  // Silence is fine: even a listen-only exchange gets a server response.
  function checkProgress(now) {
    if (!controller || rejected) return;
    const idle = now - (lastReply || started);
    if (healthy && idle > 2200) offline();
    if (idle > 6500) interrupt(true);
  }

  function confirm() {
    if (!rejected) return checkProgress(performance.now());
    // At most two already issued requests can still confirm a newer packet.
    // No new requests are sent until the rejection has been reconciled.
    if (pending.size) return;
    // A listener can leave between a snapshot and an outgoing batch. The
    // server rejects the entire batch. Never repeat a rejected operation.
    const changed = rejected.some(route => !routes.has(route.to));
    rejected = null;
    if (!changed) interrupt(false);
  }

  async function receive(frame, request) {
    const route = routes.get(frame?.from);
    if (!route || route.silent || request <= route.ignoreThrough || !validId(frame.seq)
      || frame.seq <= route.last || route.queue.has(frame.seq)) return;
    try {
      let bytes = await open(route.key, frame.data, channel, frame.from, session, frame.seq);
      if (routes.get(frame.from) !== route || request <= route.ignoreThrough || frame.seq <= route.last) return;
      const seq = frame.seq, until = performance.now() + 55;
      let previous;
      if (bytes[0] === 2) {
        const offset = 3 + (bytes[1] << 8) + bytes[2];
        if (!route.v4 || bytes.length > 1450 || bytes[3] !== 1 || bytes[offset] !== 1 || offset < 19) return;
        previous = bytes.subarray(3, offset);
        bytes = bytes.subarray(offset);
      }
      route.queue.set(seq, {bytes, previous, until, request});
      drain(route,pending);
    } catch {
      // Не воспроизводить повреждённый пакет, не прерывать остальные пары.
    }
  }

  const needsPacket = route => !route.sent && !route.sending;
  const enabled = () => track.enabled && !track.muted && track.readyState === 'live';

  function clearWaiting() {
    clearTimeout(wake);
    waiting = wake = null;
  }

  // Only a fresh block gets its own request. If another arrives before a
  // slot opens, a v4 recipient can still get both in one repair envelope.
  function flush() {
    if (!waiting) return;
    const now = performance.now(), {frame,prior} = waiting;
    if (!controller || rejected || now < resume || now-frame.time >= 180 ||
        !enabled() || epoch() !== frame.revision ||
        frame.targets.some(route => routes.get(route.to) !== route)) return clearWaiting();
    if (pending.size >= 3 || now-frame.time >= 100) return;
    if (now < nextTick) {
      clearTimeout(wake);
      wake = setTimeout(flush, Math.ceil(nextTick-now));
      return;
    }
    clearWaiting();
    send(frame,prior,false);
  }

  function pulse(load = pending.size) {
    try {
      onPulse?.(responseMs, load, lastReply ? performance.now()-lastReply : undefined);
    } catch {
      // A video scheduling error must not discard an active voice request.
    }
  }

  function tick(data, silence) {
    const now = performance.now();
    checkProgress(now);
    for (const route of routes.values()) if (route.queue.size) drain(route,pending);
    const prior = waiting?.frame;
    clearWaiting();
    if (!controller || rejected || now < resume) return pulse();
    const targets = data && enabled() ? [...routes.values()].filter(route => !silence || needsPacket(route)) : [];
    const frame = {data,silence,targets,revision:epoch(),time:now};
    if (now < nextTick || pending.size >= 3) {
      if (!silence && targets.length) {
        waiting = {frame,prior};
        flush();
      }
      return pulse();
    }
    return send(frame,prior,true);
  }

  async function send({data,silence,targets,revision,time:now}, prior, notify) {
    nextTick = performance.now() + 65; // At most 16 calls per rolling second.
    // Reserve the missing sequence number only if the previous unsent
    // block can be carried. No extra POST and no repeat of a delivery.
    let previous;
    if (prior && prior.revision === revision && performance.now()-prior.time < 180) previous = prior;
    else if (repair?.seq === sequence && repair.revision === revision && now-repair.time < 230) previous = repair;
    repair = null;
    const acceptsPair = route => route.v4 && previous.targets.includes(route);
    const pair = previous && data && !silence && targets.some(acceptsPair) && withPrevious(previous.data,data);
    const captured = pair && previous === prior ? prior.time : now;
    if (pair && previous === prior) sequence++;
    const seq = ++sequence, {signal} = controller;
    const sending = () => data && enabled() && epoch() === revision;
    pending.add(seq);
    try {
      const packets = await Promise.all(targets.map(async route => {
        const {to} = route;
        if (!route.sent) route.sending = seq;
        const value = await seal(route.key, pair && acceptsPair(route) ? pair : data, channel, session, to, seq);
        return routes.get(to) === route ? to + ':' + value : '';
      }));
      if (signal.aborted || rejected) return;
      const body = sending() && performance.now() - captured < 200 ? packets.filter(Boolean).join(',') : '';
      const requestStart = performance.now();
      const request = exchange(channel, session, seq, body, signal);
      if (notify) pulse(pending.size - 1);
      const reply = await request;
      if (signal.aborted) return;
      if (!Array.isArray(reply?.frames) || reply.frames.length > 35) throw new Error();
      if (rejected) {
        // A late packet is refused if the server saw a higher sequence first.
        // Only a newer success on these same routes supersedes that refusal.
        if (seq <= settled || !rejected.every(route => body && targets.includes(route) &&
            routes.get(route.to) === route)) return;
        rejected = null;
      }
      let changed = false;
      if (body) for (const route of targets) {
        if (!route.sent && seq > route.ignoreThrough && routes.get(route.to) === route) {
          route.sent = true;
          changed = true;
        }
      }
      if (seq > settled) {
        // Time to the relay and back, never an estimate of the other listener's latency.
        const elapsed = performance.now() - requestStart;
        responseMs = responseMs === undefined ? elapsed : .8 * responseMs + .2 * elapsed;
        settled = seq;
        failures = resume = 0;
        changed ||= !healthy;
        healthy = true;
        for (const route of routes.values()) {
          if (!route.confirmed && seq > route.ignoreThrough) {
            route.confirmed = true;
            changed = true;
          }
        }
      }
      if (healthy && changed) onStatus(true);
      // On recovery, keep the latest frame per speaker. Do not play half
      // a second of queued speech from before the interruption.
      const gap = !lastReply || performance.now() - lastReply > 650;
      if (seq === settled && healthy) lastReply = performance.now();
      const frames = gap ? reply.frames.filter(f => !reply.frames.some(other =>
        f?.from === other?.from && f?.seq < other?.seq)) : reply.frames;
      for (const frame of frames) {
        if (signal.aborted) break;
        await receive(frame, seq);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error?.status === 401 || error?.status === 403) return interrupt(false);
      if (rejected || seq <= settled) return;
      settled = seq;
      if (!temporary(error)) {
        if (error?.status === 400) {
          rejected = targets;
          repair = null;
        } else interrupt(false);
        return;
      }
      if (++failures >= 5) return interrupt(true);
      if (failures === 1) outageThrough = sequence;
      if (failures === 1 && sequence === seq && !silence && sending() && now >= nextRepair
        && performance.now() - now < 180 && targets.some(route => route.v4)) {
        repair = {seq, revision, time:now, data, targets};
        nextRepair = now + 500;
      }
      if (failures > 1) resume = performance.now() + 180 * 2 ** (failures - 2);
      if (failures === 3) offline();
    } finally {
      for (const route of targets) if (route.sending === seq) route.sending = 0;
      if (!signal.aborted) {
        pending.delete(seq);
        for (const route of routes.values()) if (route.queue.size) drain(route,pending);
        flush();
      }
    }
  }

  async function add(to, publicKey, silent, current, fail, v4 = false) {
    const key = await sharedKey(privateKey, publicKey);
    if (closed || !current()) return;
    const decoder = decodeVoice(context, () => fail(true), () => {
      if (routes.get(to) !== route || route.silent || route.played) return;
      route.played = true;
      if (route.confirmed) onStatus(true);
    });
    const route = {to, key, decoder, silent, ignoreThrough:sequence, last:0, fail, v4, queue:new Map(),
      lastRequest:0, confirmed:false, played:false, sent:false, sending:0};
    routes.set(to, route);
    function remove() {
      if (routes.get(to) !== route) return;
      routes.delete(to);
      clearQueue(route);
      decoder.close();
      if (!routes.size) stop();
    }
    try {
      if (!encoder) {
        started = performance.now();
        const run = controller = new AbortController();
        encoder = encodeVoice(context, stream, (bytes, silence) => {
          if (controller === run) return tick(bytes, silence);
        }, () => {
          if (controller === run) interrupt(true);
        }, epoch, () => {
          for (const item of routes.values()) if (needsPacket(item)) return true;
          return false;
        });
      }
      return {
        node:decoder.node, close:remove, videoKey:key,
        get confirmed() {
          return route.confirmed && routes.get(to) === route && (route.sent || !track.enabled);
        },
        get ready() { return route.played && this.confirmed; },
        mute(value) {
          if (route.silent === value) return;
          route.silent = value;
          route.ignoreThrough = sequence;
          clearQueue(route);
          decoder.reset();
        },
      };
    } catch (error) {
      remove();
      throw error;
    }
  }

  return {
    add, confirm, get healthy() { return healthy; },
    get responseMs() { return healthy && responseMs !== undefined ? Math.round(responseMs) : undefined; },
    close() {
      closed = true;
      for (const route of routes.values()) {
        clearQueue(route);
        route.decoder.close();
      }
      routes.clear();
      stop();
    },
  };
}
