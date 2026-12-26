// Резервный маршрут для конкретной пары. Вне звонка ключи не сохраняются.
import {codecAvailable, encodeVoice, decodeVoice} from './codec.js';

const curve = {name:'ECDH', namedCurve:'P-256'};
const utf8 = new TextEncoder();
const validId = n => Number.isSafeInteger(n) && n > 0;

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
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(bytes)));
}

async function open(key, data, channel, from, to, seq) {
  if (typeof data !== 'string' || data.length < 40 || data.length > 2048) throw new Error();
  const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  return new Uint8Array(await crypto.subtle.decrypt(
    params(raw.subarray(0,12), channel, from, to, seq), key, raw.subarray(12)));
}

// Only v4 recipients understand a repair packet. Both frames travel inside
// the same authenticated envelope. There is no separate retry request.
function withPrevious(previous, current) {
  const size = 3 + previous.length + current.length;
  if (size > 1450) return current;
  const packet = new Uint8Array(size);
  packet.set([2, previous.length >> 8, previous.length & 255]);
  packet.set(previous, 3);
  packet.set(current, 3 + previous.length);
  return packet;
}

// Up to three requests can overlap. Let an earlier response catch up before
// treating a small sequence gap as lost. Never wait across a long silence.
function drain(route) {
  clearTimeout(route.timer);
  while (route.queue.size) {
    const seq = Math.min(...route.queue.keys());
    const item = route.queue.get(seq);
    const wait = item.until - performance.now();
    if (wait > 0 && route.last && seq > route.last + 1 && seq <= route.last + 3 && route.queue.size < 3) {
      route.timer = setTimeout(() => drain(route), Math.ceil(wait));
      break;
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
export function createRelay({session, channel, privateKey, context, stream, exchange, onStatus, epoch = () => 0}) {
  const routes = new Map();
  const track = stream.getAudioTracks()[0];
  let encoder, controller, sequence = 0, pending = 0, failures = 0, resume = 0;
  let nextTick = 0, closed = false, healthy = false;
  let repair, nextRepair = 0;

  function stop() {
    controller?.abort();
    encoder?.close();
    encoder = controller = null;
    repair = null;
    healthy = false;
    pending = failures = resume = nextTick = 0;
  }

  async function receive(frame, request) {
    const route = routes.get(frame?.from);
    if (!route || route.silent || request <= route.ignoreThrough || !validId(frame.seq)
      || frame.seq <= route.last || route.queue.has(frame.seq)) return;
    try {
      let bytes = await open(route.key, frame.data, channel, frame.from, session, frame.seq);
      if (routes.get(frame.from) !== route || request <= route.ignoreThrough || frame.seq <= route.last) return;
      const seq = frame.seq, until = performance.now() + 55;
      if (bytes[0] === 2) {
        const offset = 3 + (bytes[1] << 8) + bytes[2];
        if (!route.v4 || bytes.length > 1450 || bytes[3] !== 1 || bytes[offset] !== 1 || offset < 19) return;
        if (seq === route.last + 2 && !route.queue.has(seq - 1)) {
          route.queue.set(seq - 1, {bytes:bytes.subarray(3, offset), until});
        }
        bytes = bytes.subarray(offset);
      }
      route.queue.set(seq, {bytes, until});
      drain(route);
    } catch {
      // Не воспроизводить повреждённый пакет, не прерывать остальные пары.
    }
  }

  async function tick(data) {
    const now = performance.now();
    for (const route of routes.values()) if (route.queue.size) drain(route);
    // Не копим старую речь при плохом соединении или после сна компьютера.
    if (!controller || now < resume || now < nextTick || pending >= 3) return;
    nextTick = now + 55;
    const seq = ++sequence, {signal} = controller, revision = epoch();
    const sending = () => data && track.enabled && !track.muted && epoch() === revision;
    const targets = sending() ? [...routes] : [];
    const previous = repair;
    repair = null;
    pending++;
    try {
      const packets = await Promise.all(targets.map(async ([to, route]) => {
        const retry = previous && previous.seq === seq - 1 && previous.revision === revision &&
          now - previous.time < 230 && route.v4 && previous.targets.has(route);
        const value = await seal(route.key, retry ? withPrevious(previous.data, data) : data, channel, session, to, seq);
        return routes.get(to) === route ? to + ':' + value : '';
      }));
      if (signal.aborted) return;
      const body = sending() && performance.now() - now < 200 ? packets.filter(Boolean).join(',') : '';
      const reply = await exchange(channel, session, seq, body, signal);
      if (signal.aborted) return;
      if (!Array.isArray(reply?.frames) || reply.frames.length > 35) throw new Error();
      failures = 0;
      if (!healthy) {
        healthy = true;
        onStatus(true);
      }
      for (const frame of reply.frames) {
        if (signal.aborted) break;
        await receive(frame, seq);
      }
    } catch (error) {
      if (signal.aborted) return;
      failures++;
      const transient = error?.name === 'TypeError' || error?.name === 'TimeoutError';
      if (transient && failures === 1 && sequence === seq && sending() && now >= nextRepair
        && performance.now() - now < 180 && targets.some(([, route]) => route.v4)) {
        repair = {seq, revision, time:now, data, targets:new Set(targets.map(([, route]) => route))};
        nextRepair = now + 500;
      }
      if (!transient || failures > 1) {
        resume = performance.now() + (error?.status === 429 ? 10000 : Math.min(1500, 100 * failures));
      }
      if (failures === 3 || error?.status === 429) {
        healthy = false;
        onStatus(false);
      }
    } finally {
      if (!signal.aborted) pending--;
    }
  }

  async function add(to, publicKey, silent, current, fail, v4 = false) {
    const key = await sharedKey(privateKey, publicKey);
    if (closed || !current()) return;
    const decoder = decodeVoice(context, fail);
    const route = {key, decoder, silent, ignoreThrough:sequence, last:0, fail, v4, queue:new Map()};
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
        const run = controller = new AbortController();
        encoder = encodeVoice(context, stream, bytes => {
          if (controller === run) tick(bytes);
        }, () => {
          if (controller === run) for (const peer of [...routes.values()]) peer.fail();
        }, epoch);
      }
      return {
        node:decoder.node, close:remove,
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
    add, get healthy() { return healthy; },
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
