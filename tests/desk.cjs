// Синтетическая сцена в реальном AudioWorklet. Устройства не открываются.
const assert = require('node:assert/strict')
let Mic
globalThis.AudioWorkletProcessor = class {constructor() {this.port = {postMessage(){}}}}
globalThis.registerProcessor = (name,ctor)=>{if(name==='mortcord-mic') Mic=ctor}
const wave = cycles=>Math.sin(2*Math.PI*cycles)
const words = [[3.3,3.68],[3.84,4.12],[4.36,4.67],[4.8,5.13]]

function scene(hz,seed) {
  let fan=0
  const noise=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  const input=new Float32Array(128*Math.ceil(5.3*hz/128))
  for(let i=0;i<input.length;i++) {
    fan=.97*fan+.03*noise()
    input[i]=.023*fan+.003*noise()+.002*wave(94*i/hz)
  }
  // Удар по клавише, вибрация стола и более тихий обратный ход.
  for(let at=.48;at<3;at+=.13+.045*noise()) {
    const desk=515+210*noise(), key=1520+135*noise(), gain=1+.38*noise()
    for(const up of [false,true]) {
      const start=Math.round((at+(up ? .059+.018*noise() : 0))*hz)
      for(let j=0;j<.11*hz;j++) {
        const t=j/hz
        input[start+j]+=gain*(up ? .42 : 1)*(.053*wave(desk*t)*Math.exp(-51*t)+
          .069*wave(key*t)*Math.exp(-104*t)+.112*noise()*Math.exp(-380*t))
      }
    }
  }
  // Короткое нажатие мыши в каждой паузе между слогами.
  for(const at of [3.733,4.198,4.707]) for(const delta of [0,.047]) {
    const start=Math.round((at+delta)*hz), pitch=3800+1150*noise()
    for(let j=0;j<.018*hz;j++) {
      const t=j/hz
      input[start+j]+=(delta ? .6 : 1)*(.11*wave(pitch*t)*Math.exp(-440*t)+.15*noise()*Math.exp(-890*t))
    }
  }
  // Симметричный фильтр около 7.5 кГц без сдвига сигнала.
  const f=7500/hz, taps=Array.from({length:65},(_,i)=>{
    const n=i-32
    return n ? wave(n*f)/(Math.PI*n)*(.5+.5*Math.cos(Math.PI*n/32)) : 2*f
  })
  const mix=input.map((_,i)=>{
    let sum=0
    for(let j=0;j<taps.length;j++) sum+=taps[j]*(input[i+j-32]||0)
    return sum
  })
  const voice=new Float32Array(input.length)
  for(const [a,b] of words) for(let i=Math.round(a*hz);i<b*hz;i++) {
    const t=i/hz-a, phase=139*t+37*t*t
    const fade=Math.min(1,t/.018,(b-a-t)/.03)
    voice[i]=fade*(.071*wave(phase)+.04*wave(3*phase)+.019*wave(7*phase)+.012*wave(11*phase))
    mix[i]+=voice[i]
  }
  return {mix,voice}
}

function measure({mix,voice},mode) {
  const auto=mode!=='PTT', calibrate=mode==='auto'
  const hz=sampleRate, delay=Math.round(.04*hz), out=new Float32Array(mix.length)
  const mic=new Mic({processorOptions:{reset:true,enabled:true,gain:1,gainDb:0,threshold:-45,
    tone:'natural',automatic:auto,calibrate,noise:true,neural:true}})
  let open=0
  globalThis.currentTime=0
  for(let i=0;i<mix.length;i+=128) {
    mic.process([[mix.subarray(i,i+128)]],[[out.subarray(i,i+128)]])
    if(auto && mic.open && i<3.25*hz) open+=128
    globalThis.currentTime+=128/hz
  }
  assert.ok(out.every(Number.isFinite))
  // Остаток включает фоновый шум. В паузах исключаем края соседних слогов.
  function level(windows) {
    let before=0,after=0,count=0
    for(const [a,b] of windows) for(let i=Math.round(a*hz);i<b*hz;i++) {
      before+=mix[i]**2
      after+=out[i+delay]**2
      count++
    }
    const db=x=>+Math.max(-120,10*Math.log10(x)).toFixed(2)
    return [db(after/count),db(after/before)]
  }
  const [keysFS,keysDb]=level([[.48,3.18]])
  const [gapsFS,gapsDb]=level(words.slice(1).map(([a],i)=>[words[i][1]+.02,a-.02]))
  const weakest=Math.min(...words.map(([a,b])=>{
    let ref=0,cross=0
    for(let i=Math.round(a*hz);i<b*hz;i++) {
      ref+=voice[i]**2
      cross+=voice[i]*out[i+delay]
    }
    return cross/ref
  }))
  return {hz,mode,falseMs:Math.round(1000*open/hz),keysFS,keysDb,gapsFS,gapsDb,
    weakest:+weakest.toFixed(3)}
}

function run(file) {
  require(file)
  const rows=[]
  for(globalThis.sampleRate of [44100,48000]) {
    for (const seed of [90317,1833,395]) {
      const sample=scene(sampleRate,seed)
      for(const mode of ['PTT','auto','manual']) rows.push({seed,...measure(sample,mode)})
    }
  }
  console.log(file)
  console.table(rows)
  return rows
}
if(process.argv.includes('--compare')) run('../target/typing-baseline-044.mjs')
for(const row of run('../web/mic.js')) {
  assert.equal(row.falseMs,0,'Звон клавиш открыл микрофон')
  assert.ok(row.weakest>.9,'Потерян слог после щелчка')
  assert.ok(row.keysDb < -19 && row.gapsDb < -24,'Шум в паузах не ослаблен')
}
