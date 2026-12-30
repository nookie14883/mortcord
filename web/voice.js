import {createMic, SPEECH_POWER} from './mic.js';
import {createSounds} from './sounds.js';
import {voiceKeys, createRelay, temporary} from './relay.js';
import {createVideo, videoCodecs} from './video.js';
import {createScreenRelay, screenCodecAvailable} from './screenrelay.js';
import {streamSound} from './streamsound.js';
import {playback} from './playback.js';

const MAX_SDP = 16 * 1024;
const MAX_ROOM = 8;
const RECOVERY_MS = [450, 1200, 2800];
const validId = n => Number.isSafeInteger(n) && n > 0;
const iceError = 'Не удалось настроить голосовую связь. Проверьте конфигурацию STUN/TURN.';

// Only the app can supply ICE configuration. Never trust ICE settings in a peer's message.
export function iceOptions(config = {}) {
  const invalid = () => { throw new Error(iceError); };
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || Object.keys(config).some(k => k !== 'iceServers' && k !== 'iceTransportPolicy')) invalid();
  const {iceServers = [], iceTransportPolicy = 'all'} = config;
  if (!['all', 'relay'].includes(iceTransportPolicy) || !Array.isArray(iceServers) || iceServers.length > 8) invalid();
  const servers = [];
  for (const server of iceServers) {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    if (!urls.length || urls.length > 8) invalid();
    const stun = [], turn = [];
    for (const url of urls) {
      if (typeof url !== 'string' || url.length > 320 || /\s/.test(url)) invalid();
      const match = /^(stun|turns?):([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::([1-9]\d{0,4}))?(?:\?transport=(udp|tcp))?$/i.exec(url);
      if (!match || Number(match[3]) > 65535) invalid();
      const host = match[2];
      if (host.startsWith('[')) {
        if (!URL.canParse('https://' + host)) invalid();
      } else if (host.length > 253 || host.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) invalid();
      if (match[1].toLowerCase() === 'stun') {
        if (match[4]) invalid();
        stun.push(url);
      } else {
        turn.push(url);
      }
    }
    if (stun.length && iceTransportPolicy !== 'relay') servers.push({urls:stun});
    if (turn.length) {
      const {username, credential} = server;
      if (![username, credential].every(s => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\0\r\n]/.test(s))) invalid();
      servers.push({urls:turn, username, credential});
    }
  }
  if (iceTransportPolicy === 'relay' && !servers.length) invalid();
  return {iceServers:servers, iceTransportPolicy};
}

// Never pass TCP probes, privileged ports or arbitrary hostnames to the ICE agent.
// TCP/TLS as transport to a configured TURN server still supports a UDP relay.
function screenCandidates(sdp, options) {
  const kept = sdp.split('\r\n').filter(line => {
    if (/^a=remote-candidates:/i.test(line)) return false;
    if (!/^a=candidate:/i.test(line)) return true;
    try {
      const ice = new RTCIceCandidate({candidate:line.slice(2), sdpMLineIndex:0});
      if (ice.protocol !== 'udp' || ice.port < 1024 || !ice.address) return false;
      const mdns = /^[\da-f-]{16,63}\.local$/i.test(ice.address);
      const local = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|f[cd][\da-f]{2}:)/i.test(ice.address);
      if (mdns) return ice.type === 'host' && options.iceTransportPolicy !== 'relay';
      if (!/^[\da-f:.]+$/i.test(ice.address) || /^(?:0\.|127\.|169\.254\.|2(?:2[4-9]|[3-5]\d)\.|::|fe[89ab]|ff)/i.test(ice.address)) return false;
      if (!options.iceServers.length) return ice.type === 'host' && local;
      if (options.iceTransportPolicy === 'relay') return ice.type === 'relay';
      return ['host', 'srflx', 'relay'].includes(ice.type);
    } catch { return false; }
  });
  return kept.join('\r\n');
}

function validSdp(sdp, video, sound) {
  if (typeof sdp !== 'string' || sdp.length > MAX_SDP || !sdp.startsWith('v=0\r\no=') || !sdp.endsWith('\r\n')) return false;
  const lines = sdp.slice(0,-2).split('\r\n');
  if (lines.length > 192 || lines.some(line => !/^[a-z]=[ -~]{0,1022}$/.test(line) || /["\\]/.test(line))) return false;
  const media = lines.filter(line => line.startsWith('m='));
  const candidates = lines.filter(line => line.startsWith('a=candidate:'));
  if (!/^m=audio \d+ UDP\/TLS\/RTP\/SAVPF /.test(media[0])
    || media.length > (video ? sound ? 3 : 2 : 1)
    || (media.length>=2 && !/^m=video \d+ UDP\/TLS\/RTP\/SAVPF /.test(media[1]))
    || (media.length===3 && !/^m=audio \d+ UDP\/TLS\/RTP\/SAVPF /.test(media[2]))
    || !candidates.length || candidates.length > 32) return false;
  const starts=lines.flatMap((line,i)=>line.startsWith('m=')?[i]:[]);
  return starts.every((n,i)=>{
    const section=lines.slice(i?n:0,starts[i+1]);
    return (
    section.filter(line => /^a=ice-ufrag:[a-zA-Z0-9+/]{4,256}$/.test(line)).length === 1
    && section.filter(line => /^a=ice-pwd:[a-zA-Z0-9+/]{22,256}$/.test(line)).length === 1
    && section.filter(line => /^a=fingerprint:sha-256 ([0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(line)).length === 1);
  });
}

// Advertise receiver preferences on the wire only. Do not edit the browser's
// local description, change payload numbers or remove fallback codecs.
function preferOpus(sdp) {
  let audio=0;
  return sdp.split(/(?=^m=)/m).map(section=>{
    if (!section.startsWith('m=audio ')) return section;
    const screen=++audio===2;
    const payload = /^a=rtpmap:(\d+) opus\/48000\/2$/im.exec(section)?.[1];
    if (!payload) return section;
    const prefix = 'a=fmtp:' + payload + ' ';
    return section.split('\r\n').map(line => {
      if (!line.startsWith(prefix)) return line;
      const prefs = line.slice(prefix.length).split(';')
        .filter(s => !/^\s*(useinbandfec|maxaveragebitrate|stereo)=/i.test(s));
      return prefix + [...prefs, 'useinbandfec=1', 'maxaveragebitrate='+(screen?96000:48000), 'stereo='+(screen?1:0)].join(';');
    }).join('\r\n');
  }).join('');
}

// A burst can miss the playout deadline even when jitter has already settled
// by the next stats sample. Do not count those packets as network loss.
export function playoutLoss(peer, discarded, total, networkLoss) {
  const previous = peer.discarded;
  peer.discarded = Number.isFinite(discarded) ? discarded : undefined;
  if (previous === undefined || !Number.isFinite(discarded) || total < 20) return networkLoss;
  const missed = Math.max(0, discarded - previous);
  return Math.min(100, networkLoss + 100 * missed / total);
}

// A burst can be over before the next poll. Retain the playout delay
// before the underrun, plus the speech NetEq had to replace and a small
// margin. Use the network-only minimum to recognise a repeat that was
// covered by our reserve, without feeding our own target back into it.
function burstReserve(row, prev, gapMs) {
  const count = row.emitted - prev?.emitted;
  const delay = 1000 * (row.delay - prev?.delay) / count;
  if (!(count > 0 && delay >= 0 && delay <= 1000 && row.timestamp > prev.timestamp)) return 0;
  row.buffer = delay;
  const floor = 1000 * (row.minimum - prev.minimum) / count;
  if (floor >= 0 && floor <= 1000) row.floor = floor;
  const recent = row.timestamp < prev.until;
  if (gapMs >= 18 || (recent && gapMs >= 8)) {
    const needed = Math.min(delay, prev.buffer ?? delay) + gapMs + 16;
    row.reserve = Math.max(recent ? prev.reserve : 0, Math.min(140, 10 * Math.ceil(needed / 10)));
    row.until = row.timestamp + (recent ? 9300 : 6800);
  } else if (recent) {
    row.reserve = prev.reserve;
    row.until = floor >= 55 && row.floor - prev.floor >= 25
      ? Math.max(prev.until, row.timestamp + 7300) : prev.until;
  }
  return row.reserve || 0;
}

// High round trip time alone is not a reason to wait. Older WebView2
// versions express the same hint in seconds instead of milliseconds.
export function tuneBuffer(peer,receiver,jitter,loss,concealed=0,gapMs=0,reserve=0) {
  const modern = 'jitterBufferTarget' in receiver;
  const current = (modern ? receiver.jitterBufferTarget : Math.round(receiver.playoutDelayHint * 1000)) || 0;
  const risk = Math.max(loss,concealed);
  const burst = gapMs >= 20;
  const target = current >= 100 && (burst || (jitter >= 35 && concealed >= 3)) ? 140 :
    burst || jitter>=35 || risk>=6 ? 100 : jitter>=15 || risk>=2 ? 55 : 0;
  let desired = Math.max(reserve, target);
  // Keep a little more reserve for a second burst. After three clean
  // intervals keep easing down each poll until the browser takes over.
  if (desired < current) {
    peer.clean = jitter <= 5 && risk === 0 ? (peer.clean || 0) + 1 : 0;
    if (++peer.stable < 3 && peer.clean < 3) return;
    const lower = current > 100 ? 100 : current > 80 && peer.clean >= 3 ? 80 : current > 55 ? 55 : 0;
    desired = Math.max(desired, lower);
  } else {
    peer.clean = 0;
  }
  peer.stable = 0;
  if (desired === current) return;
  if (modern) receiver.jitterBufferTarget = desired || null;
  else if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = desired / 1000 || null;
}

// Keep counters from the same RTP interval. A decoder can hide a burst
// before the next jitter sample. Exclude comfort noise, and never add
// concealment to network loss: the two can describe the very same gap.
export function audioWindow(peer,row) {
  const {ssrc,packetsReceived:rx,packetsLost:lost,jitter,packetsDiscarded,
    totalSamplesReceived:samples,concealedSamples,silentConcealedSamples=0,
    concealmentEvents:events,timestamp} = row;
  if (![rx,lost,jitter].every(Number.isFinite)) return;
  const voiced = concealedSamples - silentConcealedSamples;
  const prev = peer.interval;
  const fresh = !prev || prev.ssrc !== ssrc || rx < prev.rx;
  if (fresh) {
    peer.discarded = undefined;
    peer.stable = peer.clean = 0;
  }
  const missing = fresh ? 0 : Math.max(0,lost-prev.lost);
  const total = fresh ? rx : rx-prev.rx+missing;
  if (total <= 0) return;
  peer.interval = {ssrc,rx,lost,samples,voiced,events,timestamp,
    delay:row.jitterBufferDelay,emitted:row.jitterBufferEmittedCount,minimum:row.jitterBufferMinimumDelay};
  const lossPercent = Math.round(missing * 1000 / total) / 10;
  const jitterMs = Math.max(0, Math.round(jitter * 1000));
  if ('jitterBufferTarget' in peer.receiver || 'playoutDelayHint' in peer.receiver) {
    const missed = playoutLoss(peer,packetsDiscarded,total,lossPercent);
    const played = fresh ? 0 : samples-prev.samples;
    const hidden = fresh ? 0 : voiced-prev.voiced;
    const concealed = hidden>0 && hidden<=played ? 100 * hidden / played : 0;
    // A continuous gap of one Opus frame can be just 1% of a poll.
    // Estimate duration per event without assuming a sample rate. Extra
    // buffering can help late speech, not packets that never arrived.
    const count = events - prev?.events, elapsed = timestamp - prev?.timestamp;
    const gapMs = !missing && count > 0 && elapsed > 0 && elapsed <= 6000
      ? elapsed * concealed / (100 * count) : 0;
    // Keep diagnostics live on short startup and recovery probes without
    // holding extra delay for seconds based on a handful of packets.
    try {
      if (total >= 20) {
        const reserve = fresh ? 0 : burstReserve(peer.interval,prev,gapMs);
        tuneBuffer(peer,peer.receiver,jitterMs,missed,concealed,gapMs,reserve);
      }
    } catch { /* Preserve call statistics on receivers without a writable target. */ }
  }
  return {lossPercent,jitterMs};
}

// RTCP reports describe what THIS microphone sounds like at the far end.
// They arrive less often than getStats(). Count each report only once and
// let the native Opus controller take over again if feedback disappears.
export async function adaptUplink(peer, row, stats) {
  const sender = peer.voiceSender;
  if (!sender || peer.changingRate) return;
  const now = performance.now(), current = peer.voiceLimit || 0;
  const last = peer.uplink;
  const remote = row && stats.get(row.remoteId);
  const age = row?.timestamp - remote?.timestamp;
  const valid = remote?.type === 'remote-inbound-rtp' && remote.kind === 'audio' &&
    remote.localId === row.id && Number.isFinite(row.ssrc) && remote.ssrc === row.ssrc && row.packetsSent >= 40 &&
    (peer.soundMid == null || (row.mid != null && row.mid !== peer.soundMid)) &&
    stats.get(row.codecId)?.mimeType?.toLowerCase() === 'audio/opus' &&
    age >= 0 && age < 10000 && Number.isFinite(remote.fractionLost) &&
    remote.fractionLost >= 0 && remote.fractionLost <= 1;
  let next = current;
  if (!valid) {
    if (last && now-last.at < 10000 && (!row || last.ssrc === row.ssrc)) return;
    peer.uplink = null;
    next = 0;
  } else {
    const same = last?.ssrc === row.ssrc && now-last.at < 10000;
    if (same && last.timestamp >= remote.timestamp) return;
    const lossPercent = remote.fractionLost*100;
    const jitterMs = Number.isFinite(remote.jitter) ? Math.max(0,Math.round(remote.jitter*1000)) : undefined;
    const prior = same ? last.run : 0;
    const run = lossPercent >= 5 ? Math.max(0,prior)+1 : lossPercent < 2 ? Math.min(0,prior)-1 : 0;
    peer.uplink = {ssrc:row.ssrc,timestamp:remote.timestamp,at:now-age,lossPercent,jitterMs,run};
    if (!same) next = lossPercent >= 12 ? 32000 : 0;
    else if (current && run >= 2 && lossPercent >= 8) next = 24000;
    else if (!current && (run >= 2 || lossPercent >= 12)) next = 32000;
    else if (run <= -2) next = current === 24000 ? 32000 : 0;
  }
  if (current === next) return;
  peer.changingRate = true;
  try {
    const params = sender.getParameters(), enc = params.encodings[0];
    if (!current) peer.voiceBase = enc.maxBitrate;
    if (next) enc.maxBitrate = Math.min(next,peer.voiceBase ?? Infinity);
    else if (peer.voiceBase == null) delete enc.maxBitrate;
    else enc.maxBitrate = peer.voiceBase;
    await sender.setParameters(params);
    peer.voiceLimit = next;
  } catch { /* Optional Opus cap. Keep the existing track and priority. */ }
  finally { peer.changingRate = false; }
}

// One audio MID belongs to the microphone, another may carry the screen.
// Old RTP rows can coexist with a new SSRC. Prefer the latest packet,
// independently of iteration order, and compare counters only within a source.
export function microphoneFlow(peer, stats, transmitting) {
  let input, output;
  for (const row of stats.values()) {
    if (row.kind !== 'audio' || (peer.soundMid != null && row.mid === peer.soundMid) ||
        (row.mid != null && peer.voiceMid != null && row.mid !== peer.voiceMid)) continue;
    if (row.type === 'inbound-rtp' && (!input ||
        (row.lastPacketReceivedTimestamp ?? 0) >= (input.lastPacketReceivedTimestamp ?? 0))) input = row;
    if (row.type === 'outbound-rtp' && row.active !== false) output = row;
  }
  const age = input?.timestamp - input?.lastPacketReceivedTimestamp;
  const stale = input?.lastPacketReceivedTimestamp > 0 && age >= 1400 && age < 60000;
  const rx = input?.packetsReceived, emitted = input?.jitterBufferEmittedCount;
  const tx = output?.packetsSent;
  const newRx = input?.ssrc !== peer.rxSsrc || rx < peer.lastRx;
  const newTx = output?.ssrc !== peer.txSsrc || tx < peer.lastTx;
  const receiving = !stale && rx > (newRx ? 0 : peer.lastRx) &&
    (emitted === undefined || emitted > (newRx ? 0 : peer.lastEmitted));
  const sending = !transmitting || tx > (newTx ? 0 : peer.lastTx);
  return {input,output,flowing:receiving && sending,stale};
}

// Optional config object or async provider, evaluated once per explicit join.
export function createVoice(api, render, onError, config = {}, storagePrefix = 'mortcord.', exchange, exchangeVideo) {
  const peers = new Map();
  const balanceKey = storagePrefix + 'balance';
  let mixer, balance = true;
  try { balance = localStorage.getItem(balanceKey) !== 'off'; } catch {}
  function setBalance(value) {
    balance = value === true;
    mixer?.balance(balance);
    try { localStorage.setItem(balanceKey, balance ? 'on' : 'off'); } catch {}
  }
  // Zero is the local master. User IDs are positive. Keep the last confirmed
  // level across a drag to zero, including after an app restart.
  const volumes = new Map();
  function control(id) {
    if (!volumes.has(id)) {
      const key = storagePrefix + 'listen.' + (id || 'all');
      let level = 100, saved = 100;
      try {
        level = Number(localStorage.getItem(key) ?? 100);
        if (!level) saved = Number(localStorage.getItem(key+'.restore') ?? 100);
      } catch {}
      if (!Number.isInteger(level) || level < 0 || level > 200) level = 100;
      if (!Number.isInteger(saved) || saved < 1 || saved > 200) saved = 100;
      volumes.set(id,{key,level,saved:level || saved});
    }
    return volumes.get(id);
  }
  const volume = id => control(id).level;
  const previousVolume = id => control(id).saved;
  const silentForMe = id => !volume(0) || !volume(id);
  function setVolume(id, level, save = false) {
    if ((id !== 0 && !validId(id)) || !Number.isFinite(level)) return;
    level = Math.max(0, Math.min(200, Math.round(level)));
    const entry = control(id), was = entry.level;
    entry.level = level;
    if (level !== was) {
      const toggle = !was !== !level;
      for (const peer of peers.values()) {
        if (id && peer.id !== id) continue;
        if (toggle) syncPeer(peer,true);
        else adjustGain(peer,true);
      }
      if (toggle) {
        syncMeters();
        if (lastLink !== voice.link) onChange();
        voice.onVolumeChange?.(id);
      }
    }
    if (!save) return;
    if (level) entry.saved = level;
    try {
      if (level === 100) localStorage.removeItem(entry.key);
      else localStorage.setItem(entry.key, String(level));
      if (!level) localStorage.setItem(entry.key+'.restore',String(entry.saved));
      else localStorage.removeItem(entry.key+'.restore');
    } catch { onError('Не удалось сохранить громкость.'); }
  }
  function adjustGain(peer, smooth = false) {
    if (!peer.output) return;
    const gain = peer.output.gain, now = peer.output.context.currentTime;
    const value = voice.deafened || peer.serverMuted ? 0 : volume(peer.id) * volume(0) / 10000;
    gain.cancelScheduledValues(now);
    if (smooth && value > 0) gain.setTargetAtTime(value, now, .008);
    else gain.setValueAtTime(value, now);
    mixer?.volume(peer.output,value);
    return value;
  }
  const speakers = new Set();
  const samples = new Float32Array(2048);
  const speechEnergy = samples.length * SPEECH_POWER;
  let stream, session, timeout, options, selfId, meterTimer, generation = 0, windowHidden = false;
  let relay, report, codecs, videoRelay, joinCue, lastLink, fastUntil = 0;
  let lastPeerCue = -Infinity;
  const sounds = createSounds(storagePrefix);
  const capture = createMic(storagePrefix, () => voice.connecting || voice.channelId !== null, message => {
    leave();
    onError(message);
  }, localSpeech, missing => {
    if (!missing) return onChange();
    voice.muted = true;
    syncAudio();
    onError('Микрофон отключён. В настройках звука можно подключить его снова.');
  }, () => { if (session && lastLink !== voice.link) onChange(); });
  const streamAudio=streamSound(peers,()=>capture.context,()=>voice.deafened,storagePrefix,onError);
  const voice = {
    streamAudio, streamVolume:streamAudio.volume, setStreamVolume:streamAudio.setVolume,
    streamCapable:false,
    sounds,
    video: createVideo(peers, () => ({selfId, enabled:!!codecs && !!report, muted:voice.serverMuted,
      videoRelay, announced:report?.video, voice}),
      () => { publishStatus(); onChange(); }, onError, storagePrefix),
    mic: capture.mic,
    channelId: null, connecting: false, muted: false, deafened: false, serverMuted: false,
    get session() { return session ?? null; },
    get windowHidden() { return windowHidden; },
    set windowHidden(hidden) {
      if (windowHidden === hidden) return;
      windowHidden = hidden;
      localSpeech(capture.mic.speaking);
      syncMeters();
    },
    get status() { return voice.deafened ? 'deaf' : voice.muted ? 'mic' : 'on'; },
    get balance() { return balance; },
    setBalance,
    onQualityChange: null,
    get relayActive() { return !!relay?.healthy; },
    get connections() {
      // Only expose display values. SDP, addresses and keys stay in the call.
      return Array.from(peers.values(), peer => {
        const state = connectionState(peer);
        const metrics = state !== 'ready' ? null : peer.relay
          ? {serverMs:relay?.responseMs} : peer.quality;
        const upstream = state === 'ready' && !peer.relay && !voice.muted && !voice.deafened &&
          !voice.serverMuted && peer.uplink && performance.now()-peer.uplink.at < 10000 ? peer.uplink : null;
        return {id:peer.id, state, relay:!!peer.relay, ...metrics,
          sendLoss:upstream?.lossPercent, sendJitter:upstream?.jitterMs,
          mutedHere:voice.deafened || silentForMe(peer.id),
          mutedThere:peer.remoteMuted || peer.serverMuted};
      });
    },
    get retry() { return [...peers.values()].some(p => p.failed && p.key); },
    get link() {
      if (!session) return voice.connecting ? 'joining' : 'idle';
      if (!selfId) return 'joining';
      if (!peers.size) return 'waiting';
      let ready = 0, failed = false, recovering = false;
      for (const peer of peers.values()) {
        const state = connectionState(peer);
        if (state === 'ready') ready++;
        if (state === 'failed') failed = true;
        if (state === 'recovering') recovering = true;
      }
      if (failed && !ready) return 'failed';
      if (capture.context?.state !== 'running') return 'recovering';
      if (!capture.ready) return 'checking';
      if (ready === peers.size) return 'ready';
      if (ready) return 'partial';
      return recovering ? 'recovering' : 'checking';
    },
    get negotiating() {
      // Bound the extra room polls when several clients share an uplink.
      return session && peers.size <= 3 && performance.now() < fastUntil &&
        [...peers.values()].some(p => !p.failed && !p.route && !p.connected);
    },
    get route() {
      if (!session || !selfId) return '';
      const all = [...peers.values()];
      if (all.some(p => p.failed)) return 'Нет связи · обновите оба клиента';
      if (all.some(p => connectionState(p) === 'recovering') ||
          capture.context?.state !== 'running') return 'Восстанавливаем связь…';
      if (all.some(p => p.relay && !p.route)) return 'Подключаем через сервер…';
      if (all.some(p => p.route)) return relay.healthy ? 'Через сервер' : 'Восстанавливаем связь…';
      return '';
    },
    speaking: id => speakers.has(Number(id)),
    onSpeakingChange: null,
    onLocalSpeech: null,
    join, leave, update, retryFailed, volume, setVolume, previousVolume,
    playMention() { sounds.play(capture.context, 'mention'); },
    toggleMute() {
      if (voice.serverMuted) return;
      if (voice.mic.missing) return onError('Подключите микрофон в настройках звука.');
      voice.muted = !(voice.muted || voice.deafened);
      voice.deafened = false;
      syncAudio();
      if (session) sounds.play(capture.context, voice.muted ? 'mute' : 'unmute');
    },
    toggleDeafen(keepMicOff = false) {
      if (voice.deafened && keepMicOff) voice.muted = true;
      voice.deafened = !voice.deafened;
      if (voice.deafened) voice.mic.test(false);
      syncAudio();
      if (session) sounds.play(capture.context, voice.deafened ? 'deafen' : 'undeafen');
    },
  };

  function connectionState(peer) {
    if (peer.failed) return 'failed';
    if (mediaReady(peer)) return 'ready';
    if (peer.retryAt || peer.disconnected || peer.signal || peer.established) return 'recovering';
    return peer.route && relay?.healthy ? 'waiting' : 'checking';
  }

  function mediaReady(peer) {
    if (peer.failed || peer.disconnected || peer.retryAt || !peer.output) return false;
    if (!peer.relay) return peer.ready && peer.playing && !peer.audio.paused &&
      peer.track?.readyState === 'live' && !peer.track.muted && peer.pc.connectionState === 'connected';
    // Muting someone intentionally suppresses decoding. A route-specific
    // request still has to succeed before we can report a listener as ready.
    const silent = peer.serverMuted || peer.remoteMuted || voice.deafened || silentForMe(peer.id);
    return relay?.healthy && (silent ? peer.route?.confirmed : peer.route?.ready);
  }

  function onChange() {
    const link = voice.link;
    lastLink = link;
    if (link === 'ready' || link === 'partial' || link === 'waiting') {
      if (joinCue && !voice.deafened) sounds.play(capture.context, 'join');
      joinCue = false;
      for (const peer of peers.values()) {
        if (peer.established || !mediaReady(peer)) continue;
        peer.established = true;
        if (peer.session > session) peerCue('peerIn');
      }
    }
    render();
  }

  function syncPeer(peer, smooth = false) {
    streamAudio.sync(peer);
    const blocked = peer.serverMuted || silentForMe(peer.id);
    const silent = voice.deafened || blocked;
    if (peer.track) peer.track.enabled = !blocked;
    peer.route?.mute(silent);
    adjustGain(peer,smooth);
  }

  function syncAudio() {
    voice.video.syncControls();
    // Keep the send track disabled up to the first matching server snapshot.
    capture.allow(!!selfId && !voice.serverMuted && !voice.muted && !voice.deafened);
    for (const peer of peers.values()) syncPeer(peer);
    syncMeters();
    publishStatus();
    onChange();
  }

  // Only explicit controls are reported. Neither local silence nor PTT sends an update.
  function statusKey(status = voice.status, video = voice.video.published) {
    return codecs ? status + ':' + (video || 'off') : status;
  }

  async function publishStatus() {
    const current = report, status = statusKey();
    if (!current || current.busy) return;
    if (current.target !== status) {
      current.target = status;
      current.attempts = 0;
    }
    if (current.sent === status || current.attempts >= 2) return;
    current.busy = true;
    current.attempts++;
    const video = voice.video.published;
    const switching = current.video !== video;
    if (switching) current.video = null;
    try {
      await api('voice_status', session, voice.status, ...(codecs ? [video || 'off'] : []));
      current.sent = status;
      current.video = video;
    } catch (error) {
      // Reconcile on the next regular snapshot, without a separate retry timer.
      current.sent = null;
      if (!temporary(error)) current.attempts = 2;
    }
    current.busy = false;
    if (current === report && switching && current.video && video === voice.video.published) voice.video.sync();
    if (current === report && status !== statusKey()) publishStatus();
  }

  function highlight(id, active) {
    if (!id || speakers.has(id) === active) return;
    if (active) speakers.add(id);
    else speakers.delete(id);
    queueMicrotask(() => voice.onSpeakingChange?.(id, active));
  }

  function localSpeech(speaking) {
    highlight(selfId, speaking && !document.hidden && !windowHidden);
    voice.onLocalSpeech?.();
  }

  // A connected PC can stop answering getStats() after its startup timer
  // has been cleared. Bound one read at a time, including on track changes.
  async function readStats(peer) {
    let timer;
    const limit = new Promise(resolve => {
      peer.cancelStats = () => resolve(null);
      timer = setTimeout(peer.cancelStats, 950);
    });
    try { return await Promise.race([peer.pc.getStats(),limit]); }
    catch { return null; }
    finally {
      clearTimeout(timer);
      peer.cancelStats = null;
    }
  }

  // Verify actual RTP in both directions. Silence is a valid audio frame:
  // don't require a raised VAD, meter reading or pressing the PTT hotkey.
  async function measure(peer) {
    const {pc, receiver, check} = peer;
    if (!receiver || peer.failed || peer.measuring || !peer.playing || !peer.connected ||
        pc.connectionState !== 'connected') return;
    clearTimeout(peer.probe);
    peer.measuring = true;
    let interval = 1500;
    try {
      const stats = await readStats(peer);
      if (peers.get(peer.id) !== peer || peer.failed || receiver !== peer.receiver ||
          check !== peer.check || pc.connectionState !== 'connected') return;
      const now = performance.now();
      if (!stats) {
        interval = 200;
        if (peer.ready && now-peer.lastFlow >= 1800) recheck(peer,true);
        return;
      }
      const {input, output, flowing, stale} = microphoneFlow(peer,stats,stream.getAudioTracks()[0].enabled);
      if (flowing && !peer.track.muted && !peer.audio.paused &&
          peer.audio.currentTime > (peer.lastTime ?? 0)) {
        peer.rxSsrc = input.ssrc;
        peer.txSsrc = output?.ssrc;
        peer.lastRx = input.packetsReceived;
        peer.lastTx = output?.packetsSent ?? 0;
        peer.lastEmitted = input.jitterBufferEmittedCount ?? 0;
        peer.lastTime = peer.audio.currentTime;
        peer.lastFlow = now;
        if (!peer.ready) {
          peer.ready = true;
          clearTimeout(peer.timer);
          onChange();
        }
      } else if (peer.ready) {
        // Confirm an apparent gap quickly. Don't wait for another chat poll
        // or reset the fallback deadline on every subsequent missed sample.
        interval = 200;
        if (stale || now-peer.lastFlow >= 1800) recheck(peer,true);
      }
      if (peer.ready) {
        const upstream = peer.uplink, downstream = peer.quality;
        if (input) quality(peer, input, stats);
        adaptUplink(peer, output, stats);
        if (upstream !== peer.uplink || downstream !== peer.quality) voice.onQualityChange?.();
      }
    } catch { /* The media timeout is still armed if the browser cannot report RTP. */ }
    finally {
      peer.measuring = false;
      if (peers.get(peer.id) === peer && !peer.failed && peer.connected && peer.playing) {
        // Local WebRTC stats only. A stalled HTTPS snapshot must never
        // suspend audio monitoring or start another network request.
        if (!peer.ready) interval = 100;
        peer.probe = setTimeout(() => measure(peer), interval);
      }
    }
  }

  function quality(peer, row, stats) {
    const interval = audioWindow(peer,row);
    if (!interval) return;
    const {lossPercent,jitterMs} = interval;
    const transport = stats.get(row.transportId);
    const pair = transport && stats.get(transport.selectedCandidatePairId);
    const rtt = pair?.currentRoundTripTime;
    const roundTripMs = Number.isFinite(rtt) && rtt >= 0 ? Math.round(rtt * 1000) : undefined;
    if (peer.quality?.jitterMs !== jitterMs || peer.quality?.lossPercent !== lossPercent ||
        peer.quality?.roundTripMs !== roundTripMs) {
      peer.quality = {jitterMs, lossPercent, roundTripMs};
    }
  }

  function resumeAudio() {
    const context = capture.context;
    if (!session || !context || context.state === 'closed') return;
    if (context.state === 'suspended' || context.state === 'interrupted') context.resume().catch(() => {});
    for (const peer of peers.values()) {
      if (peer.audio?.paused && peer.audio.srcObject && !peer.failed) play(peer);
    }
    if (lastLink !== voice.link) onChange();
  }

  function samplePeers() {
    const now = performance.now();
    for (const peer of peers.values()) {
      if (!peer.meter || peer.serverMuted || silentForMe(peer.id)) continue;
      if (!peer.route && (peer.pc.connectionState !== 'connected' || peer.track.muted || peer.track.readyState !== 'live')) {
        peer.until = 0;
      } else {
        peer.meter.getFloatTimeDomainData(samples);
        let energy = 0;
        // Squares cannot reduce the sum. Once above the threshold, the
        // rest of this window cannot change the speaking indicator.
        for (let i = 0; i < samples.length; i++) {
          energy += samples[i] * samples[i];
          if (energy >= speechEnergy) {
            peer.until = now + 180;
            break;
          }
        }
      }
      highlight(peer.id, now < peer.until);
    }
  }

  // One shared timer, one reusable buffer. The analyzer is never connected to
  // the loudspeakers or the local capture output, so playback stays single-path.
  function syncMeters() {
    let active = false;
    const visible = !voice.deafened && !document.hidden && !windowHidden;
    for (const peer of peers.values()) {
      if (visible && peer.source && !peer.serverMuted && !silentForMe(peer.id) &&
          (peer.route || peer.pc?.connectionState === 'connected')) {
        if (!peer.meter) {
          peer.meter = capture.context.createAnalyser();
          peer.meter.fftSize = samples.length;
          peer.source.connect(peer.meter);
        }
        active = true;
      } else {
        // Disconnect only the visual branch. Playback and tray speech stay live.
        if (peer.meter) {
          peer.source.disconnect(peer.meter);
          peer.meter = null;
        }
        peer.until = 0;
        highlight(peer.id, false);
      }
    }
    if (active && !meterTimer) meterTimer = setInterval(samplePeers, 50);
    if (!active && meterTimer) {
      clearInterval(meterTimer);
      meterTimer = null;
    }
  }

  function peerCue(kind) {
    const now = performance.now();
    if (!session || voice.deafened || voice.doNotDisturb || now - lastPeerCue < 150) return;
    lastPeerCue = now;
    sounds.play(capture.context, kind);
  }

  function watchdog() {
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      leave();
      onError('Нет связи с сервером. Микрофон отключён.');
    }, 15000);
  }

  function dispose(peer) {
    peer.cancelStats?.();
    streamAudio.release(peer);
    voice.video.drop(peer);
    const { pc, audio, timer } = peer;
    clearTimeout(timer);
    clearTimeout(peer.probe);
    peer.probe = null;
    peer.ready = peer.playing = false;
    if (peer.track) peer.track.onmute = peer.track.onunmute = peer.track.onended = null;
    peer.signal = null;
    peer.finishIce?.();
    peer.source?.disconnect();
    peer.meter?.disconnect();
    if (mixer) mixer.release(peer.output);
    else peer.output?.disconnect();
    peer.output = null;
    peer.meter = peer.source = peer.track = null;
    peer.receiver = peer.quality = null;
    if (pc) {
      pc.onconnectionstatechange = pc.ontrack = null;
      pc.close();
      if (audio) {
        audio.onpause = null;
        audio.pause();
        audio.srcObject = null;
      }
    }
    // Failed peers can stay in the room until a retry or a new session.
    // Keep their routing metadata, release the closed WebRTC graph now.
    peer.pc = peer.audio = peer.starting = null;
    peer.voiceSender = peer.soundSlot = null;
    peer.route?.close();
    peer.route = null;
    highlight(peer.id, false);
    syncMeters();
  }

  function closePeer(id, notify = false) {
    const peer = peers.get(id);
    peers.delete(id);
    if (notify && peer.established && !peer.failed) peerCue('peerOut');
    dispose(peer);
    if (notify) onChange();
  }

  function reset(notify = false) {
    generation++;
    clearTimeout(timeout);
    codecs = null;
    voice.video.clear();
    videoRelay?.close();
    videoRelay = null;
    for (const id of peers.keys()) closePeer(id);
    streamAudio.monitor(null);
    relay?.close();
    relay = null;
    capture.context?.removeEventListener('statechange', resumeAudio);
    const tail = notify && session && !voice.deafened ? sounds.play(capture.context, 'leave') : null;
    capture.stop(tail, mixer);
    mixer = null;
    highlight(selfId, false);
    selfId = stream = session = options = null;
    report = null;
    fastUntil = 0;
    joinCue = false;
    lastPeerCue = -Infinity;
    voice.channelId = null;
    voice.connecting = false;
    voice.serverMuted = false;
  }

  function endSession(id) {
    if (id) return api('voice_leave', id).catch(() => {});
  }

  function leave(silent = false) {
    const previous = session;
    reset(!silent);
    onChange();
    return endSession(previous);
  }

  async function join(channelId, supported = false, magicEnabled = false, videoEnabled = false, screenEnabled = false, listenOnly = false, soundEnabled=false) {
    if (!validId(channelId)) return onError('Неверный голосовой канал.');
    if (voice.connecting) return;
    if (voice.channelId === channelId) {
      if (voice.retry) return retryFailed();
      if (!peers.size || [...peers.values()].some(p => !p.failed)) return;
    }
    // A channel switch or a retry is not permission to open a microphone.
    const listen = listenOnly || voice.mic.missing;
    endSession(session);
    reset();
    const attempt = generation;
    voice.connecting = true;
    onChange();
    try {
      if ((!listen && !navigator.mediaDevices?.getUserMedia) || (!window.RTCPeerConnection && !supported)) {
        throw new Error('Не удалось запустить голосовую связь. Проверьте обновления Windows и Mortcord.');
      }
      let ice;
      try {
        ice = iceOptions(typeof config === 'function' ? await config() : config);
      } catch {
        throw new Error(iceError);
      }
      if (attempt !== generation) return;
      options = ice;
      const keys = supported && exchange ? await voiceKeys() : null;
      if (attempt !== generation) return;
      if (!keys && !window.RTCPeerConnection) throw new Error('Для звонков обновите WebView2.');
      const processed = await (listen ? capture.listen() : capture.start());
      if (attempt !== generation || !processed) return;
      const output = await playback(capture.context,balance).catch(() => null);
      if (attempt !== generation) return output?.close();
      mixer = output;
      streamAudio.monitor(mixer);
      stream = processed;
      watchdog();
      codecs = keys && videoEnabled === true ? videoCodecs() : null;
      const backup = codecs && screenEnabled && exchangeVideo && screenCodecAvailable();
      voice.streamCapable=!!backup && soundEnabled===true;
      const version = voice.streamCapable ? 'v7' : backup ? 'v6' : codecs ? 'v5' : magicEnabled === true ? 'v4' : 'v3';
      const joined = await api('voice_join', channelId, ...(keys ? [version, keys.publicKey] : ['v2']));
      if (!validId(joined?.session)) throw new Error('Сервер не подтвердил голосовую сессию.');
      if (attempt !== generation) return endSession(joined.session);
      session = joined.session;
      if (backup) videoRelay = createScreenRelay({session, channel:channelId, exchange:exchangeVideo, notify:onError,streamAudio});
      capture.context.addEventListener('statechange', resumeAudio);
      if (keys) relay = createRelay({session, channel:channelId, privateKey:keys.privateKey,
        context:capture.context, stream, exchange, onStatus:onChange,
        onPulse:(rtt,occupied,idle) => videoRelay?.pulse(rtt,occupied,idle), epoch:() => capture.epoch});
      voice.serverMuted = joined.muted !== false;
      // Joining as a listener never consents to opening the mic later.
      if (voice.serverMuted || voice.mic.missing) voice.muted = true;
      voice.channelId = channelId;
      voice.connecting = false;
      joinCue = true;
      syncAudio();
      if (voice.mic.missing && !listen) onError('Вы вошли слушателем. Нажмите на значок микрофона, чтобы подключить его.');
    } catch (error) {
      if (attempt !== generation) return;
      endSession(session);
      reset();
      onChange();
      onError(error instanceof DOMException
        ? 'Нет доступа к микрофону. Проверьте устройство и разрешения в параметрах Windows.'
        : error.message);
    }
  }

  // Send one complete description per direction; TURN may take longer than local ICE.
  async function describe(peer) {
    const { pc, id } = peer;
    await pc.setLocalDescription();
    if (peers.get(id) !== peer || peer.failed) return;
    if (pc.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        const timer = setTimeout(done, peer.key && options?.iceTransportPolicy !== 'relay'
          ? 1600 : options?.iceServers.length ? 9000 : 3500);
        function done() {
          clearTimeout(timer);
          peer.finishIce = null;
          pc.onicegatheringstatechange = null;
          resolve();
        }
        peer.finishIce = done;
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') done();
        };
      });
    }
    if (peers.get(id) !== peer || peer.failed) return;
    const {type} = pc.localDescription;
    const sdp = preferOpus(screenCandidates(pc.localDescription.sdp, options));
    const payload = JSON.stringify({from:session, to:peer.session, description:{type, sdp}});
    if (!validSdp(sdp, peer.v5, peer.v7) || payload.length > MAX_SDP) return connectionError(peer);
    try {
      await api('voice_signal', voice.channelId, id, payload);
    } catch (error) {
      if (peers.get(id) !== peer || peer.failed || peer.connected) return;
      if (error?.status >= 400 && error.status < 500) {
        return failed(peer, 'Сервер отклонил запрос на звонок. Проверьте доступ к каналу.');
      }
      if (!temporary(error)) throw error;
      // One offer and one answer are allowed. A lost acknowledgement
      // does not invalidate the original PC. Wait for a fresh snapshot.
      peer.signal = {payload, type, at:performance.now() + 450};
      onChange();
    }
  }

  function failed(peer, message) {
    if (peers.get(peer.id) !== peer || peer.failed) return;
    peer.failed = true;
    if (peer.established) peerCue('peerOut');
    dispose(peer);
    onChange();
    onError(message);
  }

  function retryFailed() {
    for (const peer of [...peers.values()]) {
      if (peer.failed && peer.key) {
        peer.retries = 0;
        fallback(peer, peer.confirmed);
      }
    }
  }

  function connectionError(peer, reason = 'Не удалось установить прямую связь.') {
    if (peers.get(peer.id) !== peer || peer.failed || peer.relay) return;
    if (peer.key) return fallback(peer, false);
    failed(peer, reason + (relay ? ' Попросите собеседника обновить Mortcord и войти снова.'
      : ' Проверьте обновления Mortcord и WebView2.'));
  }

  function watchAudio(peer, source) {
    peer.source?.disconnect();
    peer.meter = null;
    if (mixer) mixer.release(peer.output);
    else peer.output?.disconnect();
    peer.source = source;
    // Both transports share one local playback path. The speech meter sees the original level.
    peer.output = capture.context.createGain();
    const level = adjustGain(peer);
    source.connect(peer.output);
    if (mixer) mixer.connect(peer.output,level);
    else peer.output.connect(capture.context.destination);
    syncMeters();
  }

  // Prefer speech when a camera or screen shares the same constrained uplink.
  async function prioritizeVoice(sender) {
    try {
      const params = sender?.getParameters();
      if (!params?.encodings?.length || !('priority' in params.encodings[0])) return;
      params.encodings[0].priority = 'high';
      await sender.setParameters(params);
    } catch { /* Older WebView2 builds keep the browser's default priority. */ }
  }

  function mediaTimeout(peer, stalled = false) {
    clearTimeout(peer.timer);
    const wait = peer.key ? (stalled ? 1700 : 3000) : 10000;
    peer.timer = setTimeout(() => connectionError(peer,'Нет звука от собеседника.'), wait);
  }

  function recheck(peer, stalled = false) {
    if (peers.get(peer.id) !== peer || peer.failed) return;
    peer.check++;
    peer.cancelStats?.();
    if (peer.ready) {
      peer.ready = false;
      peer.quality = null;
      peer.interval = null;
      mediaTimeout(peer,stalled);
      onChange();
    }
  }

  async function play(peer) {
    const {audio, track} = peer;
    const current = () => peers.get(peer.id) === peer && !peer.failed && peer.track === track;
    if (peer.starting === track || !current()) return;
    peer.starting = track;
    try {
      await audio.play();
      if (!current() || audio.paused) return;
      peer.playing = true;
      measure(peer);
    } catch {
      if (current()) connectionError(peer,'Не удалось воспроизвести звук.');
    } finally {
      if (peer.starting === track) peer.starting = null;
    }
  }

  function connected(peer) {
    if (peer.connected && !peer.disconnected) return;
    peer.signal = null;
    peer.disconnected = false;
    peer.connected = true;
    prioritizeVoice(peer.voiceSender);
    // Transport may be connected before ontrack, play() or first RTP.
    // Keep an independent deadline even if play() or getStats() never resolves.
    mediaTimeout(peer);
    measure(peer);
    onChange();
  }

  function recover(peer, retry, message) {
    if (peers.get(peer.id) !== peer || peer.failed || peer.retryAt) return;
    const delay = RECOVERY_MS[peer.retries];
    if (!retry || delay === undefined) return failed(peer, message);
    peer.retries++;
    peer.retryAt = performance.now() + delay;
    dispose(peer);
    onChange();
  }

  async function fallback(previous, confirmed) {
    const {id, key, session:remote, serverMuted} = previous;
    if (!relay || !key || peers.get(id) !== previous) return;
    // Replace the object as well as closing the PC. A late answer, timer or
    // rejected play() from the previous route must not touch the new one.
    const peer = {id, key, session:remote, serverMuted, relay:true, v4:previous.v4, confirmed,
      v5:previous.v5, v6:previous.v6, v7:previous.v7, streamAudio:previous.streamAudio, videoKind:previous.videoKind,
      screenStopped:previous.screenStopped,
      retries:previous.retries || 0,
      remoteMuted:previous.remoteMuted, established:!previous.failed && previous.established};
    peers.set(id, peer);
    dispose(previous);
    onChange();
    const current = () => peers.get(id) === peer && !peer.failed && !peer.retryAt;
    const unavailable = 'Не удалось подключить звук через сервер. Нажмите «Повторить».';
    try {
      if (!confirmed) {
        await api('voice_fallback', voice.channelId, session, id, remote);
        if (!current()) return;
        peer.confirmed = true;
      }
      const route = await relay.add(remote, key, voice.deafened || peer.serverMuted || silentForMe(peer.id), current,
        retry => recover(peer, retry, unavailable), peer.v4);
      if (!current()) return route?.close();
      peer.route = route;
      syncPeer(peer);
      watchAudio(peer, route.node);
      peer.connected = true;
      voice.video.sync();
      onChange();
    } catch (error) {
      recover(peer, temporary(error), unavailable);
    }
  }

  function connect(member, video = !!codecs && member.v5 === true) {
    const peer = {id:member.id, session:member.session, stable:0, check:0, serverMuted:member.muted !== false,
      remoteMuted:member.status === 'mic' || member.status === 'deaf',
      key:relay && member.key, v4:member.v4 === true, v5:video, v6:member.v6 === true, videoKind:member.video,
      v7:video && voice.streamCapable && member.v7===true,streamAudio:member.streamAudio===true};
    fastUntil = performance.now() + 4800;
    peers.set(peer.id, peer);
    if (peer.key && member.relay) return fallback(peer, true);
    try { peer.pc = new RTCPeerConnection(video ? {...options, bundlePolicy:'max-bundle'} : options); }
    catch { return connectionError(peer, 'Не удалось запустить WebRTC.'); }
    const pc = peer.pc;
    const audio = peer.audio = new Audio();
    // Keep Chromium pulling the remote track, without duplicating the Web Audio output.
    audio.muted = true;
    peer.timer = setTimeout(() => connectionError(peer), peer.key && options.iceTransportPolicy !== 'relay' ? 6000 : 25000);
    audio.onpause = () => {
      if (peer.failed || peers.get(peer.id) !== peer || !audio.srcObject || !audio.paused) return;
      peer.playing = false;
      recheck(peer);
      play(peer);
    };
    pc.ontrack = ({track, receiver, transceiver}) => {
      if (peer.failed || peers.get(peer.id) !== peer) return;
      if (track.kind === 'video' && peer.v5) return voice.video.receive(peer, transceiver);
      if (track.kind !== 'audio') return;
      // Identify the negotiated slot by MID, independent of event ordering.
      if (peer.v7 && transceiver.mid!=null && transceiver.mid===peer.soundMid) {
        peer.soundSlot=transceiver;
        streamAudio.sync(peer);
        return;
      }
      if (peer.track) peer.track.onmute = peer.track.onunmute = peer.track.onended = null;
      peer.playing = false;
      recheck(peer);
      peer.track = track;
      peer.receiver = receiver;
      peer.voiceMid = transceiver.mid;
      peer.lastRx = peer.lastTx = peer.lastTime = peer.lastEmitted = 0;
      peer.interval = null;
      track.enabled = !peer.serverMuted && !silentForMe(peer.id);
      track.onmute = () => recheck(peer);
      track.onunmute = () => measure(peer);
      track.onended = () => connectionError(peer,'Звуковая дорожка завершена.');
      try {
        audio.srcObject = new MediaStream([track]);
        watchAudio(peer, capture.context.createMediaStreamSource(audio.srcObject));
        play(peer);
      } catch {
        connectionError(peer,'Не удалось запустить звук.');
      }
    };
    pc.onconnectionstatechange = () => {
      if (peers.get(peer.id) !== peer || peer.failed) return;
      if (pc.connectionState === 'connected') connected(peer);
      if (pc.connectionState === 'disconnected' || (pc.connectionState === 'connecting' && peer.connected)) {
        peer.connected = false;
        peer.disconnected = true;
        recheck(peer);
        onChange();
        mediaTimeout(peer);
      }
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') connectionError(peer);
      else syncMeters();
      voice.video.sync();
    };
    peer.voiceSender = pc.addTrack(stream.getAudioTracks()[0], stream);
    // The earlier session always offers. This avoids simultaneous negotiation.
    if (session < peer.session) {
      if (video) {
        try {
          // Reserve an empty slot. Joining a call never opens a video source.
          const slot = pc.addTransceiver('video', {direction:'sendrecv'});
          slot.setCodecPreferences(codecs);
          if (peer.v7) peer.soundSlot=pc.addTransceiver('audio',{direction:'sendrecv'});
        } catch {
          dispose(peer);
          return connect(member, false);
        }
      }
      describe(peer).catch(() => connectionError(peer, 'Не удалось отправить запрос на звонок.'));
    }
  }

  async function receive(signal) {
    if (!validId(signal?.from) || typeof signal.payload !== 'string' || signal.payload.length > MAX_SDP) return;
    const peer = peers.get(signal.from);
    if (!peer || peer.failed || peer.relay || peer.accepted || peer.session !== signal.session) return;
    let message;
    try { message = JSON.parse(signal.payload); } catch { return; }
    if (message?.from !== peer.session || message?.to !== session) return;
    const {type, sdp} = message.description ?? {};
    const answering = session > peer.session;
    if (type !== (answering ? 'offer' : 'answer') || !validSdp(sdp, peer.v5, peer.v7)) return;
    if (signal.payload !== JSON.stringify({from:peer.session, to:session, description:{type,sdp}})) return;
    if (peer.pc.signalingState !== (answering ? 'stable' : 'have-local-offer')) return;
    peer.accepted = true;
    try {
      const filtered = screenCandidates(sdp, options);
      if (!validSdp(filtered, peer.v5, peer.v7)) return connectionError(peer);
      if (peer.v7) {
        const sections=filtered.split(/(?=^m=)/m).filter(part=>part.startsWith('m='));
        const mids=sections.map(part=>/^a=mid:([^\r\n]+)$/m.exec(part)?.[1]);
        if (sections.length!==3 || mids.some(mid=>!mid) || new Set(mids).size!==3)
          return connectionError(peer);
        peer.soundMid=mids[2];
      }
      await peer.pc.setRemoteDescription({type, sdp:filtered});
      if (answering && peers.get(peer.id) === peer && !peer.failed) {
        // Reuse the offered transceiver. Adding another produces a second m=video.
        if (peer.v5) {
          const slot = peer.pc.getTransceivers().find(t => t.receiver.track.kind === 'video');
          if (slot) slot.direction = 'sendrecv';
          if(peer.v7) {
            peer.soundSlot=peer.pc.getTransceivers().find(t=>t.mid===peer.soundMid);
            peer.soundSlot.direction='sendrecv';
          }
        }
        await describe(peer);
      }
    } catch {
      connectionError(peer, 'Не удалось согласовать параметры звонка.');
    }
  }

  function update(meId, state) {
    if (!session || state?.requested !== session) return;
    const {members, signals} = state;
    const room = Array.isArray(members) && members.length <= 128
      ? members.filter(m => m?.channel === voice.channelId) : [];
    const self = room.find(m => m.id === meId && m.session === session);
    if (!self
      || room.length > MAX_ROOM || !Array.isArray(signals) || signals.length >= MAX_ROOM
      || room.some(m => !validId(m.id) || !validId(m.session))
      || new Set(room.map(m => m.id)).size !== room.length
      || new Set(room.map(m => m.session)).size !== room.length) {
      reset(true);
      onChange();
      onError('Голосовая сессия завершена.');
      return;
    }
    watchdog();
    if (state.status === true) {
      report ??= {};
      if (!report.busy && !report.sent) {
        report.video = self.streamAudio ? 'screen_audio' : self.video || null;
        report.sent = statusKey(self.status ?? 'on', report.video ?? 'off');
      }
      publishStatus();
    } else report = null;
    const first = !selfId;
    if (!first && voice.serverMuted !== (self.muted !== false)) {
      voice.serverMuted = self.muted !== false;
      syncAudio();
    }
    const others = room.filter(m => m.id !== meId);
    for (const [id, peer] of peers) {
      const member = others.find(m => m.id === id && m.session === peer.session);
      if (!member) {
        closePeer(id, true);
        continue;
      }
      // Only a new announcement in an existing session should chime.
      // Pause also reports "off", so coalesce quick resumes and repeated toggles.
      if (member.video !== peer.videoKind) {
        if (peer.videoKind === 'screen') peer.screenStopped = performance.now();
        if (member.video === 'screen' && member.muted === false && peer.v5 && peer.established &&
            !peer.failed && !peer.retryAt && (!peer.relay || peer.v6) &&
            performance.now() - (peer.screenStopped ?? -Infinity) >= 5000) peerCue('screenStart');
        peer.videoKind = member.video;
      }
      peer.streamAudio = member.streamAudio===true;
      streamAudio.sync(peer);
      peer.remoteMuted = member.status === 'mic' || member.status === 'deaf';
      if (peer.serverMuted !== (member.muted !== false)) {
        // Enforce moderation here even when a sender ignores their own mute.
        peer.serverMuted = member.muted !== false;
        syncPeer(peer);
        syncMeters();
      }
      // No automatic join, capture request or polling timer. Only a
      // validated snapshot for these two live sessions can restart audio.
      if (peer.retryAt) {
        if (member.key !== peer.key) {
          peer.key = null;
          failed(peer, 'Изменились параметры звонка. Войдите в голосовой канал ещё раз.');
        } else if (performance.now() >= peer.retryAt) fallback(peer, member.relay === true);
      } else if (member.relay && !peer.relay && peer.key && !peer.failed) fallback(peer, true);
      else if (peer.route && relay.healthy) {
        peer.stableSince ??= performance.now();
        if (performance.now() - peer.stableSince >= 12000) peer.retries = 0;
      } else if (peer.relay) peer.stableSince = null;
    }
    try {
      for (const member of others) {
        if (!peers.has(member.id)) connect(member);
      }
    } catch {
      leave();
      onError(iceError);
      return;
    }
    // Install every expected peer before exposing the first usable snapshot.
    // This also keeps local capture off until membership has been confirmed.
    if (first) {
      selfId = meId;
      voice.serverMuted = self.muted !== false;
      syncAudio();
    } else if (lastLink !== voice.link) onChange();
    localSpeech(capture.mic.speaking);
    relay?.confirm();
    voice.video.sync();
    for (const signal of signals) receive(signal);
    for (const peer of peers.values()) {
      if (!peer.signal || performance.now() < peer.signal.at) continue;
      const {type, payload} = peer.signal;
      peer.signal = null;
      onChange();
      if (peer.connected || (type === 'offer' && peer.accepted)) continue;
      // Duplicate descriptions may be declined if the first POST arrived.
      // Keep listening for the answer until the original PC timeout.
      api('voice_signal', voice.channelId, peer.id, payload).catch(() => {});
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resumeAudio();
    localSpeech(capture.mic.speaking);
    syncMeters();
  });
  window.addEventListener('focus', resumeAudio);
  window.addEventListener('pagehide', () => leave(true));
  return voice;
}
