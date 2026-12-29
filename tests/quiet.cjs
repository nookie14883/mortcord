// Паузы измеряем на выходе микрофона и у собеседника после декодирования.
const assert = require('node:assert/strict')

// A non-silent input, including both edges of a mouse switch, a cooling
// fan, crinkling paper and a mouse moving over a fabric pad.
function disturbance(rate, kind, seed=711, seconds=2.4) {
  const x=new Float32Array(Math.ceil(rate*seconds/128)*128)
  const rnd=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/2147483648)-1
  const sin=t=>Math.sin(2*Math.PI*t)
  let rumble=0, hiss=0, slow=0, clump=0
  for(let i=0;i<x.length;i++) {
    const t=i/rate
    rumble=.981*rumble+.019*rnd()
    const sample=rnd()
    hiss=.48*hiss+.52*sample
    slow=.93*slow+.07*sample
    clump=Math.max(.982*clump,rnd()>.986?Math.abs(rnd()):0)
    const rub=t%.55
    const movement=Math.min(1,rub*22,Math.max(0, (.42-rub)*16))
    const texture=(.4+.25*sin(47*t)+.15*sin(6.6*t)+.75*clump)
    x[i]=.041*rumble+.004*sin(256*t+.2*sin(2*t))+.0014*rnd()
    if(kind==='pad') x[i]+=movement*texture*(.036*hiss+.055*slow)
    if(kind==='cloth') x[i]+=movement*texture*(.058*(hiss-slow)+.013*sample)*(.5+clump)
    if(kind==='scrape') x[i]+=movement*(.3+.7*clump)*(.042*slow+.007*sample)
    if(kind==='paper') x[i]+=movement*(.23+clump)*(.036*sample-.018*hiss)
  }
  if(kind==='paper' || kind==='scrape') {
    for(let t=.1;t<seconds-.04;t+=.009+.008*rnd()){
      const k=Math.round(t*rate), pitch=5200+2900*rnd()
      for(let i=0;i<rate*.018;i++) {
        const age=i/rate
        x[k+i]+=.058*(.6*rnd()+sin(pitch*age))*Math.exp(-age*1120)
      }
    }
  }
  if(kind==='click'||kind==='quiet'||kind==='rapid'||kind==='keys'||kind==='desk'){
    const speed=kind==='rapid' ? .08 : kind==='desk' ? .31 : .187
    for(let t=.17;t<seconds-.22;t+=speed*(1+.19*rnd())) {
      const f=kind==='desk'?138+27*rnd():kind==='keys'?685+190*rnd():3760+1600*rnd()
      for(const release of [0,.049+.018*rnd()]) {
        if(kind==='desk'&&release)continue
        const start=Math.round((t+release)*rate)
        const gain=(.90+.4*rnd())*(release ? .41 : 1)*(kind==='quiet' ? .17 : 1)
        for(let i=0;i<rate*.123;i++){
          const p=i/rate
          const tap=kind==='desk'?
            .28*sin(f*p)*Math.exp(-31*p)+.07*sin(430*p)*Math.exp(-66*p)+.034*rnd()*Math.exp(-211*p):
            (.26*rnd()+.16*sin(3910*p))*Math.exp(-685*p)+.17*sin(f*p)*Math.exp(-(kind==='keys'?71:321)*p)+
            .044*sin(1080*p)*Math.exp(-117*p)+.031*sin(543*p)*Math.exp(-88*p)
          x[start+i]+=tap*gain
        }
      }
    }
  }
  return x
}

// Measure the decoded signal, including brief peaks between UI updates.
// Send on the existing virtual microphone and verify the control tone on
// either side of the pause. No device permissions or new tracks required.
async function quietCall(sender,receiver) {
  const signal=['rapid','keys','pad','paper'].map(kind=>disturbance(48000,kind,711,.68))
  const bytes=Buffer.concat(signal.map(x=>Buffer.from(x.buffer)))
  const level=await sender.evaluate(()=>{
    const {gain}=window.testTone
    const previous=gain.gain.value
    gain.gain.value=0
    return previous
  })
  try {
    // Discard the tail of the preceding tone and the decoder's playout queue.
    await receiver.waitForFunction(()=>{
      const meter=window.playbackMeter, samples=new Float32Array(meter.fftSize)
      meter.getFloatTimeDomainData(samples)
      return samples.every(v=>Math.abs(v)<.001)
    },null,{polling:55})
    await receiver.evaluate(()=>{
      const meter=window.playbackMeter, size=meter.fftSize
      meter.fftSize=16384
      const samples=new Float32Array(meter.fftSize)
      let last=meter.context.currentTime, peak=0, gap=0, ready=last+samples.length/meter.context.sampleRate
      const step=()=>{
        const now=meter.context.currentTime
        gap=Math.max(gap,now-last)
        last=now
        if(now<ready) return
        meter.getFloatTimeDomainData(samples)
        for(const x of samples) peak=Math.max(peak,Math.abs(x))
      }
      const timer=setInterval(step,40)
      window.finishPause=()=>{
        delete window.finishPause
        clearInterval(timer)
        step()
        meter.fftSize=size
        return {peak,gap,window:samples.length/meter.context.sampleRate,seconds:last-ready}
      }
    })
    await sender.evaluate(async encoded=>{
      const {output}=window.testTone, context=output.context
      const audio=new Float32Array(Uint8Array.from(atob(encoded),s=>s.charCodeAt(0)).buffer)
      const source=context.createBufferSource()
      source.buffer=context.createBuffer(1,audio.length,48000)
      source.buffer.copyToChannel(audio,0)
      source.connect(output)
      const done=new Promise(resolve=>source.onended=()=>resolve(true))
      source.start(context.currentTime+.45)
      await done
      source.disconnect()
    },bytes.toString('base64'))
    await new Promise(resolve=>setTimeout(resolve,620))
    const measured=await receiver.evaluate(()=>window.finishPause())
    assert.ok(measured.gap<measured.window && measured.seconds>bytes.length/(4*48000),
      'Измеритель звука пропустил часть паузы')
    assert.ok(measured.peak<.001,'Шум слышен у собеседника, пик '+measured.peak)
    console.log('Пик в паузе на приёмнике',measured.peak.toFixed(7))
  } finally {
    await receiver.evaluate(()=>window.finishPause?.())
    await sender.evaluate(v=>window.testTone.gain.gain.value=v,level)
  }
}

module.exports={quietCall,disturbance}

if(require.main===module) {
  let Mic
  globalThis.AudioWorkletProcessor=class {constructor(){this.port={postMessage(){}}}}
  globalThis.registerProcessor=(name,ctor)=>{if(name==='mortcord-mic') Mic=ctor}
  require('../web/mic.js')

  function render(signal,mode,noise=true) {
    const delay=Math.round(sampleRate*.04)
    const input=new Float32Array(Math.ceil((signal.length+delay)/128)*128)
    input.set(signal)
    globalThis.currentTime=0
    const mic=new Mic({processorOptions:{enabled:true,reset:true,gain:1,gainDb:0,
      threshold:-60,automatic:mode!=='ptt',calibrate:mode==='auto',tone:'natural',noise,neural:noise}})
    const out=new Float32Array(input.length)
    let open=false
    for(let i=0;i<input.length;i+=128) {
      globalThis.currentTime=i/sampleRate
      mic.process([[input.subarray(i,i+128)]],[[out.subarray(i,i+128)]])
      open ||= mic.open
    }
    assert.ok(out.every(Number.isFinite))
    return {out,open,delay}
  }

  // Контрольный вектор из features() и округлённых весов из train-activity.py.
  // Смещение проверяет переход по кольцу в середине окна.
  function checkModel(rate,expected) {
    const mic=new Mic({processorOptions:{enabled:true,reset:true,gain:1,gainDb:0,
      threshold:-45,automatic:true,tone:'natural',noise:true,neural:true}})
    const {filter,delay}=mic, start=delay.length-97, net=filter.neural
    const sin=t=>Math.sin(2*Math.PI*t)
    for(let i=0;i<delay.length;i++) {
      const t=i/rate
      delay[(start+i)%delay.length]=.04*sin(174*t)+.029*sin(522*t)+.019*sin(1161*t)+
        .007*sin((3157+t*1700)*t)+.052*Math.exp(-Math.abs(t-.011)*277)*sin(4870*t)
    }
    filter.preview(delay,start)
    net.desk.presence(net)
    const score=net.desk.guard.inspect(net,delay,start)
    assert.ok(Math.abs(score-expected)<.00002,'Оценка речи при '+rate+' Гц, выход '+score)
  }

  let cases=0
  for(const [rate,score] of [[32000,.9924691],[44100,.99498268],[48000,.93614834],[96000,.93599927]]) {
    globalThis.sampleRate=rate
    checkModel(rate,score)
    for(const [mode,seed] of [['manual',97231],['auto',3441],['ptt',713]]) {
      for(const kind of ['click','quiet','rapid','keys','desk','pad','cloth','paper','scrape','hum']) {
        const x=disturbance(rate,kind,seed,1.38)
        for(const level of [1,4]) {
          const input=x.map(v=>Math.max(-1,Math.min(1,v*level)))
          const {out,open}=render(input,mode)
          const info=[rate,mode,kind,level].join(' ')
          assert.ok(input.some(v=>Math.abs(v)>.003),info)
          assert.ok(out.every(v=>v===0),'В паузе появился звук '+info)
          if(mode!=='ptt') assert.ok(!open,'Ложная активация '+info)
          cases++
        }
      }
    }
    // Проверяем, что фильтр отключается и сигнал действительно проходит.
    const raw=disturbance(rate,'rapid')
    assert.ok(render(raw,'ptt',false).out.some(v=>Math.abs(v)>.05))
  }
  globalThis.sampleRate=48000
  for(const kind of ['click','rapid','keys','desk','paper','pad','cloth']) {
    const sin=t=>Math.sin(2*Math.PI*t)
    const x=disturbance(sampleRate,kind,711,2.6).map((noise,i)=>{
      const t=i/sampleRate-.8, phase=t*(159+6*t)
      const envelope=Math.max(0,Math.min(1,Math.max(-t,t-.88)/.013))
      return noise+envelope*(.076*sin(phase)+.034*sin(3*phase)+.018*sin(7*phase))
    })
    const {out,delay}=render(x,'auto')
    const part=(a,b)=>out.subarray(delay+Math.round(a*sampleRate),delay+Math.round(b*sampleRate))
    for(const [a,b] of [[.2,.75],[1.85,2.47]]) {
      const y=part(a,b)
      assert.ok(y.reduce((s,v)=>s+v*v,0)/y.length>.0002,'Пропал голос рядом с шумом '+kind)
    }
    assert.ok(part(1.04,1.6).every(v=>v===0),'Шум продлил фразу '+kind)
  }
  console.log('Пауз без ложной передачи',cases)
}
