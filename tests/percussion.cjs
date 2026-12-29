// Наложение щелчков и стука на голос. Только детерминированный синтез.
const assert = require('node:assert/strict')
let Mic
globalThis.AudioWorkletProcessor = class { constructor() { this.port={postMessage(){}} } }
globalThis.registerProcessor = (name,ctor)=>{if(name==='mortcord-mic') Mic=ctor}
require('../web/mic.js')
const sine = x => Math.sin(2*Math.PI*x)

function render(input) {
  globalThis.currentTime=0
  const mic = new Mic({processorOptions:{reset:true,enabled:true,noise:true,neural:true,
    automatic:false,calibrate:false,gain:1,gainDb:0,threshold:-45,tone:'natural'}})
  const out=new Float32Array(input.length)
  for(let i=0;i<out.length;i+=128) {
    globalThis.currentTime=i/sampleRate
    mic.process([[input.subarray(i,i+128)]],[[out.subarray(i,i+128)]])
  }
  assert.ok(out.every(v=>Number.isFinite(v) && Math.abs(v)<=.901))
  return out.subarray(Math.round(.04*sampleRate))
}

function scene(rate,desk) {
  globalThis.sampleRate=rate
  const dry=new Float32Array(128*Math.ceil(rate*3.85/128))
  const hit=new Float32Array(dry.length)
  let seed=240016
  const random=()=>(seed=Math.imul(1664525,seed)+1013904223>>>0)/2147483648-1
  const starts=[.22,.47,.75,1.11,1.36,1.62,1.89,2.17,2.42,2.72,3.23,3.49]
  for(let i=0;i<dry.length;i++) {
    const t=i/rate, phase=133*t+4*t*t+.026*sine(5*t)
    const active=Math.max(0,Math.min(1, (t-.94)*70, (2.98-t)*80))
    const voice=.044*sine(phase)+.033*sine(phase*3)+.020*sine(phase*6)+.009*sine(phase*12)
    dry[i]=.002*sine(264*t)+.001*random()+active*(.78+.24*sine(2.62*t))*voice
  }
  for(const [k,start] of starts.entries()) {
    const gain=1+.23*sine(.618*k)
    for(const edge of desk?[0]:[0,.028+.011*(k%4)]) {
      for(let j=0;j<rate*(desk ? .22 : .075);j++) {
        const t=j/rate
        hit[Math.round(rate*(start+edge))+j] += gain*(edge ? .6 : 1)*(desk ?
          .245*sine((124+k*6)*t)*Math.exp(-30*t)+.075*sine(406*t)*Math.exp(-61*t)+
            .024*sine(1310*t)*Math.exp(-86*t)+.011*random()*Math.exp(-520*t) :
          .105*random()*Math.exp(-940*t)+.071*sine((4010+k*114)*t)*Math.exp(-362*t)+
            .038*sine(1830*t)*Math.exp(-129*t)+.017*sine(873*t)*Math.exp(-93*t))
      }
    }
  }
  const mix=dry.map((v,i)=>v+hit[i])
  const clean=render(dry), out=render(mix)
  // Remove mutual projection before measuring the contribution of each
  // source. A correlation with the clean voice alone would hide residual hits.
  let voice=0,kept=0,noise=0,residual=0,quiet=0,power=0
  for(const start of starts) {
    let aa=0,ab=0,bb=0,ac=0,bc=0
    for(let i=Math.round(start*rate);i<(start+(desk ? .124 : .094))*rate;i++) {
      const a=clean[i], b=hit[i], c=out[i]
      if(start<1 || start>3){quiet+=c*c; power+=b*b;continue}
      aa+=a*a; ab+=a*b; bb+=b*b; ac+=a*c; bc+=b*c
    }
    if(!aa)continue
    voice+=aa-ab*ab/bb
    kept+=ac-bc*ab/bb
    noise+=bb-ab*ab/aa
    residual+=(bc-ac*ab/aa)**2/(bb-ab*ab/aa)
  }
  const db=ratio=>10*Math.log10(ratio+1e-15)
  const loss=db(residual/noise), speech=kept/voice, gap=db(quiet/power)
  console.log(desk?'Стол':'Мышь',rate,'пауза',gap.toFixed(2),'на голосе',loss.toFixed(2),'речь',speech.toFixed(3))
  if (desk) {
    assert.ok(gap < -27 && loss < -13,'Удар по столу слышен в паузе или поверх речи')
    assert.ok(speech>.9 && speech<1.03,'Потеряна гласная на фоне стука')
  } else {
    assert.ok(gap < -34 && loss < -31,'Слышны пары щелчков мыши')
    assert.ok(speech>.975 && speech<1.03,'Потеряна речь при двойном щелчке')
  }
}

function checkMemory() {
  globalThis.sampleRate=48000
  globalThis.currentTime=0
  const opts={reset:true,enabled:true,noise:true,neural:true,automatic:false,
    calibrate:false,gain:1,gainDb:0,threshold:-45,tone:'natural'}
  const mic=new Mic({processorOptions:opts})
  const net=mic.filter.neural, memory=net.desk.memory
  // Контрольный ответ независимого torch.nn.GRU с округлёнными весами.
  for(let i=0;i<4;i++) {
    const frame=Float32Array.from({length:27},(_,j)=>(((i*27+j)*7%19)-9)/10)
    memory.input.set(frame)
    memory.update(frame.subarray(0,24))
  }
  const reference=[.0268371,.0335603,.0025224,.0001022,.0001271,.0002048,.7184246,.2346562,.0000598]
  for(const [k,p] of reference.entries()) assert.ok(Math.abs(memory.scores[k]-p)<.00001,'GRU, выход '+k)
  for(const action of [()=>net.reset(true),()=>mic.port.onmessage({data:{...opts,enabled:false}})]) {
    memory.tones.fill(1)
    memory.voiced=memory.remaining=memory.hold=.06
    memory.ready=true
    memory.update(new Float32Array(24).fill(.5))
    const guard=net.desk.guard
    for(const key of ['samples','quarters','input','hidden','output']) guard[key].fill(.5)
    guard.active=guard.recent=true
    guard.time=guard.lastBand=guard.confidence=1
    action()
    assert.ok(!guard.active && !guard.recent && !guard.time && !guard.lastBand && !guard.confidence)
    for(const key of ['samples','quarters','input','hidden','output'])
      assert.ok(guard[key].every(x=>x===0),'Остались данные детектора речи '+key)
    for(const key of ['history','tones','input','scores','gates'])
      assert.ok(memory[key].every(x=>x===0),'После сброса осталось состояние '+key)
    assert.ok(!memory.ready && !memory.hold && !memory.voiced && !memory.remaining)
  }
  mic.port.onmessage({data:{...opts,noise:false,neural:false}})
  assert.equal(mic.filter.neural,null)
}

checkMemory()
for(const rate of [32000,44100,48000,96000]) for (const desk of [false,true]) scene(rate,desk)
