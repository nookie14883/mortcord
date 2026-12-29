// Работа микрофона поверх меняющейся речи, без устройств и записей.
const assert=require('node:assert/strict')
const {disturbance}=require('./quiet.cjs')
let Mic
globalThis.AudioWorkletProcessor=class {constructor(){this.port={postMessage(){}}}}
globalThis.registerProcessor=(name,ctor)=>{if(name==='mortcord-mic') Mic=ctor}
const wave=x=>Math.sin(2*Math.PI*x)

function render(input) {
  globalThis.currentTime=0
  const processorOptions={reset:true,enabled:true,gain:1,gainDb:0,threshold:-45,
    tone:'natural',automatic:true,calibrate:false,noise:true,neural:true}
  const mic=new Mic({processorOptions}), out=new Float32Array(input.length)
  for(let i=0;i<input.length;i+=128) {
    mic.process([[input.subarray(i,i+128)]],[[out.subarray(i,i+128)]])
    globalThis.currentTime+=128/sampleRate
  }
  assert.ok(out.every(Number.isFinite))
  return out.subarray(Math.round(.04*sampleRate))
}

function scene(hz) {
  let seed=501,phase=0,previous=0
  const noise=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  const taps=new Float32Array(128*Math.ceil(2.6*hz/128))
  const hiss=t=>Math.max(0,Math.min(1,(.075-Math.abs(t%1.1-.58))/.025))
  const voice=taps.map((_,i)=>{
    const t=i/hz, vowel=.5+.5*wave(1.7*t), s=hiss(t), n=noise()
    phase+=(151+27*wave(.78*t)+8*wave(3*t))/hz
    const tone=.069*wave(phase)+(.013+.032*vowel)*wave(3*phase)+
      (.037-.03*vowel)*wave(5*phase)+.019*wave(9*phase)+.011*vowel*wave(14*phase)
    const value=(1-s)*tone*(.84+.26*wave(3.2*t))+s*.028*(n-previous)
    previous=n
    return value
  })
  // Те же моменты и частоты ударов при обеих частотах дискретизации.
  seed=9082
  const starts=Array.from({length:18},(_,k)=>Math.round((.23+.124*k+.012*noise())*hz))
  for(const [k,start] of starts.entries()) {
    seed=13579+777*k
    const mouse=k%3===0 || k===11, pitch=mouse ? 3900+870*noise() : 510+220*noise()
    const release=Math.round((.049+.014*noise())*hz)
    for(const delta of [0,release]) for(let i=0;i<.062*hz;i++) {
      const t=i/hz
      taps[start+delta+i]+=(delta ? .48 : 1)*(.16*noise()*Math.exp(-t*(mouse?880:425))+
        .076*wave(t*pitch)*Math.exp(-t*(mouse?370:71))+
        .056*wave(t*(mouse?6100:1540))*Math.exp(-t*(mouse?530:137)))
    }
  }
  return {voice,taps,starts,hiss}
}

function lowPass(x,cutoff) {
  const f=cutoff/sampleRate
  const fir=Array.from({length:65},(_,i)=>i===32 ? 2*f :
    wave((i-32)*f)/(Math.PI*(i-32))*(.5-.5*Math.cos(Math.PI*i/32)))
  return x.map((_,i)=>fir.reduce((sum,c,j)=>sum+c*(x[i+j-32]||0),0))
}

function measure({voice,taps,starts,hiss},limited) {
  const hz=sampleRate
  if(limited) {
    voice=lowPass(voice,7600)
    taps=lowPass(taps,7600)
  }
  const clean=render(voice), mix=render(voice.map((v,i)=>v+taps[i]))
  let err=0,raw=0,projected=0,ref=0,signal=0,cross=0,fric=0,kept=0
  // Проекция ошибки на каждый удар отдельно, чтобы разные знаки не гасили друг друга.
  for(const [k,start] of starts.entries()) {
    let dot=0,power=0
    for(let i=start;i<(starts[k+1]??Math.round(2.5*hz));i++) {
      const a=clean[i], b=mix[i], error=b-a
      err+=error*error
      power+=taps[i]**2
      dot+=error*taps[i]
      signal+=voice[i]**2
      ref+=a*a
      cross+=a*b
      if(hiss(i/hz)===1) {fric+=a*a;kept+=a*b}
    }
    raw+=power
    projected+=dot*dot/power
  }
  const db=v=>+Math.max(-120,10*Math.log10(v/raw)).toFixed(2)
  return {hz,band:limited?'7.6k':'full',errorDb:db(err),tapDb:db(projected),
    clean:+Math.sqrt(ref/signal).toFixed(3),retained:+(cross/ref).toFixed(3),hiss:+(kept/fric).toFixed(3)}
}

// The very first click lands on voiced speech, before any keyboard profile.
function firstClick(hz) {
  globalThis.sampleRate=hz
  const dry=new Float32Array(128*Math.ceil(.95*hz/128))
  const speech=scene(hz).voice.subarray(0,dry.length)
  let seed=258
  const click=dry.map((_,i)=>{
    const t=i/hz-.425
    if(t<0 || t>.045) return 0
    const noise=(seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648-1
    return .23*noise*Math.exp(-950*t)+.11*wave(4630*t)*Math.exp(-340*t)
  })
  const input=speech.map((v,i)=>v+click[i])
  const neural=new Mic({processorOptions:{reset:true,enabled:true,noise:true,neural:true}}).filter.neural
  const start=Math.floor(hz*.425-neural.size/2)
  const desk=neural.desk
  assert.equal(desk.detect(neural,speech,start),0,'Срабатывание на гласную')
  const ring=new Float32Array(2*neural.size)
  ring[neural.size+4]=.3
  desk.detect(neural,ring,0)
  assert.equal(desk.impulse,false,'Будущий щелчок подавил предыдущий звук')
  desk.detect(neural,ring,neural.size/2)
  assert.equal(desk.impulse,true,'Пропущен одиночный импульс')
  ring.fill(0)
  desk.detect(neural,ring,0)
  assert.equal(desk.impulse,false,'После щелчка в тишине осталась маска')
  desk.snap=desk.detect(neural,input,start)
  assert.ok(desk.snap>.9,'Модель пропустила первый клик')
  const bin=Math.round(4630/desk.step)
  neural.result.fill(1)
  neural.current[bin]=1
  desk.apply(neural)
  assert.ok(neural.result[bin]<.15,'Спектральная маска пропустила щелчок')
  desk.reset()
  assert.equal(desk.snap,0)
  assert.equal(desk.impulse,false)
  const ref=render(speech), current=render(input)
  function projection(a,b) {
    let sum=0
    for(let i=Math.floor(.4*hz);i<.48*hz;i++) sum+=a[i]*b[i]
    return sum
  }
  const residual=a=>Math.abs(projection(a,click)-projection(ref,click))
  const kept=projection(ref,current)/projection(ref,ref)
  const remaining=residual(current)/projection(click,click)
  console.log('Первый клик',hz,remaining.toFixed(3),'голос',kept.toFixed(3))
  assert.ok(remaining<.08 && kept>.96,'Первый клик на фоне речи')
}

// Same energy in two distant bins. Keep the phase-locked one, suppress
// the simultaneous broadband attack. Never reopen a muted frequency.
function transientBins(hz) {
  globalThis.sampleRate=hz
  const mic=new Mic({processorOptions:{reset:true,enabled:true,noise:true,neural:true}})
  const net=mic.filter.neural, desk=net.desk
  net.strikeAge=Math.round(.012*hz)
  net.wideStrike=true
  desk.bands.fill(.0001)
  net.current.fill(1)
  net.result.fill(1)
  const steady=Math.round(2800/desk.step), hit=Math.round(5150/desk.step)
  net.coherence[steady]=1
  net.previous[steady]=net.future[steady]=1
  net.result[steady+1]=0
  desk.transients(net,true)
  assert.ok(net.result[steady]>.99 && net.result[hit]<.1,'Удар и устойчивая гармоника')
  assert.equal(net.result[steady+1],0)
  assert.ok(net.result.every(x=>x>=0 && x<=1))
  assert.equal(desk.transient.length,21)
  assert.ok(desk.transient.every(Number.isFinite) && desk.transient.some(Boolean))
  // An upper-mid consonant starting just after the hit must still pass.
  desk.bands[9]=.0006
  desk.bands[10]=.0004
  desk.upper=.00055
  net.result.fill(1)
  desk.transients(net,true)
  assert.ok(net.result[hit]>.98,'После удара теряется шипящая')
  net.reset()
  assert.ok(!net.wideStrike && desk.transient.every(x=>x===0))
}

// All three frames have the same power. Only the phase advance differs.
function phaseContinuity(hz) {
  globalThis.sampleRate=hz
  const mic=new Mic({processorOptions:{reset:true,enabled:true,noise:true,neural:true}})
  const net=mic.filter.neural, desk=net.desk
  const bin=Math.round(3200/desk.step)
  const real=new Float32Array(net.size), imag=new Float32Array(net.size)
  function gain(phase) {
    net.reset()
    // 1 → i → -1 is a steady quarter turn per frame.
    net.prevRe[bin]=1
    imag[bin]=1
    net.nextRe[bin]=phase
    net.previous[bin]=net.current[bin]=net.future[bin]=1
    net.trackPhase(real,imag)
    assert.equal(net.coherence[bin],-phase)
    desk.snap=1
    net.result.fill(1)
    desk.apply(net)
    return net.result[bin]
  }
  const steady=gain(-1), broken=gain(1)
  assert.ok(steady>.98 && broken<.35,'На щелчке погасла и устойчивая частота')
  net.reset(true)
  for(const field of ['prevRe','prevIm','nextRe','nextIm','coherence','steady']) {
    assert.ok(net[field].every(x=>x===0),'Сохранилась фаза после паузы')
  }
  net.trackPhase(real,imag)
  assert.ok(net.coherence.every(x=>x===0),'Ложное совпадение в тишине')
}

// Два последовательных провала маски на гласной. Нельзя возвращать
// одиночный всплеск или переносить усиление через тишину и смену входа.
function continuity(hz) {
  globalThis.sampleRate=hz
  const mic=new Mic({processorOptions:{reset:true,enabled:true,noise:true,neural:true}})
  const net=mic.filter.neural, desk=net.desk
  const bin=Math.round(620/desk.step)
  function frame(open,spike=false) {
    desk.count=4
    desk.keys=.12
    desk.last=currentTime
    desk.level=.0001
    desk.profile[bin]=.000001/desk.scale
    net.current[bin]=.00012/desk.scale
    net.previous[bin]=net.future[bin]=spike ? 0 : net.current[bin]
    net.coherence[bin]=spike ? 0 : 1
    net.result.fill(open ? 1 : 0)
    desk.apply(net)
    globalThis.currentTime+=desk.hop
    return net.result[bin]
  }
  assert.ok(frame(true)>.9)
  assert.ok(frame(false)>.75 && frame(false)>.7,'Речь прерывается между нажатиями')
  assert.ok(frame(false,true)<.01,'Восстановлен одиночный щелчок')
  assert.ok(desk.contour[bin]>0)
  net.reset(true)
  assert.ok(desk.contour.every(v=>v===0),'Осталось усиление после тишины')
  frame(true)
  net.reset()
  assert.ok(desk.contour.every(v=>v===0),'Осталось усиление после сброса')
}

// Проверяем отдельно тихий обратный ход кнопки поверх меняющейся речи.
// Из оценки щелчка исключаем проекцию на тот же голос без шума.
function releaseMetrics(hz,limited,trial=0) {
  globalThis.sampleRate=hz
  let voice=scene(hz).voice, taps=new Float32Array(voice.length)
  const up=[]
  let seed=7348+4001*trial
  const noise=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  for(let k=0;k<(trial ? 5 : 13);k++) {
    const down=Math.round((trial ? .12+.006*trial+.46*k : .17+.173*k)*hz)
    const release=down+Math.round((trial ? .25+.08*noise() : .076+.042*noise())*hz)
    const pitch=trial ? 3600+1650*noise() : 3800+1500*noise()
    up.push(release)
    for(const at of [down,release]) {
      const level=at===down ? .15 : .045+.02*noise()
      for(let i=0;i<.03*hz;i++) {
        const t=i/hz
        taps[at+i]+=level*(noise()*Math.exp(-1050*t)+.65*wave(pitch*t)*Math.exp(-380*t)+
          .34*wave(1250*t)*Math.exp(-175*t))
      }
    }
  }
  if(limited) {
    voice=lowPass(voice,8000)
    taps=lowPass(taps,8000)
  }
  return measureRelease(voice,taps,up,.028)
}

function measureRelease(voice,taps,up,duration) {
  const ref=render(voice), mix=render(voice.map((v,i)=>v+taps[i]))
  let residue=0,raw=0,original=0,retained=0,dry=0,clean=0
  for(const start of up) {
    let aa=0,ab=0,ax=0,bx=0,xx=0
    for(let i=start;i<start+duration*sampleRate;i++) {
      const a=ref[i], b=mix[i], x=taps[i]
      aa+=a*a; ab+=a*b; ax+=a*x; bx+=b*x; xx+=x*x
      dry+=voice[i]**2
      clean+=voice[i]*a
    }
    residue+=(bx-ab*ax/aa)**2/(xx-ax*ax/aa)
    raw+=xx
    original+=aa
    retained+=ab
  }
  return {power:residue/raw,voice:retained/original,clean:clean/dry}
}

// Короткие нажатия мыши на фоне шипящих. Отдельно проверяем
// сохранность согласной с кликом и без него.
function rapidClicks(hz,limited) {
  globalThis.sampleRate=hz
  const {voice}=scene(hz)
  let seed=97735
  const noise=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  const white=voice.map(noise), bass=lowPass(white,3700)
  const hiss=lowPass(white,limited ? 7600 : 12000)
  const taps=new Float32Array(voice.length), up=[]
  for(let k=0;k<11;k++) {
    const centre=Math.round((.205+.203*k)*hz)
    for(let j=-Math.round(.085*hz);j<.085*hz;j++) {
      const i=centre+j, mix=Math.min(1,(.085-Math.abs(j/hz))/.03)
      voice[i]+=mix*((hiss[i]-bass[i])*.057-voice[i])
    }
    const down=centre-Math.round((.024+.013*noise())*hz)
    const release=down+Math.round((.036+.013*noise())*hz)
    up.push(release)
    const pitch=3100+1380*noise()
    for(const at of [down,release]) {
      const level=at===down ? .115 : .055+.021*noise()
      for(let j=0;j<.024*hz;j++) {
        const t=j/hz
        taps[at+j]+=level*(noise()*Math.exp(-990*t)+.72*wave(pitch*t)*Math.exp(-366*t)+
          .4*wave(1380*t)*Math.exp(-180*t))
      }
    }
  }
  const keys=limited ? lowPass(taps,7800) : taps
  const result=measureRelease(voice,keys,up,.024)
  const level=10*Math.log10(result.power)
  console.log('Быстрые клики',hz,limited?'8k':'full',level.toFixed(2),result.voice.toFixed(3))
  const [ceiling,minimum]=hz===48000 ? (limited ? [-14,.85] : [-12.7,.92]) :
    (limited ? [-8.7,.96] : [-10.5,.94])
  assert.ok(level<ceiling,'Щелчки слышны поверх шипящей')
  assert.ok(result.voice>minimum && result.clean>.82,'Теряется шипящая')
}

function mouseRelease(hz,limited=false) {
  const {power,voice}=releaseMetrics(hz,limited)
  const level=10*Math.log10(power)
  console.log('Отпускание',hz,limited?'8k':'full',level.toFixed(2),voice.toFixed(3))
  const limit=limited || hz===96000 ? -18 : -12
  assert.ok(level < limit,'Слышен обратный щелчок кнопки мыши')
  assert.ok(voice>.97,'С обратным щелчком теряется голос')
}

// После удержания 170–330 мс уже нельзя полагаться на время нажатия.
// Сдвигаем щелчки относительно слогов и границ окон обработки.
function longPress(limited) {
  let power=0,voice=0
  for(let trial=1;trial<=8;trial++) {
    const result=releaseMetrics(trial%2 ? 48000 : 44100,limited,trial)
    power+=result.power
    voice+=result.voice
  }
  const level=10*Math.log10(power/8)
  console.log('После удержания',limited?'8k':'full',level.toFixed(2),(voice/8).toFixed(3))
  assert.ok(level < -17,'Пропущено отпускание после удержания')
  assert.ok(voice/8 > .975,'Провал голоса при отпускании после удержания')
}

function run(file) {
  require(file)
  const rows=[]
  for(globalThis.sampleRate of [44100,48000]) {
    const sample=scene(sampleRate)
    for(const limited of [false,true]) rows.push(measure(sample,limited))
  }
  console.log(file)
  console.table(rows)
  return rows
}
if(process.argv.includes('--compare')) run('../target/typing-baseline-045.mjs')
for(const row of run('../web/mic.js')) {
  assert.ok(row.tapDb < -12 && row.errorDb < -6,'Стук или искажения поверх речи')
  assert.ok(row.clean>.98 && row.retained>.96 && row.hiss>.82,'Потеря речи при печати')
}
for(const hz of [32000,44100,48000,96000,192000]) transientBins(hz)
for(const hz of [32000,44100,48000,96000]) {
  firstClick(hz)
  phaseContinuity(hz)
  continuity(hz)
  mouseRelease(hz)
  mouseRelease(hz,true)
}
// Сравниваем с той же фразой без шороха. В каждом окне исключаем
// случайную корреляцию шума с речью и проверяем, что голос не исчез.
function friction(rate,kind) {
  globalThis.sampleRate=rate
  const noise=disturbance(rate,kind,91383,3.2)
  let phase=0
  const sin=x=>Math.sin(2*Math.PI*x)
  const voice=noise.map((x,i)=>{
    const t=i/rate
    phase+=(138+26*sin(.83*t)+6*sin(2.7*t))/rate
    const onset=Math.max(0,Math.min(1,(t-.4)/.014,(3.1-t)/.014))
    const breath=.78+.32*sin(3.14*t)
    return onset*breath*(.054*sin(phase)+.036*sin(3*phase)+.018*sin(6*phase)+.009*sin(12*phase)+.004*sin(22*phase))
  })
  const clean=render(voice)
  const mixed=render(voice.map((x,i)=>x+noise[i]))
  let residual=0,power=0,voiceGain=0,voicePower=0,error=0,near=1,total=0
  for(let at=Math.round(rate*.48);at<rate*2.96;at+=Math.round(rate*.06)){
    let cc=0,cm=0,nn=0,cn=0,mn=0
    for(let j=at;j<at+Math.round(rate*.06);j++){
      const c=clean[j],m=mixed[j],n=noise[j]
      cc+=c*c;cm+=c*m;nn+=n*n;cn+=c*n;mn+=m*n
      error+=(c-m)**2
      total+=voice[j]*voice[j]
    }
    near=Math.min(near,cm/(cc+1e-12))
    voiceGain+=cm
    voicePower+=cc
    residual+=(mn-cn*cm/(cc+1e-12))**2/(nn-cn*cn/(cc+1e-12)+1e-12)
    power+=nn
  }
  const db=v=>+(10*Math.log10(v+1e-16)).toFixed(2)
  return {rate,kind,noise:db(residual/power),error:db(error/voicePower),
    voice:+(voiceGain/voicePower).toFixed(3),near:+near.toFixed(3),clean:db(voicePower/total)}
}

longPress(false)
longPress(true)
for(const hz of [44100,48000]) {
  rapidClicks(hz,false)
  rapidClicks(hz,true)
  for(const [kind,limit] of Object.entries({cloth:-11.5,paper:-12,pad:-5,scrape:-15})) {
    const part=friction(hz,kind)
    console.log(part)
    assert.ok(part.noise<limit && part.error<-14,'Слишком громкий шорох '+kind)
    assert.ok(part.voice>.92 && part.near>.84 && part.clean>-.1,'Теряется речь на фоне '+kind)
  }
}
