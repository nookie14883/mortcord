// Набор текста продолжается, когда человек начинает говорить.
const assert = require('node:assert/strict')
let Mic
globalThis.AudioWorkletProcessor = class {constructor() {this.port = {postMessage(){}}}}
globalThis.registerProcessor = (name,ctor)=>{if(name==='mortcord-mic') Mic=ctor}
require('../web/mic.js')

function render(input) {
  globalThis.currentTime=0
  const out=new Float32Array(input.length)
  const mic=new Mic({processorOptions:{reset:true,enabled:true,gain:1,gainDb:0,threshold:-45,
    tone:'natural',automatic:true,calibrate:false,noise:true,neural:true}})
  for(let i=0;i<input.length;i+=128) {
    globalThis.currentTime=i/sampleRate
    mic.process([[input.subarray(i,i+128)]],[[out.subarray(i,i+128)]])
  }
  assert.ok(out.every(Number.isFinite))
  return out.subarray(Math.round(.04*sampleRate))
}

function scene(hz) {
  let seed=9341, phase=0, prev=0
  const noise=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  const wave=x=>Math.sin(2*Math.PI*x)
  const keys=new Float32Array(128*Math.ceil(3.2*hz/128))
  const starts=Array.from({length:24},(_,k)=>Math.round(hz*(.20+k*.12+.012*noise())))
  // Отдельные резонансы стола и корпуса клавиатуры, более тихий обратный ход.
  for(const [k,start] of starts.entries()) {
    seed=7919+71*k
    const desk=455+85*noise(), key=1480+78*noise(), gain=1+.39*noise()
    for(const delta of [0,Math.round(hz*(.054+.013*noise()))]) {
      for(let j=0;j<.082*hz;j++) {
        const t=j/hz
        keys[start+delta+j]+=gain*(delta ? .47 : 1)*(.033*wave(desk*t)*Math.exp(-57*t)+
          .115*wave(key*t)*Math.exp(-107*t)+.07*wave(2310*t)*Math.exp(-147*t)+.092*noise()*Math.exp(-392*t))
      }
    }
  }
  const voice=keys.map((_,i)=>{
    const t=i/hz-1.3, x=noise()
    if(t<0) return 0
    phase+=(146+27*wave(.84*t)+13*wave(3*t))/hz
    const a=.5+.5*wave(2.4*t), s=Math.max(0,Math.min(1,(.071-Math.abs(t%1-.48))/.02))
    const v=.034*wave(phase)+(.007+.02*a)*wave(3*phase)+(.021-.014*a)*wave(5*phase)+
      .011*wave(8*phase)+.008*wave(12*phase)+.006*a*wave(16*phase)
    const y=Math.min(1,t/.024)*(1-s)*v*(.8+.28*wave(3.2*t))+s*.019*(x-prev)
    prev=x
    return y
  })
  return {keys,voice,starts}
}

function measure({keys,voice,starts},level) {
  const clean=render(voice.map(x=>level*x))
  const mix=render(voice.map((x,i)=>level*x+keys[i]))
  let tap=0, raw=0, err=0, ref=0, original=0, retained=0, min=1
  for(let k=10;k<starts.length;k++) {
    let aa=0, ab=0, ax=0, bx=0, xx=0
    for(let i=starts[k];i<(starts[k+1]??Math.round(3.1*sampleRate));i++) {
      const a=clean[i], b=mix[i], x=keys[i]
      aa+=a*a; ab+=a*b; ax+=a*x; bx+=b*x; xx+=x*x
      original+=(level*voice[i])**2
      err+=(b-a)**2
    }
    // Убираем совпадение с голосом из эталона удара перед оценкой его остатка.
    tap+=(bx-ab*ax/aa)**2/(xx-ax*ax/aa)
    raw+=xx
    ref+=aa
    retained+=ab
    min=Math.min(min,ab/aa)
  }
  const db=v=>+(10*Math.log10(v/raw)).toFixed(2)
  return {hz:sampleRate,level,tapDb:db(tap),errorDb:db(err),clean:+Math.sqrt(ref/original).toFixed(3),
    voice:+(retained/ref).toFixed(3),min:+min.toFixed(3)}
}

const rows=[]
for(globalThis.sampleRate of [44100,48000]) {
  const input=scene(sampleRate)
  for(const level of [1,.5]) rows.push(measure(input,level))
}
console.table(rows)
for(const row of rows) {
  const quiet=row.level<1
  assert.ok(row.tapDb < (quiet ? -23 : -20),'Слышны нажатия после долгой печати')
  assert.ok(row.errorDb < (quiet ? -11 : -7.5),'Искажения при наложении клавиш на речь')
  assert.ok(row.clean>.98 && row.voice>(quiet ? .824 : .873) && row.min>.21,'При печати теряются фрагменты голоса')
}

// Длительная речь без совпадений не должна удерживать старый профиль.
function checkLifetime(rate) {
  globalThis.sampleRate=rate
  const options={reset:true,enabled:true,gain:1,gainDb:0,threshold:-45,
    tone:'natural',automatic:true,calibrate:false,noise:true,neural:true}
  const mic=new Mic({processorOptions:options})
  const net=mic.filter.neural, desk=net.desk
  const peak=Math.round(1550/desk.step)
  function frame(t,voiced,match) {
    globalThis.currentTime=t
    net.current.fill(0)
    if(voiced) net.current[Math.round(520/desk.step)]=120
    if(match) {
      net.current[peak-1]=net.current[peak+1]=6
      net.current[peak]=12
      net.current[Math.round(5000/desk.step)]=1
    }
    net.result.fill(1)
    desk.apply(net)
  }
  for(const t of [0,.08,.16]) frame(t,false,true)
  assert.equal(desk.count,3)
  const before=desk.profile.slice()
  frame(1.2,true,true)
  frame(1.5,true,false)
  assert.equal(desk.count,3)
  assert.deepEqual(desk.profile,before,'Во время речи изменилась оценка шума')
  frame(2,true,false)
  assert.equal(desk.count,0)
  for(let i=1;i<=8;i++) frame(2+i*desk.hop,false,false)
  for(const t of [3,3.08,3.16]) frame(t,false,true)
  assert.equal(desk.count,3)
  frame(3.66,true,true)
  assert.equal(desk.match,3.66)
  for(let i=2;i<=13;i++) frame(3.16+i*.5,true,true)
  assert.equal(desk.count,0,'Затянулось применение старого профиля')
  mic.port.onmessage({data:options})
  assert.ok(desk.profile.every(v=>v===0) && !desk.stable && !desk.mid)
  assert.equal(desk.match,-Infinity)
}
for(const rate of [32000,44100,48000]) checkLifetime(rate)
