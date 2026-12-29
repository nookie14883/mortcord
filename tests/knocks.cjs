// Воспроизводим смену громкости без доступа к микрофону и личным записям.
const assert = require('node:assert/strict')
let Mic
globalThis.AudioWorkletProcessor = class { constructor() { this.port = {postMessage(){}} } }
globalThis.registerProcessor = (name,ctor)=>{ if(name==='mortcord-mic') Mic=ctor }
require('../web/mic.js')

const wave = cycles=>Math.sin(2*Math.PI*cycles)
function render(input,automatic=true) {
  globalThis.currentTime=0
  const mic=new Mic({processorOptions:{reset:true,enabled:true,noise:true,neural:true,
    automatic,calibrate:automatic,gain:1,gainDb:0,threshold:-45,tone:'natural'}})
  const output=new Float32Array(input.length)
  let dip=0, clang=0, knock=0
  for(let i=0;i<input.length;i+=128) {
    globalThis.currentTime=i/sampleRate
    mic.process([[input.subarray(i,i+128)]],[[output.subarray(i,i+128)]])
    const desk=mic.filter.neural.desk
    if (desk.clang) clang++
    if (desk.thump) knock++
    if (currentTime<.9) dip=Math.min(dip,mic.gainDb)
  }
  assert.ok(output.every(v=>Number.isFinite(v) && Math.abs(v)<=1))
  return {audio:output.subarray(Math.round(.04*sampleRate)),dip,clang,knock}
}

function measure(rate,pitch) {
  globalThis.sampleRate=rate
  const silence=new Float32Array(128*Math.ceil(rate*1.7/128))
  const knock=silence.map((_,i)=>{
    const t=i/rate-.45
    if(t<0 || t>.29) return 0
    return .66*wave(74*t)*Math.exp(-19*t) + .09*wave(312*t)*Math.exp(-52*t) +
      .026*wave(1600*t)*Math.exp(-170*t)
  })
  const voice=silence.map((_,i)=>{
    const t=i/rate-.9
    if(t<0 || t>.4) return 0
    const phase=pitch*t+22*t*t
    return Math.min(1,t/.012,(.4-t)/.04)*(.028*wave(phase)+.014*wave(3*phase)+.009*wave(7*phase))
  })
  const ring=silence.map((_,i)=>{
    const t=i/rate-.518
    if(t<0 || t>.19) return 0
    return .09*Math.exp(-12*t)*(wave(225*t)+wave(2830*t)+wave(5400*t)+wave(10300*t))
  })
  const hiss=silence.map((_,i)=>{
    const t=i/rate-.515
    return t>=0 && t<.16 ? .043*(wave(4150*t)+wave(5700*t)+wave(9900*t)) : 0
  })
  const mixed=render(voice.map((v,i)=>v+knock[i]))
  const clean=render(voice)
  const metal=render(ring.map((v,i)=>v+knock[i]),false)
  const consonant=render(hiss,false)
  function energy(x,a,b) {
    let sum=0
    for(let i=Math.round(a*rate);i<b*rate;i++) sum+=x[i]*x[i]
    return sum
  }
  const speech=Math.sqrt(energy(mixed.audio,.91,1.02)/energy(clean.audio,.91,1.02))
  const db=(x,y,a,b)=>10*Math.log10(energy(x,a,b)/energy(y,a,b)+1e-12)
  return {rate,pitch,dip:+mixed.dip.toFixed(2),speech:+speech.toFixed(2),knock:mixed.knock,
    knockDb:+db(mixed.audio,knock,.45,.73).toFixed(1),ring:metal.clang,
    ringDb:+db(metal.audio,ring,.54,.69).toFixed(1),hiss:consonant.clang,
    hissDb:+db(consonant.audio,hiss,.54,.64).toFixed(1)}
}
// Соседние кадры уже лежат в буфере. Первый кадр должен пройти
// через тот же фильтр, что и пик удара в следующем кадре.
function checkOnsets(rate) {
  globalThis.sampleRate=rate
  globalThis.currentTime=1
  function spectrum() {
    const mic=new Mic({processorOptions:{reset:true,enabled:true,noise:true,neural:true,
      automatic:true,calibrate:false,gain:1,gainDb:0,threshold:-45,tone:'natural'}})
    const net=mic.filter.neural, desk=net.desk
    net.result.fill(1)
    const bin=hz=>Math.round(hz/desk.step)
    const put=(frame,hz,power)=>{ frame[bin(hz)]=power/desk.scale }
    return {net,desk,put,bin}
  }
  function knock(nextLow) {
    const {net,desk,put,bin}=spectrum()
    put(net.previous,80,.00004)
    put(net.current,80,.00006)
    put(net.current,210,.00005)
    put(net.current,540,.00014)
    put(net.current,1700,.00001)
    put(net.future,80,.0008)
    put(net.future,210,nextLow)
    desk.apply(net)
    return net.result[bin(80)]
  }
  assert.ok(knock(.0003)<.05,'Пропущено начало удара')
  assert.ok(knock(.0006)>.95,'За удар принято начало гласной')

  function ring(rising) {
    const {net,desk,put,bin}=spectrum()
    put(net.current,80,.0015)
    put(net.current,210,.0001)
    put(net.current,1500,.00015)
    put(net.current,5600,.000025)
    put(net.current,11000,.000005)
    put(net.previous,5600,rising ? .000001 : .000025)
    put(net.future,5600,rising ? .00011 : .000025)
    desk.apply(net)
    return {clang:desk.clang,high:net.result[bin(5600)]}
  }
  const onset=ring(true)
  assert.ok(onset.clang && onset.high<.05,'Слышен первый щелчок звона')
  assert.equal(ring(false).clang,0,'Ровный шипящий звук принят за звон')

  function tail(rising) {
    const {net,desk,put,bin}=spectrum()
    desk.clang=.12
    put(net.previous,80,.00032)
    put(net.current,80,.0002)
    put(net.current,550,.0001)
    put(net.current,11000,.000003)
    for(const hz of [1600,5600]) {
      put(net.previous,hz,.00006)
      put(net.current,hz,.00003)
      put(net.future,hz,rising ? .00007 : .00001)
    }
    desk.apply(net)
    return net.result[bin(550)]
  }
  assert.ok(tail(false)<.05 && tail(true)>.5,'Затухание звона не отделено от нового звука')

  const {net}=spectrum()
  net.support=3
  assert.equal(net.canBridge(false),true)
  net.desk.thump=.1
  assert.equal(net.canBridge(false),false,'Трение после удара открывает микрофон')
  assert.equal(net.canBridge(true),true,'Прервалась начатая фраза')
  net.body=1
  assert.equal(net.canBridge(false),true,'Пропала гласная после удара')
  net.body=0
  net.sibilant=1
  assert.equal(net.canBridge(false),true,'Пропала шипящая после удара')
  net.support=2
  assert.equal(net.canBridge(true),false,'Недостаточно кадров для подтверждения речи')

  function typing(steady,known) {
    const {net,desk,put,bin}=spectrum()
    desk.last=currentTime
    desk.count=5
    desk.level=.00008
    desk.keys=.16
    if(known) put(desk.profile,3300,.00004)
    put(net.current,540,.0002)
    put(net.current,3300,.0001)
    put(net.current,5400,.00005)
    if(steady) {
      put(net.previous,3300,.0001)
      put(net.future,3300,.0001)
    }
    desk.apply(net)
    return net.result[bin(3300)]
  }
  assert.ok(typing(false,true)<.1,'Щелчок поверх гласной остался слышен')
  assert.ok(typing(true,true)>.8,'Подавлена устойчивая частота голоса')
  assert.ok(typing(false,false)>.8,'Фильтр применён вне профиля клавиш')

  function friction(tonal) {
    const {net,desk,put,bin}=spectrum()
    desk.thump=.1
    put(net.current,80,.00008)
    put(net.current,210,.00015)
    put(net.current,1600,.00004)
    if(tonal) put(net.current,540,.0002)
    else for(const hz of [420,540,710,880]) put(net.current,hz,.00005)
    desk.apply(net)
    return net.result[bin(540)]
  }
  assert.ok(friction(false)<.3 && friction(true)>.95,'Трение после удара не отделено от голоса')

  function harmonic(steady) {
    const {net,desk,put,bin}=spectrum()
    desk.count=4
    desk.last=currentTime
    desk.keys=.1
    put(desk.profile,210,.00006)
    put(net.current,210,.00006)
    put(net.current,540,.00014)
    put(net.previous,210,.00006)
    if(steady) put(net.future,210,.00006)
    desk.apply(net)
    return net.result[bin(210)]
  }
  assert.ok(harmonic(true)>.75 && harmonic(false)<.45,'Потеряна разница между голосом и пиком клавиши')

  // Два фильтра последовательно ослабили тихий звук на фоне печати.
  // Защищаем только устойчивую частоту выше выученного уровня клавиш.
  function quietTone({before=true,after=true,level=.000058,key=.000002,knock=false,click=.0001}={}) {
    const {net,desk,put,bin}=spectrum()
    desk.count=5
    desk.last=currentTime
    desk.keys=.1
    desk.level=.0003
    if(knock) desk.thump=.1
    put(desk.profile,440,key)
    put(net.current,440,level)
    if(before) put(net.previous,440,level)
    if(after) put(net.future,440,level)
    put(net.current,1700,click)
    net.result[bin(440)]=.1
    desk.apply(net)
    return net.result[bin(440)]
  }
  assert.ok(quietTone()>.75,'Потеряна тихая гласная поверх нажатия')
  assert.ok(quietTone({click:.00034})<.11,'Вместе с гласной усилился пик нажатия')
  for(const opts of [{before:false},{after:false},{level:.000012},{key:.000055},{knock:true}]) {
    assert.ok(quietTone(opts)<=.11,'Поднялся шум в паузе '+JSON.stringify(opts))
  }
}
for(const rate of [32000,44100,48000]) checkOnsets(rate)
const results=[]
for (const rate of [32000,44100,48000]) for(const pitch of [107,194]) results.push(measure(rate,pitch))
console.table(results)
for(const row of results) {
  assert.ok(row.knock && row.knockDb < -45,'Слышна вибрация стола')
  assert.ok(row.dip > -2,'Удар сбил усиление микрофона')
  assert.ok(row.speech>.94 && row.speech<1.06,'Скачок уровня первого слога')
  assert.ok(row.ring && row.ringDb < -25,'Слышен металлический звон')
  assert.ok(!row.hiss && row.hissDb > -2,'Потеряна шипящая согласная')
}

// Комнатный гул и пары сухих щелчков. Удар по столу приходится на
// диапазон основного тона. После него диктор говорит и продолжает щёлкать.
function checkPresence(rate) {
  globalThis.sampleRate=rate
  let seed=732
  const noise=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  const signal=new Float32Array(128*Math.ceil(rate*2.4/128))
  const words=new Float32Array(signal.length)
  let fan=0
  for(let i=0;i<signal.length;i++) {
    const t=i/rate
    fan=.975*fan+.025*noise()
    signal[i]=.034*fan+.003*wave(255*t)+.0004*noise()
    if(t>=1.42 && t<2.15) {
      const phase=124*t+6*t*t
      words[i]=Math.min(1,(t-1.42)/.014,(2.15-t)/.025)*
        (.078*wave(phase)+.043*wave(3*phase)+.017*wave(8*phase))
    }
  }
  for(const at of [.32,.53,.71,1.48,1.56,1.66,1.81,1.94,2.05]) for(const dt of [0,.041]) {
    const start=Math.round((at+dt)*rate)
    for(let j=0;j<.018*rate;j++) {
      const t=j/rate
      signal[start+j]+=.054*noise()*Math.exp(-430*t)+.031*wave(5100*t)*Math.exp(-260*t)
    }
  }
  for(const at of [.94,1.19]) {
    const start=Math.round(at*rate)
    for(let j=0;j<.18*rate;j++) {
      const t=j/rate
      signal[start+j]+=.205*wave((at<1 ? 136 : 157)*t)*Math.exp(-34*t)+
        .068*wave(442*t)*Math.exp(-78*t)+.019*wave(1390*t)*Math.exp(-147*t)
    }
  }
  const mixed=signal.map((v,i)=>v+words[i])
  const clean=render(words,false).audio
  const out=render(mixed,false).audio
  function ratio(a,b,ref) {
    let dot=0,power=0
    for(let i=Math.round(a*rate);i<Math.round(b*rate);i++) {
      dot+=out[i]*(ref ? ref[i] : out[i])
      power+=(ref ? ref[i] : signal[i])**2
    }
    return ref ? dot/power : 10*Math.log10(dot/power+1e-12)
  }
  const clicks=ratio(.29,.84), knocks=ratio(.92,1.38)
  const start=ratio(1.42,1.55,clean), voice=ratio(1.55,2.14,clean)
  console.log('На фоне гула',rate,clicks.toFixed(1),knocks.toFixed(1),start.toFixed(3),voice.toFixed(3))
  assert.ok(clicks < -15,'В паузах слышны пары щелчков')
  assert.ok(knocks < -30,'Среднечастотный удар открыл передачу')
  assert.ok(start > .97 && voice > .97,'Съедено начало слова или голос при щелчках')
}
for(const rate of [32000,44100,48000,96000]) checkPresence(rate)

// Глухой удар во время речи. Убираем взаимную проекцию голоса
// и стука, чтобы один сигнал не завышал оценку второго.
function simultaneous(rate) {
  globalThis.sampleRate=rate
  const voice=new Float32Array(128*Math.ceil(rate*2.7/128))
  const knocks=new Float32Array(voice.length)
  const hits=[.56,.92,1.31,1.73,2.21]
  for(let i=0;i<voice.length;i++) {
    const t=i/rate, phase=147*t+12*t*t
    if(t>.26 && t<2.52) voice[i]=.045*wave(phase)+.04*wave(3*phase)+.013*wave(9*phase)
  }
  for(const [k,start] of hits.entries()) {
    for(let j=0;j<rate*.19;j++) {
      const t=j/rate
      knocks[Math.round(start*rate)+j]=.25*wave((95+9*k)*t)*Math.exp(-35*t)+
        .047*wave(491*t)*Math.exp(-75*t)+.018*wave(1445*t)*Math.exp(-120*t)
    }
  }
  const clean=render(voice,false).audio
  const mix=render(voice.map((x,i)=>x+knocks[i]),false).audio
  let power=0, gain=0, leak=0, total=0
  for(const at of hits) {
    let aa=0,bb=0,ab=0,ac=0,bc=0
    for(let i=Math.round(rate*at);i<rate*(at+.12);i++) {
      const a=clean[i], b=knocks[i], c=mix[i]
      aa+=a*a
      bb+=b*b
      ab+=a*b
      ac+=a*c
      bc+=b*c
    }
    power+=aa-ab*ab/bb
    gain+=ac-bc*ab/bb
    leak+=(bc-ac*ab/aa)**2/(bb-ab*ab/aa)
    total+=bb
  }
  const residual=10*Math.log10(leak/total)
  console.log('Стук во время речи',rate,residual.toFixed(1),(gain/power).toFixed(3))
  assert.ok(residual < -5,'Стук проходит на фоне речи')
  assert.ok(gain/power > .89 && gain/power < 1.05,'Стук изменил уровень гласной')
}
for(const rate of [32000,44100,48000,96000]) simultaneous(rate)
