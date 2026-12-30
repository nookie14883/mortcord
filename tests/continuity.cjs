// Гласные меняют высоту и громкость. Мышь и клавиатура перекрывают
// середину слов и начало фразы. Все сигналы здесь синтетические.
const assert = require('node:assert/strict')
let Processor
globalThis.AudioWorkletProcessor = class {constructor(){this.port={postMessage(){}}}}
globalThis.registerProcessor = (name,type)=>{if(name==='mortcord-mic')Processor=type}
require('../web/mic.js')
const sine = t=>Math.sin(2*Math.PI*t)

function scene(rate,seed,keys) {
  const rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  const voice=new Float32Array(Math.round(rate*3.65))
  const noise=new Float32Array(voice.length), events=[]
  let phase=0,smooth=0,prev=0
  const pitch=118+rand()*32
  for(let i=0;i<voice.length;i++){
    const t=i/rate
    phase+=(pitch+18*sine(.84*t)+6*sine(3.8*t))/rate
    const s=rand()
    smooth=.97*smooth+.03*s
    noise[i]=.014*smooth+.0031*sine(235*t+.31*sine(4*t))+.00051*s
    if(t>.73 && t<2.91){
      const a=Math.min(1,(t-.73)/.035,(2.91-t)/.045)
      const word=.59+.32*sine(3.76*t)+.09*sine(7*t)
      const vowel=sine(phase)+.65*sine(phase*2)+(.63+.44*sine(4*t))*sine(phase*4)+
        .44*sine(phase*5+.32*sine(7*t))+.21*sine(phase*10)+.14*sine(phase*17)
      const consonant=Math.max(0,Math.min(1,9*sine(2.4*t)-7.6))
      voice[i]=.036*a*word*((1-consonant)*vowel+(.021+.37*consonant)*(s-prev))
    }
    prev=s
  }
  for(let start=.08;start<3.45;start+=(keys ? .093 : .146)+rand()*.031){
    for(const edge of [0,.043+.018*rand()]){
      const at=Math.round(rate*(start+edge))
      events.push(at)
      const hz=(keys ? 1030 : 2770)+rand()*(keys ? 510 : 850)
      const amp=(keys ? .128 : .074)*(1+.41*rand())*(edge ? .61 : 1)
      let last=0
      for(let k=0;k<.065*rate;k++){
        const t=k/rate, n=rand()
        const peak=.85*(n-.73*last)*Math.exp(-(keys ? 450 : 970)*t)
        const ring=.49*sine(hz*t)*Math.exp(-(keys ? 99 : 260)*t)
        const low=(keys ? .17 : .10)*sine((keys ? 325 : 938)*t)*Math.exp(-65*t)
        noise[at+k]+=amp*(peak+ring+low)
        last=n
      }
    }
  }
  return {voice,noise,events}
}

function processMic(signal,events,mode,hint){
  globalThis.currentTime=0
  const mic=new Processor({processorOptions:{enabled:true,reset:true,epoch:4,mouse:hint,
    threshold:-45,gain:1,gainDb:0,calibrate:mode==='auto',automatic:mode!=='ptt',
    noise:true,neural:true,tone:'natural'}})
  const delay=mic.delay.length, x=new Float32Array(128*Math.ceil((signal.length+delay)/128))
  assert.equal(delay,Math.round(sampleRate*.04))
  const y=new Float32Array(x.length)
  x.set(signal)
  let event=0
  for(let i=0;i<x.length;i+=128){
    globalThis.currentTime=i/sampleRate
    if(hint && event<events.length && i>=events[event]+sampleRate*.011){
      mic.port.onmessage({data:{pulse:currentTime,epoch:4}})
      event++
    }
    mic.process([[x.subarray(i,i+128)]],[[y.subarray(i,i+128)]])
  }
  assert.ok(y.every(Number.isFinite))
  const {continuity,guard}=mic.filter.neural.desk
  assert.equal(continuity.input.length,110)
  assert.equal(continuity.history.length,24)
  assert.equal(continuity.gates.length,72)
  assert.equal(continuity.scores.length,10)
  assert.ok(continuity.scores.every(p=>p>=0&&p<=1))
  mic.filter.neural.reset()
  assert.equal(continuity.strength,0)
  assert.equal(continuity.stable,0)
  assert.ok(!continuity.formant && !continuity.age && !continuity.body)
  assert.equal(guard.word,0)
  assert.equal(guard.rescue,0)
  assert.equal(continuity.dwell,0)
  assert.equal(continuity.bridge,0)
  for(const field of ['input','history','gates','scores','level','floor','contrast','roomBand']){
    assert.ok(continuity[field].every(x=>x===0),'Не очищено состояние '+field)
  }
  return y.subarray(delay,delay+signal.length)
}

function metrics(voice,noise,y,rate) {
  const size=Math.round(rate*.02)
  let gaps=0,missing=0,active=0,tail=0,longest=0,signal=0,kept=0,mix=0,taps=0,err=0,worst=0
  for(let i=Math.round(rate*.74);i<2.9*rate;i+=size){
    let a=0,b=0,c=0,d=0,e=0
    for(let j=i;j<i+size;j++){
      const u=voice[j],v=noise[j],s=y[j]
      a+=u*u;b+=v*v;c+=u*v;d+=s*u;e+=s*v
      err+=(s-u)**2
    }
    // Убираем случайную корреляцию голоса и клавиш.
    const x=a-c*c/b,z=b-c*c/a,level=(d-e*c/b)/x
    kept+=level*x;signal+=x
    taps+=(e-d*c/a)**2/z;mix+=z
    if(a<size*2.5e-5){tail=0;continue}
    active++
    if(level<.25){gaps++;longest=Math.max(longest,++tail)}else tail=0
    if(level<.65)missing++
  }
  for(let i=Math.round(3.24*rate);i<y.length;i++)worst=Math.max(worst,Math.abs(y[i]))
  return {active,gaps,missing,longest,kept:kept/signal,leak:10*Math.log10(taps/mix),err:10*Math.log10(err/signal),worst}
}

const cases=[[true,'auto',false],[true,'manual',false],[false,'ptt',true],[false,'auto',false]]
const rows=[]
for(globalThis.sampleRate of [32000,44100,48000,96000]){
  for(const [keys,mode,hint] of cases){
    for(const seed of [423,38149,85499,854222,3812,9753]){
      const {voice,noise,events}=scene(sampleRate,seed,keys)
      const out=processMic(voice.map((x,i)=>x+noise[i]),events,mode,hint)
      const row=metrics(voice,noise,out,sampleRate)
      assert.ok(row.worst<.00001,'Продление фразы в паузе '+[sampleRate,mode,seed])
      assert.ok(row.kept>.82,'Пропадает голос '+[sampleRate,mode,seed])
      rows.push({...row,keys})
    }
  }
}

for(const keys of [true,false]){
  const part=rows.filter(r=>r.keys===keys)
  const sum=k=>part.reduce((n,r)=>n+r[k],0)
  const mean=k=>sum(k)/part.length
  const longest=Math.max(...part.map(r=>r.longest))
  assert.equal(part.length,48)
  assert.ok(sum('active')>4900)
  console.log(keys?'Печать':'Мышь',sum('gaps'),'из',sum('active'),'провалов, подряд до',20*longest,'мс',
    'ниже 65% уровня',sum('missing'),'остаток помех',mean('leak').toFixed(2),'дБ')
  assert.ok(sum('gaps')<(keys?245:67) && longest<=(keys?5:2),'Провалы речи')
  assert.ok(sum('missing')<(keys?470:180),'Частые перепады уровня')
  assert.ok(mean('leak')<(keys?-10.35:-5.87),'Избыточный шум')
  assert.ok(mean('err')<(keys?-5.2:-8),'Искажения речи')
}
