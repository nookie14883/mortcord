// Relative frequency, weight and decay of each resonance.
const glass = [[.5,.36,.83],[1,1,1],[1.008,.34,1],[1.5,.26,.56],[2.012,.28,.8],[3.14,.13,.29],[4.32,.08,.15]];
const wood = [[.5,.44,.74],[1,1,1],[1.486,.36,.65],[2.37,.22,.35],[3.93,.16,.28],[5.41,.12,.19]];
const pearl = [[.5,.29,.72],[1,1,1],[1.004,.21,.86],[2.006,.15,.6],[2.68,.085,.3],[3.8,.045,.22]];
const key = [[1,.85,1],[1.52,.62,.7],[2.71,.45,.53],[4.18,.34,.45],[6.71,.24,.31],[9.24,.15,.28],[11.3,.12,.2]];

// Duration, peak and strikes [onset in ms, frequency, weight, decay in ms, material].
const cues = {
  join:     [350, .17,  [[0,330,.7,78,wood],[74,494,1,90,glass],[93,988,.11,76,glass]]],
  leave:    [320, .155, [[0,494,.75,67,glass],[67,330,1,82,wood],[86,165,.23,66,wood]]],
  mute:     [120, .135, [[0,412,.52,10,key],[20,191,1,24,key],[21,137,.29,26,wood]]],
  unmute:   [134, .14,  [[0,215,.46,13,key],[22,382,1,25,wood],[22,673,.41,12,key]]],
  deafen:   [200, .15,  [[0,309,.74,36,wood],[47,154.5,1,43,wood],[47,240,.3,14,key]]],
  undeafen: [235, .15,  [[0,196,.65,26,wood],[47,392,1,46,glass]]],
  peerIn:   [215, .105, [[0,554,1,47,glass],[29,831,.36,37,glass]]],
  peerOut:  [195, .10,  [[0,440,.92,42,wood],[26,330,.7,35,wood]]],
  screenStart: [280, .11, [[0,392,.74,46,wood],[39,659,1,55,glass],[81,784,.33,47,glass]]],
  mention:  [305, .145, [[0,659,.62,42,wood],[52,880,1,62,pearl],[54,1320,.13,44,glass]]],
};

export function renderCue(rate, kind) {
  const [ms, peak, hits] = cues[kind];
  const frames = ms => Math.round(rate * ms / 1000);
  const dry = new Float32Array(frames(ms));
  for (const [at, hz, level, decay, modes] of hits) {
    const start = frames(at);
    const attack = frames(modes === key ? 1.2 : 5);
    // A small pitch drop as the initial impact settles.
    const bend = (modes === key ? .35 : .18) * rate / 1000;
    const relax = Math.exp(-1000 / (rate * 7));
    for (const [ratio, weight, length] of modes) {
      if (hz * ratio >= rate * .48) continue;
      const speed = 2 * Math.PI * hz * ratio / rate;
      const damping = Math.exp(-1000 / (rate * decay * length));
      let amplitude = level * weight, shift = bend;
      for (let i = 0; start + i < dry.length && amplitude > .0001; i++) {
        const rise = i < attack ? .5 - .5 * Math.cos(Math.PI * i / attack) : 1;
        dry[start + i] += amplitude * rise * Math.sin(speed * (i + bend - shift));
        shift *= relax;
        amplitude *= damping;
      }
    }
  }

  // Keep the direct sound centered. Only the early reflections differ between ears.
  const stereo = [new Float32Array(dry.length), new Float32Array(dry.length)];
  let max = 0;
  for (const [channel, first, second] of [[stereo[0],9.3,25.1],[stereo[1],13.7,21.4]]) {
    const a = frames(first), b = frames(second), fade = frames(38);
    for (let i = 0; i < dry.length; i++) {
      const room = (i >= a ? .16 * dry[i-a] : 0) + (i >= b ? .085 * dry[i-b] : 0);
      const end = Math.min(1, (dry.length - 1 - i) / fade);
      channel[i] = (dry[i] + room) * end * end;
      max = Math.max(max, Math.abs(channel[i]));
    }
  }
  for (const channel of stereo) {
    for (let i = 0; i < channel.length; i++) channel[i] *= peak / max;
  }
  return stereo;
}

export function createSounds(prefix) {
  const storageKey = prefix + 'cueVolume';
  const buffers = new Map();
  const defaultVolume = 75;
  let volume = defaultVolume;
  try {
    const saved = localStorage.getItem(storageKey);
    if (/^(?:[0-9]{1,2}|100)$/.test(saved)) volume = +saved;
  } catch {}

  function play(context, kind) {
    if (!volume || context?.state !== 'running') return;
    try {
      let buffer = buffers.get(kind);
      if (buffer?.sampleRate !== context.sampleRate) {
        const channels = renderCue(context.sampleRate, kind);
        buffer = context.createBuffer(2, channels[0].length, context.sampleRate);
        channels.forEach((data, i) => buffer.copyToChannel(data, i));
        buffers.set(kind, buffer);
      }
      const source = context.createBufferSource();
      const gain = context.createGain();
      gain.gain.value = volume / 100;
      source.buffer = buffer;
      source.connect(gain).connect(context.destination);
      source.onended = () => { source.disconnect(); gain.disconnect(); };
      source.start();
      return source;
    } catch {
      // A disconnected output must never interrupt a call.
    }
  }

  return {
    play,
    // A fresh WebView2 may suspend Web Audio until the first interaction.
    // Windows can play our built-in cue only on the default output.
    notifyBeforeInteraction(outputId) {
      const host = globalThis.chrome?.webview;
      if (!host || outputId || !volume || navigator.userActivation?.hasBeenActive !== false) return false;
      try {
        host.postMessage('mention:' + volume);
        return true;
      } catch { return false; }
    },
    get volume() { return volume; },
    setVolume(value = defaultVolume) {
      if (!Number.isInteger(value) || value < 0 || value > 100) return;
      volume = value;
      try { localStorage.setItem(storageKey, String(volume)); } catch {}
    },
  };
}
