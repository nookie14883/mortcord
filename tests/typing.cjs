// Реальный AudioWorklet, детерминированная синтетика. Без звуковых устройств.
const assert = require('node:assert/strict')
let Mic
globalThis.AudioWorkletProcessor = class {constructor() {this.port = {postMessage(){}}}}
globalThis.registerProcessor = (name,ctor)=>{if (name==='mortcord-mic') Mic=ctor}
const wave = cycles=>Math.sin(2*Math.PI*cycles)

function render(input,automatic=true,calibrate=true) {
  globalThis.currentTime=0
  const processorOptions={reset:true,enabled:true,gain:1,gainDb:0,threshold:-45,
    tone:'natural',automatic,calibrate,noise:true,neural:true}
  const mic=new Mic({processorOptions}), out=new Float32Array(input.length)
  let open=0
  for(let i=0;i<input.length;i+=128) {
    mic.process([[input.subarray(i,i+128)]],[[out.subarray(i,i+128)]])
    if(mic.open) open+=128
    globalThis.currentTime+=128/sampleRate
  }
  assert.ok(out.every(Number.isFinite))
  return {out,open:Math.round(1000*open/sampleRate)}
}

// Симметричный FIR с окном Ханна. Фаза сохраняется и при срезе около 8 кГц.
function narrow(x) {
  const f=8000/sampleRate
  const taps=Array.from({length:65},(_,i)=>{
    const n=i-32
    return n ? wave(n*f)/(Math.PI*n)*(.5+.5*Math.cos(Math.PI*n/32)) : 2*f
  })
  return x.map((_,i)=>{
    let sum=0
    for(let k=0;k<taps.length;k++) sum+=taps[k]*(x[i+k-32]||0)
    return sum
  })
}

function measure(mouse,limited) {
  const hz=sampleRate, delay=Math.round(.04*hz)
  let seed=38979
  const noise=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  let taps=new Float32Array(128*Math.ceil(2.2*hz/128))
  // Парные щелчки с разными задержками. Для клавиш добавлен резонанс корпуса.
  for(let k=0;k<16;k++){
    const start=Math.round((.23+.109*k+.011*noise())*hz)
    const pitch=(mouse?[2360,3700,4450]:[335,545,690,925])[k%(mouse?3:4)]
    const gain=k%3===0?1.6:.85
    for(const release of [false,true]) {
      const pos=start+(release?Math.round((.043+.013*noise())*hz):0)
      for(let j=0;j<hz*.053;j++) {
        const t=j/hz
        taps[pos+j]+=gain*(release ? .51 : 1)*(
          .19*noise()*Math.exp(-t*(mouse?960:395))+
          .087*wave(pitch*t)*Math.exp(-t*(mouse?395:93))+
          .058*wave(pitch*2.39*t)*Math.exp(-t*(mouse?590:190)))
      }
    }
  }
  if(limited) taps=narrow(taps)
  const normal=render(taps), fixed=render(taps,true,false)
  const voice=taps.map((_,i)=>{
    const t=i/hz, phase=154*t+9*t*t
    return (.085*wave(phase)+.036*wave(3*phase)+.027*wave(6*phase)+.013*wave(10*phase))*(1+.2*wave(4*t))
  })
  // Сопоставляем два выхода при фиксированном усилении. Потеря части гласной
  // тоже попадает в ошибку и не может выдаваться за улучшение фильтра.
  const clean=render(voice,true,false).out
  const mix=render(voice.map((v,i)=>v+taps[i]),true,false).out
  let ref=0,raw=0,err=0,signal=0,cross=0,leak=0
  for(let i=Math.round(.2*hz);i<2*hz;i++) {
    const a=clean[i+delay], b=mix[i+delay]
    signal+=voice[i]**2
    ref+=a*a
    cross+=b*a
    err+=(b-a)**2
    raw+=taps[i]**2
    leak+=normal.out[i+delay]**2
  }
  const db=v=>+Math.max(-100,10*Math.log10(v)).toFixed(2)
  return {hz,device:mouse?'mouse':'keys',band:limited?'8k':'full',
    autoMs:normal.open,manualMs:fixed.open,leakDb:db(leak/raw),errorDb:db(err/raw),
    clean:+Math.sqrt(ref/signal).toFixed(3),retained:+(cross/ref).toFixed(3)}
}

function run(file) {
  require(file)
  const rows=[]
  for(globalThis.sampleRate of [44100,48000]) {
    for(const mouse of [false,true]) for(const limited of [false,true]) rows.push(measure(mouse,limited))
  }
  console.log(file)
  console.table(rows)
  return rows
}
if(process.argv.includes('--compare')) run('../target/typing-baseline-043.mjs')
const rows=run('../web/mic.js')
for(const row of rows) {
  assert.equal(row.autoMs+row.manualMs,0,'Клавиатура или мышь открыла микрофон')
  assert.ok(row.errorDb < (row.band==='full' ? -13 : -11),'Слышны нажатия поверх гласной')
  assert.ok(row.clean>.95 && row.retained>.95,'Слишком сильное ослабление речи')
}
