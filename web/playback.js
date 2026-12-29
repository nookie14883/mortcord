// One mono mix for up to seven remote voices. Never wired to a microphone,
// recorder, local sound effect or outgoing WebRTC track.
const SLOTS = 7;

if (typeof registerProcessor === 'function') {
  const step = Math.round(sampleRate * .02);
  const fadeIn = 1 / Math.round(sampleRate * .002);
  const smoothing = seconds => 1 - Math.exp(-1 / (seconds * sampleRate));
  const attack = smoothing(.018), release = smoothing(.24), relax = smoothing(.095);
  function channel(volume) {
    return {volume, sum:0, samples:0, level:0, low:0, motion:0, quiet:0, voiced:0, target:1, gain:1,
      fresh:true, fade:1, last:0, skip:0};
  }
  function measure(c) {
    // Measure *before* individual volume adjustments so we never undo a slider.
    const rms = Math.sqrt(c.sum / c.samples) / c.volume;
    c.sum = c.samples = 0;
    if (rms < .006) {
      c.voiced = c.low = c.motion = 0;
      if (++c.quiet > 9) { c.target = Math.min(1,c.target); c.fresh = true; }
      if (c.quiet > 40) { c.level = 0; c.target = 1; }
      return;
    }
    c.quiet = 0;
    // Follow the louder syllables. Leave natural dynamics alone within
    // the comfortable range and never raise isolated transients.
    c.level = Math.max(rms, c.level * .965);
    // Steady hum has no syllable-like changes. Do not turn it up.
    c.low = Math.min(rms, (c.low || rms) * 1.01);
    c.motion = rms > c.low * 1.22 ? 15 : Math.max(0,c.motion - 1);
    c.voiced++;
    if (c.level > .145) c.target = Math.max(.28, .145 / c.level);
    else if (c.level < .062 && c.voiced >= 5 && c.motion) c.target = Math.min(2.2, .062 / c.level);
    else c.target = 1;
  }
  class VoiceMix extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.balance = options.processorOptions?.balance !== false;
      this.limit = 1;
      this.watch = false;
      this.channels = Array.from({length:SLOTS}, () => channel(0));
      this.port.onmessage = ({data}) => {
        if (data === 'stop') { this.closed = true; return; }
        if (typeof data.watch === 'boolean') {
          this.watch = data.watch;
          this.frames = this.energy = this.speech = this.hold = 0;
          return;
        }
        if (typeof data.balance === 'boolean') {
          this.balance = data.balance;
          for (const c of this.channels) c.target = 1;
          return;
        }
        const c = this.channels[data.slot];
        if (!c || !Number.isFinite(data.volume)) return;
        if (data.reset || !data.volume || !c.volume) this.channels[data.slot] = channel(data.volume);
        else if (c.volume !== data.volume) {
          c.volume = data.volume;
          // Ignore the short gain ramp at the slider boundary.
          c.sum = 0;
          c.samples = 0;
          c.skip = 2*step;
        }
      };
    }
    // Reuse the audible voice channels' energy. No stream audio, local mic,
    // UI timer or return path from the loudspeakers enters this detector.
    activity(energy, frames) {
      this.energy += energy;
      this.frames += frames;
      if (this.frames < step) return;
      const talking = this.hold > 0;
      if (this.energy > this.frames * .009 ** 2) {
        if (talking || ++this.speech >= 2) this.hold = 14;
      } else {
        this.speech = 0;
        if (talking) this.hold--;
      }
      this.frames = this.energy = 0;
      if (talking !== (this.hold > 0)) this.port.postMessage(this.hold > 0);
    }
    process(inputs, outputs) {
      if (this.closed) {
        this.port.postMessage('stopped');
        return false;
      }
      const mix = outputs[0][0];
      let energy = 0;
      let active = false;
      for (let k=0; k<inputs.length; k++) {
        const data = inputs[k][0], c = this.channels[k];
        if (!data || !c.volume) continue;
        active = true;
        // The upstream GainNode already applied the volume slider. Keep
        // active fades and gain ramps on the regular path until they finish.
        if (!this.balance && c.gain === 1 && c.target === 1 && c.fade === 1) {
          if (this.watch) {
            let power = 0;
            for (let i=0; i<data.length; i++) {
              const x = data[i];
              power += x*x;
              mix[i] += x;
            }
            energy = Math.max(energy,power);
          } else {
            for (let i=0; i<data.length; i++) mix[i] += data[i];
          }
          c.last = data[data.length-1];
          c.fresh = false;
          continue;
        }
        let sum = 0, gain = c.gain, target = c.target, cap = Infinity, drop = 0, fadeStart = -1;
        // The slow RMS estimate may still be boosting a whisper. Inspect the
        // current quantum and bring the gain down before its first loud sample.
        // Scale the guard with the user's slider; never queue samples across mute.
        if (this.balance && c.skip <= 0) {
          const ceiling = .30 * c.volume;
          let peak = 0, first = data.length;
          for (let i=0; i<data.length; i++) {
            const amplitude = Math.abs(data[i]);
            if (amplitude > peak) peak = amplitude;
            if (first === data.length && amplitude*gain > ceiling) first = i;
          }
          if (peak > .006*c.volume) {
            cap = ceiling / peak;
            target = Math.min(target,cap);
            if (gain > cap) {
              drop = (gain-cap)/(Math.abs(data[0]) < .001*c.volume ? 1 : first+1);
              // An incoming stream can start part-way through the quantum.
              // Fade at the onset itself, not during the leading silence.
              if (c.fresh) {
                fadeStart = 0;
                while (fadeStart < first && Math.abs(data[fadeStart]) <= .006*c.volume) fadeStart++;
              } else if (gain > 1.3 && Math.abs(data[first]) > ceiling) {
                fadeStart = first;
              }
            }
            c.fresh = false;
          }
        } else c.fresh = false;
        const speed = target < gain ? attack : release;
        for (let i=0; i<data.length; i++) {
          const x = data[i];
          sum += x*x;
          if (gain > cap) gain = Math.max(cap,gain-drop);
          else gain += (target-gain)*speed;
          if (i === fadeStart) {
            // At a quantum boundary start from the preceding level if the
            // waveform has the same polarity. Never synthesize a missing sample.
            c.fade = !i && c.last*x > 0 ? Math.min(1,c.last/(x*gain)) : 0;
          }
          if (c.fade < 1) c.fade = Math.min(1,c.fade+fadeIn);
          mix[i] += x*gain*c.fade;
        }
        c.gain = gain;
        c.last = data[data.length-1]*gain*c.fade;
        if (this.watch) energy = Math.max(energy,sum);
        if (!this.balance) continue;
        if (c.skip > 0) { c.skip -= data.length; continue; }
        c.sum += sum;
        c.samples += data.length;
        if (c.samples >= step) measure(c);
      }
      if (this.watch) this.activity(energy,mix.length);
      if (!active) { this.limit = 1; return true; }
      // Inspect a render quantum already in memory. Fast attack and a
      // smooth release, no extra playback delay or samples queued past mute.
      let peak = 0;
      for (let i=0; i<mix.length; i++) peak = Math.max(peak, Math.abs(mix[i]));
      const max = peak > .9 ? .9 / peak : 1;
      let gain = Math.min(this.limit,max);
      if (gain < 1) {
        for (let i=0; i<mix.length; i++) {
          gain += (max-gain)*relax;
          mix[i] *= gain;
        }
      }
      this.limit = gain > .99999 ? 1 : gain;
      return true;
    }
  }
  registerProcessor('mortcord-playback',VoiceMix);
}

export async function playback(context, balance) {
  await context.audioWorklet.addModule(import.meta.url);
  const node = new AudioWorkletNode(context,'mortcord-playback',{
    numberOfInputs:SLOTS,numberOfOutputs:1,channelCount:1,
    channelCountMode:'explicit',outputChannelCount:[1],processorOptions:{balance}
  });
  const sources = new Map();
  let failed = false, listener;
  node.connect(context.destination);
  node.onprocessorerror = () => {
    failed = true;
    node.port.onmessage = null;
    listener?.(null);
    node.disconnect();
    for (const input of sources.keys()) {
      input.disconnect(node);
      input.connect(context.destination);
    }
    sources.clear();
  };
  return {
    observe(fn) {
      if (failed) return fn?.(null);
      listener = fn;
      node.port.onmessage = fn ? ({data}) => fn(data) : null;
      node.port.postMessage({watch:!!fn});
    },
    connect(input,volume) {
      if (failed) return input.connect(context.destination);
      const used = new Set(sources.values());
      let slot = 0;
      while (used.has(slot)) slot++;
      if (slot>=SLOTS) return input.connect(context.destination);
      sources.set(input,slot);
      node.port.postMessage({slot,volume,reset:true});
      input.connect(node,0,slot);
    },
    volume(input,volume) {
      if (sources.has(input)) node.port.postMessage({slot:sources.get(input),volume});
    },
    release(input) {
      if (sources.has(input)) node.port.postMessage({slot:sources.get(input),volume:0,reset:true});
      sources.delete(input);
      input?.disconnect();
    },
    balance(value) {node.port.postMessage({balance:value});},
    close(retire) {
      node.onprocessorerror = null;
      node.port.onmessage = null;
      listener = null;
      for (const input of sources.keys()) input.disconnect(node);
      sources.clear();
      if (!failed && retire) return retire(node);
      node.port.postMessage('stop');
      node.port.close();
      node.disconnect();
    }
  };
}
