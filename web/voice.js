import {createMic, SPEECH_POWER} from './mic.js';

// Duration (ms), filter sweep (Hz), damping, peak. Each cue is a single
// noise impulse with a short resonant body, never mixed into the send track.
const cues = {
  join:     [168, 360, 1850, 0.20, 0.18],
  leave:    [152, 1250, 280, 0.24, 0.16],
  mute:     [78, 1180, 440, 0.48, 0.14],
  unmute:   [93, 720, 2040, 0.32, 0.14],
  deafen:   [132, 2100, 250, 0.62, 0.15],
  undeafen: [142, 480, 2350, 0.55, 0.15],
  peerIn:   [118, 540, 1390, 0.17, 0.11],
  peerOut:  [106, 1040, 390, 0.22, 0.11],
};

function playCue(context, kind) {
  if (context?.state !== 'running') return;
  try {
    const [ms, from, to, damping, peak] = cues[kind];
    const rate = context.sampleRate;
    const buffer = context.createBuffer(1, Math.round(rate * ms / 1000), rate);
    const samples = buffer.getChannelData(0);
    let low = 0, band = 0, max = 0, seed = ms;
    for (let i = 0; i < samples.length; i++) {
      const t = i / (samples.length - 1);
      const hz = from + (to - from) * (1 - (1 - t) ** 3);
      const f = 2 * Math.sin(Math.PI * Math.min(hz / rate, 0.16));
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      low += f * band;
      band += f * (seed / 2147483648 - 1 - low - damping * band);
      const shape = Math.min(1, i / (rate * 0.003)) * (1 - t) ** 2;
      samples[i] = (band + 0.45 * low) * shape;
      max = Math.max(max, Math.abs(samples[i]));
    }
    for (let i = 0; i < samples.length; i++) samples[i] *= peak / max;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = () => source.disconnect();
    source.start();
    return source;
  } catch {
    // Audio feedback is optional, even if the device was just disconnected.
  }
}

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
export function createVoice(api, onChange, onError, config = {}, storagePrefix = 'mortcord.') {
  const peers = new Map();
  const speakers = new Set();
  const samples = new Float32Array(2048);
  let stream, session, timeout, options, selfId, meterTimer, generation = 0;
  let lastPeerCue = -Infinity;
  const capture = createMic(storagePrefix, () => voice.connecting || voice.channelId !== null, message => {
    leave();
    onError(message);
  }, speaking => highlight(selfId, speaking));
  const voice = {
    mic: capture.mic,
    channelId: null, connecting: false, muted: false, deafened: false, serverMuted: false,
    get session() { return session ?? null; },
    speaking: id => speakers.has(Number(id)),
    onSpeakingChange: null,
    join, leave, update,
    toggleMute() {
      if (voice.serverMuted) return;
      voice.muted = !(voice.muted || voice.deafened);
      voice.deafened = false;
      syncAudio();
      if (session) playCue(capture.context, voice.muted ? 'mute' : 'unmute');
    },
    toggleDeafen() {
      voice.deafened = !voice.deafened;
      if (voice.deafened) voice.mic.test(false);
      syncAudio();
      if (session) playCue(capture.context, voice.deafened ? 'deafen' : 'undeafen');
    },
  };

  function syncAudio() {
    // Keep the send track disabled up to the first matching server snapshot.
    capture.allow(!!selfId && !voice.serverMuted && !voice.muted && !voice.deafened);
    for (const peer of peers.values()) peer.audio.muted = voice.deafened || peer.serverMuted;
    syncMeters();
    onChange();
  }

  function highlight(id, active) {
    if (!id || speakers.has(id) === active) return;
    if (active) speakers.add(id);
    else speakers.delete(id);
    queueMicrotask(() => voice.onSpeakingChange?.(id, active));
  }

  function samplePeers() {
    const now = performance.now();
    for (const peer of peers.values()) {
      if (!peer.meter || peer.serverMuted) continue;
      if (peer.pc.connectionState !== 'connected' || peer.track.muted || peer.track.readyState !== 'live') {
        peer.until = 0;
      } else {
        peer.meter.getFloatTimeDomainData(samples);
        let energy = 0;
        for (let i = 0; i < samples.length; i++) energy += samples[i] * samples[i];
        if (energy / samples.length >= SPEECH_POWER) peer.until = now + 180;
      }
      highlight(peer.id, now < peer.until);
    }
  }

  // One shared timer, one reusable buffer. The analyzer is never connected to
  // the loudspeakers or the local capture output, so playback stays single-path.
  function syncMeters() {
    let active = false;
    for (const peer of peers.values()) {
      if (peer.meter && !peer.serverMuted && !voice.deafened && !document.hidden) active = true;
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
    playCue(capture.context, kind);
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
    pc.onconnectionstatechange = pc.ontrack = null;
    pc.close();
    audio.pause();
    audio.srcObject = null;
    highlight(peer.id, false);
    syncMeters();
  }

  function closePeer(id, notify = false) {
    const peer = peers.get(id);
    peers.delete(id);
    if (notify && peer.connected && !peer.failed) peerCue('peerOut');
    dispose(peer);
  }

  function reset(notify = false) {
    generation++;
    clearTimeout(timeout);
    for (const id of peers.keys()) closePeer(id);
    const tail = notify && session && !voice.deafened ? playCue(capture.context, 'leave') : null;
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

  async function join(channelId) {
    if (!validId(channelId)) return onError('Неверный голосовой канал.');
    if (voice.connecting || voice.channelId === channelId) return;
    endSession(session);
    reset();
    const attempt = generation;
    voice.connecting = true;
    onChange();
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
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
      const joined = await api('voice_join', channelId, 'v2');
      if (!validId(joined?.session)) throw new Error('Сервер не подтвердил голосовую сессию.');
      if (attempt !== generation) return endSession(joined.session);
      session = joined.session;
      voice.serverMuted = joined.muted !== false;
      // Joining as a listener never consents to opening the mic later.
      if (voice.serverMuted) voice.muted = true;
      voice.channelId = channelId;
      voice.connecting = false;
      syncAudio();
      if (!voice.deafened) playCue(capture.context, 'join');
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
        const timer = setTimeout(done, options?.iceServers.length ? 9000 : 3500);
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

  function connectionError(peer) {
    if (peers.get(peer.id) !== peer || peer.failed) return;
    peer.failed = true;
    if (peer.connected) peerCue('peerOut');
    dispose(peer);
    onError(options.iceTransportPolicy === 'relay'
      ? 'Нет голосовой связи через TURN. Проверьте сервер и переподключитесь.'
      : 'Нет голосовой связи с участником. Переподключитесь к каналу. Для другой сети может понадобиться TURN.');
  }

  function connect(member) {
    const pc = new RTCPeerConnection(options);
    const audio = new Audio();
    const peer = { id:member.id, session:member.session, serverMuted:member.muted !== false, pc, audio };
    peer.timer = setTimeout(() => connectionError(peer), 25000);
    peers.set(peer.id, peer);
    audio.muted = voice.deafened || peer.serverMuted;
    pc.ontrack = ({track}) => {
      if (track.kind !== 'audio' || peer.failed || peers.get(peer.id) !== peer) return;
      track.enabled = !peer.serverMuted;
      audio.srcObject = new MediaStream([track]);
      audio.play().catch(() => connectionError(peer));
      peer.track = track;
      peer.source?.disconnect();
      peer.source = capture.context.createMediaStreamSource(audio.srcObject);
      peer.meter = capture.context.createAnalyser();
      peer.meter.fftSize = samples.length;
      peer.source.connect(peer.meter);
      syncMeters();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        clearTimeout(peer.timer);
        // A new arrival should not hear a cue for everyone already in the room.
        if (!peer.connected && member.session > session) peerCue('peerIn');
        peer.connected = true;
      }
      if (pc.connectionState === 'disconnected') {
        clearTimeout(peer.timer);
        peer.timer = setTimeout(() => connectionError(peer), 10000);
      }
      if (pc.connectionState === 'failed') connectionError(peer);
    };
    pc.addTrack(stream.getAudioTracks()[0], stream);
    // The earlier session always offers. This avoids simultaneous negotiation.
    if (session < peer.session) describe(peer).catch(() => connectionError(peer));
  }

  async function receive(signal) {
    if (!validId(signal?.from) || typeof signal.payload !== 'string' || signal.payload.length > MAX_SDP) return;
    const peer = peers.get(signal.from);
    if (!peer || peer.failed || peer.accepted || peer.session !== signal.session) return;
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
      connectionError(peer);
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
    highlight(selfId, capture.mic.speaking);
    const others = room.filter(m => m.id !== meId);
    for (const [id, peer] of peers) {
      const member = others.find(m => m.id === id && m.session === peer.session);
      if (!member) closePeer(id, true);
      else if (peer.serverMuted !== (member.muted !== false)) {
        // Enforce moderation here even when a sender ignores their own mute.
        peer.serverMuted = member.muted !== false;
        peer.audio.muted = voice.deafened || peer.serverMuted;
        if (peer.track) peer.track.enabled = !peer.serverMuted;
        syncMeters();
      }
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

  document.addEventListener('visibilitychange', syncMeters);
  window.addEventListener('pagehide', () => leave(true));
  return voice;
}
