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

  // Read at a different speed to change pitch. Keep the delay bounded by
  // skipping or repeating matching periods, with a smooth overlap at each cut.
  class PitchShift {
    constructor() {
      this.ring = new Float32Array(2 ** Math.ceil(Math.log2(.032 * sampleRate)));
      this.mask = this.ring.length - 1;
      this.near = Math.round(.0085 * sampleRate);
      this.far = Math.round(.026 * sampleRate);
      this.fade = Math.round(.005 * sampleRate);
      this.stride = Math.max(1, Math.round(sampleRate / 11000));
    }

    reset(higher) {
      this.ring.fill(0);
      this.cursor = this.blend = this.hold = this.tail = 0;
      this.delay = Math.round(.017 * sampleRate);
      this.drift = 1 - 2 ** (higher ? .25 : -.25);
    }

    read(pos) {
      const {ring, mask} = this, i = Math.floor(pos), t = pos - i;
      const a = ring[(i-1)&mask], b = ring[i&mask], c = ring[(i+1)&mask], d = ring[(i+2)&mask];
      return b + .5*t*(c-a + t*(2*a - 5*b + 4*c - d + t*(3*(b-c) + d-a)));
    }

    similarity(start, end, offset) {
      const {ring, mask, stride} = this;
      let dot = 0, power = 1e-10;
      for (let i=start; i<end; i+=stride) {
        const x = ring[i&mask], y = ring[(i+offset)&mask];
        dot += x*y;
        power += x*x + y*y;
      }
      return 2*dot/power;
    }

    align(pos) {
      // Score the upcoming overlap and its immediate history. Prefer one
      // period over multiple periods when they sound equally similar.
      const start = Math.floor(pos - .0015 * sampleRate);
      const end = Math.floor(pos + this.fade * (1 - this.drift));
      const direction = Math.sign(this.drift), span = this.far - this.near;
      let best = -Infinity, lag = 0;
      for (let i=Math.round(.0024*sampleRate); i<=span; i+=this.stride) {
        const score = this.similarity(start,end,direction*i) - .025*i/span;
        if (score > best) { best = score; lag = direction*i; }
      }
      if (best < .48) {
        // No reliable pitch in a breath or transient. Pass it once at
        // normal speed instead of doubling a consonant or cutting it short.
        this.hold = this.fade;
        return;
      }
      const coarse = lag;
      for (let i=coarse-this.stride; i<=coarse+this.stride; i++) {
        const score = this.similarity(start,end,i);
        if (score > best) { best = score; lag = i; }
      }
      // Refine to a fraction of a sample so jumps do not accumulate detuning.
      const left = this.similarity(start,end,lag-1), right = this.similarity(start,end,lag+1);
      const curve = 2*best-left-right;
      this.jump = lag + (curve > 0 ? Math.max(-.5, Math.min(.5, .5*(right-left)/curve)) : 0);
      this.blend = this.fade;
    }

    sample(x) {
      // After a full ring of silence the next phrase can start centred.
      // No correlation searches or interpolation while the input is idle.
      if (x === 0 && !this.tail) return 0;
      this.ring[this.cursor] = x;
      if (x !== 0) this.tail = this.ring.length;
      else if (!--this.tail) {
        this.blend = this.hold = 0;
        this.delay = Math.round(.017 * sampleRate);
        return 0;
      }
      const pos = this.cursor - this.delay;
      this.cursor = (this.cursor+1)&this.mask;
      if (!this.blend && !this.hold && (this.delay <= this.near || this.delay >= this.far)) this.align(pos);
      let y = this.read(pos);
      if (this.hold) {
        this.hold--;
        return y;
      }
      this.delay += this.drift;
      if (this.blend) {
        const t = 1 - this.blend / this.fade;
        y += (this.read(pos+this.jump) - y) * t*t*(3-2*t);
        if (!--this.blend) this.delay -= this.jump;
      }
      return y;
    }
  }

  // Downward compression and a split-band de-esser. The detectors see the
  // requested gain, but the normal gate and peak limiter still own the output.
  class Studio {
    constructor() {
      const step = seconds => 1 - Math.exp(-1 / (seconds * sampleRate));
      this.detect = step(.004);
      this.attack = step(.005);
      this.release = step(.095);
      this.soft = step(.002);
      this.restore = step(.032);
      this.interval = Math.round(sampleRate * .001);
    }

    reset() {
      this.power = this.treble = this.until = 0;
      this.trim = this.level = 1;
      this.mix = this.presence = this.cut = this.sibilance = 0;
    }

    sample(x, colour, correction, gain) {
      const y = x*gain, band = correction*gain;
      this.power += (y*y - this.power) * this.detect;
      this.treble += (band*band - this.treble) * this.detect;
      if (--this.until <= 0) {
        this.until = this.interval;
        // 3:1 above -18 dBFS with an 8 dB knee and no makeup gain.
        const rms = db(this.power), over = rms + 18;
        const knee = over < -4 ? 0 : over > 4 ? over : (over + 4)**2 / 16;
        this.level = 10 ** (-Math.min(12, knee * 2/3) / 20);
        // Broad vowels should not trigger the cut. Lift presence only
        // above the room floor and back off around bright consonants.
        const ratio = this.treble / (this.power + 1e-10);
        const bright = Math.max(0, Math.min(1, (ratio - .14) / .15));
        this.sibilance = bright * Math.max(0, Math.min(1, (db(this.treble) + 36) / 12));
        this.presence = (1 - bright) * Math.max(0, Math.min(1, (rms + 41) / 12));
      }
      this.trim += (this.level - this.trim) * (this.level < this.trim ? this.attack : this.release);
      this.cut += (this.sibilance - this.cut) * (this.sibilance > this.cut ? this.soft : this.restore);
      this.mix += (this.presence - this.mix) * this.attack;
      return (x + (colour - x)*this.mix + correction*this.cut) * this.trim;
    }
  }

  // Broad peaking biquads, with unity gain at DC and Nyquist.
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
      this.shift = tone === 'lower' || tone === 'higher';
      if (this.shift) this.pitch ??= new PitchShift();
      this.pitch?.reset(tone === 'higher');
      this.studio = tone === 'studio';
      this.active = this.shift || this.studio || tone === 'warm' || tone === 'clear';
      if (this.studio) {
        this.dynamics ??= new Studio();
        this.ess ??= {};
        this.peak(this.low, 185, .9, .8);
        this.peak(this.high, 2600, .85, 1.4);
        this.peak(this.ess, Math.min(6200, sampleRate*.33), .8, -7.5);
      } else if (tone === 'warm') {
        this.peak(this.low, 200, .9, 1.8);
        this.peak(this.high, 3800, .8, -1.1);
      } else if (tone === 'clear') {
        this.peak(this.low, 300, .8, -1.6);
        this.peak(this.high, 2800, .85, 2);
      }
      if (this.ess) this.ess.z1 = this.ess.z2 = 0;
      this.dynamics?.reset();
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

    sample(x, gain = 1) {
      if (!this.active) return x;
      if (this.shift) return this.pitch.sample(x);
      const colour = this.apply(this.high, this.apply(this.low, x));
      if (this.studio) return this.dynamics.sample(x, colour, this.apply(this.ess, x) - x, gain);
      return colour;
    }
  }

  // Optional per-bin speech mask. Weights from tools/train-voice.py, with
  // one bias at the end of each row. No sound leaves the worklet for inference.
  const weights = [
    [-0.15539,0.27516,-0.22311,-0.18688,0.4215,-0.31498,-0.24818,-0.92428,-0.60044,0.24616,0.07789,0.68347,0.6052,-0.12872,0.22422,-0.21659,-1.35426,0.28885,-0.61216],
    [-0.0993,-0.03582,0.05934,-0.64146,0.22482,0.27788,-0.29308,-0.0723,-0.23926,-0.18721,-0.0279,0.16016,-0.89116,-0.99364,0.28859,-0.4911,-0.68731,1.10655,0.878],
    [1.72829,0.37923,0.40307,0.32597,-0.37086,-0.48884,-0.32272,-0.88571,0.55201,0.19516,-0.10699,-0.09665,-0.08021,0.11899,0.09975,-0.51781,-0.67516,0.16226,0.40873],
    [-0.01477,0.57317,-1.11115,0.31625,0.29366,0.2839,0.37298,-0.46809,-0.56017,0.17063,-0.47964,0.36097,-0.52697,-1.06365,-0.03223,0.28748,-0.25303,0.45476,-0.8125],
    [0.26843,0.06277,0.30791,-0.07073,-0.05423,0.12742,0.10101,0.24668,-0.09271,0.49716,-0.10628,0.52578,0.21829,1.22224,0.03446,-0.40759,-2.01471,0.3193,-0.41687],
    [1.77592,0.3277,-0.12364,-0.65763,1.55502,-0.45547,-0.28255,1.53533,-0.37096,0.08489,0.34634,-0.12499,0.16879,0.24698,-0.21275,-0.39262,-0.08998,0.27507,0.04999],
    [-0.33213,0.28116,-0.09921,0.47817,-0.52041,-0.29856,0.22439,0.19273,0.47119,0.25712,0.04367,-0.30625,-0.19171,-0.61399,-0.03474,-0.23729,0.13854,-0.46576,-1.39124],
    [0.04023,-1.61514,0.10277,0.68732,0.1567,-0.05376,-0.29388,-0.20762,0.62561,-0.09518,0.01623,-0.22596,-0.64553,-0.29745,0.01083,-0.44612,-0.49455,-0.46402,0.55041],
    [0.21836,-0.5127,-0.00517,-0.27409,0.11508,0.38787,-0.20872,-0.6489,0.00664,-0.02463,-0.39001,-0.21877,0.73442,-0.2639,0.56624,0.36226,1.40484,1.1351,0.4988],
    [-1.89822,-0.10416,-0.05094,-0.08495,0.13816,0.00472,0.05444,0.00307,0.08285,-0.13658,0.28432,-0.00686,0.01537,-0.03404,0.11498,-0.16119,0.08318,-0.05886,0.85408],
    [0.28532,0.28613,-0.01054,-0.24648,0.20397,-0.24134,-0.10652,0.12394,-1.28852,-1.14963,0.2652,0.6411,-0.63672,-0.00016,-0.22433,0.14449,-0.45722,0.03555,0.86427],
    [-0.68256,0.06342,-0.17866,0.18848,0.4345,-0.22745,-0.33181,-0.225,0.32818,-0.04986,0.26791,-0.75997,-0.45001,-0.22757,-0.31039,-0.34789,0.21763,-0.92366,0.85431],
    [0.40562,-0.05723,0.38213,-0.05122,0.03126,0.13181,0.15225,-0.46972,-0.35463,-0.0641,0.67012,0.95266,0.73518,-0.68443,-0.16924,-0.60526,-1.4311,-0.5643,0.11536],
    [-0.08411,0.65688,-0.58031,0.86618,0.28495,0.17805,-0.52388,-0.07323,-0.17875,0.18069,-0.65516,0.21709,0.1522,0.30446,-0.32365,0.14609,0.2666,0.44758,-0.13905],
    [-1.17636,-0.40405,-0.05699,0.22319,-0.13943,0.0112,-0.07564,0.16488,0.53329,0.59275,-0.37308,-0.16865,-0.26859,0.26585,0.16322,-0.60276,-0.60188,0.55875,0.50974],
    [-0.17094,-0.08181,-0.06018,-0.21772,-0.00553,0.11228,0.08675,-0.12338,-0.18389,-0.16841,0.30512,-0.89598,-0.40454,1.42342,0.14921,1.3961,2.19355,-1.35177,0.34158],
    [-0.11705,-0.00607,0.27952,-1.46443,0.06984,0.01779,-1.14898,-0.83301,-0.83665,-0.17335,-2.18316,0.62843,-0.32591,0.23028,-0.11575,-0.23372,0.7895],
    [-1.14395,0.31101,-0.4141,0.16576,-0.21495,0.42367,-0.06844,-0.00885,0.19424,-0.609,0.08439,0.0223,0.61843,0.9069,1.03906,0.17407,0.58314],
    [-0.68653,0.15007,0.79465,-0.17799,0.38639,0.60764,0.1018,0.69497,0.38071,0.79761,0.50065,-0.11969,-0.22031,-0.38017,-0.41944,0.02711,0.083],
    [-0.45867,-0.26732,0.36498,0.78584,0.84239,0.58133,0.09472,0.22642,-0.22125,0.7688,0.51221,0.10848,-0.56397,-0.40638,-0.6732,-0.55085,-0.1784],
    [-0.10029,-0.81505,0.36649,1.17283,0.21895,0.47555,0.52163,0.20748,0.78955,1.29914,0.4713,-0.21975,-0.85859,-0.2859,-0.97195,-0.7877,-0.14918],
    [0.62642,0.32207,-0.06516,0.1769,-0.5064,-0.76697,-0.25735,-0.53338,-0.1458,-0.94113,0.03067,0.21928,0.42512,0.70995,0.74348,0.27362,0.37984],
    [0.71801,0.54707,-0.14627,-1.37938,-0.36289,0.65049,-2.58907,-1.81446,-0.20109,-0.86251,0.85771,0.66438,0.1741,-0.13729,0.1178,0.3325,-0.38778],
    [-0.15484,-0.08787,-0.16698,-0.02787,-0.02669,-0.2426,-0.16032,0.08158,-0.35383,-0.20407,-0.01215,-0.19964,-0.09557,-0.08534,-0.06014,-0.10663,-0.34065],
    [1.50578,0.9005,-0.68766,-0.75361,-1.84115,0.71669,2.11988,-0.18022,-0.14604],
  ];

  const ratio = (x, y) => Math.min(2, Math.max(-2, .5 * Math.log10((x+1e-10)/(y+1e-10))));
  // tools/train-impulses.py. Short-window energy and slope allow detection
  // even when a headset has already removed the top octave of a click.
  const impactWeights = [
    [0.03122,0.0546,0.14969,0.09238,2.77759,0.1623,0.52545,0.26347,-0.30741,-0.20185,-0.17558,-0.07047,0.11647,0.15059,0.4293,-0.11521,1.15368,-0.90553,0.587],
    [-0.2839,-0.11856,-0.15218,-0.18306,-0.23157,0.04295,-0.23304,0.00805,-0.12306,-0.4802,-0.60345,-0.74596,-0.25042,1.14063,-0.41079,-0.34528,0.52109,1.24241,0.22321],
    [-0.30353,-0.22478,-0.47942,-0.27258,-0.17403,-0.17116,0.18404,-0.16097,-0.3736,-0.31991,-0.41878,-0.41505,0.25217,-1.4052,0.22173,0.11306,0.42177,0.81459,-0.17259],
    [-0.12584,0.05788,-0.26248,-0.05359,-0.45892,0.38803,-0.09332,0.1104,-0.48582,-0.44115,-0.2723,-0.25191,-0.88197,1.53183,-0.82269,-0.33794,-0.44684,1.06104,0.14419],
    [-0.05638,0.03153,-0.24634,0.02341,-0.61698,0.42665,0.16968,-0.02895,-0.55602,-0.57348,-0.51234,-0.23952,-0.89311,1.28306,-0.7225,-0.26949,-0.57537,1.26718,0.07995],
    [-0.18,-0.17652,-0.14014,-0.16594,-0.40783,-0.74556,-0.06842,-0.12958,-0.17552,-0.34287,-0.50879,0.08289,-0.4338,-1.86265,0.85697,0.80446,0.16405,0.82023,-0.42945],
    [-0.05201,-0.12848,-0.22585,-0.1022,0.59527,-0.41699,1.07299,1.79197,-0.10321,-0.3139,-0.17535,0.1609,0.82192,-1.03455,-0.03516,0.11045,0.02327,0.20882,0.34381],
    [-0.27518,-0.01015,-0.13003,-0.7186,-1.10188,-0.39155,-0.17534,-0.33617,-0.0488,0.23994,0.2121,-0.31225,-0.80839,-1.48805,0.8945,0.91313,-0.24118,0.71729,1.16679],
    [-0.08815,0.1781,-0.15412,-0.26419,-1.17515,-0.15873,-0.20286,-0.25896,0.12368,0.13246,0.06238,-0.12063,-0.71869,-0.68555,0.00978,0.21759,-0.94225,-0.00509,1.06296],
    [0.09476,0.21314,0.1461,-0.23551,-0.07185,0.11548,0.73687,0.47402,0.13794,-0.1111,0.00199,-0.63214,0.99104,-2.55907,-0.73985,-0.25806,-0.33574,0.2002,-0.25958],
    [-0.66688,-0.64809,-0.71134,-0.25607,0.70622,0.45388,-0.0072,-0.0738,-0.48357,-0.40481,-0.7289,-0.3143,1.49415,0.918,-0.17629,-1.06778,0.53158,-1.10598,-0.00868],
    [0.06881,0.28105,0.33036,0.19404,-0.82848,0.54006,1.75161,1.80452,-0.08052,-0.44022,-0.16,-0.12388,0.26684,-0.01095,-0.67768,-0.46326,0.29976,-0.00437,0.74492],
    [-0.52449,0.20436,0.49181,0.18771,0.42473,1.06415,0.27037,0.22549,-0.58088,1.224,-1.34735,-0.64245,-0.13805],
    [-0.40273,-0.01071,-0.12751,-0.03057,-0.02417,0.14742,-0.06945,-0.28257,-0.26971,-0.58447,0.0499,-0.55955,-0.1223],
    [0.62738,-0.32816,-0.13348,-0.37228,-0.59595,-0.36382,0.35066,0.78399,0.91156,-1.01962,0.8423,0.17853,0.3451],
    [-0.55528,0.54156,0.49841,0.63471,0.95459,0.65844,-0.56791,0.05087,-0.40587,0.97499,-0.99858,-0.47999,-0.0828],
    [0.77346,-0.2649,0.03567,-0.738,-0.64598,-0.29063,0.52029,1.00662,1.02022,-0.97269,0.71402,0.2529,0.60125],
    [0.28634,1.07527,0.78937,0.18472,0.05357,0.50844,-1.12932,0.15077,-0.81024,-0.24487,-1.21406,-1.78552,0.69997],
    [1.381,0.19441,-0.98483,1.03087,-1.14882,2.64024,0.18933],
  ];

  class ImpactNet {
    constructor() {
      this.hop = Math.round(sampleRate / 375);
      this.scale = (sampleRate / 48000) ** 2;
      this.power = new Float32Array(8);
      this.high = new Float32Array(8);
      this.crest = new Float32Array(8);
      this.features = new Float32Array(18);
      this.hidden = new Float32Array(12);
      this.output = new Float32Array(6);
      this.reset();
    }

    reset() {
      this.power.fill(0);
      this.high.fill(0);
      this.crest.fill(0);
      this.sum = this.diff = this.peak = this.last = this.count = this.pending = 0;
      this.features.fill(0);
      this.hidden.fill(0);
      this.output.fill(0);
      this.strike = this.burst = this.before = 0;
      this.rest = 7; // Fill the history before judging the first waveform edge.
    }

    layer(offset, input, output) {
      for (let i=0; i<output.length; i++) {
        const row = impactWeights[offset+i];
        let value = row[input.length];
        for (let j=0; j<input.length; j++) value += input[j]*row[j];
        output[i] = Math.max(0, value);
      }
    }

    classify() {
      const {power, high, crest, features, hidden, output} = this;
      const p = Math.max(power[3], power[4]), h = Math.max(high[3], high[4]);
      // A sharp rise, then decay. Wait one more hop for a late attack.
      if (high[3] < .2*h || h < Math.max(1e-8, .004*p) || h < 2.4*Math.max(high[1], high[2], high[7])) return false;
      for (let j=0; j<8; j++) {
        features[j] = ratio(power[j], p);
        features[j+8] = ratio(high[j], h);
      }
      features[16] = ratio(h, p);
      features[17] = ratio(Math.max(crest[3], crest[4]), h);
      this.layer(0, features, hidden);
      this.layer(12, hidden, output);
      const row = impactWeights[18];
      let score = row[6];
      for (let i=0; i<6; i++) score += row[i]*output[i];
      // Some desk resonances decay more slowly than a mouse switch.
      // Require a quiet lead-in and a falling slope for three hops.
      const resonant = h > .025*p && h > 20*Math.max(high[1], high[2]) &&
        p > 14*Math.max(power[1], power[2]) && power[7] < .4*p &&
        high[5] > high[6] && high[6] > high[7] && high[7] < .14*h;
      return score > 2.59 || resonant;
    }

    // Independent of the render quantum. Return the onset relative to the
    // write head in the existing delay line, before the current block.
    observe(input, n) {
      let onset = this.pending;
      this.pending = 0;
      const {hop, scale, power, high, crest} = this;
      for (let i=0; i<n; i++) {
        const x = input[i], d = (x-this.last)**2;
        this.last = x;
        this.sum += x*x;
        this.diff += d;
        this.peak = Math.max(this.peak, d);
        if (++this.count < hop) continue;
        power.copyWithin(0, 1);
        high.copyWithin(0, 1);
        crest.copyWithin(0, 1);
        power[7] = this.sum/hop;
        high[7] = this.diff/hop*scale;
        crest[7] = this.peak*scale;
        this.count = this.sum = this.diff = this.peak = 0;
        if (this.rest) this.rest--;
        else if (this.classify()) {
          onset = 5*hop - i - 1;
          // On low-rate devices a single quantum can span the whole
          // transient. Repair it as soon as it reaches the delay line.
          if (onset < 2*hop) {
            this.pending = n + onset;
            onset = 0;
          }
          this.strike = Math.max(power[3], power[4]);
          this.burst = Math.max(high[3], high[4]);
          this.before = high[2];
          this.rest = 5;
        }
      }
      return onset;
    }
  }

  // tools/train-key-mask.py. Estimate the clean fraction in bins affected
  // by a confirmed click, including the first click in a quiet room.
  const keyWeights = [
    [0.36152,-0.61354,-0.29173,0.65138,0.5444,-0.4512,0.84336,-0.02047,0.04288,-1.1575,0.34244,-1.14995,-0.11784,0.38498],
    [-0.09365,-0.49583,-1.07584,0.57222,-0.31859,-0.6436,-0.06145,0.2104,-0.60417,0.18019,-0.23216,0.11978,-0.01291,0.87051],
    [-0.21316,-0.1094,0.89268,0.20531,0.45673,0.25348,0.97068,0.72729,-0.9807,-0.2647,-0.75713,-0.42929,-0.18722,-0.14477],
    [0.05196,1.84526,-0.20141,0.4711,-0.09831,-0.31799,0.21194,-0.06605,-0.21052,0.03016,0.0233,0.08996,0.06787,-0.54098],
    [0.05034,0.8002,0.10034,0.16506,0.83014,-0.00507,0.32307,2.31064,0.13583,0.2282,-0.10333,-0.11684,-0.12814,-0.39904],
    [-0.20514,0.95023,-0.15521,0.19611,-0.77149,1.71314,-0.20595,0.27427,0.17274,0.44312,0.02209,0.16906,-0.08878,0.21184],
    [-0.11061,0.35969,0.23294,0.04796,0.02633,-0.2021,-0.13917,0.85315,-0.51786,1.50701,-0.19131,-0.23631,-0.25447,-0.78391],
    [0.55017,-0.31344,-0.38393,0.32174,0.26612,-0.53281,-1.09546,0.09057,-1.28944,-0.222,-0.11093,-0.19707,0.1391,0.64091],
    [-1.03458,-0.35005,-0.27955,-0.31258,-0.71907,0.16069,0.44598,0.37928,-0.41013,0.24116,0.73602,-0.33567,0.112,0.6095],
    [-0.26877,-0.44223,0.27435,0.35972,-0.572,0.34431,1.37119,0.32965,0.10787,-0.06911,0.26838,0.4057,0.3591,0.08702],
    [-0.03521,0.76549,0.76089,-0.62542,-0.26192,-0.22472,-1.60597,-0.12502,0.04062,-0.18616,-0.27678,0.21732,0.14278,-0.99512],
    [0.29234,-0.7072,0.35424,-0.60757,-0.3159,0.02098,-0.28591,0.89644,-0.15303,0.93256,-0.6789,0.42506,-0.39158,0.45287],
    [0.67878,-0.1094,0.52738,0.75374,-1.09433,0.34772,-0.65554,0.37192,0.25874,-0.62078,-0.52117,0.52347,-0.03473],
    [0.5882,-0.18106,0.27219,1.31329,0.505,0.29036,-1.02269,-0.81301,-0.14368,-0.16932,-2.31529,0.45165,-0.23785],
    [0.68598,-1.04424,0.13908,0.40692,-0.6714,1.1215,-0.05301,1.17319,0.47127,-0.29126,-0.68861,-0.32212,-0.61495],
    [0.39275,-0.88232,0.39512,0.79105,-0.91419,0.44735,-0.20102,0.29483,0.81986,-0.30419,-0.82309,0.64792,-0.31253],
    [0.47837,-0.74212,0.45285,1.39433,-0.11455,-0.49976,-1.52304,0.42363,0.34879,-0.80836,-1.08588,0.52242,-0.23874],
    [0.70295,0.43299,0.98716,-1.23197,0.75225,-0.98993,0.64833,-1.05127,-1.2317,0.52528,1.23687,-0.3101,0.53637],
    [1.06058,1.16008,1.24094,0.78019,1.33499,-1.18144,-0.48726],
  ];

  const around = (x,i) => x[i-2]+x[i-1]+x[i+1]+x[i+2];

  // tools/train-clatter.py. Clean power fraction during repeated typing.
  const clatterWeights = [
    [-0.29218,0.27234,0.61258,-0.1676,0.18106,0.04848,1.2512,-0.53173,-0.25287,0.02256,0.35508,-0.34053,0.43322,0.26279,0.15129,0.2054,0.55218],
    [-0.12862,0.002,-0.11669,-0.55015,-0.80223,0.10139,-0.22081,0.07238,-0.11955,0.3469,0.62542,-0.80962,0.55541,-0.00513,0.38899,0.25796,1.04706],
    [-0.46038,-0.2463,-0.57213,0.0327,-0.17974,-0.00756,-1.9146,0.22802,0.56854,0.02236,-1.46889,-0.20266,-0.1894,-0.1658,0.04365,0.09969,-0.85492],
    [-0.13217,0.18993,0.62715,-0.06389,-0.63154,-0.32777,-0.50455,0.39001,-0.18154,-0.91598,-1.781,0.40074,0.06751,-0.21072,-0.01844,0.41512,-0.03228],
    [-0.63942,0.29233,0.22511,-0.64641,0.01394,-0.55322,-0.01403,-1.06164,-0.2063,0.03701,-0.32275,-0.25244,0.17421,-0.14977,-0.18109,0.03938,1.16275],
    [-0.14066,-0.14775,0.35221,0.10487,-0.11437,0.04334,0.36498,-0.2806,0.15296,0.11994,-0.89539,0.44559,-1.37807,0.43635,-0.13215,0.06722,0.04675],
    [-0.04105,-0.07628,0.3589,0.26635,-0.14053,0.01147,0.10077,1.38324,-0.04244,0.24395,-0.09223,2.4861,0.09376,0.0791,0.02984,0.07814,0.12208],
    [-0.30654,0.80404,0.26478,0.10827,0.09249,-0.05123,0.25127,-0.00714,-0.2344,1.23221,-0.99692,-0.24062,0.13202,-0.61686,0.05783,0.29334,0.6821],
    [-0.70711,-0.32395,0.23775,0.20312,0.19126,0.38546,0.3449,-1.31436,-0.0721,0.0015,0.21502,0.06956,1.74333,0.18175,0.02358,0.16915,-0.63223],
    [-0.51896,-0.31314,0.21364,0.14512,-0.09429,-0.13418,0.50099,0.79703,0.34005,-0.91136,0.27967,-1.04963,-0.46495,-0.0789,-0.04011,-0.27806,0.81581],
    [-0.12597,0.22561,-0.03366,-0.70161,1.45872,-0.20328,-0.12226,1.5266,0.52599,-0.12421,0.08482,0.73141,0.15978,0.03258,0.03712,-0.33207,0.40709],
    [-0.28901,-0.11994,0.44761,-0.027,-0.43657,0.21252,0.69447,-0.32844,0.06353,-0.09837,0.44999,1.36737,-0.3929,-0.1331,0.23208,0.26695,-0.57244],
    [0.68993,-0.23441,0.26371,1.28498,-0.7563,-0.07455,-0.40926,0.04183,-0.26432,-0.19747,0.32948,-0.11701,-0.50506,0.1017,-0.14327,0.1188,0.22723],
    [0.04921,0.57485,0.36349,-0.01644,3.18798,-0.58688,-0.13021,0.04053,-0.13934,-0.02485,0.04335,-0.53035,-0.10755,0.0312,-0.40479,0.04408,-0.68414],
    [-0.31625,0.058,-0.36848,0.26849,0.08399,0.17238,0.43655,-0.55091,0.0083,-1.03208,-0.45364,-0.07935,0.44877,-0.44002,0.07988,-0.02181,-0.13473],
    [0.56748,0.33816,-0.02845,0.06145,0.18232,1.03382,0.3437,-0.2614,-0.01368,-1.08401,-0.28989,-0.05981,-0.13953,0.16681,-0.00452,-0.15398,0.0858],
    [0.8799,-0.71915,0.22621,0.23855,-0.8938,-0.47991,0.81521,0.25961,-0.92596,0.7907,-0.0971,-1.03825,-0.3385,-1.40262,-0.76777,-0.28235,0.5531],
    [-0.40004,0.12503,-2.41013,0.54602,-0.31184,0.16704,-1.15273,0.58875,1.08255,0.37528,0.24752,0.09816,0.36557,0.22557,0.89712,0.50566,-0.77534],
    [-0.26043,-0.22939,-0.21635,-0.13225,-0.2075,0.12801,-0.14051,-0.20676,-0.22711,-0.02449,-0.01013,0.18609,-0.11801,0.01024,-0.04239,-0.18123,-0.22672],
    [0.25149,-1.10596,-0.8046,0.12291,0.60928,0.70878,-0.05234,-0.30381,0.1839,-0.22697,0.38694,0.57966,-1.30731,-1.73212,-0.13265,-0.50838,0.22852],
    [-0.21625,0.33932,-1.58673,0.60631,0.02148,0.97154,-0.38761,0.41182,-0.26754,0.01427,0.59258,0.52725,-0.09232,1.14997,0.58111,0.44598,-0.66267],
    [-1.18729,-0.07986,0.39708,-0.64146,-1.43885,0.64255,-0.07497,-0.03341,1.70713,0.56565,0.91753,-0.45444,-1.24558,1.68413,0.52636,-0.32798,-0.11867],
    [-0.31767,0.6431,-0.92488,0.76702,0.20445,0.65737,-0.62139,0.80048,-0.14722,-0.07796,1.05845,0.41083,0.10686,0.22439,-0.19807,0.07675,-0.38653],
    [-0.1026,-0.10623,-0.38996,0.96017,0.39469,0.40556,-0.0623,-0.47093,0.50031,-0.10258,1.02498,-0.0197,0.72974,0.18649,-0.27043,0.63599,-0.45194],
    [-1.29919,1.5174,-0.11475,-1.05181,0.72464,-1.93053,0.65445,0.82658,-0.47834],
  ];

  // Local 26→16→8→1 detector, generated by tools/train-switches.py.
  const switchWeights = [
    [-0.04891,-0.28506,-0.03496,-0.09529,0.23901,0.02832,-0.20083,-0.3586,-0.00114,-0.06747,-0.10115,0.03988,-0.10911,0.06548,0.40335,-0.09731,0.09635,-0.24269,0.03368,-0.04007,-0.0057,0.25238,-0.00509,0.12698,0.16031,1.1434,0.06755],
    [0.22751,0.22692,0.12217,-0.17939,-0.3513,-0.48686,-0.51874,-0.48753,-0.16866,-0.28785,-0.2774,-0.1662,0.14078,-0.18962,-0.10364,-0.00262,-0.04264,0.12511,0.22183,0.75375,0.16518,0.13719,0.04573,0.17438,-0.60514,0.61627,-0.72819],
    [-0.15549,-0.23706,-0.09412,0.07012,-0.15436,-0.01588,-0.22227,-0.37131,-0.2867,-0.17451,-0.22213,-0.2919,0.16722,0.08828,-0.00182,-0.12406,0.12444,-0.14261,0.23213,0.09593,-0.35354,0.05094,-0.10848,-0.00297,-0.02383,1.15676,0.17394],
    [-0.0337,-0.07093,0.09673,-0.00092,-0.16237,-0.19358,-0.06881,0.39432,0.00974,-0.14557,-0.26558,-0.45243,0.16458,-0.15748,-0.11928,-0.40428,-0.08077,0.17297,0.21296,0.27626,0.08622,-0.00082,0.04344,-0.06199,0.38418,1.23571,-0.03651],
    [0.33612,-0.44951,-0.26952,0.01508,0.27802,0.49539,0.30296,0.35509,0.00434,-0.37308,-0.00951,0.31661,0.05233,-0.32814,-0.56582,-0.18256,0.04197,-0.21709,-0.26142,0.07562,0.38798,-0.18251,-0.3079,-0.05392,0.04797,-0.38486,0.33047],
    [-0.28691,0.04011,0.12359,-0.14348,-0.24496,-0.30135,-0.46504,-0.43005,-0.02142,-0.21953,-0.47807,-0.6297,-0.04357,0.03628,-0.08713,0.03227,-0.02054,0.18742,0.07581,-0.17344,0.02312,0.06435,0.26837,0.22048,1.74976,-0.70948,-0.00279],
    [0.25429,0.04288,0.02457,0.05497,0.10758,-0.11361,-0.07926,0.00295,-0.08522,-0.16276,0.15605,-0.18034,-0.05422,0.05567,-0.06822,-0.27184,-0.09545,0.13329,0.03188,0.30158,0.21377,0.08959,-0.05762,0.01625,0.21452,1.03881,-0.04342],
    [-0.08752,0.40437,0.14993,0.13509,-0.01865,0.00914,-0.10633,0.60742,0.28774,-0.0608,0.01891,-0.15757,-1.4419,-0.3672,-0.15589,-0.05027,-0.04662,0.00899,-0.06152,0.41735,-0.06545,-0.21017,-0.17439,0.56236,-0.50549,0.0861,-1.54207],
    [0.08305,-0.18947,-0.10849,-0.03504,-0.00259,-0.21632,-0.37612,0.15643,-0.10082,-0.33022,-0.19484,-0.27227,0.09412,-0.18181,-0.25714,-0.24118,0.07005,0.10496,0.16788,0.15552,-0.14129,-0.22001,-0.07246,-0.02622,-0.02497,1.25875,-0.02961],
    [0.09289,0.0642,0.08843,0.16033,0.13484,0.08543,-0.03966,0.1351,-0.06085,0.02565,0.04366,-0.35325,0.14465,-0.19167,-0.42921,-0.53646,-0.02451,0.21753,0.415,1.51027,0.50394,0.41561,-0.04936,-0.39796,0.10304,-0.72854,0.7928],
    [0.07571,-0.17309,-0.15538,-0.2338,-0.30561,-0.2248,-0.18566,0.17812,-0.02539,-0.18469,0.14752,0.9967,-0.11207,0.19311,0.1094,0.03503,0.33428,0.35216,0.68899,0.39207,-0.40455,0.41363,-0.08331,1.30859,0.18198,-0.38195,0.73548],
    [-0.27638,-0.61797,-0.27848,0.00888,0.1619,0.02328,-0.40739,-0.59379,-0.40647,-0.46536,-0.33377,0.07705,0.26861,-0.17426,0.2678,0.25066,0.327,-0.20832,0.1864,-0.21638,-0.1758,-0.01102,-0.06083,0.38289,-0.2201,0.89057,0.17667],
    [-0.25378,-0.02489,-0.19401,-0.3225,-0.25797,0.17061,0.41378,0.23137,-0.15403,-0.10837,0.0419,-0.09896,-0.50385,-0.30702,0.40599,0.78505,1.49312,1.36415,0.82779,0.00134,-0.37743,-0.52533,-0.39328,0.3742,-0.40829,0.35944,0.3501],
    [0.13032,-0.11658,-0.16872,0.02874,0.27074,0.15952,0.03612,0.09546,0.06292,0.06863,-0.06984,-0.13662,0.4192,1.45019,1.39771,0.81474,0.04048,-0.17788,-0.10725,-0.54697,-0.08203,0.0248,0.10846,-0.00643,0.17519,-0.25589,0.90755],
    [-0.06405,0.11196,-0.14861,-0.17232,0.06175,0.02717,0.09957,0.31482,-0.05533,-0.23407,-0.18991,-0.31408,0.20471,-0.15648,-0.55572,-0.37179,0.18209,0.43344,0.16986,0.13024,0.0445,-0.23678,-0.21984,-0.06132,0.08307,0.76347,-0.25373],
    [-0.38023,-0.28935,0.08344,0.25298,0.27284,-0.04495,0.10518,0.15575,-0.01173,-0.03086,0.03714,0.1096,1.55745,0.26255,-0.09942,-0.26114,-0.32025,-0.02698,-0.00557,-0.25274,-0.09097,-0.05637,-0.18409,0.2822,-0.45425,1.43251,-1.08016],
    [0.2232,0.00549,0.25123,0.48744,-0.16165,-0.41603,0.36194,1.43559,0.4365,-0.39112,0.11818,0.05604,-0.80438,-1.35112,0.08855,-1.7018,0.0042],
    [0.13726,0.40399,0.09732,-0.1645,-0.08968,0.70972,-0.00517,-0.77428,-0.17594,0.89514,0.55199,0.10043,0.20838,1.00357,-0.25834,1.23158,0.23598],
    [0.05917,-0.45245,0.23753,0.43069,-0.13534,-0.60145,0.15777,1.17096,0.46354,-0.54409,-0.04053,0.24636,-0.37879,-0.61082,0.34045,-1.16911,0.22255],
    [0.16715,0.5531,-0.07562,-0.00228,0.17338,0.59287,0.20678,-0.98418,-0.23118,0.9326,0.66634,0.21794,0.23189,1.09419,-0.30422,1.33462,0.09438],
    [0.04014,-0.06816,0.05212,-0.09503,-0.09534,-0.12364,-0.10404,0.05828,-0.01519,0.06476,-0.04009,-0.04339,-0.0433,-0.17688,-0.07257,0.01847,-0.1045],
    [0.36022,-1.73218,0.52044,-0.01023,-0.39597,-0.95095,-0.07364,1.3173,0.2441,-0.89647,-1.20558,0.57097,-0.8065,-1.0349,-0.04294,-1.44991,0.40411],
    [0.28961,0.55809,0.06187,0.06003,0.15103,0.59757,0.01397,-0.83564,-0.18568,0.91513,0.48092,-0.03229,0.57533,0.88365,-0.23761,1.25541,0.07217],
    [0.31356,-0.17609,0.25958,0.47422,-0.62025,-0.17403,0.30201,0.82414,0.21476,-1.46345,-0.31155,-0.20135,-0.67568,-0.81994,0.07479,-1.65906,0.31253],
    [0.6661,-0.67231,0.55426,-0.86464,-0.19984,1.69342,-0.67515,0.92689,-0.34972],
  ];

  // A key can ring for much longer than its initial click. Estimate the
  // spectrum of repeated, unvoiced impacts from the same lookahead as
  // the speech mask. All state belongs to this microphone session.
  class Percussion {
    constructor(size) {
      this.step = sampleRate / size;
      this.hop = size / (2 * sampleRate);
      this.scale = 4 / (size * size);
      this.profile = new Float32Array(size/2+1);
      // Remember gains only, never replay audio from an earlier syllable.
      this.contour = new Float32Array(Math.ceil(1900/this.step));
      this.decay = Math.exp(-this.hop/.16);
      this.x = new Float32Array(16);
      this.envelope = new Float32Array(26);
      this.hidden = new Float32Array(16);
      this.output = new Float32Array(8);
      this.reset();
    }

    reset() {
      this.profile.fill(0);
      this.contour.fill(0);
      this.level = this.low = this.mid = this.count = 0;
      this.keys = this.thump = this.voice = this.stable = 0;
      this.last = this.match = this.lastKnock = -Infinity;
      this.clang = 0;
      this.snap = 0;
      this.impulse = false;
    }

    // Eight short blocks in this frame and four in the existing lookahead.
    // Compare the envelope of the waveform to that of its first difference.
    detect(net, delay, at) {
      const x = this.envelope, block = net.size/8;
      let last = delay[at], power = 0, high = 0, crest = 0;
      let slope = 0, sharpest = 0, total = 0;
      for (let k=0; k<12; k++) {
        let p = 0, d = 0, peak = 0, sharpness = 0;
        for (let i=0; i<block; i++) {
          const s = delay[at], delta = (s-last)*(sampleRate/48000);
          last = s;
          if (++at === delay.length) at = 0;
          p += s*s;
          d += delta*delta;
          peak = Math.max(peak, delta*delta);
          // A click concentrates changes of slope in just a few ms.
          // The first two samples do not yet define a second difference.
          const bend = delta-slope;
          if (k || i >= 2) sharpness += bend*bend;
          slope = delta;
        }
        total += sharpness;
        x[k] = p/block;
        x[k+12] = d/block;
        if (k < 8) {
          sharpest = Math.max(sharpest, sharpness);
          power = Math.max(power, x[k]);
          high = Math.max(high, x[k+12]);
          crest = Math.max(crest, peak);
        }
      }
      // The lookahead can rule out a sustained sound, never trigger a cut.
      this.impulse = sharpest > Math.max(1e-8,.0004*power)*block && total < 5.5*sharpest;
      if (high < 1e-9) return 0;
      for (let i=0; i<12; i++) {
        x[i] = ratio(x[i], power);
        x[12+i] = ratio(x[12+i], high);
      }
      x[24] = ratio(high, power);
      x[25] = ratio(crest, high);
      const confidence = net.predict(x, this.hidden, this.output, switchWeights);
      return Math.min(1, Math.max(0, (confidence-.33)/.57));
    }

    apply(net) {
      if (sampleRate < 32000) return;
      const {step, hop, scale, profile, x} = this;
      const {current, previous, future, result} = net;
      let bass = 0, nextBass = 0, prevBass = 0, low = 0, nextLow = 0, body = 0;
      let middle = 0, early = 0, late = 0, upper = 0, hiss = 0, air = 0;
      let prevLow = 0, earlyHiss = 0, nextHiss = 0, harmonic = 0;
      for (let i=1; i<current.length && i*step<16000; i++) {
        const hz = i*step, p = current[i]*scale;
        if (hz < 125) { bass += p; nextBass += future[i]*scale; prevBass += previous[i]*scale; }
        else if (hz < 340) { low += p; nextLow += future[i]*scale; prevLow += previous[i]*scale; }
        else if (hz < 1050) { body += p; harmonic = Math.max(harmonic,p); }
        else if (hz < 4500) {
          middle += p;
          if (hz > 2450) upper += p;
          early += previous[i]*scale;
          late += future[i]*scale;
        } else if (hz < 9000) { hiss += p; earlyHiss += previous[i]*scale; nextHiss += future[i]*scale; }
        else air += p;
      }
      const age = currentTime-this.last;
      if (age > 1.15 && (currentTime-this.match > .62 || age > 6)) this.count = 0;
      // Compare speech to the local keyboard level, not to the microphone gain.
      const floor = this.count ? Math.min(.00012, Math.max(2e-6,this.level*.31)) : 2e-5;
      const vowel = body > Math.max(floor, middle, .14*low, .26*bass) ||
        (low > Math.max(5*floor, 2.4*middle, 1.4*bass) && nextLow > 5*floor);
      // A quiet fundamental can continue through several louder key strikes.
      const audible = Math.min(low,prevLow,nextLow) > Math.max(1e-5, this.level*.022, bass*.28, 2.8*this.low);
      const steady = audible && Math.max(prevLow,nextLow) < low*2.7 && Math.min(prevLow,nextLow) > low*.37;
      this.stable = steady ? this.stable+hop : 0;
      const sustained = this.stable >= .018;
      this.voice = vowel || (this.count >= 3 && sustained) ? .044 : Math.max(0,this.voice-hop);
      const attack = middle > 1.8*early || middle > 1.8*late;
      const fricative = upper > .48*middle && low+body < .075*middle;
      // Keep sustained consonants out of the learned key profile.
      const hissBand = this.count >= 3 && Math.min(hiss,earlyHiss) > 4e-6 &&
        hiss > .14*middle && net.support >= 3;
      const click = !fricative && !hissBand && attack && middle > Math.max(1e-5, 1.2*body, low*.55, 3.2*hiss) &&
        air+hiss > .001*middle && air+hiss < middle*.42;
      // A falling edge and a rising edge can belong to the same click.
      if (click && !this.voice && currentTime-this.last > .025) {
        const weight = 1/Math.min(14, ++this.count);
        this.last = currentTime;
        this.match = -Infinity;
        if (this.count === 1 || !this.stable) this.low += weight*(low-this.low);
        this.level += weight*(middle-this.level);
        this.mid = 0;
        for (let i=1; i<profile.length-1; i++) {
          const p = .25*(current[i-1]+2*current[i]+current[i+1]);
          profile[i] += weight*(p-profile[i]);
          if (step*i >= 1050 && step*i < 4500) this.mid += profile[i];
        }
      }
      const learned = this.count >= 3;
      // During speech only renew the lifetime on a matching transient.
      // No new speech energy is added to the keyboard profile here.
      if (learned && this.voice && !fricative && attack && middle > this.level*.25 &&
          middle > 2*hiss && currentTime-this.match > .04) {
        let fit = 0;
        for (let i=Math.ceil(1050/step); i*step<4500; i++) fit += Math.sqrt(profile[i]*current[i]);
        if (fit*fit > .5*this.mid*middle/scale) this.match = currentTime;
      }
      const resonance = learned && !fricative && middle > Math.max(3e-6,hiss*2,body*.2) &&
        (attack || middle > low*.4);
      const matched = currentTime-this.match < .036;
      if (click || resonance || matched) this.keys = learned ? .20 : .11;
      else this.keys = Math.max(0,this.keys-hop);

      // A desk hit has a strong sub-bass onset. Avoid mistaking a clean
      // low fundamental for a knock by also requiring upper-band energy.
      // Check the adjacent band in the same frame. The start of a loud
      // vowel can spill into the bass bins before its pitch is visible.
      const risingBass = nextBass > 2*nextLow ? nextBass*.55 : 0;
      const knock = Math.max(bass,risingBass) > Math.max(.00012,2.4*low,5*body,4*prevBass);
      // Catch the leading edge inside the existing lookahead, while
      // sub-bass is still rising and speech energy is low.
      const imminent = nextBass > Math.max(.0003, 9*bass, 2*nextLow, 3*body) && middle < 4e-5;
      if ((knock || imminent) && middle > 3e-7) {
        this.thump = .18;
        this.lastKnock = currentTime;
      } else this.thump = Math.max(0,this.thump-hop);
      // Some desks resonate longer than the initial hit. Follow only a
      // near-pure bass decay, releasing as soon as speech bands return.
      const fading = currentTime-this.lastKnock < .32 && !this.voice &&
        body < 1e-5 && middle < 3e-6 && low < .00004 && hiss < 1e-6;
      if (currentTime-this.lastKnock < .36 && !this.voice && bass > Math.max(1e-6,2*low,4*body,10*middle)) {
        this.thump = Math.max(this.thump,hop);
      }
      // A metallic strike starts across bass and treble together. A sustained
      // "s" by itself must not arm the filter or extend its lifetime.
      const brightHit = this.thump && hiss > Math.max(.00035,4*earlyHiss) && air > .000025 &&
        middle > .00025 && low+bass > .00024;
      const metalOnset = this.thump && hiss > Math.max(1e-5, 6*earlyHiss) &&
        nextHiss > 2.5*hiss && middle > 6e-5 && low+bass > .0008 && air > .06*hiss;
      if (brightHit || metalOnset) this.clang = .38;
      else this.clang = Math.max(0,this.clang-hop);
      const metal = this.clang && hiss > Math.max(.06*body,3e-6) && air > .015*hiss &&
        middle > .12*hiss && middle > .00001;
      // Follow the last low ring only while both upper bands decay.
      // A returning vowel or a fresh attack cancels this cut.
      const ringTail = metal && !net.body && body < .0002 && bass > body &&
        middle < early && middle > late && hiss < earlyHiss && hiss > nextHiss;
      const nearby = this.keys || this.thump || metal || fading;
      // A quiet switch release can hide under a sustained "s". Check for
      // a separate midrange spike while the surrounding treble continues.
      const maskedClick = !net.sibilant && air > .38*hiss &&
        Math.min(earlyHiss,nextHiss) > Math.max(1e-6,.09*hiss) &&
        hiss > .13*middle && middle > 2.5*Math.max(1e-7,Math.min(early,late)) &&
        low+body < .4*middle;
      // A switch release produces a second transient after the strike.
      // On full-band mics require a matching midrange attack. When the
      // top octave is missing, also use the switch model on isolated clicks.
      const sinceStrike = net.strikeAge/sampleRate;
      const limited = air < .16*hiss;
      const release = sinceStrike > .025 && sinceStrike < .155 && low+body > middle &&
        hiss < .45*middle && hiss > Math.max(1e-7,7*Math.min(earlyHiss,nextHiss)) &&
        (limited || middle > 2*Math.min(early,late));
      const burst = limited && this.snap > .45 && low+body < .6*middle && hiss > .11*middle &&
        middle > 2.5*Math.max(1e-7,Math.min(early,late));
      // After a long hold the original press is no longer in the buffer.
      // Require treble relative to the midrange, but spare sustained hiss.
      const isolatedClick = this.impulse && (limited || low+body > middle) &&
        hiss > (limited ? .001 : .008)*middle && hiss < .8*middle;
      const switchClick = !net.sibilant && (burst || release || isolatedClick);
      // A quick second click can be buried in a sustained "s" or "sh".
      // Require treble on both flanks and a separate hint of an impact.
      const underHiss = (earlyHiss > 1.35*early || nextHiss > 1.35*late) &&
        hiss > Math.max(1e-6,.16*middle) && Math.min(earlyHiss,nextHiss) > .18*hiss &&
        (this.impulse || this.snap || (sinceStrike > 0 && sinceStrike < .15));
      if (!nearby && !this.snap && !maskedClick && !switchClick && !underHiss) {
        this.contour.fill(0);
        return;
      }
      for (let i=0; i<net.steady.length; i++) {
        net.steady[i] = Math.min(previous[i], current[i], future[i]);
      }
      const hissGuard = net.sibilant || air > .025*hiss ? 1.15 : 4.5;
      const consonant = fricative || hissBand || hiss > Math.max(.36*middle, 2e-6);
      const speech = consonant || (this.voice && (!this.thump || bass < 4*body));
      // Keep speech above the rumble if it spans both neighbouring frames.
      const consonantBand = this.thump && middle > .000035 && Math.min(early,late) > .00002;
      const isolatedKnock = this.thump && hiss < 1e-5 && middle < .0001 &&
        ((bass > 2*body && bass > 1.3*low) || this.thump > .14);
      // Friction spreads energy across the low mids after a bump.
      // Spare sustained pitch and strong harmonics, including in push-to-talk.
      const rub = this.thump && !metal && !sustained && !net.body && !net.sibilant &&
        bass > .25*body && body < .0004 && harmonic < .36*body && middle < .65*body &&
        low > .45*body && low < 5*body;
      const overlap = this.keys && learned && speech;
      const keyLevel = Math.min(1, middle/(this.level*.55+1e-10));
      const ringing = learned && !net.sibilant ? keyLevel*.92 : 0;
      const loudKey = Math.min(1, Math.max(0, (this.level-.00025)*5100));
      const broadHiss = net.sibilant || (hiss > .22*middle && Math.max(earlyHiss,nextHiss) > .15*hiss);
      // Look for tone energy above the learned key profile in all three
      // frames. Require more evidence outside an already recognised vowel.
      let carried = 0;
      if (this.keys && learned && !this.thump && !metal) {
        for (let i=Math.ceil(140/step); i*step<950; i++) {
          const peak = Math.min(current[i], previous[i], future[i]);
          carried += Math.max(0, peak-1.5*profile[i]);
        }
        const threshold = this.voice ? 0 : 2.2e-5;
        carried = Math.min(1, Math.max(0, carried*scale-threshold)/1e-5);
        // Restore between strikes. At the peak of a learned key, leave
        // the transient mask in control even if a vowel is still present.
        const strike = Math.min(1, middle/(this.level+1e-10));
        carried *= 1-.98*strike*strike;
      }
      const lowWeight = sustained ? .14 : .9;
      const highWeight = matched ? 18 : 9;
      if (overlap) {
        x[9] = ratio(middle/scale, this.mid);
        x[10] = ratio(middle/scale, early/scale);
        x[11] = ratio(middle/scale, late/scale);
        x[12] = ratio((low+body)/scale, middle/scale);
        x[13] = ratio(hiss/scale, middle/scale);
      }

      for (let i=0; i<result.length; i++) {
        const hz = step*i;
        let keep = 1, clean = 0;
        if (this.thump && bass > 2*body) {
          if (hz < 145) keep = .012;
          else if (hz < 240) keep = .12;
        }
        if (this.keys && learned) {
          // Preserve the low harmonics and sustained treble on either side of the impact.
          const noise = profile[i] * (hz < 1000 ? lowWeight : highWeight);
          const voiced = current[i] + .24*Math.min(previous[i],future[i]);
          const mask = voiced / (voiced + noise + 1e-12);
          const minimum = hz < 400 ? .77 : hz < 1000 ? .45 : consonant && hz > 2800 ? .85 : .025;
          if (overlap && i >= 2 && hz < 8000) {
            const local = around(current,i);
            x[0] = net.pitch[i];
            x[1] = ratio(current[i],profile[i]);
            x[2] = ratio(current[i],previous[i]);
            x[3] = ratio(current[i],future[i]);
            x[4] = ratio(current[i],local*.25);
            x[5] = ratio(local,around(profile,i));
            x[6] = ratio(local,around(previous,i));
            x[7] = ratio(local,around(future,i));
            x[8] = ratio(current[i],middle/(scale*net.size));
            x[14] = net.coherence[i];
            x[15] = ratio(net.steady[i],around(net.steady,i)*.25);
            clean = net.predict(x, net.a, net.b, clatterWeights);
            // A stronger new peak on a matched strike needs a deeper cut.
            // Ease the static profile for bins with very clear speech.
            const weight = matched && hz > 620 && hz < 4500 ?
              Math.min(1, .14 + .6*previous[i]/(current[i]+1e-10)) : 1;
            const restored = mask + (1-mask)*clean**8*.6;
            keep *= Math.max(minimum, hz < 400 ? mask : restored*clean*clean*weight);
          } else keep *= Math.max(minimum,mask);
          if (overlap && !this.thump && hz >= 500 && hz < 8000) {
            // A key adds a narrow peak to an ongoing vowel. Give one-sided
            // syllable onsets partial support and spare sustained sibilants.
            const flank = Math.min(previous[i],future[i]) + .10*Math.max(previous[i],future[i]);
            const spike = Math.max(0, 1-flank/(1.1*current[i]+1e-10));
            const expected = 80*profile[i];
            const match = expected/(current[i]+expected+1e-10);
            const strength = hz > 4400 && net.sibilant ? .245 : .98;
            keep *= 1-strength*keyLevel*spike*match;
          }
          if (speech && !this.thump && hz < 1050) {
            // Below 1 kHz, keep harmonics that span both neighbours.
            // Attenuate isolated peaks only where the key profile agrees.
            const flank = Math.min(previous[i],future[i]);
            const stable = Math.min(1, 2*flank/(current[i]+1e-10));
            const support = current[i]/(current[i]+profile[i]*(matched ? 20 : 4)+1e-10);
            const confidence = Math.max(stable, Math.min(1,support*1.45));
            keep = Math.max(keep,stable*Math.min(1,support*1.6)) * (.14 + .86*confidence);
          }
        }
        if (nearby && !speech && (!consonantBand || hz < 650)) keep *= this.thump ? .003 : .018;
        if (metal || metalOnset) {
          keep *= hz > 1000 ? .014 : (ringTail || body < 2*middle) ? .042 : .55;
        }
        // Two masks can both suppress the same quiet syllable. Limit the
        // combined loss on continuous tones without opening the voice gate.
        if (carried && hz >= 140 && hz < 950) {
          const flank = Math.min(previous[i],future[i]);
          const confidence = Math.min(1, (flank+current[i])/(profile[i]*6+1e-10),
            2.2*flank/(current[i]+1e-10));
          const restore = confidence*carried;
          result[i] = Math.max(result[i], restore);
          keep = Math.max(keep, restore);
        }
        if (isolatedKnock) keep *= .016;
        if (rub) keep *= .26;
        // Suppress new peaks even on the very first click. Low harmonics
        // and sustained sibilants must survive a click on top of speech.
        if (this.snap && hz > 470) {
          const flank = Math.min(previous[i], future[i]) + .022*Math.max(previous[i], future[i]);
          const peak = Math.max(0, 1 - 1.1*flank/(current[i]+1e-10));
          const depth = hz < 820 ? .62 : hz > 3200 && (broadHiss || fricative) ? .27 : .99;
          const tail = hz > 680 ? ringing*profile[i]*8/(profile[i]*8+current[i]+1e-10) : 0;
          keep *= 1 - this.snap*depth*Math.max(peak,tail);
        }
        if (hz >= 85 && hz < 8000 && !this.thump && !metal) {
          const continuous = Math.max(0,net.coherence[i]);
          const p = current[i], min = net.steady[i], ref = profile[i]+1e-10;
          // Protect sustained consonants while cutting the short click.
          if (hz > 810 && !broadHiss && this.snap) {
            keep *= 1-.95*this.snap*(1-continuous);
          }
          // Only recover low harmonics through a strike when a vowel is already present.
          if (hz < 480 && this.voice && carried && continuous > .24) {
            const balance = Math.min(1,1.8*min/(p+1e-10));
            const harmonic = Math.min(1, min/(2*ref));
            const tone = Math.min(1,(continuous+balance*.4)*harmonic*1.62);
            keep = Math.max(tone,keep);
            result[i] = Math.max(result[i],tone);
          }
          if (overlap && !net.sibilant && i >= 2 && min < p*.85 && ref > 1e-9) {
            const noiseScore = (1-clean)*(1-continuous*.55)*(1-min/(p*.9+1e-10));
            keep *= 1-.93*keyLevel*noiseScore;
            if (hz < 400) {
              const spike = Math.max(0,1-1.65*min/(p+1e-10));
              keep *= 1-.98*loudKey*keyLevel*spike;
            }
            if (hz < 1000) keep *= 1-.62*(1-continuous)*keyLevel*Math.min(1,3*ref/(p+1e-10));
          }
        }
        if ((maskedClick || switchClick) && hz > (switchClick ? 580 : 620) && hz < 8300) {
          const side = Math.min(previous[i],future[i]) + .015*Math.max(previous[i],future[i]);
          keep *= 1-.96*Math.max(0, 1-(switchClick ? 1.32 : 2)*side/(current[i]+1e-10));
        }
        if (underHiss && hz > 620 && hz < 3800) {
          // Pool neighbouring bins so a moving speech peak does not
          // look like three separate impulses. Leave the treble intact.
          const a = previous[i-1]+previous[i]+previous[i+1];
          const b = future[i-1]+future[i]+future[i+1];
          const side = Math.min(a,b)+.08*Math.max(a,b);
          const here = current[i-1]+current[i]+current[i+1];
          keep *= 1-.97*Math.max(0,1-hissGuard*side/(here+1e-10));
        }
        result[i] *= keep;
        // A series of short strikes can drive independent masks to zero
        // on alternating frames. Bridge only energy present on both sides.
        if (hz < 90 || hz >= 5200) continue;
        const prior = i < this.contour.length ? this.contour[i] : 0;
        if (learned && this.keys && !this.thump && !metal) {
          const min = net.steady[i], strength = min/(current[i]+1e-10);
          const phase = Math.max(0,net.coherence[i]);
          // Keep consonants only during a vowel, below the strength of a new strike.
          if (this.voice && hz > 700) {
            const above = Math.min(1,min/(.16*profile[i]+2e-8/scale));
            const stable = Math.min(1,1.4*strength)*Math.min(1,.5+.9*phase);
            result[i] = Math.max(result[i],.64*above*stable*(1-.65*keyLevel));
          }
          if (prior && (this.voice || net.support >= 2 || this.stable)) {
            const above = Math.min(1, min/(1.25*profile[i]+6e-7/scale));
            const stable = Math.min(1, 1.2*strength+.34*phase);
            const support = above*stable*Math.min(1,.4+phase);
            const strike = keyLevel*(1-phase);
            result[i] = Math.max(result[i], Math.min(1,1.25*prior*support*(1-.55*strike)));
          }
        }
        if (i < this.contour.length) {
          this.contour[i] = Math.max(prior*this.decay,.85*result[i]+.15*prior);
        }
      }
    }
  }

  class SpeechMask {
    constructor(size) {
      this.size = size;
      const bins = size/2 + 1;
      this.band = new Uint8Array(bins);
      this.pitch = new Float32Array(bins);
      this.current = new Float32Array(bins);
      this.previous = new Float32Array(bins);
      this.future = new Float32Array(bins);
      // Three half-overlapping spectra, no extra FFT or audio buffering.
      const count = Math.min(bins, Math.ceil(8000*size/sampleRate)+2);
      this.prevRe = new Float32Array(count);
      this.prevIm = new Float32Array(count);
      this.nextRe = new Float32Array(count);
      this.nextIm = new Float32Array(count);
      this.coherence = new Float32Array(count);
      this.steady = new Float32Array(count);
      this.beforeTap = new Float32Array(bins);
      this.desk = new Percussion(size);
      this.firstHigh = Math.ceil(13500 * size / sampleRate);
      this.lastHigh = Math.min(bins, Math.ceil(24000 * size / sampleRate));
      this.decay = Math.exp(-140 * size / (2 * sampleRate));
      this.ahead = new Float32Array(3);
      this.mask = new Float32Array(bins);
      this.result = new Float32Array(bins);
      this.energy = new Float32Array(3);
      this.past = new Float32Array(3);
      this.ambient = new Float32Array(3);
      this.x = new Float32Array(18);
      this.a = new Float32Array(16);
      this.b = new Float32Array(8);
      this.keyInput = new Float32Array(13);
      this.keyA = new Float32Array(12);
      this.keyB = new Float32Array(6);
      for (let k=0; k<bins; k++) {
        const f = k * sampleRate / size;
        this.band[k] = f < 350 ? 0 : f < 3300 ? 1 : 2;
        this.pitch[k] = Math.log2(1 + f / 250) / 3 - 1;
      }
      this.reset();
    }

    reset(silentFrame = false) {
      this.previous.fill(0);
      this.current.fill(0);
      this.future.fill(0);
      this.prevRe.fill(0);
      this.prevIm.fill(0);
      this.nextRe.fill(0);
      this.nextIm.fill(0);
      this.coherence.fill(0);
      this.steady.fill(0);
      this.beforeTap.fill(0);
      // Some input devices insert exact zeros between key presses. Keep
      // only the short-lived estimate, never across mute or device reset.
      if (silentFrame) {
        this.desk.clang = this.desk.stable = this.desk.voice = this.desk.keys = this.desk.thump = 0;
        this.desk.contour.fill(0);
      } else this.desk.reset();
      this.tap = this.remaining = 0;
      this.ahead.fill(0);
      this.past.fill(0);
      this.mask.fill(1);
      this.support = this.strong = this.body = this.sibilant = 0;
      this.strikeAge = Infinity;
      this.underVoice = false;
      this.keyInput.fill(0);
      this.keyA.fill(0);
      this.keyB.fill(0);
    }

    layer(input, output, first, model) {
      for (let j=0; j<output.length; j++) {
        const row = model[first+j];
        let value = row[input.length];
        for (let i=0; i<input.length; i++) value += input[i]*row[i];
        output[j] = Math.max(0, value);
      }
    }

    predict(input, a, b, model) {
      this.layer(input, a, 0, model);
      this.layer(a, b, a.length, model);
      const row = model[a.length+b.length];
      let y = row[b.length];
      for (let i=0; i<b.length; i++) y += row[i]*b[i];
      return 1 / (1 + Math.exp(-y));
    }

    // Use the same three spectra as the speech mask. A transient may have
    // little high end after device filtering. Neighbouring bins still reveal
    // the brief surge, while ongoing speech has support on both sides.
    suppressKey(total) {
      const age = this.strikeAge/sampleRate;
      this.strikeAge += this.size/2;
      if (age < -.009 || age > .030 || sampleRate < 32000) return;
      const {keyInput:x, previous, current, future, energy, size, result} = this;
      let early = 0, late = 0;
      for (let i=0; i<current.length; i++) {
        early += previous[i];
        late += future[i];
      }
      x[1] = age/.02;
      x[8] = ratio(total, early);
      x[9] = ratio(total, late);
      for (let j=0; j<3; j++) x[10+j] = ratio(energy[j], total);
      const end = Math.min(current.length-2, Math.ceil(12500*size/sampleRate));
      for (let i=2; i<end; i++) {
        const local = around(current,i);
        x[0] = this.pitch[i];
        x[2] = ratio(current[i], total/size);
        x[3] = ratio(current[i], previous[i]);
        x[4] = ratio(current[i], future[i]);
        x[5] = ratio(current[i], local*.25);
        x[6] = ratio(local, around(previous,i));
        x[7] = ratio(local, around(future,i));
        const keep = this.predict(x, this.keyA, this.keyB, keyWeights);
        const hz = i*sampleRate/size;
        const strength = hz < 210 ? .32 : hz > 3000 && this.sibilant ? .16 : .87;
        // A new, falling midrange peak under an established voice is often
        // the key housing ringing. Follow the network's estimate there.
        // For onsets and sustained harmonics require stronger evidence.
        const ringing = (this.underVoice || this.sibilant) && age > 0 && hz < 2500 &&
          previous[i] < .6*current[i] && future[i] < current[i];
        const cut = ringing ? 1-keep**4 : Math.max(0, 1-5*keep);
        result[i] *= 1-strength*cut;
      }
    }

    canBridge(active) {
      // Friction following a knock can light up several speech bins.
      // Only demand extra evidence when opening a new phrase.
      return this.support >= 3 && (active || !this.desk.thump || this.body > 0 || this.sibilant > 0);
    }

    hasSpeech(power) {
      // Reject a narrow, quiet resonance under a much louder key strike.
      return (this.sibilant >= 2 && this.energy[2] > 2*this.energy[1]) ||
        (this.body >= 2 && this.energy[1] > .012 * power * this.size ** 2);
    }

    // A loud consonant can hide a key from the time-domain detector.
    // A brief rise far above the speech bands reveals its broadband attack.
    // Only use this evidence after learning the user's keyboard in pauses.
    detectTap(floor) {
      const {current, previous, future, firstHigh, lastHigh, size} = this;
      if (lastHigh - firstHigh < 16) return;
      let wide = 0, later = 0, early = 0, room = 0;
      for (let i=firstHigh; i<lastHigh; i++) {
        wide += current[i];
        early += previous[i];
        later += future[i];
        room += floor[i];
      }
      this.tap *= this.decay;
      if (wide > Math.max(6*room, size*size*2e-7) && (wide > 1.8*later || wide > 4*early)) {
        if (!this.remaining) this.beforeTap.set(previous);
        this.tap = Math.max(this.tap, wide / (lastHigh-firstHigh));
        this.remaining = sampleRate * .032;
      } else {
        this.remaining = Math.max(0, this.remaining - size/2);
      }
    }

    trackPhase(real, imag) {
      const {prevRe,prevIm,nextRe,nextIm,current,previous,future,coherence} = this;
      for (let i=0; i<coherence.length; i++) {
        // A steady sinusoid advances by the same phase on both sides.
        // Evaluate Re(previous * future * conj(current)^2) without atan2.
        const a = prevRe[i]*nextRe[i] - prevIm[i]*nextIm[i];
        const b = prevRe[i]*nextIm[i] + prevIm[i]*nextRe[i];
        const r = real[i], s = imag[i];
        coherence[i] = 2*(a*(r*r-s*s)+2*b*r*s)/(current[i]*(previous[i]+future[i])+1e-20);
        prevRe[i] = r;
        prevIm[i] = s;
      }
    }

    apply(real, imag, floor, gain, key, impact, isolated, keys) {
      const {size, band, current, previous, mask, result, energy, ambient, past, x} = this;
      energy.fill(0);
      ambient.fill(0);
      for (let i=0; i<current.length; i++) {
        current[i] = real[i]*real[i] + imag[i]*imag[i];
        energy[band[i]] += current[i];
        ambient[band[i]] += floor[i];
      }
      this.trackPhase(real, imag);
      // Avoid colouring clean input and wait for an actual room estimate.
      const total = energy[0] + energy[1] + energy[2];
      if (ambient[0] + ambient[1] + ambient[2] < size * size * 5e-8) {
        this.tap = this.remaining = 0;
        this.support = this.strong = this.body = this.sibilant = 0;
        this.result.set(gain);
        this.suppressKey(total);
        this.desk.apply(this);
        this.current = previous;
        this.previous = current;
        return this.result;
      }
      if (keys) this.detectTap(floor);
      else this.tap = this.remaining = 0;
      // Relative level, spectral shape, three bands against the room and
      // against both neighbouring frames. See examples() in train-voice.py.
      x[5] = ratio(total, .0001 * size * size);
      x[6] = ratio(energy[2], total);
      x[7] = ratio(energy[0], total);
      for (let j=0; j<3; j++) {
        x[8+j] = ratio(energy[j], ambient[j]);
        x[11+j] = ratio(energy[j], past[j]);
        x[15+j] = ratio(energy[j], this.ahead[j]);
        past[j] = energy[j];
      }
      const end = Math.min(current.length - 3, Math.ceil(11250 * size / sampleRate));
      let harmonics = 0, middle = 0;
      for (let i=0; i<end; i++) {
        const near = (current[Math.max(0,i-3)] + current[Math.max(0,i-2)] + current[i+2] + current[i+3]) / 4;
        x[0] = this.pitch[i];
        x[1] = ratio(current[i], floor[i]);
        x[2] = ratio(current[i], previous[i]);
        x[3] = ratio(current[i], near);
        x[4] = ratio(current[i], total / size);
        x[14] = ratio(current[i], this.future[i]);
        const target = .18 + .82 * this.predict(x, this.a, this.b, weights);
        mask[i] += (target - mask[i]) * (target > mask[i] ? .95 : .7);
        if (mask[i] > .74 && current[i] > Math.max(3*floor[i], size*size*5e-9)) {
          harmonics++;
          if (band[i] === 1) middle++;
        }
      }
      this.support = harmonics >= 10 ? this.support + 1 : 0;
      // Check the next window as well. A resonating key tends to die away
      // quickly or concentrate most of its energy in just a few bins.
      const full = middle >= 8 && harmonics >= 15 && energy[1] > 5*ambient[1] &&
        energy[2] > .004*energy[1] && energy[2] < energy[1] && this.ahead[1] > .45*energy[1];
      this.body = full ? this.body + 1 : 0;
      // Quiet "s" and "sh" can be well below the broadband fan + key
      // threshold. Require sustained treble on both sides of this frame.
      const hiss = harmonics >= 18 && energy[2] > .5*energy[1] &&
        energy[2] > Math.max(3.2*ambient[2], size*size*1e-6) && this.ahead[2] > .4*energy[2];
      this.sibilant = hiss ? this.sibilant + 1 : 0;
      this.strong = harmonics >= 28 && energy[1] > energy[0] && energy[2] > total * .007 &&
        total > 7*(ambient[0]+ambient[1]+ambient[2]);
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
        if (this.remaining && i * sampleRate / size > 200) {
          // Subtract the short broadband click and the learnt key resonances.
          // Preserve energy that was already present before the attack.
          const scale = 5 + 100*Math.max(0, keys[i]/size - 2);
          const cut = 1 - scale*this.tap / (current[i] + .25*previous[i] + 1e-10);
          const prior = Math.sqrt(1.4*this.beforeTap[i] / (current[i] + 1e-10));
          result[i] *= Math.min(1, Math.max(.15, prior, cut));
        }
      }
      this.suppressKey(total);
      this.desk.apply(this);
      this.current = previous;
      this.previous = current;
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
      this.isolated = false;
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

    preview(delay, next) {
      // The current window starts at the oldest sample of the 40 ms
      // delay. Its next half-overlapping neighbour fits in the same ring.
      const {size, real, imag, neural} = this;
      let at = (next + size/2) % delay.length;
      for (let i=0; i<size; i++) {
        real[i] = delay[at] * this.window[i];
        if (++at === delay.length) at = 0;
      }
      imag.fill(0);
      this.fft(-1);
      neural.ahead.fill(0);
      for (let i=0; i<neural.nextRe.length; i++) {
        neural.nextRe[i] = real[i];
        neural.nextIm[i] = imag[i];
      }
      for (let i=0; i<neural.future.length; i++) {
        neural.future[i] = real[i]*real[i] + imag[i]*imag[i];
        neural.ahead[neural.band[i]] += neural.future[i];
      }
    }

    process(learn, delay, next) {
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
      if (this.neural) {
        this.preview(delay, next);
        const desk = this.neural.desk;
        desk.snap = sampleRate >= 32000 ? desk.detect(this.neural, delay, next) : 0;
      }
      let energy = 0;
      for (let i = 0; i < size; i++) {
        const value = input[(i + position) & (size - 1)] * this.window[i];
        energy += value * value;
        real[i] = value;
      }
      if (energy < 1e-13) {
        if (this.neural) {
          // A click can already be in the lookahead while this frame is silent.
          const age = this.neural.strikeAge;
          this.neural.reset(true);
          this.neural.strikeAge = age + size/2;
        }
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
      const voicedImpact = impact && this.neural && !this.isolated;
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
          if (p > cap) {
            // Spare changing harmonics that continue into the next window.
            const transient = voicedImpact ? Math.min(1, Math.max(0, (.95-this.neural.future[i]/p)/.3)) : 1;
            gain[i] *= 1 - impact*transient*(1-Math.sqrt(cap/p));
          }
        }
        // Preserve the fundamental and previously present harmonics.
        // Subtract only peaks above the broadband power of a flat impulse.
        if (key && i * sampleRate / size > 230) {
          const estimate = key * Math.max(0, this.keys[i] - size);
          gain[i] *= Math.max(.22, 1 - estimate / (p + 0.7 * this.reference[i] + 1e-10));
        }
        // Between key-down and key-up the impact may never reach zero.
        if (impact < .55) this.reference[i] += .45 * (1-impact) * (p - this.reference[i]);
      }
      this.impact = Math.max(0, this.impact - size / 2);
      if (this.shake > sampleRate*.28) {
        gain[0] *= .1;
        gain[1] *= .28;
      }
      if (this.neural) {
        gain = this.neural.apply(real, imag, floor, gain, key, impact, this.isolated, this.hits >= 3 && this.keys);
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

    sample(x, learn, delay, next) {
      const i = this.position;
      const value = this.output[i];
      this.output[i] = 0;
      this.input[i] = x;
      this.position = (i + 1) & (this.size - 1);
      if (this.position % (this.size / 2) === 0) this.process(learn, delay, next);
      return value;
    }
  }

  // Pitch alone also matches motors. Track a quiet peak that stays in the
  // same FFT bins, with little energy in the upper speech harmonics.
  class RoomTone {
    reset() {
      this.centre = this.duration = this.missed = 0;
      this.level = -100;
      this.knownUntil = this.knownCentre = this.knownLevel = 0;
    }

    observe(filter, seconds) {
      const {power,size} = filter, step = sampleRate / size;
      let total = 0, upper = 0, peak = 1;
      for (let k=1; k<power.length; k++) {
        total += power[k];
        if (k*step < 500 && power[k] > power[peak]) peak = k;
        if (k*step > 670) upper = Math.max(upper,power[k]);
      }
      const band = power[peak-1] + power[peak] + power[peak+1];
      const level = db(4 * total / (size*size));
      // Avoid learning a clean note or a vowel with prominent overtones.
      if (level < -63 || level > -30 || band < .6*total || band > .99*total || upper > .006*total) {
        // A single noisy frame must not restart learning a known motor.
        this.missed += seconds;
        if (this.missed > .045) this.duration = 0;
        return;
      }
      this.missed = 0;
      const centre = step * (peak + (power[peak+1] - power[peak-1]) / band);
      if (centre < 108) {
        this.duration = 0;
        return;
      }
      if (!this.duration || Math.abs(centre-this.centre) > 15 || Math.abs(level-this.level) > 6) {
        this.centre = centre;
        this.level = level;
        this.duration = 0;
      }
      this.level += .18 * (level-this.level);
      this.duration = Math.min(1,this.duration + seconds);
      // Reconfirm a recently learned fan between words. Only retain its
      // level and frequency, and still require several matching frames.
      if (currentTime < this.knownUntil && this.duration >= .12 &&
          Math.abs(centre-this.knownCentre) < 6 && Math.abs(level-this.knownLevel) < 2) {
        this.duration = Math.max(.32,this.duration);
      }
      if (this.duration >= .32) {
        this.knownCentre = this.centre;
        this.knownLevel = this.level;
        this.knownUntil = currentTime+4;
      }
    }
  }

  // Keep the room estimate separate from the fast onset detector. Consume
  // quiet frames in batches so one key or the end of a word can't move it.
  const quietSpeechDb = -51;
  class VoiceCalibration {
    reset() {
      this.threshold = -47;
      this.seconds = this.total = this.direction = 0;
      this.peak = -100;
      this.loud = this.quieter = this.target = 0;
      this.spoken = false;
    }

    room(floor, elapsed) {
      this.total += floor*elapsed;
      this.seconds += elapsed;
      if (this.seconds < .24) return;
      const desired = Math.max(-48,Math.min(-23,this.total/this.seconds + 10));
      this.total = this.seconds = 0;
      const difference = desired-this.threshold;
      const direction = Math.abs(difference) < 2.5 ? 0 : Math.sign(difference);
      // Require agreement over two windows. Follow a large rise faster
      // than a drop so a short pause can't turn up the sensitivity.
      if (direction === this.direction && direction) {
        this.threshold += Math.round(Math.max(-2,Math.min(6,difference*.55)));
      }
      this.direction = direction;
    }

    voice(signal, elapsed, soft) {
      // Follow the louder syllables, not every dip between them. A real
      // change of distance or a quiet answer can bypass the slow release.
      this.quieter = signal < this.peak-8 ? this.quieter + elapsed : 0;
      if (soft || this.quieter > .18) {
        this.peak = signal;
        this.quieter = 0;
      }
      this.peak = Math.max(signal,this.peak - elapsed*2);
      const desired = Math.max(-12,Math.min(6,-21-this.peak));
      if (Math.abs(desired-this.target) > 1.5 || soft) this.target = Math.round(desired);
      return this.target;
    }
  }

  registerProcessor('mortcord-mic', class extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.delay = new Float32Array(Math.round(sampleRate * 0.04));
      this.smoothed = new Float32Array(this.delay.length);
      this.filter = new NoiseFilter();
      this.roomTone = new RoomTone();
      this.calibration = new VoiceCalibration();
      this.tone = new ToneFilter();
      this.mains = new Mains();
      this.slopes = new Float32Array(Math.max(2,Math.round(sampleRate*.016/128)));
      this.attack = 1 - Math.exp(-1 / (sampleRate * 0.003));
      this.release = 1 - Math.exp(-1 / (sampleRate * 0.009));
      this.recover = 1 - Math.exp(-1 / (sampleRate * .072));
      this.frame = new Float32Array(128);
      this.count = 0;
      const configure = data => {
        // A delayed native PTT heartbeat can arrive after local expiry.
        // Never replay the old input ring when reopening the microphone.
        if (data.enabled && this.params?.enabled === false) data.reset = true;
        if (data.reset || !data.noise) this.ringLeft = this.ringNow = this.ringPrev = 0;
        if (data.neural && data.noise) {
          this.filter.neural ??= new SpeechMask(this.filter.size);
          this.impulses ??= new ImpactNet();
          if (data.reset) {
            this.filter.neural.reset();
            this.impulses.reset();
          }
        } else this.filter.neural = this.impulses = null;
        if (data.reset || data.tone !== this.params?.tone) this.tone.reset(data.tone);
        this.colour = this.tone.active;
        if (data.reset) {
          this.delay.fill(0);
          this.smoothed.fill(0);
          this.filter.reset();
          this.roomTone.reset();
          this.calibration.reset();
          this.keyUntil = this.air = this.refractory = 0;
          this.lastDiff = this.firstPower = this.secondPower = 0;
          this.frame.fill(0);
          this.mains.reset();
          this.slopes.fill(0);
          this.motion = this.slopeIndex = 0;
          this.position = this.hold = this.volume = this.power = 0;
          this.grace = this.plosive = 0;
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
      // Reconstruct only very stable vowels. A less exact match is still
      // useful for gating, but repeating it would distort a changing syllable.
      const minimum = this.impulses ? .98 : .9;
      let dip = false, best = before ? minimum : .65, period = 0;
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

    // Refine a known pitch on either side of the preceding 10 ms. Use
    // sub-sample timing so rounding errors don't grow with every cycle.
    pitchLag(end, width, period) {
      const step = Math.max(1, Math.round(sampleRate / 8000));
      const radius = Math.max(2, Math.round(period*.022)), start = end-width;
      let best = .965, lag = 0;
      for (let d=Math.max(1,period-radius); d<=Math.min(start,period+radius); d++) {
        const score = this.correlation(start, end, step, d);
        if (score > best) { best = score; lag = d; }
      }
      if (!lag || lag+1 > start) return period;
      const left = this.correlation(start, end, step, lag-1);
      const right = this.correlation(start, end, step, lag+1);
      if (left === null || right === null || best <= left || best <= right) return period;
      return lag + .5*(left-right)/(left-2*best+right);
    }

    // Look ahead inside the existing pre-roll. Only soften a sharp treble
    // attack if it has also decayed within 12–15 ms. Leave sustained sounds alone.
    suppressClick(input, n, high, bright, power) {
      if (this.ringLeft) this.removeRing(this.position + this.delay.length - n, n);
      const onset = this.impulses?.observe(input, n);
      // The wideband detector has a more precise onset for bright keys.
      // Use the short-window model for softer or band-limited impacts.
      const wide = this.burst && this.burst > this.strike*.15 && high < this.burst*.12;
      if (onset > 0 && !wide && currentTime >= this.refractory && high < this.impulses.burst*.4) {
        this.duration = onset;
        this.burst = this.impulses.burst;
        this.strike = this.impulses.strike;
        this.beforeClick = this.impulses.before;
        this.soften(power < this.strike*.42, high);
        this.burst = 0;
        this.refractory = currentTime+.012;
        return;
      }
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
          // A resonant first keystroke can still carry substantial bass
          // after the treble attack. Check its decay before accepting pitch.
          this.soften(power < this.strike * .2, high);
          if (!this.hold && power < this.strike*.5 && this.burst > 1e-5) {
            this.keyUntil = Math.max(this.keyUntil, currentTime+.075);
          }
          this.refractory = currentTime+.012;
        }
        this.burst = 0;
      }
      this.duration += n;
    }

    // Fit only the learned mechanical resonance to the difference from
    // the preceding pitch cycle. A vowel near the same frequency cancels
    // in the difference. Skip broadband or poorly matched transients.
    fitRing(start, period, count, attack) {
      const {size, keys} = this.filter, {delay} = this;
      let peak = Math.ceil(300 * size / sampleRate);
      for (let k=peak+1; k*sampleRate < 930*size; k++) if (keys[k] > keys[peak]) peak = k;
      const a = keys[peak-1], b = keys[peak], c = keys[peak+1];
      if (b < size*2 || b <= a || b <= c) return;
      const omega = 2*Math.PI * (peak + .5*(a-c)/(a-2*b+c)) / size;
      const step = Math.max(1, Math.round(sampleRate / 16000));
      const firstFit = Math.round(.0054*sampleRate);
      let energy = 0, front = 0, u = 0, v = 0, ss = 0, cc = 0, sc = 0;
      for (let j=firstFit; j<count; j+=step) {
        const x = delay[(start+j)%delay.length] - delay[(start+j%period-period)%delay.length];
        const t = j-count, scale = Math.exp(-85*t/sampleRate);
        const s = scale*Math.sin(omega*t), c = scale*Math.cos(omega*t);
        energy += x*x;
        if (2*j < firstFit+count) front += x*x;
        u += s*x; v += c*x; ss += s*s; cc += c*c; sc += s*c;
      }
      // Require a falling residual of plausible strength relative to
      // the attack, and most of its energy explained by this one tone.
      const ratio = energy*step / ((count-firstFit)*attack);
      const det = ss*cc-sc*sc;
      if (front < .64*energy || ratio < .04 || ratio > 1 || det <= 0) return;
      const sine = (u*cc-v*sc)/det, cosine = (v*ss-u*sc)/det;
      if (sine*u + cosine*v < .78*energy) return;

      // Continue the damped sinusoid into subsequent blocks, fading to
      // zero before 30 ms. No second delay line or per-sample trig.
      const first = Math.round(.00375*sampleRate), t = first-count;
      const decay = Math.exp(-85/sampleRate);
      this.ringFactor = 2*decay*Math.cos(omega);
      this.ringDecay = decay*decay;
      this.ringNow = (sine*Math.sin(omega*t)+cosine*Math.cos(omega*t)) * decay**t;
      this.ringPrev = (sine*Math.sin(omega*(t-1))+cosine*Math.cos(omega*(t-1))) * decay**(t-1);
      this.ringLeft = Math.round(.029*sampleRate)-first;
      this.removeRing(start+first, count-first);
    }

    removeRing(start, count) {
      const {delay} = this;
      for (let i=0; i<count && this.ringLeft; i++) {
        const y = this.ringNow;
        delay[(start+i)%delay.length] -= y*Math.min(1, this.ringLeft--/(sampleRate*.009));
        this.ringNow = this.ringFactor*y-this.ringDecay*this.ringPrev;
        this.ringPrev = y;
      }
    }

    // During a changing syllable, smooth only the short excess of treble
    // over both sides of the click. No second delay line or new audio block.
    smoothAttack(start, length, high, overlap, fade) {
      const {delay, smoothed} = this, size = delay.length;
      const radius = Math.max(1,Math.round(sampleRate*(overlap ? .00042 : .0006)));
      const reach = Math.max(1,Math.round(sampleRate*.00035));
      let sum = 0, energy = 0, floor = 0;
      for (let j=start-radius; j<start+radius; j++) sum += delay[j%size];
      if (overlap) {
        for (let j=start-reach; j<start+reach; j++) {
          energy += (delay[j%size]-delay[(j+size-1)%size])**2;
        }
        let prior = 0;
        for (let j=start-4*fade; j<start; j++) {
          prior += (delay[(j+size)%size]-delay[(j+size-1)%size])**2;
        }
        floor = .87*(2*reach+1)*Math.max(prior/(4*fade),high/(sampleRate/48000)**2,1e-12);
      }
      for (let i=0; i<length; i++) {
        const j = start+i;
        sum += delay[(j+radius)%size];
        const mean = sum/(2*radius+1);
        sum -= delay[(j-radius)%size];
        if (overlap) {
          const a = j-reach, b = j+reach;
          energy += (delay[b%size]-delay[(b-1)%size])**2;
          const dry = delay[j%size];
          smoothed[i] = dry+(mean-dry)*Math.max(0,1-floor/Math.max(1e-12,energy));
          energy -= (delay[a%size]-delay[(a+size-1)%size])**2;
        } else smoothed[i] = mean;
      }
    }

    soften(decaying, high) {
      const {delay, position, duration, smoothed} = this, size = delay.length;
      const fade = Math.round(sampleRate * .001), radius = Math.round(sampleRate * .0006);
      const length = duration + fade - radius, start = position + size - duration - fade;
      if (start < radius || length > size) return;
      // Protect ongoing speech. Only duck the resonating tail when there
      // was no comparable signal before the impact and it is already fading.
      let previous = 0;
      for (let i=1; i<=5*fade; i++) previous += delay[(start+size-i)%size] ** 2;
      previous /= 5 * fade;
      // Do not replace an initial voiced plosive with the preceding silence.
      if (currentTime < this.plosive && this.burst < .06*this.strike && previous > .025*this.strike) return;
      if (this.filter.neural) {
        const fft = this.filter;
        fft.neural.strikeAge = duration - size + fft.size - fft.position % (fft.size/2);
      }
      // The faint, periodic decay of a previous key can still correlate
      // strongly below −70 dBFS. Don't reconstruct a vowel from that tail.
      // A key-up can follow a weak, periodic key-down resonance. Replaying
      // it as pitch would allow the gate to open between two keystrokes.
      const release = this.impulses && decaying && !this.hold && this.hiss < sampleRate*.006 &&
        previous < this.strike*.03 && currentTime < this.keyUntil;
      const period = !release && (previous > 1e-7 || this.hold) ? this.period(duration + fade) : 0;
      // The slope detector is scaled to 48 kHz. Above that rate, undo
      // its boost before comparing a broadband attack with waveform power.
      const attack = this.burst / Math.max(1, (sampleRate/48000)**2);
      if (period && this.filter.hits >= 3 && this.burst > 1e-5 && high < this.burst*.1) {
        this.fitRing(start, period, duration + fade, attack);
      }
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
      // The return stroke can be quieter than the ringing desk. Require
      // a confirmed predecessor and no evidence of a new consonant.
      const desk = this.impulses && this.burst < this.strike*.3 && !this.hiss &&
        this.filter.neural.support < 2;
      const paired = desk && !this.hold && currentTime < this.keyUntil;
      const isolated = decaying && !period && !leading && previous < this.strike * (paired ? .16 : gap ? .1 : .05) &&
        (!this.hold || gap || previous < 1e-5);
      if (!period && this.burst > 1e-5 && high < this.burst*.1) {
        this.filter.trackKey(delay, position, duration, this.burst, isolated && this.strike > attack*.55);
      }
      // A confirmed strike must not mask the quieter key-up a moment later.
      if (period || isolated) this.high = Math.min(this.high, Math.max(this.beforeClick, high));
      if (isolated || period) {
        this.filter.isolated = isolated;
        this.filter.impact = sampleRate * (period ? .057 : .048);
        this.peak = db(previous);
      } else if (decaying && !leading && this.hold && !this.voiced && !this.hiss &&
                 this.filter.hits >= 3 && this.filter.neural?.support === 0 &&
                 previous < Math.min(this.strike * .06, 1e-4) && db(previous) < this.floor + 5) {
        // The gate stays open between words. Limit new spectral peaks
        // without resetting its onset detector or cutting into the next word.
        this.filter.isolated = false;
        this.filter.impact = Math.max(this.filter.impact, sampleRate * .046);
      }
      // The release of a key can arrive before its housing stops
      // resonating. Don't add its short pitch match to the next onset.
      if (this.impulses && !isolated && !this.hold && !leading &&
          this.hiss < .006*sampleRate && previous < .16*this.strike) {
        this.keyUntil = currentTime + .085;
        this.ringing = sampleRate*.016;
        this.candidate = this.voicedFrames = 0;
      }
      if (isolated) {
        this.keyUntil = currentTime + .095;
        this.ringing = sampleRate * .03;
        this.tail = Math.round(sampleRate * (desk ? .028 : .018));
        this.tailFade = sampleRate * (desk ? .014 : .018);
        this.tailGain = desk ? .04 : .12;
        this.candidate = 0;
      }
      // Limit time-domain smoothing on top of changing speech. Let the
      // spectral model separate the remaining click from the consonant.
      const overlap = this.impulses && !period && !isolated &&
        (leading || ((this.hold || this.hiss) && previous > .05*this.strike));
      this.smoothAttack(start, length, high, overlap, fade);
      const stable = period && this.impulses;
      if (this.filter.neural) {
        this.filter.neural.underVoice = !!(period || (this.hold && previous > .45*this.strike));
      }
      const restore = fade * (stable ? 3 : 6);
      let drift = 0, lag = period;
      if (stable) {
        const width = 5*fade;
        const late = this.pitchLag(start, width, period);
        const early = this.pitchLag(start-width, width, period);
        if (Math.abs(late-early) <= .025*width) {
          drift = (late-early)/width;
          lag = (early+late)/2;
        }
      }
      for (let i = 0; i < length; i++) {
        const k = (start + i) % size;
        const weight = Math.min(1, i / fade, isolated ? 1 : (length - i) / restore);
        if (period) {
          const mix = stable ? Math.min(1, (length-i)/restore) : .9 * Math.min(1, (length-i)/(5*fade));
          // Sum the changing period back to the last undamaged cycle.
          const cycles = Math.floor(i/period)+1;
          let shift = cycles*(lag+drift*(i+5*fade-.5*(cycles-1)*period));
          if (shift < i+1) shift += period*Math.ceil((i+1-shift)/period);
          const whole = Math.floor(shift), index = start+i-whole;
          const prior = delay[index%size] + (delay[(index-1)%size]-delay[index%size])*(shift-whole);
          smoothed[i] += (prior - smoothed[i]) * mix;
        }
        if (isolated) smoothed[i] *= this.tailGain;
        delay[k] += (smoothed[i] - delay[k]) * weight;
      }
      if (isolated) for (let i=1; i<=radius; i++) delay[(position + size - i) % size] *= this.tailGain;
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
      const voiceAuto = p.calibrate && p.automatic;
      const filterRoom = voiceAuto && p.noise;
      let sum = 0, diff = 0, last = this.last, second = 0, delta = this.lastDiff;
      for (let i = 0; i < n; i++) {
        const x = input[i];
        const d = x - last;
        sum += x * x;
        diff += d*d;
        if (filterRoom) second += (d-delta)*(d-delta);
        delta = d;
        last = x;
      }
      this.lastDiff = delta;
      this.last = last;
      // Broad air noise has much more energy at the very top of the
      // spectrum than a voiced onset or a band-limited "sh".
      if (filterRoom) {
        const follow = 1 - Math.exp(-n/(sampleRate*.009));
        this.firstPower += follow * (diff/n-this.firstPower);
        this.secondPower += follow * (second/n-this.secondPower);
      }
      const air = filterRoom && this.secondPower > 1.93*this.firstPower;
      this.air = air && !this.voiced ? Math.min(sampleRate*.1,this.air+n) : 0;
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
      if (p.noise) this.suppressClick(input, n, high, bright, power);
      this.ringing = Math.max(0, this.ringing - n);
      this.fricative = this.ringing ? 0 : Math.max(0,this.fricative - n);
      const smoothing = Math.exp(-n / (sampleRate * (power > this.power ? 0.006 : 0.025)));
      this.power = power + (this.power - power) * smoothing;
      const signal = db(this.power);
      this.peak = Math.max(raw, this.peak - 420 * n / sampleRate);
      // The slow meter can still be high while the actual key resonance
      // is fading by more than 10 dB. A fresh syllable lifts the peak again.
      const recentStrike = !this.hold && (this.keyUntil-currentTime > .045 ||
        (this.impulses && this.filter.hits >= 3 && !this.hiss));
      const keyTail = (filterRoom || this.impulses) && currentTime < this.keyUntil &&
        this.peak < signal - (recentStrike ? 4 : 6);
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
          const elapsed = this.measured/sampleRate;
          if (filterRoom) this.roomTone.observe(this.filter,elapsed);
          this.measured = 0;
          this.voiced = !keyTail && !this.ringing && raw > -65 && this.period() > 0;
          this.voicedFrames = this.voiced ? this.voicedFrames+1 : 0;
          if (this.voiced && this.motion > 0 && signal > this.floor + 5) this.protect = sampleRate * .135;
          if (!this.voiced && !this.burst && !this.ringing && !consonant) {
            const floor = Math.max(-70, Math.min(-16, raw));
            const speech = this.filter.neural?.support >= 2 && currentTime < this.grace;
            const rise = this.protect ? .015 : speech ? .04 : .25;
            this.floor += (floor - this.floor) * (floor > this.floor ? rise : .1);
            if (voiceAuto && !this.hold && !this.protect && currentTime >= this.keyUntil && this.roomTone.duration < .32) {
              this.calibration.room(this.floor,elapsed);
            }
          }
        }
      }
      this.freeze = this.voiced || this.protect || this.burst || this.ringing || consonant || signal > this.floor + 8
        ? sampleRate * .08 : Math.max(0,this.freeze - n);
      // When speech starts on top of a fan, the pitch can briefly be
      // ambiguous. Require several matching spectra before bridging it.
      // A key release can leave a few speech-like bins after the pitch has
      // disappeared. Do not let spectral support alone reopen that pause.
      const keyDecay = filterRoom && !this.hold && currentTime >= this.grace && !this.voiced && !this.hiss &&
        this.filter.hits >= 3 && this.filter.neural?.strikeAge < sampleRate*.115 && signal < this.floor+8;
      const overlap = filterRoom && !keyDecay && !air && !this.ringing && !this.burst && !this.filter.impact &&
        currentTime >= this.keyUntil && signal >= this.floor+3 &&
        this.filter.neural?.canBridge(this.hold > 0 || this.voiced);
      const drone = filterRoom && !overlap && this.roomTone.duration >= .32 && signal < this.roomTone.level+6 &&
        raw < this.roomTone.level+9 && !consonant && !this.burst;
      if (drone) {
        this.freeze = 0;
        this.floor += (this.roomTone.level-this.floor)*(1-Math.exp(-n/(sampleRate*.08)));
        this.calibration.room(this.roomTone.level,n/sampleRate);
        if (!this.calibration.spoken && this.gainDb > 0) this.gainDb *= Math.exp(-n/(sampleRate*.12));
      }
      if (p.calibrate) {
        // Measure the gate before gain. Amplifying a quiet speaker must
        // not recursively amplify background noise or keep the gate open.
        threshold = voiceAuto ? this.calibration.threshold : Math.min(-23, Math.max(-59, this.floor + 9));
        // Only sustained loud speech arms rapid recovery. An accented
        // syllable must not boost every quiet ending of the same word.
        this.calibration.loud = this.voiced && signal > -12 && !this.burst
          ? this.calibration.loud+n/sampleRate : 0;
        const matched = this.voicedFrames >= 2 && this.confidence > .72;
        if (!voiceAuto && sustained) threshold = Math.max(-59, threshold - 3);
        if (!voiceAuto && matched) threshold = Math.max(-59, Math.min(threshold, signal - 3));
        // A bass hit can look periodic before it reaches the delayed FFT.
        // Keep it out of the slow voice peak and the next syllable's gain.
        const bassAttack = this.voicedFrames < 3 && signal > -17 && this.motion < .006*this.power;
        const knock = filterRoom && this.filter.neural && (this.filter.neural.desk.thump || bassAttack);
        if (!knock && !drone && !keyTail && this.voiced && !this.burst &&
            (signal >= threshold || (voiceAuto && matched && signal >= quietSpeechDb))) {
          // Don't let a previous loud phrase attenuate the next quiet one.
          // Recover only on confirmed, sustained speech above the local floor,
          // never by increasing the gain during a pause or a keyboard attack.
          const recoveryLimit = this.gainDb < -6 ? (voiceAuto ? -22 : -26) : -32;
          const soft = this.afterLoud && matched &&
            this.motion > 0 && !this.filter.impact && signal < recoveryLimit &&
            raw < -28 && raw > this.floor + 5;
          if (voiceAuto && this.voicedFrames >= 5 && !this.roomTone.duration && signal > this.floor+5) {
            this.calibration.spoken = true;
          }
          const target = voiceAuto ? this.calibration.voice(signal,n/sampleRate,soft || (this.afterLoud && signal < -32))
            : Math.max(-12, Math.min(6, -21 - signal));
          const recovery = voiceAuto ? .016 : .018;
          const seconds = target < this.gainDb ? .045 : soft ? recovery : this.gainDb < 0 ? .08 : .2;
          this.gainDb += (target - this.gainDb) * (1 - Math.exp(-n / (sampleRate * seconds)));
          if (this.gainDb < -3 && (!voiceAuto || this.calibration.loud > .12)) this.afterLoud = true;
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
      // Speech evidence can admit a quiet word without recalibrating the room.
      const limit = threshold - (this.hold ? 3 : 0) - (voiceAuto && sustained ? 3 : 0);
      const evidence = p.calibrate && this.voiced ? Math.min(signal - 6, limit - 2) : limit - 2;
      // The next key must not inherit a partial onset from the ringing
      // of the previous one, even when the user sets the threshold manually.
      if (this.impulses && !this.hold && raw > signal+3 && currentTime < this.keyUntil) {
        this.candidate = 0;
      }
      if (!this.ringing && raw >= Math.max(evidence, this.peak - 9) && (!bright || consonant || this.voiced && !this.burst)) {
        this.candidate = Math.min(sampleRate * .034, this.candidate + n);
      } else this.candidate = Math.max(0, this.candidate - 2 * n);
      // Low voices often fall well below the peak between pitch pulses.
      // Two independent pitch windows can confirm a phrase through those gaps.
      const recentKey = !this.hold && this.filter.keyAge < sampleRate * .055;
      const pitched = this.voicedFrames >= 2 && this.confidence > (recentKey ? .78 : .72) && !this.ringing &&
        !this.burst && raw > signal - 9;
      const quietWord = voiceAuto && pitched && signal >= quietSpeechDb;
      const aboveRoom = !voiceAuto || this.voiced || sustained || signal >= Math.min(-23,this.floor+8)-(this.hold ? 3 : 0);
      const confirmed = !p.noise || (this.motion > 0 && (pitched || sustained ||
        (this.candidate >= sampleRate * .026 && (this.voiced || signal >= this.floor + 8))));
      // During recovery from a knock, a pitched onset can end before the
      // click detector has seen the rest of the consonant.
      const sinceKnock = currentTime - (this.filter.neural?.desk.lastKnock ?? -Infinity);
      if (filterRoom && sinceKnock > .18 && sinceKnock < .65 && this.voiced && signal >= quietSpeechDb &&
          this.confidence >= .76 && raw > this.floor+6 && this.motion > 0 && !bright && !this.ringing) {
        this.plosive = currentTime + .026;
        this.hold = Math.max(this.hold,sampleRate*.085);
      }
      this.hold = Math.max(0, this.hold - n);
      if (drone || (keyTail && !this.filter.neural?.hasSpeech(this.power))) {
        this.candidate = 0;
        // A fading resonance may have passed the pitch check just before
        // this block. Do not let that stale pitch reopen a closed gate.
        if (keyTail && !this.hold && this.impulses) this.voicedFrames = 0;
        if (drone) this.hold = Math.min(this.hold,sampleRate*.03);
      } else if (((signal >= limit && aboveRoom) || quietWord) && confirmed && !(air && !this.voiced)) {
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
      } else if (overlap || (!keyDecay && p.calibrate && this.filter.hits >= 3 && this.motion > 0 && this.filter.neural?.hasSpeech(this.power))) {
        // A later click in the input ring can obscure the pitch detector
        // even while the delayed spectrum still carries a quiet word.
        this.hold = Math.max(this.hold, sampleRate * .105);
      } else if (p.calibrate && this.filter.neural?.support >= 2 && !this.ringing &&
                 this.filter.hits >= 3 && this.filter.keyAge > sampleRate*.01 && this.motion > 0) {
        const onset = this.filter.neural.strong && !this.filter.impact && raw > Math.max(this.floor + 3, signal - 6);
        // The spectrum precedes a fresh impact in the lookahead buffer.
        if (onset || (!this.burst && currentTime < this.grace)) {
          this.hold = Math.max(this.hold, sampleRate * .085);
        }
      }
      // Duck fresh room noise during a pause, but keep the release window
      // for a quiet next syllable. A recognised consonant takes precedence.
      const gap = filterRoom && currentTime < this.grace && !this.voiced &&
        this.air >= sampleRate*.048 && !this.filter.neural?.sibilant;
      const neural = this.filter.neural;
      // Extend an open gate once per sustained consonant during typing.
      if (p.automatic && this.hold && neural?.desk.count >= 3 && neural.sibilant === 3 && signal >= threshold-3) {
        this.hold = Math.max(this.hold, sampleRate * .105);
      }
      const gate = !p.automatic || this.hold > 0;
      const open = !p.testing && gate;
      this.filter.ambient = this.filter.hits && !this.hold && !this.voiced && !this.protect
        ? Math.min(-40, this.floor + 3) : -100;
      const target = gate ? (gap ? Math.min(gain,.32) : gain) : 0;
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
          const envelope = this.tail ? 1 - (1-this.tailGain)*Math.min(1,this.tail--/this.tailFade) : 1;
          this.delay[this.position] = input[i] * envelope;
          this.position = (this.position + 1) % this.delay.length;
        }
        if (p.noise) value = this.filter.sample(value, !this.freeze, this.delay, this.position);
        if (this.colour) value = this.tone.sample(value, target);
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
  tone:'natural',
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
  if (['natural','studio','warm','clear','lower','higher'].includes(patch?.tone)) next.tone = patch.tone;
  for (const [k,min,max] of [['threshold',-70,-15], ['gain',0,200]]) {
    if (Number.isFinite(patch?.[k])) next[k] = Math.min(max, Math.max(min, Math.round(patch[k])));
  }
  for (const k of ['noise','echo','agc','global','calibrate']) {
    if (typeof patch?.[k] === 'boolean') next[k] = patch[k];
  }
  if (typeof patch?.deviceId === 'string' && patch.deviceId.length <= 512) next.deviceId = patch.deviceId;
  if (typeof patch?.key === 'string' && /^(F([1-9]|1[0-2])|Key[A-Z]|Digit[0-9]|Space|Backquote|CapsLock|Mouse[45])$/.test(patch.key)) {
    next.key = patch.key;
  }
  if (!window.chrome?.webview || !/^(F\d+|Mouse[45])$/.test(next.key)) next.global = false;
  return Object.freeze(next);
}

export function createMic(prefix, busy, onFailure, onSpeech = () => {}, onMissing, onInput = () => {}) {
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
  let testWarning = '', report, replayBuffer;

  function dismissReport() {
    replayBuffer = null;
    report = null;
    testWarning = '';
  }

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
    dismissReport();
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
      noise:settings.noise, neural:settings.noise,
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
    dismissReport();
    closeCapture(tail);
  }

  function stopSilence(c) {
    if (!c.silence) return;
    c.silence.stop();
    c.silence.disconnect();
    c.silence = null;
  }

  function closeCapture(tail) {
    const c = active;
    active = null;
    held = allowed = transmitting = false;
    level = -100;
    speech(false);
    if (!c) return;
    if (c.switching) window.chrome?.webview?.postMessage('access:cancel:mic');
    clearPreview(c);
    stopSilence(c);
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
    dismissReport();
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
      if (!c.node) {
        await prepareProcessor(c);
        if (!current()) return;
      }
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
      stopSilence(c);
      c.source?.disconnect();
      stopTracks(c.raw);
      const restored = c.missing;
      Object.assign(c, {raw, source, prefs, switching:false, missing:false, listener:false, flowing:false});
      track.onended = () => disconnected(c,raw);
      track.onmute = track.onunmute = () => {
        if (c !== active || c.raw !== raw) return;
        c.flowing = false;
        sync();
        onInput();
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
    dismissReport();
    const previous = settings;
    settings = normalize(settings,patch);
    persist();
    const reset = ['mode','key','global','calibrate'].some(k => previous[k] !== settings[k]);
    if (reset || (!settings.calibrate && !settings.gain)) held = false;
    // Choosing an input or resetting settings is not consent to capture.
    if (active?.listener) {
      active.prefs = settings;
      return;
    }
    if ((active?.raw || active?.missing) && changed(previous,settings) &&
        (!active.missing || previous.deviceId!==settings.deviceId)) return replaceInput(active);
    if (active?.raw && !active.switching) active.prefs = settings;
    sync(reset || (!settings.calibrate && (!settings.gain || !previous.gain)));
  }

  async function prepareProcessor(c) {
    const {context} = c;
    await context.audioWorklet.addModule(import.meta.url);
    if (active !== c) return;
    c.node = new AudioWorkletNode(context,'mortcord-mic',{
      channelCount:1, channelCountMode:'explicit', outputChannelCount:[1],
    });
    c.node.connect(c.output);
    c.node.onprocessorerror = () => fail(c);
    c.node.port.onmessage = ({data}) => {
      if (active !== c || c.epoch !== data.epoch) return;
      if (data.expired) return press(false);
      if (data.clip) return playTest(c, data.clip, data.hot, data.inputClipped);
      if (!c.flowing && !c.phase && Number.isFinite(data.level)) {
        c.flowing = true;
        onInput();
      }
      if (data.calibration) c.calibration = data.calibration;
      level = data.level;
      if (c.phase === 'recording' && Number.isFinite(level)) c.testLevels.push(level);
      transmitting = data.open;
      speech(data.speaking);
    };
  }

  async function start(testing = false, keep = false, listener = false) {
    stop();
    if (!listener && (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode)) {
      throw new Error('Не удалось запустить микрофон. Проверьте разрешения Windows и обновления WebView2.');
    }
    const context = new AudioContext({latencyHint:'interactive'});
    const c = active = {context, standalone:testing, phase:testing ? 'starting' : '', request:0, epoch:0};
    try {
      c.output = context.createMediaStreamDestination();
      c.output.stream.getAudioTracks()[0].enabled = false;
      // Negotiate a disabled audio track without opening any physical input.
      // Defer even the input worklet until the explicit Connect action.
      if (listener) {
        Object.assign(c,{listener:true,missing:true,prefs:settings});
        // An unconnected destination can stop producing frames in Chromium.
        // Keep RTP flowing for the peer's two-way transport check while muted.
        c.silence = context.createConstantSource();
        c.silence.offset.value = 0;
        c.silence.connect(c.output);
        c.silence.start();
        await context.resume();
      } else {
        await Promise.all([context.resume(), prepareProcessor(c)]);
        if (active !== c) return;
        await replaceInput(c);
      }
      if (active !== c) return;
      await route(context);
      if (active !== c) return;
      if (testing) record(c,keep);
      return c.output.stream;
    } catch (error) {
      if (active !== c) return;
      stop();
      if (!listener && !c.node) throw new Error('Не удалось запустить обработку микрофона.');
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
    if (c.standalone) return closeCapture();
    clearPreview(c);
    // Drop queued input and let the local playback tail die before returning
    // to the call. Only the existing permission and mute/PTT state can reopen it.
    c.resumeTimer = setTimeout(() => {
      c.resumeTimer = null;
      if (active === c && !c.phase) sync();
    }, 250 + (c.context.outputLatency || 0) * 1000);
    sync();
  }

  function record(c,keep) {
    clearPreview(c);
    held = false;
    c.keep = keep;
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
      playBuffer(c,buffer,()=>{
        // Only the dialog opts into replay, and only the processed, faded
        // buffer survives a completed local playback. No tracks or context.
        if (c.keep) replayBuffer = buffer;
        report = result;
        testWarning = warning;
      });
    } catch {
      testWarning = 'Не удалось воспроизвести пробную фразу.';
      cancelTest();
    }
  }

  function playBuffer(c,buffer,finished) {
    const player = c.context.createBufferSource();
    player.buffer = buffer;
    player.connect(c.context.destination);
    player.onended = () => {
      if (c.player !== player || active !== c) return;
      finished?.();
      cancelTest();
    };
    c.started = c.context.currentTime;
    player.start();
    c.player = player;
  }

  async function replay() {
    if (!replayBuffer || document.hidden || routing || active?.phase || active?.switching ||
        active?.missing || (busy() && !active?.raw)) return;
    // Outside a call use an output-only context. In a call silence both
    // tracks synchronously and reuse the test's guarded return to speech.
    const c = active ??= {context:new AudioContext({latencyHint:'interactive'}), standalone:true};
    clearPreview(c);
    held = false;
    c.phase = 'playing';
    c.started = undefined;
    sync();
    try {
      if (c.standalone) {
        await c.context.resume();
        if (active !== c) return;
        await route(c.context);
        if (active !== c) return;
      }
      playBuffer(c,replayBuffer);
    } catch (error) {
      if (active !== c) return;
      cancelTest();
      throw new Error(error.message === outputError ? outputError : 'Не удалось воспроизвести пробную фразу.');
    }
  }

  async function test(enable, keep = false) {
    if (!enable) return cancelTest();
    if (active?.missing) throw new Error('Сначала подключите микрофон.');
    if (active?.phase) return;
    dismissReport();
    if (!settings.calibrate && !settings.gain) throw new Error('Для проверки увеличьте усиление выше 0 %.');
    if (active?.switching || (busy() && !active?.raw)) {
      throw new Error('Дождитесь подключения микрофона.');
    }
    if (active?.raw) record(active,keep);
    else await start(true,keep);
  }

  async function devices() {
    const list = await navigator.mediaDevices?.enumerateDevices() ?? [];
    return list.filter(d => d.deviceId && d.deviceId !== 'default' &&
      (d.kind === 'audioinput' || (canRoute && d.kind === 'audiooutput')));
  }

  function leavePreview() {
    press(false);
    cancelTest();
    dismissReport();
  }
  window.addEventListener('blur',leavePreview);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) leavePreview();
  });
  window.addEventListener('pagehide',stop);

  return {start, listen:() => start(false,false,true), stop, allow, get context() { return active?.context; },
    get ready() {
      const c = active;
      if (!c?.output || c.output.stream.getAudioTracks()[0]?.readyState !== 'live') return false;
      // An intentional mute or idle PTT has no worklet frames to wait for.
      if (!allowed || c.missing || c.phase || c.resumeTimer || settings.mode === 'ptt' ||
          (!settings.calibrate && !settings.gain)) return true;
      const track = c.raw?.getAudioTracks()[0];
      return c.flowing && track?.readyState === 'live' && !track.muted;
    },
    get epoch() { return active?.epoch; }, mic:{
    configure, press, test, replay, dismissReport, devices, reconnect, canRoute, route, setOutput,
    get outputId() { return outputId; },
    get routing() { return routing; },
    get missing() { return !!active?.missing; },
    get listener() { return !!active?.listener; },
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
    get canReplay() { return !!replayBuffer; },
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
