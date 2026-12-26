// The same module runs in the UI and the audio rendering thread. The latter
// owns the envelope and delay line so background timer throttling cannot gate speech.
if (typeof registerProcessor === 'function') {
  registerProcessor('mortcord-mic', class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.delay = new Float32Array(Math.round(sampleRate * 0.04));
      this.attack = 1 - Math.exp(-1 / (sampleRate * 0.003));
      this.release = 1 - Math.exp(-1 / (sampleRate * 0.009));
      this.count = 0;
      this.port.onmessage = ({data}) => {
        if (data.reset) {
          this.delay.fill(0);
          this.position = this.hold = this.volume = this.power = 0;
          this.count = this.energy = this.speakingUntil = 0;
        }
        // The native hotkey reports regularly. Expire it on the audio thread
        // as well, even if the hidden window has stopped running JS timers.
        this.expires = data.native ? currentTime + 0.65 : Infinity;
        this.params = data;
      };
    }

    process(inputs, outputs) {
      const input = inputs[0][0], output = outputs[0][0], p = this.params;
      if (p?.enabled && currentTime >= this.expires) {
        p.enabled = false;
        this.port.postMessage({epoch:p.epoch, expired:true});
      }
      if (!p?.enabled || !input) {
        output.fill(0);
        return true;
      }
      const n = input.length;
      let sum = 0;
      for (let i = 0; i < n; i++) sum += input[i] * input[i];
      const power = sum / n * p.gain * p.gain;
      const smoothing = Math.exp(-n / (sampleRate * (power > this.power ? 0.006 : 0.025)));
      this.power = power + (this.power - power) * smoothing;
      const level = Math.min(0, 10 * Math.log10(Math.max(1e-10, this.power)));
      if (level >= p.threshold - (this.hold ? 3 : 0)) this.hold = sampleRate * 0.24;
      else this.hold = Math.max(0, this.hold - n);
      const open = !p.testing && (!p.automatic || this.hold > 0);
      const target = open ? p.gain : 0;
      const rate = target > this.volume ? this.attack : this.release;
      let energy = 0;
      for (let i = 0; i < n; i++) {
        let value = input[i];
        if (p.automatic) {
          value = this.delay[this.position];
          this.delay[this.position] = input[i];
          this.position = (this.position + 1) % this.delay.length;
        }
        this.volume += (target - this.volume) * rate;
        output[i] = Math.max(-1, Math.min(1, value * this.volume));
        energy += output[i] * output[i];
      }
      if (!open && this.volume < 0.0001) this.volume = 0;
      this.count += n;
      this.energy += energy;
      if (this.count >= sampleRate / 30 || open !== this.open) {
        this.open = open;
        // The UI reflects actual outgoing sound, not simply an enabled mic.
        if (this.energy / this.count >= SPEECH_POWER) this.speakingUntil = currentTime + 0.18;
        this.count = this.energy = 0;
        this.port.postMessage({epoch:p.epoch, level, open, speaking:open && currentTime < this.speakingUntil});
      }
      return true;
    }
  });
}

export const SPEECH_POWER = 10 ** (-48 / 10); // mean square, -48 dBFS

const defaults = {
  mode:'voice', threshold:-45, gain:100, noise:true, echo:true, agc:false,
  deviceId:'', key:'F8', global:false,
};
const hardware = ['deviceId','noise','echo','agc'];
const changed = (a,b) => hardware.some(key => a[key] !== b[key]);
const stopTracks = stream => stream?.getTracks().forEach(track => track.stop());

function normalize(current, patch) {
  const next = {...current};
  if (['voice','ptt','open'].includes(patch?.mode)) next.mode = patch.mode;
  for (const [k,min,max] of [['threshold',-70,-15], ['gain',0,200]]) {
    if (Number.isFinite(patch?.[k])) next[k] = Math.min(max, Math.max(min, Math.round(patch[k])));
  }
  for (const k of ['noise','echo','agc','global']) {
    if (typeof patch?.[k] === 'boolean') next[k] = patch[k];
  }
  if (typeof patch?.deviceId === 'string' && patch.deviceId.length <= 512) next.deviceId = patch.deviceId;
  if (typeof patch?.key === 'string' && /^(F([1-9]|1[0-2])|Key[A-Z]|Digit[0-9]|Space|Backquote|CapsLock|Mouse[45])$/.test(patch.key)) {
    next.key = patch.key;
  }
  if (!window.chrome?.webview || !/^(F\d+|Mouse[45])$/.test(next.key)) next.global = false;
  return Object.freeze(next);
}

export function createMic(prefix, busy, onFailure, onSpeech = () => {}) {
  const storageKey = prefix + 'mic';
  let saved;
  try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch {}
  let settings = normalize(defaults, saved);
  let active, held = false, allowed = false, level = -100, transmitting = false, speaking = false;

  function speech(value) {
    if (speaking === value) return;
    speaking = value;
    onSpeech(value);
  }

  function persist() {
    try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch {}
  }

  function sync(reset = true) {
    const c = active;
    if (!c?.raw) return;
    const track = c.raw.getAudioTracks()[0];
    track.enabled = !c.switching && settings.gain > 0
      && (c.testing || (allowed && (settings.mode !== 'ptt' || held)));
    const enabled = track.enabled && !track.muted;
    if (reset) {
      level = -100;
      transmitting = false;
      speech(false);
      c.epoch++;
    }
    // Hard mute both the physical input and WebRTC output without waiting for
    // the audio thread. Reset history before accepting any new microphone data.
    c.output.stream.getAudioTracks()[0].enabled = enabled && !c.testing;
    c.node.port.postMessage({
      enabled, reset, epoch:c.epoch, testing:c.testing, automatic:settings.mode === 'voice',
      native:held && settings.global && !document.hasFocus(),
      gain:settings.gain / 100, threshold:settings.threshold,
    });
  }

  function press(down) {
    const next = down === true && allowed && settings.mode === 'ptt' && settings.gain > 0 && !active?.switching;
    if (held !== next) {
      held = next;
      sync();
    } else if (held && settings.global) sync(false);
  }

  function allow(value) {
    if (!value) held = false;
    allowed = value;
    sync();
  }

  function stop(tail) {
    const c = active;
    active = null;
    held = allowed = transmitting = false;
    level = -100;
    speech(false);
    if (!c) return;
    stopTracks(c.output?.stream);
    stopTracks(c.raw);
    c.source?.disconnect();
    c.node?.disconnect();
    c.node?.port.close();
    // A final local sound may finish after both capture tracks have stopped.
    const close = () => c.context.close().catch(() => {});
    if (tail?.context === c.context && c.context.state === 'running') {
      const timer = setTimeout(close, 400);
      tail.addEventListener('ended', () => { clearTimeout(timer); close(); }, {once:true});
    } else close();
  }

  function fail(c) {
    if (active !== c) return;
    stop();
    onFailure('Микрофон отключён. Проверьте устройство и разрешения.');
  }

  async function replaceInput(c) {
    const id = ++c.request, prefs = settings;
    const current = () => active === c && c.request === id;
    held = false;
    c.switching = true;
    sync();
    let raw;
    try {
      raw = await navigator.mediaDevices.getUserMedia({video:false, audio:{
        channelCount:1, echoCancellation:prefs.echo, noiseSuppression:prefs.noise,
        autoGainControl:prefs.agc,
        ...(prefs.deviceId ? {deviceId:{exact:prefs.deviceId}} : {}),
      }});
      if (!current()) return stopTracks(raw);
      if (changed(prefs,settings)) {
        stopTracks(raw);
        return replaceInput(c);
      }
      const track = raw.getAudioTracks()[0];
      if (!track || track.readyState !== 'live') throw new Error();
      track.enabled = false;
      const source = c.context.createMediaStreamSource(raw);
      source.connect(c.node);
      c.source?.disconnect();
      stopTracks(c.raw);
      Object.assign(c, {raw, source, prefs, switching:false});
      track.onended = () => { if (c.raw === raw) fail(c); };
      track.onmute = track.onunmute = () => {
        if (c === active && c.raw === raw) sync();
      };
      sync();
    } catch (error) {
      stopTracks(raw);
      if (!current()) return;
      if (c.prefs) {
        const previous = Object.fromEntries(hardware.map(key => [key, c.prefs[key]]));
        settings = normalize(settings,previous);
        persist();
        c.switching = false;
        sync();
      }
      throw new Error(error.name === 'NotAllowedError'
        ? 'Нет доступа к микрофону. Проверьте разрешения.'
        : 'Не удалось включить микрофон. Выберите доступное устройство.');
    }
  }

  async function configure(patch) {
    const previous = settings;
    settings = normalize(settings,patch);
    persist();
    const reset = ['mode','key','global'].some(k => previous[k] !== settings[k]);
    if (reset || !settings.gain) held = false;
    if (active?.raw && changed(previous,settings)) return replaceInput(active);
    sync(reset || !settings.gain || !previous.gain);
  }

  async function start(testing = false) {
    stop();
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      throw new Error('Для микрофона нужны Web Audio и доступ через localhost или HTTPS.');
    }
    const context = new AudioContext({latencyHint:'interactive'});
    const c = active = {context, testing, request:0, epoch:0};
    try {
      await Promise.all([context.resume(), context.audioWorklet.addModule(import.meta.url)]);
      if (active !== c) return;
      c.node = new AudioWorkletNode(context,'mortcord-mic',{
        channelCount:1, channelCountMode:'explicit', outputChannelCount:[1],
      });
      c.output = context.createMediaStreamDestination();
      c.output.stream.getAudioTracks()[0].enabled = false;
      c.node.connect(c.output);
      c.node.onprocessorerror = () => fail(c);
      c.node.port.onmessage = ({data}) => {
        if (active !== c || c.epoch !== data.epoch) return;
        if (data.expired) return press(false);
        level = data.level;
        transmitting = data.open;
        speech(data.speaking);
      };
      await replaceInput(c);
      if (active === c) return c.output.stream;
    } catch (error) {
      if (active !== c) return;
      stop();
      if (!c.node) throw new Error('Не удалось запустить обработку микрофона.');
      throw error;
    }
  }

  async function test(enable) {
    if (!enable) {
      if (active?.testing) stop();
    } else if (busy()) {
      throw new Error('Отключитесь от голосового канала перед проверкой микрофона.');
    } else if (!active?.testing) {
      await start(true);
    }
  }

  async function devices() {
    const list = await navigator.mediaDevices?.enumerateDevices() ?? [];
    return list.filter(d => d.kind === 'audioinput' && d.deviceId)
      .map((d,i) => ({deviceId:d.deviceId, label:d.label || 'Микрофон ' + (i+1)}));
  }

  window.addEventListener('blur', () => press(false));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      press(false);
      if (active?.testing) stop();
    }
  });
  window.addEventListener('pagehide',stop);

  return {start, stop, allow, get context() { return active?.context; }, mic:{
    configure, press, test, devices,
    get settings() { return settings; },
    get level() { return level; },
    get transmitting() { return transmitting; },
    get speaking() { return speaking; },
    get testing() { return !!active?.testing; },
  }};
}
