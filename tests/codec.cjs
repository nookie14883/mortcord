// Изолированный WebCodecs + OfflineAudioContext. Тестовые часы вместо HTTP и устройств.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')
const host = 'http://127.0.0.1:45939/'

async function exercise() {
  const {encodeVoice, decodeVoice, codecAvailable} = await import('/codec.js')
  if (!await codecAvailable()) throw Error('Нужны AudioWorklet и Opus WebCodecs')
  const count = 120, hz = 437
  const check = (v,reason) => { if (!v) throw Error(reason) }

  // Вместо входного устройства подаём ровно те блоки, которые даёт AudioWorklet.
  // Opus, упаковка, декодирование и воспроизведение остаются настоящими.
  async function encode(rate) {
    let port, next, error, epoch = 0
    const track = {enabled:true, muted:false, readyState:'live'}
    const ctx = {currentTime:0, audioWorklet:{addModule:async()=>{}},
      createMediaStreamSource:()=>({connect(){},disconnect(){}})}
    const original = window.AudioWorkletNode
    window.AudioWorkletNode = class {
      constructor() { this.port = port = {postMessage(){},close(){}} }
      disconnect() {}
    }
    const encoder = encodeVoice(ctx, {getAudioTracks:()=>[track]}, p=>next(p), e=>{error=e;next?.(null)}, ()=>epoch)
    const packets = []
    try {
      await Promise.resolve()
      for (let i=0;i<count+3;i++) {
        const pcm = Float32Array.from({length:rate/10}, (_,j)=>.28*Math.sin(2*Math.PI*hz*(i/10+j/rate)))
        const packet = new Promise(resolve=>{next=resolve})
        track.enabled = i !== count+2
        port.onmessage({data:{pcm,time:ctx.currentTime=i/10}})
        if (i===count) epoch++ // мут при кодировании и быстрое возвращение до следующего блока
        const bytes = await packet
        if (error) throw error
        if (i>=count) check(bytes===null,'Передача после выключения микрофона')
        else packets.push(bytes)
      }
    } finally { encoder.close(); window.AudioWorkletNode=original }
    return packets
  }

  async function render(rate, packets, unstable, reset=false) {
    const ctx = new OfflineAudioContext(1, (count/10+1)*rate, rate)
    const starts = [], dropped = []
    let ready, seq, failure
    const source = ctx.createBufferSource.bind(ctx)
    ctx.createBufferSource = () => {
      const node = source(), start = node.start.bind(node)
      node.start = t => {
        starts.push({seq, t, end:t+node.buffer.duration})
        start(t)
        ready()
      }
      return node
    }
    const player = decodeVoice(ctx, e=>{ failure=e;ready() })
    player.node.connect(ctx.destination)
    const delivery = [0,20,0,90,8,2,45,125,0,10,12,65,155,0,10,110,5,12,0,85,0,9,55,0]
    const schedule = new Map()
    let due = 0
    for (let i=0;i<(reset ? 3 : count);i++) {
      const delay = unstable && i>=16 && i<88 ? delivery[(i-16)%delivery.length] : 0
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
      if (reset) {
        check(raw.subarray(Math.ceil(rate*.23)).every(x=>x===0),'После mute остался звук')
        return
      }
      const offsets = starts.map(s=>Math.round((s.t-.02-(s.seq-1)*.1)*1000))
      const gaps = starts.slice(1).map((s,i)=>Math.max(0,Math.round((s.t-starts[i].end)*1000)))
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
      return {rate, unstable, kbps:(bytes/count-6)*.08, ordinary, repaired, dropped:dropped.length,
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
    try {
      const accepted = packets.slice(0,12).filter((bytes,i)=>player.push(bytes,i+1))
      check(accepted.length===3,'Неограниченная очередь декодера')
      await ready
      if (error) throw error
      check(end<=.36 && !player.push(packets[12],13),'Накопилось больше 360 мс звука')
      player.reset()
      const raw = (await ctx.startRendering()).getChannelData(0)
      check(raw.every(x=>x===0),'После сброса остался звук из очереди')
    } finally { player.close() }
  }

  const rows = []
  for (const rate of [44100,48000]) {
    const packets = await encode(rate)
    for (const unstable of [false,true]) rows.push(await render(rate,packets,unstable))
    await render(rate,packets,false,true)
    await burst(rate,packets)
  }
  return rows
}

async function main() {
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
    const rows = await Promise.race([page.evaluate(exercise),timeout]).finally(()=>clearTimeout(timer))
    console.table(rows)
    assert.deepEqual(errors,[])
    for (const row of rows) {
      assert.ok(Math.abs(row.hz-437)<1)
      assert.equal(row.kbps,40)
      assert.equal(row.dropped,0)
      assert.ok(row.step<.06, 'Скачок амплитуды')
      assert.ok(row.firstMs<=55 && row.peakMs<=190 && row.lastMs<=85,'Глубина буфера')
      assert.ok(Math.max(row.gapMs,row.quietMs)<= (row.unstable ? 60 : 1),'Пауза в речи')
    }
  } finally { await browser.close() }
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
