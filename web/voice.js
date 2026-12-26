// Prepare on the click, before a microphone prompt can consume user activation.
// One soft, filtered noise burst sent only to the local speakers.
function prepareJoinSound() {
  let context;
  try {
    context = new AudioContext();
    const source = context.createBufferSource();
    const buffer = context.createBuffer(1, Math.round(context.sampleRate * 0.11), context.sampleRate);
    const samples = buffer.getChannelData(0);
    let smooth = 0;
    for (let i = 0; i < samples.length; i++) {
      const t = i / samples.length;
      smooth += (Math.random() * 2 - 1 - smooth) * (0.09 + 0.25 * t);
      samples[i] = 0.24 * smooth * Math.min(t * 18, 1) * (1 - t) ** 4;
    }
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = close;
    return {
      play() {
        try { source.start(); } catch { close(); }
      },
      close,
    };
  } catch {
    close();
  }
  function close() {
    if (context && context.state !== 'closed') context.close().catch(() => {});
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
export function createVoice(api, onChange, onError, config = {}) {
  const peers = new Map();
  let stream, session, timeout, joinSound, options, generation = 0;
  const voice = {
    channelId: null, connecting: false, muted: false, deafened: false,
    get session() { return session ?? null; },
    join, leave, update,
    toggleMute() {
      voice.muted = !(voice.muted || voice.deafened);
      voice.deafened = false;
      syncAudio();
    },
    toggleDeafen() {
      voice.deafened = !voice.deafened;
      syncAudio();
    },
  };

  function syncAudio() {
    if (voice.deafened) joinSound?.close();
    for (const track of stream?.getAudioTracks() ?? []) {
      track.enabled = !voice.muted && !voice.deafened;
    }
    for (const { audio } of peers.values()) audio.muted = voice.deafened;
    onChange();
  }

  function watchdog() {
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      leave();
      onError('Нет связи с сервером. Микрофон отключён.');
    }, 15000);
  }

  function closePeer(id) {
    const { pc, audio, timer } = peers.get(id);
    clearTimeout(timer);
    peers.delete(id);
    pc.close();
    audio.pause();
    audio.srcObject = null;
  }

  function reset() {
    generation++;
    clearTimeout(timeout);
    joinSound?.close();
    joinSound = null;
    stream?.getTracks().forEach(track => track.stop());
    stream = session = options = null;
    for (const id of peers.keys()) closePeer(id);
    voice.channelId = null;
    voice.connecting = false;
  }

  function endSession(id) {
    if (id) return api('voice_leave', id).catch(() => {});
  }

  function leave() {
    const previous = session;
    reset();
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
      if (!voice.deafened) joinSound = prepareJoinSound();
      let ice;
      try {
        ice = iceOptions(typeof config === 'function' ? await config() : config);
      } catch {
        throw new Error(iceError);
      }
      if (attempt !== generation) return;
      options = ice;
      const mic = await navigator.mediaDevices.getUserMedia({audio: true, video: false});
      if (attempt !== generation) {
        mic.getTracks().forEach(track => track.stop());
        return;
      }
      stream = mic;
      const track = mic.getAudioTracks()[0];
      track.enabled = false;
      track.onended = () => {
        if (attempt !== generation) return;
        leave();
        onError('Микрофон отключён.');
      };
      watchdog();
      const joined = await api('voice_join', channelId);
      if (!validId(joined?.session)) throw new Error('Сервер не подтвердил голосовую сессию.');
      if (attempt !== generation) return endSession(joined.session);
      session = joined.session;
      voice.channelId = channelId;
      voice.connecting = false;
      syncAudio();
      if (!voice.deafened) joinSound?.play();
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
    if (pc.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        const timer = setTimeout(done, options?.iceServers.length ? 9000 : 3500);
        function done() {
          clearTimeout(timer);
          pc.onicegatheringstatechange = null;
          resolve();
        }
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
    clearTimeout(peer.timer);
    peer.pc.close();
    peer.audio.srcObject = null;
    onError(options.iceTransportPolicy === 'relay'
      ? 'Нет голосовой связи через TURN. Проверьте сервер и переподключитесь.'
      : 'Нет голосовой связи с участником. Переподключитесь к каналу. Для другой сети может понадобиться TURN.');
  }

  function connect(member) {
    const pc = new RTCPeerConnection(options);
    const audio = new Audio();
    const peer = { id:member.id, session:member.session, pc, audio };
    peer.timer = setTimeout(() => connectionError(peer), 25000);
    peers.set(peer.id, peer);
    audio.muted = voice.deafened;
    pc.ontrack = ({track}) => {
      if (track.kind !== 'audio' || peer.failed || peers.get(peer.id) !== peer) return;
      audio.srcObject = new MediaStream([track]);
      audio.play().catch(() => connectionError(peer));
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') clearTimeout(peer.timer);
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
    if (!room.some(m => m.id === meId && m.session === session)
      || room.length > MAX_ROOM || !Array.isArray(signals) || signals.length >= MAX_ROOM
      || room.some(m => !validId(m.id) || !validId(m.session))
      || new Set(room.map(m => m.id)).size !== room.length
      || new Set(room.map(m => m.session)).size !== room.length) {
      reset();
      onChange();
      onError('Голосовая сессия завершена.');
      return;
    }
    watchdog();
    const others = room.filter(m => m.id !== meId);
    for (const [id, peer] of peers) {
      if (!others.some(m => m.id === id && m.session === peer.session)) closePeer(id);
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

  window.addEventListener('pagehide', leave);
  return voice;
}
