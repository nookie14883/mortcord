import {createMic, SPEECH_POWER} from './mic.js';
import {createSounds} from './sounds.js';
import {voiceKeys, createRelay} from './relay.js';

const MAX_SDP = 16 * 1024;
const MAX_ROOM = 8;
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

function validSdp(sdp) {
  if (typeof sdp !== 'string' || sdp.length > MAX_SDP || !sdp.startsWith('v=0\r\no=') || !sdp.endsWith('\r\n')) return false;
  const lines = sdp.slice(0,-2).split('\r\n');
  if (lines.length > 192 || lines.some(line => !/^[a-z]=[ -~]{0,1022}$/.test(line) || /["\\]/.test(line))) return false;
  const media = lines.filter(line => line.startsWith('m='));
  const candidates = lines.filter(line => line.startsWith('a=candidate:'));
  return media.length === 1 && /^m=audio \d+ UDP\/TLS\/RTP\/SAVPF /.test(media[0])
    && candidates.length > 0 && candidates.length <= 32
    && lines.some(line => /^a=ice-ufrag:[a-zA-Z0-9+/]{4,256}$/.test(line))
    && lines.some(line => /^a=ice-pwd:[a-zA-Z0-9+/]{22,256}$/.test(line))
    && lines.some(line => /^a=fingerprint:sha-256 ([0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(line));
}

// Optional config object or async provider, evaluated once per explicit join.
export function createVoice(api, onChange, onError, config = {}, storagePrefix = 'mortcord.', exchange) {
  const peers = new Map();
  const speakers = new Set();
  const samples = new Float32Array(2048);
  const speechEnergy = samples.length * SPEECH_POWER;
  let stream, session, timeout, options, selfId, meterTimer, generation = 0;
  let relay;
  let lastPeerCue = -Infinity;
  const sounds = createSounds(storagePrefix);
  const capture = createMic(storagePrefix, () => voice.connecting || voice.channelId !== null, message => {
    leave();
    onError(message);
  }, localSpeech);
  const voice = {
    sounds,
    mic: capture.mic,
    channelId: null, connecting: false, muted: false, deafened: false, serverMuted: false,
    get session() { return session ?? null; },
    get retry() { return [...peers.values()].some(p => p.failed && p.key); },
    get route() {
      const all = [...peers.values()];
      if (all.some(p => p.failed)) return 'Нет связи · обновите оба клиента';
      if (all.some(p => p.relay && !p.route)) return 'Подключаем через сервер…';
      if (all.some(p => p.route)) return relay.healthy ? 'Через сервер' : 'Восстанавливаем связь…';
      return '';
    },
    speaking: id => speakers.has(Number(id)),
    onSpeakingChange: null,
    join, leave, update, retryFailed,
    toggleMute() {
      if (voice.serverMuted) return;
      voice.muted = !(voice.muted || voice.deafened);
      voice.deafened = false;
      syncAudio();
      if (session) sounds.play(capture.context, voice.muted ? 'mute' : 'unmute');
    },
    toggleDeafen() {
      voice.deafened = !voice.deafened;
      if (voice.deafened) voice.mic.test(false);
      syncAudio();
      if (session) sounds.play(capture.context, voice.deafened ? 'deafen' : 'undeafen');
    },
  };

  function syncPeer(peer) {
    const silent = voice.deafened || peer.serverMuted;
    if (peer.audio) peer.audio.muted = silent;
    if (peer.track) peer.track.enabled = !peer.serverMuted;
    peer.route?.mute(silent);
  }

  function syncAudio() {
    // Keep the send track disabled up to the first matching server snapshot.
    capture.allow(!!selfId && !voice.serverMuted && !voice.muted && !voice.deafened);
    for (const peer of peers.values()) syncPeer(peer);
    syncMeters();
    onChange();
  }

  function highlight(id, active) {
    if (!id || speakers.has(id) === active) return;
    if (active) speakers.add(id);
    else speakers.delete(id);
    queueMicrotask(() => voice.onSpeakingChange?.(id, active));
  }

  function localSpeech(speaking) {
    highlight(selfId, speaking && !document.hidden);
  }

  function samplePeers() {
    const now = performance.now();
    for (const peer of peers.values()) {
      if (!peer.meter || peer.serverMuted) continue;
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
    const visible = !voice.deafened && !document.hidden;
    for (const peer of peers.values()) {
      if (visible && peer.meter && !peer.serverMuted && (peer.route || peer.pc.connectionState === 'connected')) active = true;
      else {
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
    if (!session || voice.deafened || now - lastPeerCue < 150) return;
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
    const { pc, audio, timer } = peer;
    clearTimeout(timer);
    peer.finishIce?.();
    peer.source?.disconnect();
    peer.meter?.disconnect();
    peer.meter = peer.source = peer.track = null;
    if (pc) {
      pc.onconnectionstatechange = pc.ontrack = null;
      pc.close();
      audio?.pause();
      if (audio) audio.srcObject = null;
    }
    peer.route?.close();
    peer.route = null;
    highlight(peer.id, false);
    syncMeters();
  }

  function closePeer(id, notify = false) {
    const peer = peers.get(id);
    peers.delete(id);
    if (notify && peer.connected && !peer.failed) peerCue('peerOut');
    dispose(peer);
    if (notify) onChange();
  }

  function reset(notify = false) {
    generation++;
    clearTimeout(timeout);
    for (const id of peers.keys()) closePeer(id);
    relay?.close();
    relay = null;
    const tail = notify && session && !voice.deafened ? sounds.play(capture.context, 'leave') : null;
    capture.stop(tail);
    highlight(selfId, false);
    selfId = stream = session = options = null;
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

  async function join(channelId, supported = false) {
    if (!validId(channelId)) return onError('Неверный голосовой канал.');
    if (voice.connecting) return;
    if (voice.channelId === channelId) {
      if (voice.retry) return retryFailed();
      if (!peers.size || [...peers.values()].some(p => !p.failed)) return;
    }
    endSession(session);
    reset();
    const attempt = generation;
    voice.connecting = true;
    onChange();
    try {
      if (!navigator.mediaDevices?.getUserMedia || (!window.RTCPeerConnection && !supported)) {
        throw new Error('Для голосовых каналов нужен браузер с WebRTC и доступ через localhost или HTTPS.');
      }
      let ice;
      try {
        ice = iceOptions(typeof config === 'function' ? await config() : config);
      } catch {
        throw new Error(iceError);
      }
      if (attempt !== generation) return;
      options = ice;
      const processed = await capture.start();
      if (attempt !== generation || !processed) return;
      stream = processed;
      watchdog();
      const keys = supported && exchange ? await voiceKeys() : null;
      if (attempt !== generation) return;
      if (!keys && !window.RTCPeerConnection) throw new Error('Для звонков обновите WebView2.');
      const joined = await api('voice_join', channelId, ...(keys ? ['v3', keys.publicKey] : ['v2']));
      if (!validId(joined?.session)) throw new Error('Сервер не подтвердил голосовую сессию.');
      if (attempt !== generation) return endSession(joined.session);
      session = joined.session;
      if (keys) relay = createRelay({session, channel:channelId, privateKey:keys.privateKey,
        context:capture.context, stream, exchange, onStatus:onChange});
      voice.serverMuted = joined.muted !== false;
      // Joining as a listener never consents to opening the mic later.
      if (voice.serverMuted) voice.muted = true;
      voice.channelId = channelId;
      voice.connecting = false;
      syncAudio();
      if (!voice.deafened) sounds.play(capture.context, 'join');
    } catch (error) {
      if (attempt !== generation) return;
      reset();
      onChange();
      onError(error instanceof DOMException
        ? 'Нет доступа к микрофону. Проверьте устройство и разрешения браузера.'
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
        const timer = setTimeout(done, peer.key ? 3000 : options?.iceServers.length ? 9000 : 3500);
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
    const sdp = screenCandidates(pc.localDescription.sdp, options);
    const payload = JSON.stringify({from:session, to:peer.session, description:{type, sdp}});
    if (!validSdp(sdp) || payload.length > MAX_SDP) return connectionError(peer);
    await api('voice_signal', voice.channelId, id, payload);
  }

  function failed(peer, message) {
    if (peers.get(peer.id) !== peer || peer.failed) return;
    peer.failed = true;
    if (peer.connected) peerCue('peerOut');
    dispose(peer);
    onChange();
    onError(message);
  }

  function retryFailed() {
    for (const peer of [...peers.values()]) {
      if (peer.failed && peer.key) fallback(peer, false);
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
    peer.meter?.disconnect();
    peer.source = source;
    peer.meter = capture.context.createAnalyser();
    peer.meter.fftSize = samples.length;
    source.connect(peer.meter);
    syncMeters();
  }

  function connected(peer) {
    clearTimeout(peer.timer);
    if (!peer.connected && peer.session > session) peerCue('peerIn');
    peer.connected = true;
  }

  async function fallback(previous, confirmed) {
    const {id, key, session:remote, serverMuted} = previous;
    if (!relay || !key || peers.get(id) !== previous) return;
    // Replace the object as well as closing the PC. A late answer, timer or
    // rejected play() from the previous route must not touch the new one.
    const peer = {id, key, session:remote, serverMuted, relay:true,
      connected:!previous.failed && previous.connected};
    peers.set(id, peer);
    dispose(previous);
    onChange();
    const current = () => peers.get(id) === peer && !peer.failed;
    const codecError = () => failed(peer, 'Не удалось запустить звук. Проверьте WebView2 и повторите подключение.');
    try {
      if (!confirmed) {
        try {
          await api('voice_fallback', voice.channelId, session, id, remote);
        } catch (error) {
          // A lost response is safe to repeat for exactly the same two sessions.
          if (!['TypeError','TimeoutError'].includes(error.name)) throw error;
          await new Promise(resolve => setTimeout(resolve, 400));
          if (!current()) return;
          await api('voice_fallback', voice.channelId, session, id, remote);
        }
        if (!current()) return;
      }
      const route = await relay.add(remote, key, voice.deafened || peer.serverMuted, current, codecError);
      if (!current()) return route?.close();
      peer.route = route;
      syncPeer(peer);
      route.node.connect(capture.context.destination);
      watchAudio(peer, route.node);
      connected(peer);
      onChange();
    } catch {
      failed(peer, 'Не удалось подключить звук через сервер. Нажмите «Повторить подключение».');
    }
  }

  function connect(member) {
    const peer = {id:member.id, session:member.session, serverMuted:member.muted !== false,
      key:relay && member.key};
    peers.set(peer.id, peer);
    if (peer.key && member.relay) return fallback(peer, true);
    try { peer.pc = new RTCPeerConnection(options); }
    catch { return connectionError(peer, 'Не удалось запустить WebRTC.'); }
    const pc = peer.pc;
    const audio = peer.audio = new Audio();
    peer.timer = setTimeout(() => connectionError(peer), peer.key ? 8500 : 25000);
    audio.muted = voice.deafened || peer.serverMuted;
    pc.ontrack = ({track}) => {
      if (track.kind !== 'audio' || peer.failed || peers.get(peer.id) !== peer) return;
      track.enabled = !peer.serverMuted;
      audio.srcObject = new MediaStream([track]);
      audio.play().catch(() => connectionError(peer, 'Не удалось воспроизвести звук.'));
      peer.track = track;
      watchAudio(peer, capture.context.createMediaStreamSource(audio.srcObject));
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') connected(peer);
      if (pc.connectionState === 'disconnected') {
        clearTimeout(peer.timer);
        peer.timer = setTimeout(() => connectionError(peer), peer.key ? 3500 : 10000);
      }
      if (pc.connectionState === 'failed') connectionError(peer);
      else syncMeters();
    };
    pc.addTrack(stream.getAudioTracks()[0], stream);
    // The earlier session always offers. This avoids simultaneous negotiation.
    if (session < peer.session) describe(peer).catch(() =>
      connectionError(peer, 'Не удалось отправить запрос на звонок.'));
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
    if (type !== (answering ? 'offer' : 'answer') || !validSdp(sdp)) return;
    if (signal.payload !== JSON.stringify({from:peer.session, to:session, description:{type,sdp}})) return;
    if (peer.pc.signalingState !== (answering ? 'stable' : 'have-local-offer')) return;
    peer.accepted = true;
    try {
      const filtered = screenCandidates(sdp, options);
      if (!validSdp(filtered)) return connectionError(peer);
      await peer.pc.setRemoteDescription({type, sdp:filtered});
      if (answering && peers.get(peer.id) === peer) await describe(peer);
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
    if (!selfId || voice.serverMuted !== (self.muted !== false)) {
      selfId = meId;
      voice.serverMuted = self.muted !== false;
      syncAudio();
    }
    localSpeech(capture.mic.speaking);
    const others = room.filter(m => m.id !== meId);
    for (const [id, peer] of peers) {
      const member = others.find(m => m.id === id && m.session === peer.session);
      if (!member) {
        closePeer(id, true);
        continue;
      }
      if (peer.serverMuted !== (member.muted !== false)) {
        // Enforce moderation here even when a sender ignores their own mute.
        peer.serverMuted = member.muted !== false;
        syncPeer(peer);
        syncMeters();
      }
      if (member.relay && !peer.relay && peer.key) fallback(peer, true);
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
    for (const signal of signals) receive(signal);
  }

  document.addEventListener('visibilitychange', () => {
    localSpeech(capture.mic.speaking);
    syncMeters();
  });
  window.addEventListener('pagehide', () => leave(true));
  return voice;
}
