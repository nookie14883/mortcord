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

function shifted(tone) {
  const rate=sampleRate, ratio=2**((tone==='higher' ? 4 : -4)/12)
  const m=mic(tone)
  // Check pitch alignment independently of the following EQ and compression.
  const shift=input=>input.map(x=>m.tone.pitch.sample(x))
  const block=new Float32Array(128*Math.ceil(rate*.65/128))
  for(const hz of [87,223,348]) {
    const goal=hz*ratio
    const voice=shift(block.map((_,i)=>.24*Math.sin(i*2*Math.PI*hz/rate)))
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
    assert.ok(Math.abs(cycles*rate/(last-first)-goal)<.1,'Сдвиг на четыре полутона')
    assert.ok(jitter<.003,'Дрожание между соседними периодами')
    assert.ok(step<1.04*.24*2*Math.PI*goal/rate,'Щелчок на стыке периодов')
  }
  // Меняющаяся основная частота вместе с обертонами.
  const sweep=shift(block.map((_,i)=>{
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
  const result=shift(clicks)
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

function shape(tone) {
  const m=mic(tone), rate=sampleRate
  const silence=new Float32Array(Math.ceil(.3*rate/128)*128)
  const sine=(hz,amp)=>silence.map((_,i)=>amp*Math.sin(2*Math.PI*hz*i/rate))
  function rms(samples) {
    const tail=samples.subarray(-Math.round(.1*rate))
    return Math.sqrt(tail.reduce((sum,x)=>sum+x*x,0)/tail.length)
  }
  function change(hz,amp,gain=1) {
    const t=mic(tone).tone, signal=sine(hz,amp)
    return 20*Math.log10(rms(signal.map(x=>t.shape(x,gain)))/rms(signal))
  }
  const high=tone==='higher'
  const body=change(high?240:155,.08), presence=change(high?2460:3300,.08)
  const loud=change(900,.70)
  assert.ok(high ? body<-2.9 && presence>2.65 : body>3 && presence<-1.5,'Разный характер тембра')
  assert.ok(loud<-5 && loud>-10,'Ограничение громкого голоса')
  assert.ok(Math.abs(change(900,.35,2)-loud)<.05,'Компрессор учитывает усиление')
  assert.ok(Math.abs(change(2600,.004))<.001,'Не поднимать тихий фон')
  const hiss=Math.min(high?6900:5350,rate*.33)
  assert.ok(change(hiss,.135)<-3,'Смягчение свистящих')
  const voice=sine(220,.18), out=render(m,voice)
  let start=0, end, periods=0
  for(let i=Math.ceil(rate*.1); i<out.length; i++) {
    if(out[i-1]<0 && out[i]>=0) {
      if (start) periods++
      else start=i
      end=i
    }
  }
  const pitch=rate*periods/(end-start)
  assert.ok(Math.abs(pitch-220*2**((high?4:-4)/12))<.4,'Высота на выходе микрофона')
  const shout=sine(900,1)
  assert.ok(render(m,shout).every(x=>Math.abs(x)<=.901))
  m.port.onmessage({data:{...settings,tone,enabled:false}})
  assert.ok(render(m,shout).every(x=>x===0))
  m.port.onmessage({data:{...settings,tone}})
  assert.deepEqual(render(m,voice),render(mic(tone),voice),'Сброс компрессии и фильтров после мута')
  m.port.onmessage({data:{...settings,tone:'natural',reset:false}})
  assert.deepEqual(render(m,voice),voice,'После отключения нет окраски и хвоста')
}

function checkComparison(rate) {
  const length=Math.round(rate*.18)
  const phrase=Float32Array.from({length:128*Math.ceil(length/128)},(_,i)=>
    (i>rate*.08 ? 1.5 : .17)*Math.sin(2*Math.PI*197*i/rate)+.07*Math.sin(2*Math.PI*2200*i/rate))
  const opts={...settings,noise:true,neural:true,tone:'lower',testing:true,compare:true,clip:new Float32Array(length)}
  const preview=new Mic({processorOptions:{...opts}})
  let result
  preview.port.postMessage=data=>{if(data.clip) result=data}
  assert.ok(render(preview,phrase).every(v=>v===0),'Проба попала в звонок')
  assert.equal(preview.comparisons,null)
  assert.equal(result.variants.length,2)
  for(const {name,clip} of [{name:'lower',clip:result.clip},...result.variants]) {
    const live=new Mic({processorOptions:{...settings,noise:true,neural:true,tone:name}})
    assert.equal(live.comparisons,null)
    const expected=render(live,phrase).subarray(0,length)
    assert.equal(clip.length,expected.length)
    assert.ok(expected.some(x=>Math.abs(x)>.01) && expected.every(x=>Math.abs(x)<=.901))
    assert.ok(clip.every((x,i)=>x===expected[i]),'Проба отличается от звонка · '+name)
  }
  preview.port.onmessage({data:{...opts,clip:new Float32Array(length)}})
  assert.equal(preview.comparisons.length,2)
  preview.port.onmessage({data:{...settings,enabled:false}})
  assert.equal(preview.comparisons,null,'Отменённая проба осталась в памяти')
}

for(const rate of [16000,44100,48000,96000,192000]) {
  globalThis.sampleRate=rate
  checkComparison(rate)
  for(const tone of ['lower','higher']) {
    shifted(tone)
    shape(tone)
  }
  const quiet=new Float32Array(128*Math.ceil(rate/1280))
  const speech=Float32Array.from(quiet,(_,i)=>.18*Math.sin(i*2*Math.PI*220/rate)+.05*Math.cos(i*2*Math.PI*2700/rate))
  const natural=mic('natural'), legacy=mic()
  assert.deepEqual(render(natural,speech),render(legacy,speech))
  assert.deepEqual(render(natural,speech),speech)
  for(const mode of [undefined,'natural','unknown']) {
    natural.tone.reset(mode)
    for(const x of [-1,-.123456789,-0,0,.001,1]) assert.equal(natural.tone.sample(x),x)
  }
  // The model must preserve manual gating and release its spectral history
  // on mute. Quiet input after re-enabling must not replay old words.
  const options={...settings,noise:true,neural:true,tone:'natural'}
  if(rate>=32000) {
    // The first click after silence must reach the short mask even when
    // there is no ambient estimate or personal keyboard profile yet.
    const first=new Mic({processorOptions:{...options}})
    const model=first.filter.neural
    const pulse=Float32Array.from({length:Math.round(.16*rate)},(_,i)=>{
      const t=i/rate-.052
      return t<0 ? 0 : .18*Math.exp(-720*t)*Math.sin(2*Math.PI*5680*t)
    })
    let active=false
    const predict=model.predict.bind(model)
    model.predict=(x,...args)=>{
      if(!active && x===model.keyInput && first.filter.hits<3 &&
        model.ambient.reduce((a,b)=>a+b,0)<model.size**2*5e-8) active=true
      return predict(x,...args)
    }
    render(first,pulse)
    assert.ok(active,'Маска пропустила одиночный щелчок в тишине')
    model.underVoice=true
    model.desk.count=4
    model.desk.profile.fill(1)
    first.filter.isolated=true
    first.port.onmessage({data:{...options,enabled:false}})
    assert.equal(model.strikeAge,Infinity)
    assert.equal(model.underVoice,false)
    assert.equal(first.filter.isolated,false)
    assert.equal(model.desk.count,0)
    assert.ok(model.desk.profile.every(v=>v===0),'После мута сохранился спектр клавиатуры')
    assert.ok(model.keyInput.every(v=>v===0) && model.keyB.every(v=>v===0))
  }
  const enhanced=new Mic({processorOptions:{...options}})
  assert.ok(enhanced.filter.neural)
  assert.ok(enhanced.impulses)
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
  const filter=enhanced.filter, fft=filter.fft
  let forwards=0
  filter.fft=function(sign,...rest) {
    if(sign===-1) forwards++
    return fft.call(this,sign,...rest)
  }
  render(enhanced,ramp.subarray(5*size,5*size+hop))
  assert.equal(forwards,1,'Неизменённое окно требует только нового прогноза')
  assert.deepEqual(neural.previous,expected,'Спектр следующего окна не совпадает с прогнозом')
  // Simulate click suppression editing the next sample after the preview.
  const oldSpectrum=neural.future.slice()
  enhanced.delay[(enhanced.position+size)%enhanced.delay.length]+=.25
  forwards=0
  render(enhanced,ramp.subarray(5*size+hop))
  assert.equal(forwards,2,'После правки отсчётов нужен новый расчёт')
  assert.notDeepEqual(neural.previous,oldSpectrum)
  filter.fft=fft
  assert.ok(enhanced.impulses.high.some(x=>x>0))
  enhanced.port.onmessage({data:{...options,enabled:false}})
  assert.ok(enhanced.impulses.high.every(x=>x===0) && enhanced.impulses.power.every(x=>x===0))
  assert.equal(enhanced.impulses.last,0)
  assert.ok(enhanced.filter.neural.previous.every(x=>x===0))
  assert.ok(neural.future.every(x=>x===0) && neural.ahead.every(x=>x===0))
  assert.ok(!neural.previewReady && neural.previewSamples.every(x=>x===0))
  assert.ok(neural.nextRe.every(x=>x===0) && neural.nextIm.every(x=>x===0))
  assert.ok(neural.beforeTap.every(x=>x===0) && !neural.tap && !neural.remaining)
  assert.equal(neural.body,0)
  assert.ok(render(enhanced,speech).every(x=>x===0))
  enhanced.port.onmessage({data:{...options,automatic:true,threshold:-15}})
  assert.ok(render(enhanced,quiet).every(x=>x===0))
  assert.ok(render(enhanced,speech.map(x=>x*.1)).every(x=>x===0))
  enhanced.port.onmessage({data:{...options,reset:false,neural:false}})
  assert.equal(enhanced.filter.neural,null)
  assert.equal(enhanced.impulses,null)
  const radio=new Mic({processorOptions:{...options,native:true}})
  render(radio,speech.subarray(0,Math.round(.09*rate)))
  assert.ok(radio.delay.some(x=>x!==0))
  globalThis.currentTime+=.7
  render(radio,quiet.subarray(0,128))
  assert.equal(radio.params.enabled,false)
  radio.port.onmessage({data:{...options,native:true,reset:false}})
  assert.ok(render(radio,quiet).every(x=>x===0),'После тайм-аута рации прозвучал старый звук')
  console.log(rate+' Гц, контрольный тон 220 Гц, отклонение обоих пресетов от ±4 полутонов <0,4 Гц')
}

// Первые нажатия звучат отдельно. Затем клавиши и их отпускания
// накладываются на гласную с обертоном 520 Гц рядом с резонансом 530 Гц.
function typing(rate) {
  globalThis.sampleRate=rate
  const sin=x=>Math.sin(2*Math.PI*x), times=Array.from({length:29},(_,i)=>.15+i*.092)
  const speech=new Float32Array(128*Math.ceil(rate*3/128))
  for(let i=Math.round(rate*.97);i<speech.length;i++) {
    const p=130*i/rate
    speech[i]=.04*(sin(p)+.42*sin(2*p)+.34*sin(3*p)+.3*sin(4*p)+.16*sin(6*p))
  }
  function strikes(hz,steady=false) {
    let seed=1214141
    const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
    const mixed=speech.slice()
    for(const start of times)for(let i=0;i<rate*.085;i++) {
      const t=i/rate
      const freq=start<.97 ? 530 : hz
      const ring=steady && start>=.97 ? .03*sin(freq*t)*(t<.046) : .07*sin(freq*t)*Math.exp(-85*t)
      mixed[Math.round(start*rate)+i]+=ring+.03*sin(1750*t)*Math.exp(-155*t)+
        .1*random()*Math.exp(-375*t)+(t>.049 ? .058*random()*Math.exp(-350*(t-.049)):0)
    }
    return mixed
  }
  function voice(input,disable=false) {
    const m=new Mic({processorOptions:{...settings,noise:true}})
    if(disable)m.fitRing=()=>{}
    return render(m,input)
  }
  const clean=voice(speech)
  function error(samples,from,to) {
    let sum=0,n=0
    for(const time of times) if(time>1.1) {
      const begin=(time+.04)*rate
      for(let i=Math.round(begin+from*rate);i<begin+to*rate;i++) {
        sum+=(samples[i]-clean[i])**2
        n++
      }
    }
    return Math.sqrt(sum/n)
  }
  const typed=strikes(530), filtered=voice(typed), original=voice(typed,true)
  assert.ok(error(filtered,.006,.014)<.007,'Стук в середине гласной')
  assert.ok(error(filtered,.014,.025)<.0065,'Затухающий гул после удара')
  const release=error(filtered,.075,.09)
  assert.ok(release < (rate>96000 ? .002 : .001) && release <= error(original,.075,.09)+.0001,
    'Изменение голоса после отпускания клавиши')
  // Чужая частота и незатухающий обертон с той же частотой не должны вычитаться.
  for(const other of [strikes(850),strikes(530,true)]) {
    const reference=voice(other,true)
    assert.ok(voice(other).every((x,i)=>x===reference[i]),'Ложная коррекция')
  }
}
for(const rate of [44100,48000,96000,192000]) typing(rate)

// Одинаковые фразы с меняющейся громкостью на фоне вентилятора.
// После первой секунды считаем все шаги регуляторов, включая возвраты.
function calibration(rate,mode) {
  globalThis.sampleRate=rate
  globalThis.currentTime=0
  const m=new Mic({processorOptions:{...settings,automatic:true,calibrate:true,noise:true,neural:true}})
  const sin=x=>Math.sin(2*Math.PI*x), input=new Float32Array(128), output=new Float32Array(128)
  const reports=[], gain=[], threshold=[]
  m.port.postMessage=({calibration:c})=>{
    if(c && currentTime>=1) reports.push({time:currentTime,gate:c.threshold+c.gain,gain:c.gain})
  }
  const talking=mode==='speech' || mode==='accent'
  let seed=421, low=0, mid=0, open=0, loud
  for(let i=0;i+128<=8*rate;i+=128) {
    globalThis.currentTime=i/rate
    for(let j=0;j<128;j++) {
      const t=(i+j)/rate, x=(seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648-1
      low=.982*low+.018*x
      mid=.86*mid+.14*x
      const fan=.085*low+.009*mid+.0007*x
      const level=mode==='step' ? (t>=2.5 && t<5.5 ? 2 : .22) : .67+.12*sin(.46*t)+.06*sin(1.37*t)
      input[j]=fan*level
      if(talking && t>.8) {
        const u=(t+.22)%1.03, p=139*t+3.1*sin(.78*t)+1.2*sin(2.7*t)
        const envelope=Math.max(0,Math.min(1,u/.025,(.62-u)/.035))*(.83+.18*sin(3.2*u)+.13*sin(5.1*u))
        // Ударный слог с тихим окончанием повторяется с тем же уровнем.
        const volume=mode==='accent' ? (u<.51 ? .24 : .018) : .135
        input[j]+=volume*envelope*(sin(p)+.31*sin(2*p)+.24*sin(4*p)+.17*sin(11*p))
      }
    }
    m.process([[input]],[[output]])
    if(m.open) open+=128/rate
    if(currentTime<1) continue
    gain.push(m.gainDb)
    threshold.push(m.calibration?.threshold)
    if(currentTime<5) loud=threshold.at(-1)
  }
  const label=rate+' Гц, '+mode
  assert.ok(talking ? open>3 : open===0,label+' — распознавание голоса')
  assert.ok(reports.length>=10,label+' — нет регулярных отчётов')
  if(mode==='step') {
    // Уровень изменился на 19 дБ. Порог должен подняться и вернуться за <2,5 с.
    const quiet=reports[0].gate, end=reports.at(-1)
    assert.ok(loud>=threshold[0]+10 && reports.some(r=>r.time>=2.5 && r.time<5 && r.gate>=quiet+10),
      label+' — рост шума')
    assert.ok(Math.abs(threshold.at(-1)-threshold[0])<=4 && end.time>5.5 && Math.abs(end.gate-quiet)<=4,
      label+' — возврат в тишину')
    return
  }
  const variation=a=>a.slice(1).reduce((sum,x,i)=>sum+Math.abs(x-a[i]),0)
  assert.ok(variation(reports.map(r=>r.gate))<=4,label+' — скачки видимого порога')
  assert.ok(variation(reports.map(r=>r.gain))<=3,label+' — скачки видимого усиления')
  assert.ok(variation(gain)<=5,label+' — скачки усиления в обработчике')
  assert.ok(variation(threshold)<=6,label+' — скачки порога в обработчике')
}
for(const rate of [44100,48000]) for(const mode of ['room','speech','accent','step']) calibration(rate,mode)
