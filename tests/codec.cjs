// Изолированный WebCodecs + OfflineAudioContext. Тестовые часы вместо HTTP и устройств.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')
const host = 'http://127.0.0.1:45939/'

function worklet() {
  let Processor, received
  globalThis.sampleRate=48000
  globalThis.currentTime=0
  globalThis.AudioWorkletProcessor=class {
    port={postMessage(data,transfer){received=structuredClone(data,{transfer})}}
  }
  globalThis.registerProcessor=(_,p)=>{Processor=p}
  require('../web/codec.js')
  const m=new Processor()
  const send=value=>m.process([[new Float32Array(4800).fill(value)]])
  send(.25)
  assert.equal(received.pcm[0],.25)
  const returned=received.pcm.fill(0)
  received=null
  send(.75)
  assert.equal(received,null,'Не копить звук в ожидании подтверждения')
  m.port.onmessage({data:returned})
  send(0)
  assert.equal(received.pcm,null)
  m.port.onmessage({data:'ready'})
  send(-.5)
  assert.equal(m.pcm,returned)
  assert.ok(received.pcm.every(v=>v===-.5))
  m.port.onmessage({data:'stop'})
  assert.equal(send(.75),false)
  assert.equal(m.pcm,null)
  assert.equal(m.spare,null)
}

async function exercise() {
  const {encodeVoice, decodeVoice, codecAvailable} = await import('/codec.js')
  if (!await codecAvailable()) throw Error('Нужны AudioWorklet и Opus WebCodecs')
  const count = 120, hz = 437
  const check = (v,reason) => { if (!v) throw Error(reason) }
  const conversion=[]

  // Вместо входного устройства подаём ровно те блоки, которые даёт AudioWorklet.
  // Opus, упаковка, декодирование и воспроизведение остаются настоящими.
  async function encode(rate, probe=false) {
    const transient = probe==='attack' || probe==='refill'
    let port, next, error, epoch = 0
    const track = {enabled:true, muted:false, readyState:'live'}
    const ctx = {currentTime:0, audioWorklet:{addModule:async()=>{}},
      createMediaStreamSource:()=>({connect(){},disconnect(){}})}
    const original = window.AudioWorkletNode
    window.AudioWorkletNode = class {
      constructor() { this.port = port = {postMessage(data,transfer){
        if(typeof data==='string') return
        check(data instanceof Float32Array && data.every(v=>v===0),'В подтверждении остался звук')
        structuredClone(data,{transfer})
        check(!data.byteLength,'Блок не вернулся в аудиопоток')
      },close(){}} }
      disconnect() {}
    }
    const encoder = encodeVoice(ctx, {getAudioTracks:()=>[track]}, p=>next(p), e=>{error=e;next?.(null)}, ()=>epoch)
    const packets = []
    try {
      await Promise.resolve()
      for (let i=0;i<count+3;i++) {
        const pcm = Float32Array.from({length:rate/10}, (_,j)=>{
          const phase = 2*Math.PI*(i/10+j/rate)
          if (transient) {
            // Один короткий всплеск на фоне тихого тона в каждом пакете.
            const at = probe==='refill' ? .0385 : .0475 + .0025*Math.sin(2*Math.PI*i*.27)
            const x = j/rate - at
            return .042*Math.sin(187*phase) + .47*Math.sin(1850*phase)*Math.exp(-x*x/.000002)
          }
          return probe ? .28*Math.sin(1000*phase)+.14*Math.sin(40000*phase) : .28*Math.sin(hz*phase)
        })
        const packet = new Promise(resolve=>{next=resolve})
        track.enabled = i !== count+2
        port.onmessage({data:{pcm,time:ctx.currentTime=i/10}})
        if (i===count) epoch++ // мут при кодировании и быстрое возвращение до следующего блока
        const bytes = await packet
        if (error) throw error
        if (i>=count) check(bytes===null,'Передача после выключения микрофона')
        else packets.push(bytes)
      }
      if (transient) return packets
      // Контроль на входе Opus отделяет качество пересчёта от потерь сжатия.
      const native=AudioEncoder.prototype.encode, raw=new Float32Array(4800)
      AudioEncoder.prototype.encode=function(data) {
        data.copyTo(raw,{planeIndex:0,format:'f32'})
        return native.call(this,data)
      }
      async function send(pcm,steps=1) {
        const result=new Promise(resolve=>{next=resolve})
        ctx.currentTime+=steps/10
        port.onmessage({data:{pcm:pcm?.slice(),time:ctx.currentTime}})
        check(Boolean(await result)===Boolean(pcm),'Неверное число пакетов после паузы')
      }
      try {
        track.enabled=true
        const impulse=new Float32Array(rate/10)
        impulse[rate/20]=.25
        await send(impulse)
        check(raw.subarray(0,48).every(x=>x===0),'После mute в фильтре остался старый звук')
        const delay=raw.indexOf(Math.max(...raw))-2400
        check(delay>=0 && delay<=14,'Фильтр добавил более 0,3 мс задержки')
        if(!probe) {
          // Целое число периодов в каждом блоке. На стыке и внутри блока
          // волна должна быть одинаковой, в том числе в первых 24 отсчётах.
          const tone=Float32Array.from(impulse,(_,i)=>{
            const phase=2*Math.PI*i/rate
            return .15*Math.sin(1000*phase)+.28*Math.sin(8000*phase)+.14*Math.sin(12000*phase)
          })
          await send(tone)
          await send(tone)
          if(rate===48000) check(raw.every((x,i)=>x===tone[i]),'Прямой путь 48 кГц изменил отсчёты')
          function level(freq) {
            let re=0, im=0
            for(let i=0;i<raw.length;i++) {
              const phase=2*Math.PI*freq*i/48000
              re+=raw[i]*Math.cos(phase)
              im+=raw[i]*Math.sin(phase)
            }
            return Math.hypot(re,im)*2/raw.length
          }
          const spur=20*Math.log10(level(11900)/level(8000))
          const seam=Math.max(...raw.subarray(0,48).map((x,i)=>Math.abs(x-raw[i+480])))
          conversion.push({rate,delay,seam,k1:level(1000),k8:level(8000),k12:level(12000),spur})
          await send(impulse,2)
          check(raw.subarray(0,48).every(x=>x===0),'Через пропущенный блок прошёл хвост фильтра')
          await send(tone)
          await send(null)
          await send(impulse)
          check(raw.subarray(0,48).every(x=>x===0),'После тишины остался старый звук')
        }
      } finally { AudioEncoder.prototype.encode=native }
    } finally { encoder.close(); window.AudioWorkletNode=original }
    return packets
  }

  async function render(rate, packets, unstable, reset=false, probe=false, missing=[]) {
    const ctx = new OfflineAudioContext(1, (count/10+1)*rate, rate)
    const starts = [], dropped = []
    let ready, seq, failure
    const source = ctx.createBufferSource.bind(ctx)
    ctx.createBufferSource = () => {
      const node = source(), start = node.start.bind(node), stop = node.stop.bind(node)
      let block
      node.start = t => {
        block = {seq, t, end:t+node.buffer.duration}
        starts.push(block)
        start(t)
        ready()
      }
      node.stop = t => {
        block.stop = t
        stop(t)
      }
      return node
    }
    const player = decodeVoice(ctx, e=>{ failure=e;ready() })
    player.node.connect(ctx.destination)
    const delivery = [0,20,0,90,8,2,45,125,0,10,12,65,155,0,10,110,5,12,0,85,0,9,55,0]
    const schedule = new Map()
    let due = 0
    for (let i=0;i<(reset ? 3 : count);i++) {
      if (missing.includes(i)) continue
      let delay = 0
      if (unstable==='late') delay = i>=19 ? 348 : 0
      else if (unstable && unstable!=='refill' && i>=16 && i<88) {
        if (unstable==='sparse') delay = i%34===16 && i<80 ? 152 : Math.round(7*(1+Math.sin(.937*i)))
        else if (unstable==='spikes') delay = i%18===0 ? 162 : 0
        else if (unstable==='bursts') delay = i%25===0 ? 212 : 0
        else if (unstable==='heavy') delay = i%21===19 ? 246 : i%7===2 ? 187 : Math.round(15*(1+Math.sin(.27*i)))
        else if (unstable==='rise') delay = i>=26 && i<70 ? 285 : 0
        else if (unstable==='batch' || unstable==='attack') delay = i%15===11 && i<80 ? 275 : 0
        else delay = delivery[(i-16)%delivery.length]
      }
      due = Math.max(due, 20+100*i+delay)
      if (!schedule.has(due)) schedule.set(due,[])
      schedule.get(due).push(i)
    }
    const waits = [...schedule].map(([ms,items])=>[ctx.suspend(ms/1000),items])
    const result = ctx.startRendering()
    try {
      for (const [wait, items] of waits) {
        await wait
        for (const i of items) {
          seq = i+1
          const output = new Promise(resolve=>{ready=resolve})
          if (!player.push(packets[i],seq)) dropped.push(seq)
          else if (reset && i===2) player.reset()
          else await output
          if (failure) throw failure
        }
        await ctx.resume()
      }
      const raw = (await result).getChannelData(0)
      if (probe) {
        // Измеряем после Opus. Без фильтра сигнал 40 кГц превращается в слышимые 8 кГц.
        function amplitude(freq) {
          let power=0
          for(let block=0;block<50;block++) {
            let re=0, im=0
            for(let j=0;j<rate/50;j++) {
              const x=raw[rate+block*rate/50+j], phase=2*Math.PI*freq*j/rate
              re+=x*Math.cos(phase)
              im+=x*Math.sin(phase)
            }
            power+=re*re+im*im
          }
          return Math.sqrt(power/50)*100/rate
        }
        const speech=amplitude(1000), alias=amplitude(8000)
        return {tone:+speech.toFixed(3),alias:+alias.toFixed(7),dBc:+(20*Math.log10(alias/speech)).toFixed(1)}
      }
      if (reset) {
        check(raw.subarray(Math.ceil(rate*.23)).every(x=>x===0),'После mute остался звук')
        return
      }
      const offsets = starts.map(s=>Math.round((s.t-.02-(s.seq-1)*.1)*1000))
      const expected = [...schedule.values()].flat()
      check(starts.length===expected.length && starts.every((s,i)=>s.seq===expected[i]+1),
        'Воспроизводить только доставленные пакеты, каждый ровно один раз '+JSON.stringify({rate,unstable,dropped}))
      check(starts.every(s=>s.stop===s.end),'Граница блока при пересчёте частоты')
      if (unstable==='attack' || unstable==='refill') {
        let adjusted = 0
        for (const {t,end} of starts) {
          if (unstable==='attack' ? end-t<.098 : end-t>.102) adjusted++
          const block = raw.subarray(Math.round(t*rate),Math.round(end*rate))
          const first = block.findIndex(x=>Math.abs(x)>.14)
          const last = block.findLastIndex(x=>Math.abs(x)>.14)
          check(first>=0 && last-first<.006*rate,'Пропуск или повтор короткой атаки при коррекции буфера')
        }
        check(adjusted>=6,'Для теста атаки нужна серия блоков с коррекцией длительности')
        return
      }
      if (unstable==='late') {
        // После смены маршрута пакеты снова идут ровно, но все опаздывают
        // относительно начальных часов. Слушаем стыки, а не только метки времени.
        for (const {t} of starts.slice(24)) {
          const seam = raw.subarray(Math.round((t-.001)*rate),Math.round((t+.001)*rate))
          const rms = Math.sqrt(seam.reduce((power,x)=>power+x*x,0)/seam.length)
          check(rms>.10,'Провал громкости на стыке соседних пакетов при высокой задержке')
        }
      }
      const gaps = starts.slice(1).map((s,i)=>{
        if (unstable==='spikes' && s.seq-starts[i].seq>2) return 0 // пауза говорящего
        return Math.max(0,Math.round((s.t-starts[i].end)*1000))
      })
      let step=0, quiet=0, longest=0
      for (let i=1;i<raw.length;i++) step=Math.max(step,Math.abs(raw[i]-raw[i-1]))
      for (let i=Math.ceil((starts[0].t+.1)*rate);i<(starts.at(-1).end-.1)*rate;i++) {
        quiet=Math.abs(raw[i])<.002 ? quiet+1 : 0
        longest=Math.max(longest,quiet)
      }
      const crossings = []
      for (let i=1;i<raw.length;i++) {
        if (raw[i-1] < 0 && raw[i] >= 0) crossings.push(i)
      }
      const periods = crossings.slice(1).map((x,i)=>x-crossings[i]).filter(x=>x>rate/500 && x<rate/380)
      check(periods.length>count*40,'Пропуски воспроизведения')
      const frequency = rate*periods.length/periods.reduce((sum,n)=>sum+n,0)
      const bytes = packets.reduce((total,p)=>total+p.length,0)
      const largest = Math.max(...packets.map(p=>p.length))
      const wire = bytes=>4*Math.ceil((bytes+28)/3)
      const ordinary = wire(largest), repaired = wire(largest*2+3)
      check(packets.every(p=>p[0]===1 && p.length===6+p.slice(1,6).reduce((a,b)=>a+b,0)),
        'Старый формат пяти кадров Opus')
      check(largest*2+3<=1450 && repaired<=2048 && (repaired+18)*7<=16384, 'Слишком большой пакет')
      return {rate, unstable, lost:missing.join(','), kbps:(bytes/count-6)*.08, ordinary, repaired, dropped:dropped.length,
        gaps:gaps.filter(g=>g>0).length,
        gapMs:gaps.reduce((sum,n)=>sum+n,0), quietMs:Math.round(longest*1000/rate),
        firstMs:offsets[0], peakMs:Math.max(...offsets), lastMs:offsets.at(-1),
        step:+step.toFixed(4), hz:+frequency.toFixed(2)}
    } finally { player.close() }
  }

  async function burst(rate, packets) {
    const ctx = new OfflineAudioContext(1,rate,rate)
    const source = ctx.createBufferSource.bind(ctx)
    let done, count = 0, end = 0
    const ready = new Promise(resolve=>{done=resolve})
    ctx.createBufferSource = () => {
      const node = source(), start = node.start.bind(node)
      node.start = t => {
        start(t)
        end = Math.max(end,t+node.buffer.duration)
        if (++count===3) done()
      }
      return node
    }
    let error
    const player = decodeVoice(ctx,e=>{error=e;done()})
    player.node.connect(ctx.destination)
    const writes=new Set(), copy=AudioData.prototype.copyTo
    AudioData.prototype.copyTo=function(view,options) {
      writes.add(view.buffer)
      return copy.call(this,view,options)
    }
    try {
      const accepted = packets.slice(0,12).filter((bytes,i)=>player.push(bytes,i+1))
      check(accepted.length===3,'Неограниченная очередь декодера')
      check(player.retryMs()>0 && player.retryMs()<=55,'Пауза на заполненной очереди')
      await ready
      if (error) throw error
      check(writes.size===1,'Пакеты одного декодера должны использовать общий рабочий буфер')
      check(end<=.36 && !player.push(packets[12],13),'Накопилось больше 360 мс звука')
      player.reset()
      check(player.retryMs()===0,'После сброса не должно быть ожидания')
      const raw = (await ctx.startRendering()).getChannelData(0)
      check(raw.every(x=>x===0),'После сброса остался звук из очереди')
    } finally { AudioData.prototype.copyTo=copy; player.close() }
  }

  const rows = []
  for (const rate of [44100,48000]) {
    const packets = await encode(rate)
    for (const unstable of [false,true]) {
      rows.push(await render(rate,packets,unstable))
      // Пропуски отдельных 100-мс пакетов на одинаковой фазе джиттера.
      rows.push(await render(rate,packets,unstable,false,false,[20,44,68,92]))
    }
    // Потери с неравными интервалами, включая потерю перед поздней пачкой.
    rows.push(await render(rate,packets,true,false,false,[20,37,75,92]))
    // В конце серии коротких фраз буфер должен вернуться к обычной глубине.
    for (const pause of [[],[28,29,30,31],[79,80,81,92,93,94,105,106,107]]) {
      const spikes = await render(rate,packets,'spikes',false,false,pause)
      check(spikes.gaps<=1 && spikes.gapMs<=135 && spikes.step<.06, 'Скачки задержки '+JSON.stringify(spikes))
      check(spikes.firstMs<=55 && spikes.peakMs<=190 && spikes.lastMs<=85,
        'Медленное восстановление после скачков '+JSON.stringify(spikes))
    }
    const sparse = await render(rate,packets,'sparse')
    check(sparse.gaps===1 && sparse.gapMs<=130 && sparse.peakMs<=190 && sparse.lastMs<=85,
      'Повторный провал через 3,4 с '+JSON.stringify(sparse))
    const bursts = await render(rate,packets,'bursts')
    check(bursts.gapMs<=200 && bursts.peakMs<=240 && bursts.lastMs<=100 && bursts.step<.06,
      'Повторные задержки более 200 мс '+JSON.stringify(bursts))
    const heavy = await render(rate,packets,'heavy')
    check(heavy.gapMs<=210 && heavy.peakMs<=260 && heavy.step<.06, 'Серия задержек '+JSON.stringify(heavy))
    const rise = await render(rate,packets,'rise')
    check(rise.gaps===1 && rise.gapMs<=260 && rise.step<.06 && rise.lastMs<=100,
      'Постоянное увеличение задержки '+JSON.stringify(rise))
    const batch = await render(rate,packets,'batch')
    check(batch.gaps<=4 && batch.gapMs<=400 && batch.step<.06 && batch.lastMs<=100,
      'Приход нескольких пакетов сразу '+JSON.stringify(batch))
    const late = await render(rate,packets,'late')
    check(late.gaps===1 && late.gapMs<=330 && late.step<.06,'Задержка более 300 мс '+JSON.stringify(late))
    await render(rate,await encode(rate,'attack'),'attack')
    await render(rate,await encode(rate,'refill'),'refill',false,false,[9,23,37,51,65,79,93])
    const pairs = await render(rate,packets,false,false,false,[20,21,57,58,87,88])
    check(pairs.gaps===3 && pairs.gapMs<=540 && pairs.step<.06, 'Парные потери '+JSON.stringify(pairs))
    await render(rate,packets,false,true)
    await burst(rate,packets)
  }
  const spectra=[]
  for (const rate of [88200,96000,192000]) {
    const packets=await encode(rate,true)
    spectra.push({rate,...await render(48000,packets,false,false,true)})
  }
  return {rows,spectra,conversion}
}

async function main() {
  worklet()
  const browser = await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM || undefined, chromiumSandbox:true,
    args:['--disable-background-networking','--disable-sync','--metrics-recording-only','--mute-audio',
      '--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND']
  })
  try {
    const page = await browser.newPage({serviceWorkers:'block'})
    const errors = []
    page.on('pageerror', e=>errors.push(e.name))
    await page.route('**/*',route=>{
      const url = route.request().url()
      if (url===host) return route.fulfill({contentType:'text/html',body:'<!doctype html><title>Opus</title>'})
      if (url===host+'codec.js') return route.fulfill({contentType:'text/javascript',
        path:path.resolve(__dirname,'../web/codec.js')})
      errors.push('Внешний запрос')
      return route.abort()
    })
    await page.goto(host)
    let timer
    const timeout = new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('Таймаут декодирования голоса')),30000)
    })
    const {rows,spectra,conversion} = await Promise.race([page.evaluate(exercise),timeout]).finally(()=>clearTimeout(timer))
    console.table(rows)
    console.table(spectra)
    console.table(conversion)
    assert.deepEqual(errors,[])
    for (const {rate,seam,k1,k8,k12,spur} of conversion) {
      assert.ok(seam<1e-5,rate+' Гц, разрыв на стыке блоков')
      assert.ok(Math.abs(k1-.15)<.001 && Math.abs(k8-.28)<.001 && Math.abs(k12-.14)<.001,rate+' Гц, искажение уровня')
      assert.ok(spur < -60,rate+' Гц, ложная составляющая на 11,9 кГц')
    }
    for (const {rate,tone,dBc} of spectra) {
      assert.ok(Math.abs(tone-.28)<.03,rate+' Гц, уровень контрольного тона')
      assert.ok(dBc < -50, rate+' Гц, ложная составляющая на 8 кГц')
    }
    for (const row of rows) {
      assert.ok(Math.abs(row.hz-437)<1)
      assert.equal(row.kbps,40)
      assert.equal(row.dropped,0)
      assert.ok(row.step<.06, 'Скачок амплитуды')
      assert.ok(row.firstMs<=55 && row.peakMs<=190 && row.lastMs<=85,'Глубина буфера')
      if (!row.unstable && !row.lost) assert.ok(row.lastMs<=40,'Глубина буфера на стабильной сети')
      if (row.lost) {
        assert.ok(row.gaps<=5 && row.gapMs<320,'Повторное заполнение буфера после потери')
        assert.ok(row.quietMs<=(row.unstable ? 120 : 80),'Долгое молчание после потери')
      } else {
        assert.ok(Math.max(row.gapMs,row.quietMs)<= (row.unstable ? 60 : 1),'Пауза в речи')
      }
    }
  } finally { await browser.close() }
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
