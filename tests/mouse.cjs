// Проверяем выход рабочего AudioWorklet. Реальные устройства не требуются.
const assert=require('node:assert/strict')
const {disturbance}=require('./quiet.cjs')
let Processor
globalThis.AudioWorkletProcessor=class {constructor(){this.port={postMessage(){}}}}
globalThis.registerProcessor=(name,ctor)=>{if(name==='mortcord-mic')Processor=ctor}
require('../web/mic.js')

function create(mouse,mode='manual') {
  globalThis.currentTime=0
  return new Processor({processorOptions:{enabled:true,reset:true,epoch:6,gain:1,gainDb:0,mouse,
    threshold:-60,automatic:mode!=='ptt',calibrate:mode==='auto',tone:'natural',noise:true,neural:true}})
}

function render(signal,events=[],offset=null,mode='manual',checkGain=false) {
  const mic=create(offset!==null,mode)
  const delay=mic.delay.length
  const data=new Float32Array(128*Math.ceil((signal.length+delay)/128))
  const out=new Float32Array(data.length)
  data.set(signal)
  let k=0
  for(let j=0;j<data.length;j+=128){
    globalThis.currentTime=j/sampleRate
    if(offset!==null && k<events.length && j>=events[k]+offset*sampleRate/1000) {
      mic.port.onmessage({data:{pulse:currentTime,epoch:6}})
      k++
    }
    mic.process([[data.subarray(j,j+128)]],[[out.subarray(j,j+128)]])
  }
  assert.ok(out.every(Number.isFinite))
  if(checkGain){
    assert.equal(mic.gainDb,0,'Отброшенный шум изменил усиление голоса')
    assert.equal(mic.calibration.peak,-100,'Стук попал в оценку громкости речи')
    assert.equal(mic.calibration.spoken,false)
  }
  return out.subarray(delay,delay+signal.length)
}

// Verify expiry in audio time independently of the native timer.
function pulseLifecycle(){
  const mic=create(true), config={...mic.params}
  const send=data=>mic.port.onmessage({data})
  globalThis.currentTime=1
  for(const pulse of [0,.75,2,Infinity,NaN,null,'1'])send({epoch:6,pulse})
  send({epoch:5,pulse:1})
  assert.equal(mic.filter.mouseUntil,-Infinity)
  send({epoch:6,pulse:.98})
  assert.ok(mic.filter.mouseUntil>1 && mic.filter.mouseUntil<1.15)
  const advance=at=>{
    globalThis.currentTime=at
    const frame=new Float32Array(128)
    for(let i=0;i<4;i++)mic.process([[frame]],[[frame]])
    return mic.filter.neural.desk.assisted
  }
  assert.ok(advance(1.01) && !advance(1.2),'Просроченная метка в аудиопотоке')
  for(const mouseAccess of [true,false]){
    send({epoch:6,pulse:1.2})
    assert.ok(mic.filter.mouseUntil>1.2)
    send({...config,reset:false,mouseAccess})
    assert.equal(mic.filter.mouseUntil,-Infinity,'Смена источника не должна сохранять старую метку')
  }
  for(const change of [{enabled:false},{mouse:false},{testing:true}]){
    send({...config,...change})
    send({epoch:6,pulse:1.2})
    assert.equal(mic.filter.mouseUntil,-Infinity)
  }
  send({...config,epoch:7})
  send({epoch:6,pulse:1.2})
  assert.equal(mic.filter.mouseUntil,-Infinity)
  send('stop')
  send({epoch:7,pulse:1.2})
  assert.equal(mic.filter.mouseUntil,-Infinity)
}

// A resonating switch released 50–250 ms after the press. Mix the same
// events into short pauses, continuous vowels and quiet consonants.
function trial(rate,seed,kind,speech='pause'){
  const f=x=>Math.sin(2*Math.PI*x)
  const rnd=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/2147483648)-1
  const n=128*Math.ceil(rate*2.58/128), x=new Float32Array(n),taps=new Float32Array(n)
  let prev=0,low=0,hum=0,phase=0
  const on=[.51,.59,.912,1.157,1.662,1.719,1.878,1.979,2.195,2.263]
  const events=on.map(t=>Math.round((t+.012*rnd())*rate))
  for(let i=0;i<n;i++){
    const t=i/rate
    const hiss=rnd(), pulse=1-Math.max(0,Math.min(1,(.067-Math.abs(t%1.1-.52))/.022))
    phase+=(142+18*f(.8*t)+5*f(3*t))/rate
    let gain=Math.min(1,t/.025)*(.84+.15*f(3.2*t))
    if(speech==='pause'){
      let tt=1
      for(const s of on)tt=Math.min(tt,Math.abs(t-s))
      gain=Math.min(1,Math.max(0,(tt-.064)/.025))
    }
    low=.95*low+.05*hiss
    hum=.985*hum+.015*rnd()
    const tone=.072*f(phase)+.033*f(phase*3)+.017*f(phase*6)+.013*f(phase*9)+.007*f(phase*16)
    x[i]=gain*(speech==='s' ? tone*pulse+(hiss-prev)*.026*(1-pulse) : tone)
    taps[i]=.005*low+.019*hum+.00048*rnd()+.0014*f(t*240+.1*f(t*3))
    prev=hiss
  }
  for(const [which,at] of events.entries()){
    const pitch=3350+2000*rnd(),pitch2=730+400*rnd()
    const amp=(which%2 ? .75 : 1)*(.91+.22*rnd())
    let s1=0,s2=0
    for(let k=0;k<.068*rate;k++){
      const t=k/rate
      const noise=rnd()
      s1=.44*s1+.56*noise
      s2=.82*s2+.18*noise
      let y
      if(kind==='desk') y=.058*noise*Math.exp(-452*t)+.15*f((150+which)*t)*Math.exp(-40*t)+.048*f(pitch2*t)*Math.exp(-55*t)
      if(kind==='air') y=.075*(noise-s1)*Math.exp(-224*t)+.045*f((pitch+5500)*t)*Math.exp(-470*t)+.021*s2*Math.exp(-116*t)
      if(kind==='ring') y=.15*(s1-s2)*Math.exp(-245*t)+.1*f((pitch+1400)*t)*Math.exp(-112*t)+.037*f(pitch2*t)*Math.exp(-90*t)
      taps[at+k]+=y*amp
    }
  }
  return {speech:x,taps,events}
}

const db=x=>10*Math.log10(Math.max(1e-16,x))
function inGaps(kind,offset){
  const {speech,taps,events}=trial(sampleRate,440,kind)
  const out=render(speech.map((x,i)=>x+taps[i]),events,offset)
  let peak=0
  for(const start of events)for(let i=start-96;i<start+1440;i++)peak=Math.max(peak,Math.abs(out[i]))
  assert.ok(out.some(v=>Math.abs(v)>.02),'Пропала контрольная фраза')
  return db(peak**2)
}

// Measure transient energy after removing its accidental correlation with
// clean speech. The second difference emphasizes short high-frequency edges.
const edge=(a,i)=>a[i]-2*a[i-1]+a[i-2]
function underVoice(offset,mode){
  const {speech,taps,events}=trial(sampleRate,602,'air',mode)
  const ref=render(speech),control=render(speech,events,offset)
  const out=render(speech.map((x,i)=>x+taps[i]),events,offset)
  let power=0,preserved=0,raw=0,residual=0,clean=0
  for(const start of events){
    let aa=0,ab=0,ax=0,bx=0,xx=0
    for(let i=start-144;i<start+912;i++){
      const a=edge(ref,i), b=edge(out,i), x=edge(taps,i)
      aa+=a*a;ab+=a*b;ax+=a*x;bx+=b*x;xx+=x*x
      power+=ref[i]**2
      preserved+=ref[i]*out[i]
      clean+=ref[i]*control[i]
    }
    residual+=(bx-ab*ax/(aa+1e-15))**2/Math.max(1e-10,xx-ax*ax/(aa+1e-15))
    raw+=xx
  }
  assert.ok(power>.1 && clean/power>.985,'Ложная метка приглушила речь')
  return [db(residual/raw),preserved/power]
}

globalThis.sampleRate=48000
pulseLifecycle()
for(const offset of [null,-60,0,17,32,84]){
  const peaks=['air','ring','desk'].map(kind=>inGaps(kind,offset))
  const a=underVoice(offset,'voice'),s=underVoice(offset,'s')
  assert.ok(peaks.every(db=>db<-65),'Механический удар слышен в паузе')
  assert.ok(a[0]<-43 && a[1]>.97 && s[0]<-5 && s[1]>.97,'Теряется голос или слышны клики')
  if(offset===0) assert.ok(s[0]<-7.5,'Метка не помогла отделить клик от шипящей')
  console.log('Задержка метки',offset??'без метки',...peaks.map(p=>p.toFixed(2)),...a.map(x=>x.toFixed(3)),...s.map(x=>x.toFixed(3)))
}

// Loud, near-clipping switches used to start a new phrase in the idle gate.
let opens=0,total=0
for(globalThis.sampleRate of [48000,44100]){
  for(const seed of [711,10293,38174,322312,3774,60,40881,28549]){
    for(const kind of ['click','quiet','rapid','keys','desk']){
      const x=disturbance(sampleRate,kind,seed,1.38)
      for(const gain of [1,4,8]){
        const y=render(x.map(v=>Math.min(1,Math.max(-1,v*gain))))
        total++
        if(y.some(Boolean))opens++
      }
    }
  }
}
console.log('Ложные открытия микрофона',opens,'из',total)
assert.equal(opens,0,'Слишком громкий щелчок открыл передачу')

// At 32 kHz an overloaded switch can leave a short, pitched tail. Check
// different input paths, and that the next voiced syllable gets through.
const extra=[
  [32000,'rapid',5637,6.8,'auto'],
  [32000,'keys',1231,6.8,'manual'],
  [32000,'quiet',642,1,'auto'],
  [32000,'paper',320018,6.8,'ptt'],
  [44100,'scrape',12384604,5.25,'auto',1.5],
  [48000,'hum',7751,6.8,'ptt'],
  [32000,'cloth',371527448,5.8,'ptt',1.8],
  [32000,'cloth',9459460,7,'auto',1.6],
  [32000,'paper',13334931,.45,'auto',1.6],
  [44100,'cloth',7751,6.8,'ptt'],
  [48000,'cloth',12498682,5.25,'auto',1.5],
  [48000,'rapid',371539587,5.8,'auto',1.8],
]
for(const [rate,kind,seed,gain,mode,seconds=1.38] of extra){
  globalThis.sampleRate=rate
  const x=disturbance(rate,kind,seed,seconds)
  const noise=x.map(v=>Math.min(1,Math.max(-1,v*gain)))
  assert.ok(!render(noise,[],null,mode,mode==='auto').some(Boolean),kind+' opened '+mode+' at '+rate)
  const {speech}=trial(rate,602,'air','voice')
  const phrase=new Float32Array(x.length+Math.round(rate*.24))
  phrase.set(noise)
  phrase.set(speech.subarray(0,phrase.length-x.length),x.length)
  const mixed=render(phrase,[],null,mode).subarray(x.length)
  const start=rate*.12|0
  let reference=0,cross=0
  for(let i=0;i<start;i++){
    cross+=speech[i]*mixed[i]
    reference+=speech[i]**2
  }
  const ratio=cross/reference
  assert.ok(ratio>.75 && ratio<1.35,kind+' изменил громкость следующего слога при '+rate)
}

if(process.argv.includes('--stress')){
  const series=(n,first,step)=>Array.from({length:n},(_,i)=>first+step*i)
  const rates=[32000,44100,48000,96000]
  const groups=[
    {rates,seconds:1.38,gains:[1,6.8],auto:0,
      seeds:[400212,5637,713001,144002,1231,642,20121,320018,5533912,13233801,7751,98152]},
    {rates,seconds:1.5,gains:[1,5.25],auto:1,seeds:series(14,12346578,19013)},
    {rates:rates.slice(0,3),seconds:1.8,gains:[1.25,5.8],auto:0,seeds:series(18,371503170,12139)},
    {rates,seconds:1.6,gains:[.45,3.3,7.3],auto:0,seeds:series(9,7513809,970187)},
    {rates:rates.slice(0,3),seconds:1.42,gains:[2.1,5],auto:2,seeds:series(8,501811,75173)},
    {rates,seconds:1.6,gains:[1,5,7],auto:1,seeds:series(10,9247741,70573)},
    {rates,seconds:2.1,gains:[1,4,8],auto:1,seeds:series(8,172852,713)},
  ]
  const kinds=['click','quiet','rapid','keys','desk','pad','cloth','paper','scrape','hum']
  let count=0
  const failed=[]
  for(const group of groups)for(globalThis.sampleRate of group.rates){
    for(const seed of group.seeds)for(const kind of kinds){
      const mode=seed%3===group.auto?'auto':seed%3===2?'ptt':'manual'
      const noise=disturbance(sampleRate,kind,seed,group.seconds)
      for(const gain of group.gains){
        const y=render(noise.map(v=>Math.min(1,Math.max(-1,v*gain))),[],null,mode)
        count++
        if(y.some(Boolean))failed.push({kind,sampleRate,seed,mode,gain})
      }
    }
  }
  console.log('Расширенная проверка',count,'ложных открытий',failed.length)
  assert.equal(count,6880)
  assert.deepEqual(failed,[])
}
