// Реальный процессор микрофона, синтетические отсчёты и часы без устройств.
const assert=require('node:assert/strict')
let Mic
globalThis.currentTime=0
globalThis.AudioWorkletProcessor=class {constructor(){this.port={postMessage(){}}}}
globalThis.registerProcessor=(name,processor)=>{if(name==='mortcord-mic') Mic=processor}
require('../web/mic.js')

const settings={reset:true,enabled:true,automatic:false,noise:false,calibrate:false,gain:1,gainDb:0,threshold:-45}
const mic=tone=>new Mic({processorOptions:{...settings,tone}})
function render(m,source) {
  const result=new Float32Array(source.length)
  for(let i=0;i<source.length;i+=128) {
    m.process([[source.subarray(i,i+128)]],[[result.subarray(i,i+128)]])
    globalThis.currentTime+=128/sampleRate
  }
  return result
}

function response(m,quiet) {
  render(m,quiet) // Дать штатному регулятору громкости выйти на единицу.
  const pulse=quiet.slice()
  pulse[0]=.25
  const h=render(m,pulse)
  assert.ok(h[0]>.2 && h.at(-1)===0,'Нет задержанного старта и незатухающего хвоста')
  return hz=>{
    let re=0, im=0
    for(let i=0;i<h.length;i++) {
      const angle=2*Math.PI*hz*i/sampleRate
      re+=h[i]*Math.cos(angle)
      im+=h[i]*Math.sin(angle)
    }
    return 20*Math.log10(Math.hypot(re,im)/pulse[0])
  }
}

function shifted(tone) {
  const rate=sampleRate, ratio=2**(tone==='higher' ? .25 : -.25)
  const m=mic(tone)
  const block=new Float32Array(128*Math.ceil(rate*.65/128))
  for(const hz of [87,223,348]) {
    const goal=hz*ratio
    const voice=render(m,block.map((_,i)=>.24*Math.sin(i*2*Math.PI*hz/rate)))
    let first=0,last=0,cycles=0,step=0,jitter=0
    for(let i=Math.round(rate*.07);i<voice.length;i++) {
      const a=voice[i-1], b=voice[i]
      step=Math.max(step,Math.abs(b-a))
      if(a>=0 || b<0) continue
      const at=i-b/(b-a)
      if(last) {
        jitter=Math.max(jitter,Math.abs((at-last)*goal/rate-1))
        cycles++
      } else first=at
      last=at
    }
    assert.ok(Math.abs(cycles*rate/(last-first)-goal)<.1,'Сдвиг на три полутона')
    assert.ok(jitter<.003,'Дрожание между соседними периодами')
    assert.ok(step<1.04*.24*2*Math.PI*goal/rate,'Щелчок на стыке периодов')
  }
  // Меняющаяся основная частота вместе с обертонами.
  const sweep=render(m,block.map((_,i)=>{
    const t=i/rate, phase=2*Math.PI*(110*t+60*t*t)
    return .25*Math.sin(phase)+.1*Math.sin(2*phase)+.05*Math.sin(3*phase)
  }))
  let last=0,count=0
  for(let i=Math.round(rate*.07);i<sweep.length;i++) {
    if(sweep[i-1]>=0 || sweep[i]<0) continue
    const expected=ratio*(110+120*((i+last)/(2*rate)-.017))
    if(last) assert.ok(Math.abs((i-last)*expected/rate-1)<.025,'Скачок высоты внутри фразы')
    count++
    last=i
  }
  assert.ok(count>60)
  // После паузы одиночные согласные нельзя повторять или терять.
  const step=Math.round(.1*rate), clicks=block.slice()
  for(let i=step;i<clicks.length;i+=step) clicks[i]=.5
  const result=render(m,clicks)
  for(let i=step;i<clicks.length;i+=step) {
    const segment=result.subarray(i,i+step)
    const start=segment.findIndex(x=>Math.abs(x)>.1)
    assert.ok(start>=0 && start<rate*.03,'Задержка одиночного импульса')
    assert.ok(segment.subarray(start+4).every(x=>x===0),'Повтор одиночного импульса')
  }
  const loud=block.map((_,i)=>Math.sin(i*2*Math.PI*180/rate))
  assert.ok(render(m,loud).every(x=>Math.abs(x)<=.901))
  const clip=block.slice()
  const preview=new Mic({processorOptions:{...settings,tone,testing:true,clip}})
  assert.ok(render(preview,loud).every(x=>x===0),'Предпросмотр слышен в звонке')
  assert.deepEqual(clip,render(mic(tone),loud),'Проверка микрофона должна звучать как звонок')
  m.port.onmessage({data:{...settings,tone,enabled:false}})
  assert.ok(render(m,loud).every(x=>x===0))
  m.port.onmessage({data:{...settings,tone}})
  assert.ok(render(m,block).every(x=>x===0),'Хвост после мута')
  render(m,loud)
  m.port.onmessage({data:{...settings,reset:false,tone:tone==='lower'?'higher':'lower'}})
  assert.ok(render(m,block).every(x=>x===0),'Хвост после переключения высоты')
  m.port.onmessage({data:{...settings,reset:false,tone:'natural'}})
  assert.equal(m.tone.sample(-.123456),-.123456)
}

for(const rate of [16000,44100,48000,96000,192000]) {
  globalThis.sampleRate=rate
  shifted('lower')
  shifted('higher')
  const quiet=new Float32Array(128*Math.ceil(rate/1280))
  const speech=Float32Array.from(quiet,(_,i)=>.18*Math.sin(i*2*Math.PI*220/rate)+.05*Math.cos(i*2*Math.PI*2700/rate))
  const natural=mic('natural'), legacy=mic()
  assert.deepEqual(render(natural,speech),render(legacy,speech))
  assert.deepEqual(render(natural,speech),speech)
  for(const mode of [undefined,'natural','unknown']) {
    natural.tone.reset(mode)
    for(const x of [-1,-.123456789,-0,0,.001,1]) assert.equal(natural.tone.sample(x),x)
  }
  const warm=mic('warm'), clear=mic('clear')
  const bass=response(warm,quiet), presence=response(clear,quiet)
  assert.ok(Math.abs(bass(200)-1.8)<.1 && Math.abs(bass(3800)+1.1)<.1)
  assert.ok(Math.abs(presence(300)+1.6)<.1 && Math.abs(presence(2800)-2)<.1)
  for(const gain of [bass,presence]) {
    assert.ok(Math.abs(gain(50))<.2 && Math.abs(gain(1000))<.3 && Math.abs(gain(8000))<.45)
    for(let hz=20;hz<rate/2;hz*=1.15) assert.ok(Math.abs(gain(hz))<2.1)
  }
  for(const m of [warm,clear]) {
    const voice=render(m,Float32Array.from(quiet,(_,i)=>.2*Math.sin(i*2*Math.PI*220/rate)))
    const crossings=[]
    for(let i=Math.ceil(rate*.02);i<voice.length;i++) {
      if(voice[i-1]<0 && voice[i]>=0) crossings.push(i)
    }
    const pitch=rate*(crossings.length-1)/(crossings.at(-1)-crossings[0])
    assert.ok(Math.abs(pitch-220)<.3,'Высота контрольного тона изменилась')
    const loud=Float32Array.from(quiet,(_,i)=>Math.sin(i*2*Math.PI*(m===warm?200:2800)/rate))
    assert.ok(render(m,loud).every(x=>Math.abs(x)<=.901),'Тембр должен учитываться ограничителем')
    m.port.onmessage({data:{...settings,tone:m.params.tone}})
    assert.ok(render(m,quiet).every(x=>x===0),'После сброса остался предыдущий звук')
    render(m,speech)
    m.port.onmessage({data:{...settings,reset:false,tone:m===warm?'clear':'warm'}})
    assert.ok(render(m,quiet).every(x=>x===0),'После смены тембра остался предыдущий звук')
  }
  // The model must preserve manual gating and release its spectral history
  // on mute. Quiet input after re-enabling must not replay old words.
  const options={...settings,noise:true,neural:true,tone:'clear'}
  const enhanced=new Mic({processorOptions:{...options}})
  assert.ok(enhanced.filter.neural)
  let seed=127
  const fan=quiet.map(()=>.005*((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648-1))
  for(let i=0;i<5;i++) render(enhanced,fan)
  const processed=render(enhanced,speech)
  assert.ok(processed.every(x=>Number.isFinite(x) && Math.abs(x)<=.901))
  assert.ok(processed.slice(0,Math.round(rate*.04)).every(x=>Math.abs(x)<.03))
  assert.ok(processed.slice(Math.round(rate*.04),Math.round(rate*.05)).some(x=>Math.abs(x)>.05))
  // The neighbouring spectrum must come from the right part of the existing
  // ring, including when its length isn't divisible by the FFT hop.
  const {size,neural}=enhanced.filter
  const hop=size/2
  const ramp=Float32Array.from({length:6*size},(_,i)=>
    (.02+.14*i/(6*size))*Math.sin(2*Math.PI*281*i/rate))
  render(enhanced,ramp.subarray(0,5*size-enhanced.filter.position))
  assert.equal(enhanced.filter.position,0)
  const expected=neural.future.slice()
  assert.ok(expected.some(x=>x>1))
  render(enhanced,ramp.subarray(5*size,5*size+hop))
  assert.deepEqual(neural.previous,expected,'Спектр следующего окна не совпадает с прогнозом')
  enhanced.port.onmessage({data:{...options,enabled:false}})
  assert.ok(enhanced.filter.neural.previous.every(x=>x===0))
  assert.ok(neural.future.every(x=>x===0) && neural.ahead.every(x=>x===0))
  assert.equal(neural.body,0)
  assert.ok(render(enhanced,speech).every(x=>x===0))
  enhanced.port.onmessage({data:{...options,automatic:true,threshold:-15}})
  assert.ok(render(enhanced,quiet).every(x=>x===0))
  assert.ok(render(enhanced,speech.map(x=>x*.1)).every(x=>x===0))
  enhanced.port.onmessage({data:{...options,reset:false,neural:false}})
  assert.equal(enhanced.filter.neural,null)
  console.log(rate+' Гц, дБ: тёплый',bass(200).toFixed(2),bass(3800).toFixed(2),
    'чёткий',presence(300).toFixed(2),presence(2800).toFixed(2))
}
