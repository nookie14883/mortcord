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

// Один кодер на звонок. Каждые 100 мс отправляем разные шифротексты только
// нужным адресатам. Даже с закрытым микрофоном забираем звук собеседников.
export function createRelay({session, channel, privateKey, context, stream, exchange, onStatus}) {
  const routes = new Map();
  const track = stream.getAudioTracks()[0];
  let encoder, controller, sequence = 0, pending = 0, failures = 0, resume = 0;
  let nextTick = 0, closed = false, healthy = false;

  function stop() {
    controller?.abort();
    encoder?.close();
    encoder = controller = null;
    healthy = false;
    pending = failures = resume = nextTick = 0;
  }

  async function receive(frame) {
    const route = routes.get(frame?.from);
    if (!route || route.silent || !validId(frame.seq) || frame.seq <= route.last) return;
    const epoch = route.epoch;
    try {
      const bytes = await open(route.key, frame.data, channel, frame.from, session, frame.seq);
      if (routes.get(frame.from) !== route || route.epoch !== epoch || frame.seq <= route.last) return;
      route.last = frame.seq;
      route.decoder.push(bytes);
    } catch {
      // Не воспроизводить повреждённый пакет, не прерывать остальные пары.
    }
  }

  async function tick(data) {
    const now = performance.now();
    // Не копим старую речь при плохом соединении или после сна компьютера.
    if (!controller || now < resume || now < nextTick || pending >= 3) return;
    nextTick = now + 55;
    const seq = ++sequence, {signal} = controller;
    pending++;
    try {
      const packets = data && track.enabled ? await Promise.all([...routes].map(async ([to, route]) => {
        const value = await seal(route.key, data, channel, session, to, seq);
        return routes.get(to) === route ? to + ':' + value : '';
      })) : [];
      if (signal.aborted) return;
      const body = track.enabled ? packets.filter(Boolean).join(',') : '';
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
        await receive(frame);
      }
    } catch (error) {
      if (signal.aborted) return;
      failures++;
      resume = performance.now() + (error?.status === 429 ? 10000 : Math.min(1500, 100 * failures));
      if (failures === 3 || error?.status === 429) {
        healthy = false;
        onStatus(false);
      }
    } finally {
      if (!signal.aborted) pending--;
    }
  }

  async function add(to, publicKey, silent, current, fail) {
    const key = await sharedKey(privateKey, publicKey);
    if (closed || !current()) return;
    const decoder = decodeVoice(context, fail);
    const route = {key, decoder, silent, epoch:0, last:0, fail};
    routes.set(to, route);
    function remove() {
      if (routes.get(to) !== route) return;
      routes.delete(to);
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
        });
      }
      return {
        node:decoder.node, close:remove,
        mute(value) {
          if (route.silent === value) return;
          route.silent = value;
          route.epoch++;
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
      for (const route of routes.values()) route.decoder.close();
      routes.clear();
      stop();
    },
  };
}
