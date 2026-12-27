// The same module runs in the UI and the audio rendering thread. The latter
// owns the envelope and delay line so background timer throttling cannot gate speech.
if (typeof registerProcessor === 'function') {
  const db = power => 10 * Math.log10(Math.max(1e-10, power));

  // Both mains frequencies complete whole cycles in 100 ms. Estimate their
  // in-phase and quadrature components on the raw input, then subtract only
  // repeatable components. No notch phase rotation on the nearby bass notes.
  class Mains {
    constructor() {
      const n = Math.round(sampleRate * .1);
      this.tones = [50,60].map(hz => {
        const sin = new Float32Array(n), cos = new Float32Array(n);
        for (let i=0; i<n; i++) {
          sin[i] = Math.sin(i*2*Math.PI*hz/sampleRate);
          cos[i] = Math.cos(i*2*Math.PI*hz/sampleRate);
        }
        return {sin,cos};
      });
    }

    reset() {
      this.weak = 0;
      for (const t of this.tones) {
        t.pos = t.x = t.y = t.energy = t.oldX = t.oldY = 0;
        t.a = t.b = t.targetA = t.targetB = 0;
      }
    }

    clean(input, output) {
      let raw = 0, residual = 0;
      for (let k=0; k<2; k++) {
        const t = this.tones[k], {sin,cos} = t, n = sin.length;
        for (let j=0; j<input.length; j++) {
          const x = input[j], i = t.pos++;
          t.x += x*sin[i];
          t.y += x*cos[i];
          t.energy += x*x;
          t.a += (t.targetA-t.a)*.004;
          t.b += (t.targetB-t.b)*.004;
          output[j] = (k ? output[j] : x) - t.a*sin[i] - t.b*cos[i];
          if (k) {
            raw += x*x;
            residual += output[j]*output[j];
          }
          if (t.pos === n) {
            const a = 2*t.x/n, b = 2*t.y/n, power = a*a + b*b;
            const delta = (a-t.oldX)**2 + (b-t.oldY)**2;
            if (power > .3*t.energy/n && delta < .035*power) {
              t.targetA = (a+t.oldX)/2;
              t.targetB = (b+t.oldY)/2;
            } else if (power < .25*(t.targetA**2+t.targetB**2) ||
                       a*t.targetA + b*t.targetB < 0) {
              t.targetA = t.targetB = 0;
            }
            t.oldX = a;
            t.oldY = b;
            t.pos = t.x = t.y = t.energy = 0;
          }
        }
      }
      // Do not synthesize the old hum when the source has gone quiet.
      this.weak = residual > 8*raw ? this.weak+1 : 0;
      if (this.weak >= 3 || (!raw && residual)) {
        output.set(input);
        this.reset();
      }
      if (!input[input.length-1] && !input[input.length-2]) {
        for (let i=input.length-1; i>=0 && !input[i]; i--) output[i] = 0;
      }
    }
  }

  // Two broad peaking biquads, with unity gain at DC and Nyquist.
  class ToneFilter {
    constructor() {
      this.low = {};
      this.high = {};
      this.reset();
    }

    peak(band, hz, q, gainDb) {
      const omega = 2 * Math.PI * Math.min(hz / sampleRate, .42);
      const a = 10 ** (gainDb / 40), alpha = Math.sin(omega) / (2 * q);
      const norm = 1 / (1 + alpha / a);
      band.delta = alpha * (a - 1 / a) * norm;
      band.a1 = -2 * Math.cos(omega) * norm;
      band.a2 = (1 - alpha / a) * norm;
    }

    reset(tone) {
      this.low.z1 = this.low.z2 = this.high.z1 = this.high.z2 = 0;
      this.active = tone === 'warm' || tone === 'clear';
      if (tone === 'warm') {
        this.peak(this.low, 200, .9, 1.8);
        this.peak(this.high, 3800, .8, -1.1);
      } else if (tone === 'clear') {
        this.peak(this.low, 300, .8, -1.6);
        this.peak(this.high, 2800, .85, 2);
      }
    }

    apply(band, x) {
      // Filter only the correction: numerator [delta, 0, -delta].
      if (x === 0 && Math.abs(band.z1) < 1e-15 && Math.abs(band.z2) < 1e-15) {
        band.z1 = band.z2 = 0;
        return 0;
      }
      const input = band.delta * x, correction = input + band.z1;
      band.z1 = band.z2 - band.a1 * correction;
      band.z2 = -input - band.a2 * correction;
      return x + correction;
    }

    sample(x) {
      if (!this.active) return x;
      return this.apply(this.high, this.apply(this.low, x));
    }
  }

  // Optional per-bin speech mask. Weights from tools/train-voice.py, with
  // one bias at the end of each row. No sound leaves the worklet for inference.
  const weights = [
    [0.61689,0.33764,-0.11948,-0.407,0.43809,-0.17466,-0.01472,-0.1964,-0.77827,-1.44493,0.23706,0.65545,0.51549,-0.03052,0.02356],
    [-0.25899,-0.2332,-0.46445,0.62811,-0.06203,0.2794,-0.04875,0.24226,0.15499,0.75701,-0.7727,-0.28889,-0.99069,-0.3139,0.17438],
    [0.33918,1.4832,-0.03849,-0.32113,0.19828,0.03137,-0.16485,-0.18708,-0.14166,-0.00897,0.29523,0.60056,0.08008,0.19947,-0.49903],
    [0.05552,-0.15891,0.17574,-0.90807,-0.07776,0.13503,0.44777,0.6479,0.03244,-0.22054,0.40773,-0.06098,-1.04483,-0.52178,0.67939],
    [1.7348,0.10375,0.01096,-0.08019,-0.01254,-0.12355,-0.33161,0.02735,-0.14397,0.15702,-0.11418,-0.015,0.03543,0.00804,-1.18326],
    [1.47802,0.54531,-0.85148,-0.41453,0.61667,0.38933,-0.39623,-0.41144,-0.02825,-0.24092,-0.90251,-0.31099,0.65883,0.29533,0.51582],
    [-0.09232,0.30392,-0.40195,1.30885,0.38147,0.0884,-0.59103,0.71673,0.1271,-0.04083,-0.12093,0.21226,-0.49486,0.21878,0.36795],
    [0.56553,0.54701,-0.12428,-0.6335,0.80392,0.10861,-0.50003,-0.40004,0.19436,0.00044,-0.67526,0.05537,-0.2847,0.41192,-0.77375],
    [0.48075,-0.80706,-0.17209,0.76593,-0.12357,-0.35649,-0.00076,-0.38759,0.23388,-0.14754,-0.10085,-0.28703,-1.66684,-1.86845,0.38484],
    [0.85987,-0.75232,0.42572,0.28602,0.30002,-0.14775,-0.18746,0.45229,0.17272,0.11478,-0.39423,0.42529,-0.06068,1.30061,0.40245],
    [-0.21688,0.41316,0.02379,-0.07282,-0.08237,-1.11994,0.10974,0.72453,0.46124,0.43183,-0.02956,0.04426,-1.31023,-0.41161,-1.55128],
    [0.01714,-0.07929,0.01175,0.13124,-0.21368,-1.2355,-0.72737,-0.64872,-0.23117,0.09409,-0.33489,0.13446,-0.81212,1.03541,0.57718],
    [-0.56443,-0.41645,0.11,-0.09725,0.40264,-0.94298,-0.55097,-0.36731,0.05119,-1.3991,0.18134,0.74609,-0.06488,0.29137,0.86088],
    [0.18733,-0.20065,-0.20263,0.33494,0.41674,0.14717,-0.47266,-0.55953,-0.20337,-0.27265,0.20194,0.50993,-0.95531,-0.11922,0.62352],
    [-0.05557,0.01073,0.04281,-0.13044,0.0828,0.0014,0.22979,0.13605,0.22276,-0.10171,-0.19245,0.63984,1.36587,-1.5233,0.03897],
    [0.4771,0.61264,-0.58871,-0.1038,0.48016,-0.02665,0.04495,-0.36236,0.10057,0.23429,0.01404,-0.27216,-0.86617,-1.95134,0.31998],
    [-0.28304,-0.4298,0.71651,-0.87366,1.44222,0.41429,-0.29046,-1.29922,0.67973,0.77744,0.87799,-0.39809,-0.15534,-0.66735,-0.60102,-0.19204,0.42171],
    [-1.20456,-0.70857,-0.22775,-0.42243,1.29782,0.35965,0.10417,-1.05092,0.50671,0.77728,0.79132,-0.59461,1.02824,-0.43762,-1.24205,0.67967,-0.49772],
    [0.06578,-0.16859,-0.06776,-0.22663,-0.07074,-0.19647,0.11022,-0.11702,-0.05299,-0.28704,-0.10797,-0.08072,-0.17233,-0.03217,0.055,-0.26565,-0.07579],
    [-1.21203,-1.82105,0.28735,-0.74053,1.07994,0.59352,0.05622,-0.83185,0.45362,0.13986,1.15444,-0.48443,1.39854,-0.31365,-1.90735,-0.34488,-0.02054],
    [-0.44095,0.109,-1.04589,0.16634,0.17545,0.21968,-0.06667,0.2722,0.66639,0.62974,-2.47388,0.39775,0.11121,0.65183,0.04272,-0.02201,0.54244],
    [0.60685,0.38031,0.2478,0.65821,-1.3469,0.46675,0.63607,1.17799,-0.3261,0.04494,-0.43583,0.68165,-0.01691,0.32135,0.30281,0.23455,0.01082],
    [0.48931,0.39804,0.54576,0.45708,-1.243,0.37209,0.62937,0.70737,-0.01967,0.1479,-0.50238,0.56019,-0.16819,0.27211,0.41181,0.36874,-0.08591],
    [-0.16717,-0.23853,-0.08952,-0.19442,-0.06522,-0.21186,-0.08521,-0.03442,0.01379,-0.26999,-0.18278,0.0415,-0.23081,-0.10619,0.00352,-0.15609,-0.03231],
    [-1.20969,-1.52839,0.23564,-1.38088,-1.02232,0.57768,0.81577,0.13123,0.02225],
  ];

  const ratio = (x, y) => Math.min(2, Math.max(-2, .5 * Math.log10((x+1e-10)/(y+1e-10))));
  class SpeechMask {
    constructor(size) {
      this.size = size;
      const bins = size/2 + 1;
      this.band = new Uint8Array(bins);
      this.pitch = new Float32Array(bins);
      this.current = new Float32Array(bins);
      this.previous = new Float32Array(bins);
      this.mask = new Float32Array(bins);
      this.result = new Float32Array(bins);
      this.energy = new Float32Array(3);
      this.past = new Float32Array(3);
      this.ambient = new Float32Array(3);
      this.x = new Float32Array(14);
      this.a = new Float32Array(16);
      this.b = new Float32Array(8);
      for (let k=0; k<bins; k++) {
        const f = k * sampleRate / size;
        this.band[k] = f < 350 ? 0 : f < 3300 ? 1 : 2;
        this.pitch[k] = Math.log2(1 + f / 250) / 3 - 1;
      }
      this.reset();
    }

    reset() {
      this.previous.fill(0);
      this.past.fill(0);
      this.mask.fill(1);
      this.support = this.strong = 0;
    }

    layer(input, output, first) {
      for (let j=0; j<output.length; j++) {
        const row = weights[first+j];
        let value = row[input.length];
        for (let i=0; i<input.length; i++) value += input[i]*row[i];
        output[j] = Math.max(0, value);
      }
    }

    predict() {
      this.layer(this.x, this.a, 0);
      this.layer(this.a, this.b, 16);
      const row = weights[24];
      let y = row[8];
      for (let i=0; i<8; i++) y += row[i] * this.b[i];
      return 1 / (1 + Math.exp(-y));
    }

    apply(real, imag, floor, gain, key, impact, isolated) {
      const {size, band, current, previous, mask, result, energy, ambient, past, x} = this;
      energy.fill(0);
      ambient.fill(0);
      for (let i=0; i<current.length; i++) {
        current[i] = real[i]*real[i] + imag[i]*imag[i];
        energy[band[i]] += current[i];
        ambient[band[i]] += floor[i];
      }
      // Avoid colouring clean input and wait for an actual room estimate.
      const total = energy[0] + energy[1] + energy[2];
      if (ambient[0] + ambient[1] + ambient[2] < size * size * 5e-8) {
        this.support = this.strong = 0;
        return gain;
      }
      // Relative level, spectral shape, three bands against the room and
      // against the previous frame. Per-bin features occupy the first slots.
      x[5] = ratio(total, .0001 * size * size);
      x[6] = ratio(energy[2], total);
      x[7] = ratio(energy[0], total);
      for (let j=0; j<3; j++) {
        x[8+j] = ratio(energy[j], ambient[j]);
        x[11+j] = ratio(energy[j], past[j]);
        past[j] = energy[j];
      }
      const end = Math.min(current.length - 3, Math.ceil(11250 * size / sampleRate));
      let harmonics = 0;
      for (let i=0; i<end; i++) {
        const near = (current[Math.max(0,i-3)] + current[Math.max(0,i-2)] + current[i+2] + current[i+3]) / 4;
        x[0] = this.pitch[i];
        x[1] = ratio(current[i], floor[i]);
        x[2] = ratio(current[i], previous[i]);
        x[3] = ratio(current[i], near);
        x[4] = ratio(current[i], total / size);
        const target = .18 + .82 * this.predict();
        mask[i] += (target - mask[i]) * (target > mask[i] ? .95 : .7);
        if (mask[i] > .74 && current[i] > Math.max(3*floor[i], size*size*5e-9)) harmonics++;
      }
      this.support = harmonics >= 10 ? this.support + 1 : 0;
      this.strong = harmonics >= 28 && energy[1] > energy[0] && energy[2] > total * .007 &&
        total > 7*(ambient[0]+ambient[1]+ambient[2]);
      this.current = previous;
      this.previous = current;
      // Smooth neighbouring bins and leave some air above the trained range.
      mask.fill(Math.max(.45, mask[end-1]), end);
      for (let i=0; i<mask.length; i++) {
        const factor = .6*mask[i] + .2*(mask[Math.max(i-1,0)] + mask[Math.min(i+1, mask.length-1)]);
        const keep = Math.min(1, factor * (i * sampleRate / size > 3000 ? 1.5 : 1.28));
        // Never undo the rumble or isolated key protections. Elsewhere,
        // ease the spectral cut where the model sees strong speech.
        const recover = i * sampleRate / size < 140 || key || (impact && (isolated || this.support < 2))
          ? 0 : Math.max(0, factor - .55);
        result[i] = gain[i] * keep + (1 - gain[i]) * recover;
      }
      return result;
    }
  }

  // Half-overlapping sine windows sum to unity after analysis and synthesis.
  // Reuse every array, including the FFT plan, on the audio thread.
  class NoiseFilter {
    constructor() {
      const n = this.size = 2 ** Math.floor(Math.log2(sampleRate * .024));
      this.window = new Float32Array(n);
      this.cos = new Float32Array(n / 2);
      this.sin = new Float32Array(n / 2);
      this.order = new Uint16Array(n);
      for (let i = 0; i < n; i++) {
        this.window[i] = Math.sin(Math.PI * (i + .5) / n);
        this.order[i] = (this.order[i >> 1] >> 1) | ((i & 1) * (n >> 1));
        if (i < n / 2) {
          this.cos[i] = Math.cos(2 * Math.PI * i / n);
          this.sin[i] = Math.sin(2 * Math.PI * i / n);
        }
      }
      this.input = new Float32Array(n);
      this.output = new Float32Array(n);
      this.real = new Float32Array(n);
      this.imag = new Float32Array(n);
      this.floor = new Float32Array(n/2 + 1);
      this.power = new Float32Array(n/2 + 1);
      this.gain = new Float32Array(n/2 + 1);
      this.reference = new Float32Array(n/2 + 1);
      this.keys = new Float32Array(n/2 + 1);
    }

    reset() {
      this.position = 0;
      this.input.fill(0);
      this.output.fill(0);
      this.floor.fill(0);
      this.power.fill(0);
      this.gain.fill(1);
      this.reference.fill(0);
      this.keys.fill(0);
      this.hits = this.keyStrength = 0;
      this.ambient = -100;
      this.keyAge = sampleRate;
      this.impact = 0;
      this.shake = 0;
    }

    fft(sign) {
      const {size, real, imag, cos, sin, order} = this;
      for (let i = 0; i < size; i++) {
        const j = order[i];
        if (j <= i) continue;
        const r = real[i], m = imag[i];
        real[i] = real[j]; imag[i] = imag[j];
        real[j] = r; imag[j] = m;
      }
      for (let half = 1; half < size; half *= 2) {
        const step = size / (2 * half);
        for (let i = 0; i < size; i += 2 * half) {
          for (let j = i, k = 0; j < i + half; j++, k += step) {
            const b = j + half;
            const r = real[b] * cos[k] - imag[b] * sign * sin[k];
            const m = real[b] * sign * sin[k] + imag[b] * cos[k];
            real[b] = real[j] - r; imag[b] = imag[j] - m;
            real[j] += r; imag[j] += m;
          }
        }
      }
    }

    // Learn the recurring resonances of isolated keystrokes, before the
    // time-domain smoother changes them. Reuse the FFT and keep only power
    // relative to the attack level. Reset on mute or after a long pause.
    trackKey(delay, position, duration, level, isolated) {
      if (isolated) {
        const {size, real, imag, keys} = this;
        const width = Math.min(duration, size);
        real.fill(0);
        imag.fill(0);
        for (let j=0; j<width; j++) {
          const x = delay[(position + delay.length - width + j) % delay.length];
          real[j] = x * Math.min(1, (width-j) / (sampleRate * .003));
        }
        this.fft(-1);
        this.hits = Math.min(8, this.hits + 1);
        this.lastKey = currentTime;
        for (let i=0; i<keys.length; i++) {
          const p = (real[i] * real[i] + imag[i] * imag[i]) / level;
          keys[i] += (p - keys[i]) / this.hits;
        }
      }
      if (this.hits >= 3) {
        // Time of the next analysis window's centre relative to the strike.
        this.keyAge = duration - delay.length + this.size - this.position % (this.size/2);
        this.keyStrength = level;
      }
    }

    process(learn) {
      const {size, position, input, output, real, imag, floor, power} = this;
      let gain = this.gain;
      if (this.hits && currentTime - this.lastKey > 12) {
        this.hits = 0;
        this.keys.fill(0);
      }
      const t = this.keyAge / sampleRate;
      const key = t < -.010 || t > .04 ? 0 : this.keyStrength *
        (t < .006 ? (t+.010)/.016 : Math.exp(-150*(t-.006)));
      this.keyAge += size / 2;
      let energy = 0;
      for (let i = 0; i < size; i++) {
        const value = input[(i + position) & (size - 1)] * this.window[i];
        energy += value * value;
        real[i] = value;
      }
      if (energy < 1e-13) {
        this.neural?.reset();
        power.fill(0);
        this.reference.fill(0);
        this.impact = Math.max(0, this.impact - size / 2);
        if (learn) for (let i=0; i<floor.length; i++) floor[i] *= .85;
        return;
      }
      imag.fill(0);
      this.fft(-1);
      // Repeated clicks may leave no full 80 ms gap for the room estimate.
      // Use quiet windows between them only while speech is inactive.
      if (!learn && this.ambient > -100 && db(energy * 2 / size) < this.ambient) learn = true;
      const impact = Math.min(1, this.impact / (sampleRate * .026));
      // Learn stationary background between phrases. Keep some ambience
      // below the floor to avoid isolated, metallic-sounding spectral holes.
      for (let i = 0; i <= size/2; i++) {
        const p = real[i] * real[i] + imag[i] * imag[i];
        if (learn) floor[i] += .12 * (p - floor[i]);
        power[i] += .45 * (p - power[i]);
        const ratio = power[i] / (floor[i] + 1e-12);
        // A persistent low rumble can sit just below the first vocal
        // harmonic. Avoid lifting it together with that harmonic.
        const low = i * sampleRate / size < 65 && floor[i] > 1e-6;
        const target = Math.min(1, Math.max(.085, (ratio - 1.5) * (low ? .045 : .32)));
        gain[i] += (target - gain[i]) * (target > gain[i] ? 1 : .55);
        // A key can ring for several frames beyond the initial attack.
        // Keep the vocal bands and limit only new peaks above the recent
        // speech spectrum, relaxing the limit as the impact dies away.
        if (impact) {
          const cap = this.reference[i] * 2.5 + floor[i] + 1e-8;
          if (p > cap) gain[i] *= 1 - impact * (1 - Math.sqrt(cap / p));
        }
        // Preserve the fundamental and previously present harmonics.
        // Subtract only peaks above the broadband power of a flat impulse.
        if (key && i * sampleRate / size > 230) {
          const estimate = key * Math.max(0, this.keys[i] - size);
          gain[i] *= Math.max(.22, 1 - estimate / (p + 0.7 * this.reference[i] + 1e-10));
        }
        if (!impact) this.reference[i] += .45 * (p - this.reference[i]);
      }
      this.impact = Math.max(0, this.impact - size / 2);
      if (this.shake > sampleRate*.28) {
        gain[0] *= .1;
        gain[1] *= .28;
      }
      if (this.neural) {
        gain = this.neural.apply(real, imag, floor, gain, key, impact, this.isolated);
      }
      // Real input has mirrored frequency bins. Smooth each pair just once.
      // DC and Nyquist have no imaginary component and only one neighbour.
      const half = size/2;
      real[0] *= gain[0] * .91 + gain[1] * .09;
      real[half] *= gain[half] * .91 + gain[half-1] * .09;
      for (let k = 1; k < half; k++) {
        const g = gain[k] * .82 + .09 * (gain[k-1] + gain[k+1]);
        real[k] *= g;
        imag[k] *= g;
        real[size-k] *= g;
        imag[size-k] *= g;
      }
      this.fft(1);
      for (let i = 0; i < size; i++) {
        output[(i + position) & (size - 1)] += real[i] * this.window[i] / size;
      }
    }

    sample(x, learn) {
      const i = this.position;
      const value = this.output[i];
      this.output[i] = 0;
      this.input[i] = x;
      this.position = (i + 1) & (this.size - 1);
      if (this.position % (this.size / 2) === 0) this.process(learn);
      return value;
    }
  }

  registerProcessor('mortcord-mic', class extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.delay = new Float32Array(Math.round(sampleRate * 0.04));
      this.smoothed = new Float32Array(this.delay.length);
      this.filter = new NoiseFilter();
      this.tone = new ToneFilter();
      this.mains = new Mains();
      this.slopes = new Float32Array(Math.max(2,Math.round(sampleRate*.016/128)));
      this.attack = 1 - Math.exp(-1 / (sampleRate * 0.003));
      this.release = 1 - Math.exp(-1 / (sampleRate * 0.009));
      this.recover = 1 - Math.exp(-1 / (sampleRate * .072));
      this.frame = new Float32Array(128);
      this.count = 0;
      const configure = data => {
        if (data.neural && data.noise) {
          this.filter.neural ??= new SpeechMask(this.filter.size);
          if (data.reset) this.filter.neural.reset();
        } else this.filter.neural = null;
        if (data.reset || data.tone !== this.params?.tone) this.tone.reset(data.tone);
        this.colour = data.tone === 'warm' || data.tone === 'clear';
        if (data.reset) {
          this.delay.fill(0);
          this.smoothed.fill(0);
          this.filter.reset();
          this.frame.fill(0);
          this.mains.reset();
          this.slopes.fill(0);
          this.motion = this.slopeIndex = 0;
          this.position = this.hold = this.volume = this.power = 0;
          this.grace = 0;
          this.count = this.energy = this.speakingUntil = 0;
          this.written = 0;
          this.last = this.high = this.candidate = this.burst = this.duration = 0;
          this.peak = -100;
          this.safety = 1;
          this.keepPeak = this.hot = 0;
          this.floor = -58;
          this.gainDb = this.measured = this.freeze = this.tail = this.ringing = 0;
          this.nextReport = 0;
          this.confidence = this.voicedFrames = this.fricative = this.protect = 0;
          this.trebleFloor = -30;
          this.hiss = 0;
          this.quiet = false;
          this.voiced = false;
          this.afterLoud = false;
        }
        // The native hotkey reports regularly. Expire it on the audio thread
        // as well, even if the hidden window has stopped running JS timers.
        this.expires = data.native ? currentTime + 0.65 : Infinity;
        this.params = data;
      };
      this.port.onmessage = ({data}) => configure(data);
      if (options?.processorOptions?.reset) configure(options.processorOptions);
    }

    correlation(begin, end, step, lag) {
      const {delay} = this, size = delay.length;
      let energy = 0, cross = 0;
      for (let i = begin; i < end; i += step) {
        const a = delay[i % size], b = delay[(i - lag) % size];
        energy += a * a + b * b;
        cross += a * b;
      }
      return energy < 1e-9 ? null : 2 * cross / energy;
    }

    // Sample the recent input at ~8 kHz. A repeated waveform over pitch
    // periods of 2–13 ms helps keep vowels out of the noise floor estimate.
    period(before = 0) {
      const {delay, position} = this, step = Math.max(1, Math.round(sampleRate / 8000));
      const size = delay.length, end = position + size - before;
      const begin = end - Math.round(sampleRate * (before ? .010 : .016));
      if (begin < sampleRate * .013) return 0;
      let dip = false, best = before ? .9 : .65, period = 0;
      for (let lag = step; lag <= sampleRate * .013; lag += step) {
        const score = this.correlation(begin, end, step, lag);
        if (score === null) continue;
        if (score < .25) dip = true;
        if (!dip || lag < sampleRate * .002) continue;
        if (score > best) { best = score; period = lag; }
      }
      if (!before) this.confidence = period ? best : 0;
      // Only a confirmed click needs waveform reconstruction. Refine the
      // coarse pitch lag to one sample so upper harmonics stay in phase.
      if (before && period && step > 1) {
        const centre = period, radius = Math.floor(step / 2);
        for (let lag = centre-radius; lag <= centre+radius; lag++) {
          if (lag === centre || lag > begin) continue;
          const score = this.correlation(begin, end, step, lag);
          if (score > best) { best = score; period = lag; }
        }
      }
      return period;
    }

    // Look ahead inside the existing pre-roll. Only soften a sharp treble
    // attack if it has also decayed within 12–15 ms. Leave sustained sounds alone.
    suppressClick(n, high, bright, power) {
      if (!this.burst && bright && high > Math.max(1e-6, this.high * 9)) {
        this.beforeClick = this.high;
        this.burst = high;
        this.strike = power;
        this.duration = 0;
      }
      this.high += (high - this.high) * (1 - Math.exp(-n / (sampleRate * .035)));
      if (!this.burst) return;
      this.burst = Math.max(this.burst, high);
      this.strike = Math.max(this.strike, power);
      if (this.duration >= sampleRate * .012) {
        if (high < this.burst * .12) {
          this.soften(power < this.strike * .2, high);
        }
        this.burst = 0;
      }
      this.duration += n;
    }

    // A centred moving average preserves low vocal harmonics under the
    // click. Crossfade into it for 1 ms and gradually restore the treble.
    soften(decaying, high) {
      const {delay, position, duration, smoothed} = this, size = delay.length;
      const fade = Math.round(sampleRate * .001), radius = Math.round(sampleRate * .0006);
      const length = duration + fade - radius, start = position + size - duration - fade;
      if (start < radius || length > size) return;
      let sum = 0;
      for (let j = start - radius; j < start + radius; j++) sum += delay[j % size];
      for (let i = 0; i < length; i++) {
        sum += delay[(start + i + radius) % size];
        smoothed[i] = sum / (2 * radius + 1);
        sum -= delay[(start + i - radius) % size];
      }
      // Protect ongoing speech. Only duck the resonating tail when there
      // was no comparable signal before the impact and it is already fading.
      let previous = 0;
      for (let i=1; i<=5*fade; i++) previous += delay[(start+size-i)%size] ** 2;
      previous /= 5 * fade;
      // The faint, periodic decay of a previous key can still correlate
      // strongly below −70 dBFS. Don't reconstruct a vowel from that tail.
      const period = previous > 1e-7 || this.hold ? this.period(duration + fade) : 0;
      // Allow for a running fan in the gap after a word. Never use a loud
      // room estimate to mask a consonant or the following voiced segment.
      const gap = !this.voiced && !this.hiss && previous < 6e-5 && db(previous) < this.floor + 3;
      // When a key lands on the first consonant, check that the preceding
      // 10 ms actually carried bright speech, not a decaying keyboard tone.
      let leading = false;
      if (!this.hold && decaying && !period && this.filter.hits >= 3 &&
          db(previous) > this.floor + 6 && previous < this.strike * .05) {
        let earlier = 0, treble = 0;
        for (let i=1; i<=10*fade; i++) {
          const x = delay[(start+size-i)%size];
          if (i > 5*fade) earlier += x*x;
          treble += (x - delay[(start+size-i-1)%size]) ** 2;
        }
        earlier /= 5 * fade;
        treble *= (sampleRate / 48000) ** 2 / (10*fade);
        leading = db(earlier) > this.floor + 3 && db(treble) > this.trebleFloor + 2 &&
          treble > .035 * (previous + earlier) && treble < .5 * (previous + earlier);
      }
      if (leading) {
        this.peak = db(previous);
        this.protect = sampleRate * .04;
        this.candidate += 5 * fade;
      }
      const isolated = decaying && !period && !leading && previous < this.strike * (gap ? .1 : .05) &&
        (!this.hold || gap || previous < 1e-5);
      if (!period && this.burst > 1e-5 && high < this.burst*.1) {
        this.filter.trackKey(delay, position, duration, this.burst, isolated && this.strike > this.burst*.55);
      }
      // A confirmed strike must not mask the quieter key-up a moment later.
      if (period || isolated) this.high = Math.min(this.high, Math.max(this.beforeClick, high));
      if (isolated || period) {
        this.filter.isolated = isolated;
        this.filter.impact = sampleRate * (period ? .057 : .048);
        this.peak = db(previous);
      }
      if (isolated) {
        this.ringing = sampleRate * .03;
        this.tail = Math.round(sampleRate * .018);
        this.candidate = 0;
      }
      for (let i = 0; i < length; i++) {
        const k = (start + i) % size;
        const weight = Math.min(1, i / fade, isolated ? 1 : (length - i) / (fade * 6));
        if (period) {
          const mix = .9 * Math.min(1, (length - i) / (5 * fade));
          smoothed[i] += (delay[(start + i % period - period) % size] - smoothed[i]) * mix;
        }
        if (isolated) smoothed[i] *= .12;
        delay[k] += (smoothed[i] - delay[k]) * weight;
      }
      if (isolated) for (let i=1; i<=radius; i++) delay[(position + size - i) % size] *= .12;
    }

    process(inputs, outputs) {
      let input = inputs[0][0];
      const output = outputs[0][0], p = this.params;
      if (p?.enabled && currentTime >= this.expires) {
        p.enabled = false;
        this.port.postMessage({epoch:p.epoch, expired:true});
      }
      if (!p?.enabled || !input) {
        output.fill(0);
        return true;
      }
      const n = input.length;
      // Private test only. Count repeated flat tops at the input, before
      // Mortcord's filters and gain. Never keep a second copy of the audio.
      if (p.clip && !p.inputClipped) {
        if (!this.written) p.rail = p.over = p.spans = p.nextSpan = 0;
        const plateau = Math.max(3, Math.ceil(sampleRate * .0001));
        const end = Math.min(n, p.clip.length - this.written);
        for (let i=0; i<end; i++) {
          const x = input[i];
          p.rail = x >= .99995 ? Math.max(0,p.rail)+1 : x <= -.99995 ? Math.min(0,p.rail)-1 : 0;
          if (Math.abs(p.rail) < plateau) continue;
          p.over++;
          if (this.written+i >= p.nextSpan) {
            p.spans++;
            p.nextSpan = this.written+i + sampleRate*.05;
          }
          if (p.spans >= 3 && p.over >= sampleRate*.002) {
            p.inputClipped = true;
            break;
          }
        }
      }
      if (n > this.frame.length) this.frame = new Float32Array(n);
      const frame = this.frame;
      if (p.noise) {
        this.mains.clean(input,frame);
        input = frame;
      }
      let sum = 0, diff = 0, last = this.last;
      for (let i = 0; i < n; i++) {
        const x = input[i];
        sum += x * x;
        diff += (x - last) * (x - last);
        last = x;
      }
      this.last = last;
      const power = sum / n, high = diff / n * (sampleRate / 48000) ** 2;
      // A low-frequency wave alone is too slow to count as speech.
      this.slopes[this.slopeIndex] = high - .000088*power;
      this.slopeIndex = (this.slopeIndex+1)%this.slopes.length;
      this.motion = 0;
      for (let i=0; i<this.slopes.length; i++) this.motion += this.slopes[i];
      this.filter.shake = this.motion < 0 && power > 1e-7
        ? Math.min(sampleRate*.6,this.filter.shake+n) : Math.max(0,this.filter.shake-.18*n);
      const bright = high > .09 * power, raw = db(power);
      // An unvoiced consonant can precede the first pitch period by 50–100 ms.
      // Recognise a rise in the sibilant band above a quiet room. It still
      // has to outlast the click detector and the usual 26 ms gate.
      const band = bright && high < 1.1 * power && raw > this.floor + 7;
      if (p.noise && band && this.quiet && high > this.high * 2) {
        this.fricative = sampleRate * .085;
        this.quiet = false;
      }
      if (p.noise) this.suppressClick(n, high, bright, power);
      this.ringing = Math.max(0, this.ringing - n);
      this.fricative = this.ringing ? 0 : Math.max(0,this.fricative - n);
      const smoothing = Math.exp(-n / (sampleRate * (power > this.power ? 0.006 : 0.025)));
      this.power = power + (this.power - power) * smoothing;
      const signal = db(this.power);
      if (signal < this.floor + 4 && !this.fricative) this.quiet = true;
      // Typing can keep the broad-band envelope above the "quiet" line.
      // A sustained increase in the sibilant band still marks an onset.
      // The reference follows the dips between keystrokes, not their peaks.
      const treble = db(high);
      const sibilant = this.hiss ? high > .065 * power : bright;
      const rising = p.noise && !this.ringing && sibilant && high < 1.15 * power &&
        raw > this.floor + 3 && treble > this.trebleFloor + 8;
      this.hiss = Math.max(0, Math.min(sampleRate*.095, this.hiss + (rising ? n : -2*n)));
      const sustained = rising && raw > signal - 12 && this.hiss >= sampleRate*.024 && this.hiss < sampleRate*.095;
      if (!this.burst && !this.voiced && !this.protect) {
        // A long hiss without a vowel is a new room sound. Learn its
        // level once so small fluctuations can't restart the onset timer.
        if (this.hiss >= sampleRate*.095) this.trebleFloor = treble;
        else {
          const change = Math.max(-76, treble) - this.trebleFloor;
          this.trebleFloor += Math.min(28*n/sampleRate,change*.12);
        }
      }
      const consonant = (band && this.fricative > 0) || (rising && this.hiss < sampleRate*.095);
      this.protect = Math.max(0, this.protect - n);
      let gain = p.gain, threshold = p.threshold - p.gainDb;
      if (p.calibrate || p.noise) {
        this.measured += n;
        if (this.measured >= sampleRate * .016) {
          this.measured = 0;
          this.voiced = !this.ringing && raw > -65 && this.period() > 0;
          this.voicedFrames = this.voiced ? this.voicedFrames+1 : 0;
          if (this.voiced && this.motion > 0 && signal > this.floor + 5) this.protect = sampleRate * .135;
          if (!this.voiced && !this.burst && !this.ringing && !consonant) {
            const floor = Math.max(-70, Math.min(-16, raw));
            const speech = this.filter.neural?.support >= 2 && currentTime < this.grace;
            const rise = this.protect ? .015 : speech ? .04 : .25;
            this.floor += (floor - this.floor) * (floor > this.floor ? rise : .1);
          }
        }
      }
      this.freeze = this.voiced || this.protect || this.burst || this.ringing || consonant || signal > this.floor + 8
        ? sampleRate * .08 : Math.max(0,this.freeze - n);
      if (p.calibrate) {
        // Measure the gate before gain. Amplifying a quiet speaker must
        // not recursively amplify background noise or keep the gate open.
        threshold = Math.min(-23, Math.max(-59, this.floor + 9));
        if (sustained) threshold = Math.max(-59, threshold - 3);
        // A quieter speaker can enter before the room estimate settles.
        // Two matching pitch windows let us lower the gate, within bounds.
        if (this.voicedFrames >= 2 && this.confidence > .72) {
          threshold = Math.max(-59, Math.min(threshold, signal - 3));
        }
        if (this.voiced && !this.burst && signal >= threshold) {
          const target = Math.max(-12, Math.min(6, -21 - signal));
          // Don't let a previous loud phrase attenuate the next quiet one.
          // Recover only on confirmed, sustained speech above the local floor,
          // never by increasing the gain during a pause or a keyboard attack.
          const recoveryLimit = this.gainDb < -6 ? -26 : -32;
          const soft = this.afterLoud && this.voicedFrames >= 2 && this.confidence > .72 &&
            this.motion > 0 && !this.filter.impact && signal < recoveryLimit &&
            raw < -28 && raw > this.floor + 5;
          const seconds = target < this.gainDb ? .045 : soft ? .018 : this.gainDb < 0 ? .08 : .2;
          this.gainDb += (target - this.gainDb) * (1 - Math.exp(-n / (sampleRate * seconds)));
          if (this.gainDb < -3) this.afterLoud = true;
          if (this.gainDb >= 5) this.afterLoud = false;
        } else if (this.afterLoud && this.gainDb < 0 && consonant && signal >= threshold && signal < -36 &&
                   this.candidate >= sampleRate*.026 && !this.burst && !this.filter.impact) {
          // A sustained quiet "s" may precede the first pitched vowel.
          // Allow it to return to unity, without boosting unvoiced noise.
          this.gainDb *= Math.exp(-n/(sampleRate*.015));
        }
        gain = 10 ** (this.gainDb / 20);
      }
      const level = Math.min(0, signal + (p.calibrate ? this.gainDb : p.gainDb));
      // Require ~26 ms of sustained energy before opening on a new sound.
      // Use short-window power here so an impulse's meter tail never counts
      // as speech. The 40 ms delay retains the start of the first syllable.
      this.peak = Math.max(raw, this.peak - 420 * n / sampleRate);
      const limit = threshold - (this.hold ? 3 : 0);
      const evidence = p.calibrate && this.voiced ? Math.min(signal - 6, limit - 2) : limit - 2;
      if (!this.ringing && raw >= Math.max(evidence, this.peak - 9) && (!bright || consonant || this.voiced && !this.burst)) {
        this.candidate = Math.min(sampleRate * .034, this.candidate + n);
      } else this.candidate = Math.max(0, this.candidate - 2 * n);
      // Low voices often fall well below the peak between pitch pulses.
      // Two independent pitch windows can confirm a phrase through those gaps.
      const recentKey = !this.hold && this.filter.keyAge < sampleRate * .055;
      const pitched = this.voicedFrames >= 2 && this.confidence > (recentKey ? .78 : .72) && !this.ringing &&
        !this.burst && raw > signal - 9;
      const confirmed = !p.noise || (this.motion > 0 && (pitched || sustained ||
        (this.candidate >= sampleRate * .026 && (this.voiced || signal >= this.floor + 8))));
      this.hold = Math.max(0, this.hold - n);
      if (signal >= limit && confirmed) {
        // Keep enough time for a vowel after "sh", but don't prolong a
        // noise-only onset by the full hangover of an established phrase.
        const onset = (consonant || this.hiss > 0) && !this.voiced && !this.protect;
        // A key between closely spaced words can mask the next attack.
        // Bridge that pause only after sustained pitch and recent typing.
        const typing = p.calibrate && this.voicedFrames >= 2 && this.filter.hits >= 3 &&
          currentTime - this.filter.lastKey < 1;
        this.hold = Math.max(this.hold, sampleRate * (onset ? .09 : typing ? .36 : .24));
        // A confirmed phrase gives the model a short window to bridge a
        // missed syllable. Outside it require both spectral and input evidence.
        if (this.voicedFrames >= 2 && p.calibrate) this.grace = currentTime + .45;
      } else if (p.calibrate && this.filter.neural?.support >= 2 && !this.ringing &&
                 this.filter.hits >= 3 && this.filter.keyAge > sampleRate*.01 && this.motion > 0) {
        const onset = this.filter.neural.strong && !this.filter.impact && raw > Math.max(this.floor + 3, signal - 6);
        // The spectrum precedes a fresh impact in the lookahead buffer.
        if (onset || (!this.burst && currentTime < this.grace)) {
          this.hold = Math.max(this.hold, sampleRate * .085);
        }
      }
      const gate = !p.automatic || this.hold > 0;
      const open = !p.testing && gate;
      this.filter.ambient = this.filter.hits && !this.hold && !this.voiced && !this.protect
        ? Math.min(-40, this.floor + 3) : -100;
      const target = gate ? gain : 0;
      const rate = target > this.volume ? this.attack : this.release;
      // Share the same 40 ms lookahead between click suppression and the
      // spectral filter. No extra block delay on voice activation.
      const offset = p.noise ? this.filter.size : p.automatic ? 0 : -1;
      // Scan only the render quantum already available. Ramp down before a
      // loud sample instead of flattening its peak or queuing extra audio.
      let minimum = 1, slope = 0;
      for (let i = 0; i < n; i++) {
        let value = input[i];
        if (offset >= 0 || p.calibrate) {
          if (offset >= 0) value = this.delay[(this.position + offset) % this.delay.length];
          const envelope = this.tail ? 1 - .88 * this.tail-- / (sampleRate * .018) : 1;
          this.delay[this.position] = input[i] * envelope;
          this.position = (this.position + 1) % this.delay.length;
        }
        if (p.noise) value = this.filter.sample(value, !this.freeze);
        if (this.colour) value = this.tone.sample(value);
        this.volume += (target - this.volume) * rate;
        const magnitude = Math.abs(frame[i] = value * this.volume);
        if (magnitude > .9) {
          const safe = .9 / magnitude;
          minimum = Math.min(minimum, safe);
          slope = Math.max(slope, (this.safety - safe) / (i + 1));
          if (p.clip && magnitude >= 1) this.hot++;
        }
      }
      if (minimum < 1) this.keepPeak = Math.round(sampleRate * .014);
      let energy = 0;
      for (let i=0; i<n; i++) {
        if (slope > 0) this.safety = Math.max(minimum, this.safety - slope);
        else if (!this.keepPeak && this.safety < 1) {
          this.safety += (1 - this.safety) * this.recover;
          if (this.safety > .99999) this.safety = 1;
        }
        if (this.keepPeak) this.keepPeak--;
        const sample = frame[i] * this.safety;
        // A test uses exactly the call's processing, but its samples only
        // enter this private buffer. The WebRTC output stays silent.
        if (p.clip && this.written < p.clip.length) p.clip[this.written++] = sample;
        output[i] = p.testing ? 0 : sample;
        energy += output[i] * output[i];
      }
      if (p.clip && this.written === p.clip.length) {
        p.enabled = false;
        this.port.postMessage({epoch:p.epoch, clip:p.clip, hot:this.hot, inputClipped:!!p.inputClipped}, [p.clip.buffer]);
        p.clip = null;
        return true;
      }
      if (!open && this.volume < 0.0001) this.volume = 0;
      this.count += n;
      this.energy += energy;
      if (this.count >= sampleRate / 30 || open !== this.open) {
        this.open = open;
        // The UI reflects actual outgoing sound, not simply an enabled mic.
        if (this.energy / this.count >= SPEECH_POWER) this.speakingUntil = currentTime + 0.18;
        this.count = this.energy = 0;
        const status = {epoch:p.epoch, level, open, speaking:open && currentTime < this.speakingUntil};
        if (p.calibrate && currentTime >= this.nextReport) {
          this.nextReport = currentTime + .4;
          status.calibration = {threshold:Math.round(threshold), gain:Math.round(this.gainDb)};
        }
        this.port.postMessage(status);
      }
      return true;
    }
  });
}

export const SPEECH_POWER = 10 ** (-48 / 10); // mean square, -48 dBFS
const TEST_SECONDS = 3;

// Inspect the same local audio the user will hear, before the preview fade.
// Ignore pauses and require several voiced windows before recommending gain.
export function checkLevel(clip, rate, hot, settings) {
  const width = Math.round(rate * .03), levels = [];
  for (let at=0; at+width<=clip.length; at+=width) {
    let sum = 0;
    for (let i=at; i<at+width; i++) sum += clip[i]*clip[i];
    const rms = Math.sqrt(sum/width);
    if (rms > .002) levels.push(rms);
  }
  if (levels.length < 8) return {text:'Повторите пробу с фразой подлиннее.'};
  levels.sort((a,b)=>a-b);
  const level = levels[Math.floor(.75 * levels.length)];
  const loud = level > .20 || hot > rate * .003;
  const quiet = !loud && level < .032;
  if (!loud && !quiet) return {text:'Громкость в норме.'};
  const gain = Math.round(Math.max(1,Math.min(200, settings.gain * Math.min(.08/level, loud ? .8 : 2))));
  if (!settings.calibrate && gain !== settings.gain) {
    return {text:loud ? 'Слишком громко.' : 'Тихая запись.',gain};
  }
  return {text:loud ? 'Слишком громко. Отодвиньте микрофон.' : 'Тихая запись. Поднесите микрофон ближе.'};
}

const defaults = {
  mode:'voice', threshold:-45, gain:100, noise:true, echo:true, agc:false,
  neural:false, tone:'natural',
  deviceId:'', key:'F8', global:false, calibrate:false,
};
const hardware = ['deviceId','noise','echo','agc'];
const outputError = 'Устройство вывода недоступно. Выберите наушники или динамики в настройках звука.';
const agc = s => !s.calibrate && s.agc;
const changed = (a,b) => hardware.some(key => key === 'agc' ? agc(a) !== agc(b) : a[key] !== b[key]);
const stopTracks = stream => stream?.getTracks().forEach(track => {
  if (track.readyState !== 'ended') track.stop();
});

function normalize(current, patch) {
  const next = {...current};
  if (['voice','ptt'].includes(patch?.mode)) next.mode = patch.mode;
  if (['natural','warm','clear'].includes(patch?.tone)) next.tone = patch.tone;
  for (const [k,min,max] of [['threshold',-70,-15], ['gain',0,200]]) {
    if (Number.isFinite(patch?.[k])) next[k] = Math.min(max, Math.max(min, Math.round(patch[k])));
  }
  for (const k of ['noise','neural','echo','agc','global','calibrate']) {
    if (typeof patch?.[k] === 'boolean') next[k] = patch[k];
  }
  if (typeof patch?.deviceId === 'string' && patch.deviceId.length <= 512) next.deviceId = patch.deviceId;
  if (typeof patch?.key === 'string' && /^(F([1-9]|1[0-2])|Key[A-Z]|Digit[0-9]|Space|Backquote|CapsLock|Mouse[45])$/.test(patch.key)) {
    next.key = patch.key;
  }
  if (!window.chrome?.webview || !/^(F\d+|Mouse[45])$/.test(next.key)) next.global = false;
  return Object.freeze(next);
}

export function createMic(prefix, busy, onFailure, onSpeech = () => {}, onMissing) {
  const storageKey = prefix + 'mic';
  let saved;
  try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch {}
  let settings = normalize(defaults, saved);
  const canRoute = typeof window.AudioContext?.prototype.setSinkId === 'function';
  const validOutput = id => typeof id === 'string' && id.length <= 512 && !/[\0\r\n]/.test(id);
  let outputId = '', routing = false;
  try {
    const savedOutput = localStorage.getItem(prefix + 'output');
    if (canRoute && validOutput(savedOutput)) outputId = savedOutput;
  } catch {}
  let active, held = false, allowed = false, level = -100, transmitting = false, speaking = false;
  let testWarning = '', report;

  function speech(value) {
    if (speaking === value) return;
    speaking = value;
    onSpeech(value);
  }

  function persist() {
    try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch {}
  }

  // The same context plays the call, cues and private mic test. Never route
  // a saved headset to the default speakers after a failed selection.
  async function route(context, id = outputId) {
    if (!context || (context.sinkId ?? '') === id) return;
    try { await context.setSinkId(id); }
    catch { throw new Error(outputError); }
  }

  async function setOutput(id) {
    if (!canRoute || id === outputId) return;
    if (!validOutput(id) || routing || active?.phase || (busy() && !active)) throw new Error(outputError);
    const c = active;
    routing = true;
    try {
      if (c) await route(c.context,id);
      if (active !== c) return;
      outputId = id;
      try { localStorage.setItem(prefix + 'output',id); } catch {}
    } finally { routing = false; }
  }

  function sync(reset = true) {
    const c = active;
    if (!c?.raw) return;
    const track = c.raw.getAudioTracks()[0];
    const testing = !!c.phase;
    if (testing) c.output.stream.getAudioTracks()[0].enabled = false;
    const gain = settings.calibrate ? 1 : settings.gain / 100;
    track.enabled = !c.missing && !c.switching && !c.resumeTimer && gain > 0
      && (testing ? c.phase === 'recording' : allowed && (settings.mode !== 'ptt' || held));
    const enabled = track.enabled && !track.muted;
    if (reset) {
      level = -100;
      c.calibration = null;
      transmitting = false;
      speech(false);
      c.epoch++;
    }
    // Hard mute both the physical input and WebRTC output without waiting for
    // the audio thread. Reset history before accepting any new microphone data.
    c.output.stream.getAudioTracks()[0].enabled = enabled && !testing;
    const clip = enabled && testing ? new Float32Array(c.context.sampleRate * TEST_SECONDS) : null;
    if (c.phase === 'recording') c.testLevels = [];
    c.node.port.postMessage({
      enabled, reset, epoch:c.epoch, testing, clip, automatic:settings.mode === 'voice',
      native:held && settings.global && !document.hasFocus(),
      gain, gainDb:20 * Math.log10(gain || 1), threshold:settings.threshold,
      noise:settings.noise, neural:settings.noise && settings.neural,
      tone:settings.tone, calibrate:settings.calibrate,
    }, clip ? [clip.buffer] : []);
  }

  function press(down) {
    const next = down === true && allowed && settings.mode === 'ptt' && (settings.calibrate || settings.gain > 0)
      && !active?.switching && !active?.phase;
    if (held !== next) {
      held = next;
      sync();
    } else if (held && settings.global) sync(false);
  }

  function allow(value) {
    if (!value) held = false;
    allowed = value;
    // Moderation can change mid-test. Never interrupt the private route to
    // switch back to a live call until recording and playback have finished.
    if (!active?.phase) sync();
  }

  function stop(tail) {
    const c = active;
    active = null;
    held = allowed = transmitting = false;
    level = -100;
    speech(false);
    if (!c) return;
    clearPreview(c);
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

  function disconnected(c,raw) {
    if (active !== c || c.raw !== raw || c.missing) return;
    if (c.standalone || !onMissing) return fail(c);
    // Keep the output track alive for the call, but never silently switch to
    // a different physical device or reopen a PTT/muted microphone.
    c.missing = true;
    report = null;
    testWarning = '';
    held = allowed = false;
    clearPreview(c);
    c.source?.disconnect();
    c.source = null;
    sync();
    onMissing(true);
  }

  async function reconnect() {
    const c = active;
    if (!c?.missing || c.switching) return;
    await replaceInput(c);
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
        autoGainControl:agc(prefs),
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
      const restored = c.missing;
      Object.assign(c, {raw, source, prefs, switching:false, missing:false});
      track.onended = () => disconnected(c,raw);
      track.onmute = track.onunmute = () => {
        if (c === active && c.raw === raw) sync();
      };
      if (!c.standalone) sync();
      if (restored) onMissing(false);
    } catch (error) {
      stopTracks(raw);
      if (!current()) return;
      // Initial capture failure must never send audio. A disabled destination
      // track keeps the same WebRTC/relay session across a manual reconnect.
      if (!c.prefs && !c.standalone && onMissing && !raw &&
          ['NotAllowedError','NotFoundError','NotReadableError','OverconstrainedError','AbortError'].includes(error.name)) {
        Object.assign(c,{prefs,switching:false,missing:true});
        held = allowed = false;
        return;
      }
      if (c.prefs) {
        const previous = Object.fromEntries([...hardware,'calibrate'].map(key => [key, c.prefs[key]]));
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
    cancelTest();
    report = null;
    testWarning = '';
    const previous = settings;
    settings = normalize(settings,patch);
    persist();
    const reset = ['mode','key','global','calibrate'].some(k => previous[k] !== settings[k]);
    if (reset || (!settings.calibrate && !settings.gain)) held = false;
    if ((active?.raw || active?.missing) && changed(previous,settings) &&
        (!active.missing || previous.deviceId!==settings.deviceId)) return replaceInput(active);
    if (active?.raw && !active.switching) active.prefs = settings;
    sync(reset || (!settings.calibrate && (!settings.gain || !previous.gain)));
  }

  async function start(testing = false) {
    stop();
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      throw new Error('Для микрофона нужны Web Audio и доступ через localhost или HTTPS.');
    }
    const context = new AudioContext({latencyHint:'interactive'});
    const c = active = {context, standalone:testing, phase:testing ? 'starting' : '', request:0, epoch:0};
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
        if (data.clip) return playTest(c, data.clip, data.hot, data.inputClipped);
        if (data.calibration) c.calibration = data.calibration;
        level = data.level;
        if (c.phase === 'recording' && Number.isFinite(level)) c.testLevels.push(level);
        transmitting = data.open;
        speech(data.speaking);
      };
      await replaceInput(c);
      if (active !== c) return;
      await route(context);
      if (active !== c) return;
      if (testing) record(c);
      return c.output.stream;
    } catch (error) {
      if (active !== c) return;
      stop();
      if (!c.node) throw new Error('Не удалось запустить обработку микрофона.');
      throw error;
    }
  }

  function clearPreview(c) {
    clearTimeout(c.watchdog);
    clearTimeout(c.resumeTimer);
    c.resumeTimer = null;
    c.testLevels = null;
    c.phase = '';
    if (c.player) {
      c.player.onended = null;
      c.player.stop();
      c.player.disconnect();
      c.player = null;
    }
  }

  function cancelTest() {
    const c = active;
    if (!c?.phase) return;
    if (c.standalone) return stop();
    clearPreview(c);
    // Drop queued input and let the local playback tail die before returning
    // to the call. Only the existing permission and mute/PTT state can reopen it.
    c.resumeTimer = setTimeout(() => {
      c.resumeTimer = null;
      if (active === c && !c.phase) sync();
    }, 250 + (c.context.outputLatency || 0) * 1000);
    sync();
  }

  function record(c) {
    clearPreview(c);
    held = false;
    c.phase = 'recording';
    c.started = c.context.currentTime;
    c.watchdog = setTimeout(() => {
      if (active === c && c.phase === 'recording') {
        testWarning = 'Нет сигнала. Проверьте устройство.';
        cancelTest();
      }
    }, (TEST_SECONDS + 2) * 1000);
    sync();
  }

  function playTest(c, clip, hot, inputClipped) {
    if (c.phase !== 'recording') return;
    clearTimeout(c.watchdog);
    c.phase = 'playing';
    sync();
    if (c.standalone) stopTracks(c.raw);
    const warning = inputClipped ? 'Перегрузка на входе. Убавьте уровень микрофона в Windows или на устройстве.' : '';
    if (!clip.some(value => Math.abs(value) > 0.0003)) {
      const result = warning ? {text:warning} : checkSilence(c.testLevels,settings);
      if (result.threshold) report = result;
      else testWarning = result.text;
      return cancelTest();
    }
    try {
      const ctx = c.context;
      const result = warning ? null : checkLevel(clip,ctx.sampleRate,hot,settings);
      const buffer = ctx.createBuffer(1,clip.length,ctx.sampleRate);
      const fade = ctx.sampleRate * 0.006;
      for (let i=0; i<clip.length; i++) {
        clip[i] *= 0.55 * Math.min(1, i / fade, (clip.length-1-i) / fade);
      }
      buffer.copyToChannel(clip,0);
      const player = ctx.createBufferSource();
      player.buffer = buffer;
      player.connect(ctx.destination);
      player.onended = () => {
        if (c.player !== player || active !== c) return;
        report = result;
        testWarning = warning;
        cancelTest();
      };
      c.started = ctx.currentTime;
      player.start();
      c.player = player;
    } catch {
      testWarning = 'Не удалось воспроизвести пробную фразу.';
      cancelTest();
    }
  }

  async function test(enable) {
    if (!enable) return cancelTest();
    if (active?.missing) throw new Error('Сначала подключите микрофон.');
    if (active?.phase) return;
    report = null;
    testWarning = '';
    if (!settings.calibrate && !settings.gain) throw new Error('Для проверки увеличьте усиление выше 0 %.');
    if (active?.switching || (busy() && !active?.raw)) {
      throw new Error('Дождитесь подключения микрофона.');
    }
    if (active?.raw) record(active);
    else await start(true);
  }

  async function devices() {
    const list = await navigator.mediaDevices?.enumerateDevices() ?? [];
    return list.filter(d => d.deviceId && d.deviceId !== 'default' &&
      (d.kind === 'audioinput' || (canRoute && d.kind === 'audiooutput')));
  }

  window.addEventListener('blur', () => { press(false); cancelTest(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      press(false);
      cancelTest();
    }
  });
  window.addEventListener('pagehide',stop);

  return {start, stop, allow, get context() { return active?.context; },
    get epoch() { return active?.epoch; }, mic:{
    configure, press, test, devices, reconnect, canRoute, route, setOutput,
    get outputId() { return outputId; },
    get routing() { return routing; },
    get missing() { return !!active?.missing; },
    get switching() { return !!active?.switching; },
    get settings() { return settings; },
    get level() { return level; },
    get calibration() { return active?.calibration ?? null; },
    get transmitting() { return transmitting; },
    get speaking() { return speaking; },
    get testing() { return !!active?.phase; },
    get testPhase() { return active?.phase || ''; },
    get testWarning() { return testWarning; },
    get testReport() { return report; },
    dismissReport() { report = null; testWarning = ''; },
    get testProgress() {
      if (!active?.phase || active.started === undefined) return 0;
      return Math.min(1, (active.context.currentTime - active.started) / TEST_SECONDS);
    },
  }};
}

// Only inspect the existing pre-gate meter readings from this private test.
export function checkSilence(levels, settings) {
  const retry = {text:'Голос не слышен. Проверьте микрофон и говорите ближе.'};
  if (settings.calibrate || settings.mode !== 'voice' || levels.length < 45) return retry;
  const sorted = [...levels].sort((a,b)=>a-b);
  const noise = sorted[Math.floor(.3 * sorted.length)];
  const strong = sorted[Math.floor(.85 * sorted.length)];
  // Keep the new gate clear of the estimated ambient level. A click or
  // scattered bursts should not qualify as sustained sound (~200 ms).
  if (strong < -48 || strong < noise + 15 || sorted.at(-1) >= settings.threshold) return retry;
  const threshold = Math.max(-52, Math.ceil(strong - 6));
  let run = 0;
  for (const level of levels) {
    run = level >= threshold ? run + 1 : 0;
    if (run >= 6) return {text:'Сигнал ниже порога.',threshold};
  }
  return retry;
}
