// Отдельный пустой экземпляр --test-ui запускает tests/check.cjs.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const { quietCall } = require('./quiet.cjs')
const {setTimeout: delay} = require('node:timers/promises')
const host = 'http://127.0.0.1:4142'
let stage = 'Запуск'

function simulate(hz) {
  const stats = window.relayTest = {blocked:0, joins:[], fallback:[], posts:[], frames:[], failures:0,
    status:[], captures:0, outages:0, encoderErrors:0, held:0, decoded:0}
  window.AudioDecoder = class extends window.AudioDecoder {
    constructor({output,error}) {
      super({error,output:data=>{stats.decoded++;output(data)}})
    }
  }
  const encode = AudioEncoder.prototype.encode
  AudioEncoder.prototype.encode = function (data) {
    if (stats.brokenEncoder) {
      stats.encoderErrors++
      throw new DOMException('Временная ошибка кодера','OperationError')
    }
    return encode.call(this,data)
  }
  window.RTCPeerConnection = class extends window.RTCPeerConnection {
    constructor(options) {
      if (options?.iceServers?.length) throw Error('Внешний ICE запрещён')
      super(options)
    }
    async setLocalDescription() {
      stats.blocked++
      if (stats.hang) await new Promise(resolve=>setTimeout(resolve,9800))
      throw new DOMException('Прямой транспорт недоступен','OperationError')
    }
  }
  navigator.mediaDevices.getUserMedia = async () => {
    stats.captures++
    const ctx = new AudioContext()
    const tone = ctx.createOscillator(), gain = ctx.createGain()
    const output = ctx.createMediaStreamDestination()
    tone.frequency.value = hz
    gain.gain.value = .18
    window.testLevel = value => { gain.gain.value = value }
    window.testTone = {gain,output}
    tone.connect(gain).connect(output)
    tone.start()
    await ctx.resume()
    const track = window.mic = output.stream.getAudioTracks()[0]
    const stop = track.stop.bind(track)
    track.stop = () => { stop(); ctx.close() }
    return output.stream
  }

  // Прозрачный измеритель на выходе декодера. У каждого клиента своя частота.
  const connect = AudioNode.prototype.connect, disconnect = AudioNode.prototype.disconnect
  let meter
  AudioNode.prototype.connect = function (to,...args) {
    if (to !== this.context.destination) return connect.call(this,to,...args)
    if (meter?.context !== this.context) {
      meter = window.playbackMeter = this.context.createAnalyser()
      meter.fftSize = 2048
      meter.smoothingTimeConstant = 0
      connect.call(meter,to)
    }
    connect.call(this,meter,...args)
    return to
  }
  AudioNode.prototype.disconnect = function (...args) {
    if (args[0] === this.context.destination && meter?.context === this.context) args[0] = meter
    return disconnect.apply(this,args)
  }
  const samples = new Float32Array(2048), spectrum = new Float32Array(1024)
  window.measure = () => {
    if (meter?.context.state !== 'running') return null
    meter.getFloatTimeDomainData(samples)
    meter.getFloatFrequencyData(spectrum)
    const rms = Math.sqrt(samples.reduce((s,x)=>s+x*x,0)/samples.length)
    const peak = spectrum.indexOf(Math.max(...spectrum))*meter.context.sampleRate/samples.length
    return {rms,peak}
  }

  // Сохраняем только метаданные тестового звонка, без ключей и аудиоданных.
  const send = window.fetch
  let releaseOld, oldSeq, oldStatus
  const frame = value => typeof value==='string' && value.length>=40 && value.length<=2048 &&
    value.length%4===0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(value)
  window.fetch = async (url,options) => {
    const body = options?.body
    if (!stats.videoRelay && (body==='state' || body?.startsWith?.('state\0'))) {
      const response=await send(url,options)
      if (response.ok) stats.videoRelay=(await response.clone().json()).voice?.videoRelay===true
      return response
    }
    if (typeof body!=='string' || !body.startsWith('voice_') || body.startsWith('voice_video\0')) return send(url,options)
    const [op,channel,session,seq,packets] = body.split('\0')
    if (op==='voice_status') stats.status.push(session)
    if (op==='voice_fallback') {
      stats.fallback.push({channel,session,to:packets})
      if (!stats.cleanStart && !stats.hang && stats.fallback.length===1) throw new TypeError('Имитация потери запроса на резерв')
      if (!stats.cleanStart && !stats.hang && stats.fallback.length===2) return Response.json({error:'Занят'},{status:503})
    }
    if (op==='voice_media') {
      const targets = packets==='' ? [] : packets.split(',').map(part=>{
        const [target,data,extra] = part.split(':')
        return frame(data) && extra===undefined ? target : 'invalid'
      })
      stats.posts.push({channel,session,seq:+seq,targets,time:performance.now(),size:packets.length})
      if (stats.reorder) {
        oldStatus=stats.reorder
        stats.reorder=false
        oldSeq=+seq
        // The server already accepted a newer packet. Model the late packet's
        // rejection arriving first, while the newer reply is still in flight.
        return new Promise(resolve=>{releaseOld=()=>resolve(Response.json({error:'Поздний ответ'},{status:oldStatus}))})
      }
      if (stats.outage>0) {
        stats.outage--
        stats.outages++
        return Response.json({error:'Нет сети'},{status:stats.deny?403:503})
      }
      if (stats.dropNext) {
        stats.dropNext = false
        stats.failures++
        throw new TypeError('Имитация потери одного POST')
      }
    }
    const response = await send(url,options)
    if (op==='voice_media' && !response.ok) stats.rejections=[+seq,response.status]
    if (response.ok && op==='voice_join') {
      const data = await response.clone().json()
      stats.joins.push({channel,session:String(data.session),v6:['v6','v7'].includes(session) && /^04[0-9a-f]{128}$/.test(seq)})
    }
    if (response.ok && op==='voice_media') {
      if(releaseOld && +seq>oldSeq) {
        const release=releaseOld
        releaseOld=null
        stats.newer=+seq
        if(oldStatus===403) setTimeout(release,180)
        else {
          release()
          await new Promise(resolve=>setTimeout(resolve,70))
        }
      }
      const data = await response.clone().json()
      for (const f of data.frames) {
        stats.frames.push({from:String(f.from),seq:f.seq,valid:frame(f.data)})
        if (stats.corrupt) f.data=(f.data.startsWith('A')?'B':'A')+f.data.slice(1)
      }
      if (stats.holdIncoming) {
        stats.held+=data.frames.length
        return Response.json({frames:[]})
      }
      if (stats.corrupt) return Response.json(data)
      // Небольшой разброс задержки ответа, в том числе за пределы одного кадра.
      if (stats.hang) await new Promise(resolve=>setTimeout(resolve, +seq%3===0 ? 135 : 90))
    }
    return response
  }
}

const stats = p => p.evaluate(()=>window.relayTest)
const call = (p,action) => p.click('#call [data-action="'+action+'"]')
const join = p => p.locator('#channels [data-action=voice]').filter({hasText:'Лобби'}).click()
async function enter(input,value) {
  await input.fill(value)
  await input.press('Enter')
}
async function listenOnly(page) {
  const count = await page.evaluate(()=>relayTest.posts.length)
  await page.waitForFunction(n=>relayTest.posts.length>=n+2 &&
    relayTest.posts.slice(-2).every(p=>!p.targets.length),count)
}
async function output(page,other,hz) {
  let streak = 0
  for (let i=0;i<80;i++) {
    await delay(65)
    const value = await page.evaluate(()=>window.measure())
    const match = value && (hz ? value.rms>.025 && Math.abs(value.peak-hz)<70 : value.rms<.003)
    streak = match ? streak+1 : 0
    if (streak >= (hz ? 2 : 5)) {
      const row = page.locator('#channels .listener').filter({hasText:other})
      await row.locator(hz?'.avatar.speaking':'.avatar:not(.speaking)').waitFor({state:'attached'})
      return
    }
  }
  throw Error('Приём от '+other+' — ожидалось '+(hz ? hz+' Гц' : 'молчание'))
}

// Each 2048-sample window spans up to 47 ms. Skip the decoder restart
// and gain ramp by requiring three stable, non-overlapping windows.
async function settledTone(page,hz,min) {
  const levels=[]
  for(let i=0;i<80;i++) {
    await delay(65)
    const sound=await page.evaluate(()=>measure())
    if(!sound || Math.abs(sound.peak-hz)>=70 || sound.rms<=min) {
      levels.length=0
      continue
    }
    levels.push(sound.rms)
    if(levels.length<3)continue
    if(Math.max(...levels)<Math.min(...levels)*1.06)
      return levels.reduce((a,b)=>a+b)/levels.length
    levels.shift()
  }
  throw Error('Нет стабильного сигнала '+hz+' Гц')
}

async function main() {
  const browser = await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM || undefined, chromiumSandbox:true,
    args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio',
      '--disable-background-networking','--disable-component-update','--disable-sync','--metrics-recording-only']
  })
  const errors = []
  async function client(name,hz) {
    const ctx = await browser.newContext({viewport:{width:1440,height:890},reducedMotion:'reduce'})
    ctx.setDefaultTimeout(12500)
    await ctx.route('**/*',route=>{
      if (new URL(route.request().url()).origin===host) return route.continue()
      errors.push('Внешний запрос')
      return route.abort()
    })
    await ctx.addInitScript(simulate,hz)
    const p = await ctx.newPage()
    p.on('pageerror',e=>errors.push(name+' '+e.name))
    await p.goto(host)
    await enter(p.locator('#welcome input[name=name]'),name)
    await p.locator('#home').waitFor()
    await p.click('#start-tools [data-action=audio]')
    await p.fill('#micCues','0')
    await p.keyboard.press('Escape')
    return p
  }
  try {
    const pages = await Promise.all([client('Алиса',520),client('Борис',940)])
    const [owner,peer] = pages
    const sound = (alice=true,boris=true) => Promise.all([
      output(owner,'Борис',boris?940:0),output(peer,'Алиса',alice?520:0)
    ])
    const relayed = () => Promise.all(pages.map(p=>p.locator('#call[data-link="ready"] .relay-status')
      .filter({hasText:'Через сервер'}).waitFor()))
    stage = 'Сервер и приглашение'
    await owner.click('#home [data-action=create]')
    await enter(owner.locator('#edit input[name=name]'),'Студия')
    await owner.click('#people [data-action=invite]')
    await owner.click('#dialog [data-action=newInvite]')
    const invite = await owner.locator('.invite-code input').first().inputValue()
    await owner.keyboard.press('Escape')
    await peer.click('#home [data-action=join]')
    await enter(peer.locator('#edit input[name=name]'),invite)
    stage = 'Автоматический переход на резерв'
    await Promise.all(pages.map(p=>p.evaluate(()=>{
      relayTest.holdIncoming=true
      new MutationObserver(()=>{
        if(relayTest.decoded<5 && document.querySelector('#call[data-link="ready"]')) relayTest.premature=true
      }).observe(document.querySelector('#call'),{attributes:true,attributeFilter:['data-link']})
    })))
    await join(owner)
    await owner.locator('#call [data-action=leave]').waitFor()
    await join(peer)
    stage = 'Ответы без входящего звука не подтверждают голос'
    await Promise.all(pages.map(p=>p.waitForFunction(()=>relayTest.held>=3)))
    for (const p of pages) {
      assert.equal(await p.locator('#call[data-link="ready"]').count(),0)
      assert.equal(await p.evaluate(()=>relayTest.decoded),0)
    }
    await Promise.all(pages.map(p=>p.evaluate(()=>{relayTest.holdIncoming=false})))
    await relayed()
    await sound()
    await owner.locator('#call [data-action=callHealth]').click()
    const health=owner.locator('#callHealth')
    await health.getByText('Через сервер',{exact:true}).waitFor()
    assert.match(await health.locator('small').innerText(),/^Ответ сервера \d+ мс$/)
    assert.doesNotMatch(await health.innerText(),/Пинг|Джиттер|Потери/)
    await owner.keyboard.press('Escape')
    await Promise.all(pages.map(p=>p.waitForFunction(()=>relayTest.posts.length>=8)))
    const initial = await Promise.all(pages.map(stats))
    assert.ok(initial.some(s=>s.blocked))
    assert.ok(initial.some(s=>s.fallback.length===3))
    for (const [i,s] of initial.entries()) {
      assert.ok(s.decoded>=5 && !s.premature,'Готовность появилась до первого декодированного блока')
      const self = s.joins[0], remote = initial[1-i].joins[0]
      assert.equal(s.joins.length,1)
      assert.ok(s.videoRelay && self.v6 && self.channel===remote.channel && self.session!==remote.session)
      assert.ok(s.fallback.every(f=>f.channel===self.channel && f.session===self.session && f.to===remote.session))
      assert.ok(s.posts.every(p=>p.channel===self.channel && p.session===self.session &&
        Number.isSafeInteger(p.seq) && p.targets.every(id=>id===remote.session)))
      assert.ok(s.posts.filter(p=>p.targets.length).length>=2)
      assert.ok(s.frames.length && s.frames.every(f=>f.from===remote.session && f.valid && Number.isSafeInteger(f.seq)))
      const span = s.posts[7].time-s.posts[0].time
      assert.ok(span>250 && span<3500,'Частота запросов резервного канала')
    }
    stage = 'Шумы в паузе'
    await quietCall(peer,owner)
    await sound()
    stage = 'Личная громкость резервного голоса'
    await owner.locator('#channels .listener').filter({hasText:'Борис'}).click({button:'right'})
    const volume=owner.locator('#listenVolume')
    await volume.fill('0')
    await owner.waitForFunction(()=>measure().rms===0)
    await volume.fill('150')
    const levelBefore=await settledTone(owner,940,.1)
    stage = 'Личное отключение резервного голоса'
    await owner.click('#actions .listen-mute')
    await owner.waitForFunction(()=>measure().rms===0)
    await owner.locator('#channels .listener .local-silent').waitFor()
    await owner.click('#actions .listen-mute')
    assert.equal(await volume.inputValue(),'150')
    stage = 'Возврат личной громкости'
    await owner.waitForFunction(()=>measure().rms>.1)
    await owner.keyboard.press('Escape')
    stage = 'Общая громкость резервного голоса'
    await owner.locator('#call [data-action=deafen]').click({button:'right'})
    await volume.fill('35')
    const reduced=await settledTone(owner,940,.01)
    const ratio=reduced/levelBefore
    assert.ok(ratio>.22 && ratio<.49,'Громкость 35%, измерено '+(ratio*100).toFixed(1)+'%')
    stage = 'Отключение всех собеседников'
    await owner.click('#actions .listen-mute')
    await owner.waitForFunction(()=>measure().rms===0)
    assert.ok(await owner.evaluate(()=>window.mic.enabled))
    stage = 'Сброс общей громкости'
    await owner.click('#actions .listen-reset')
    await owner.waitForFunction(()=>measure().rms>.1)
    await owner.keyboard.press('Escape')
    await owner.locator('#channels .listener').filter({hasText:'Борис'}).click({button:'right'})
    await owner.locator('#actions .listen-reset').click()
    await owner.keyboard.press('Escape')
    await sound()
    stage = 'Один потерянный запрос'
    await peer.evaluate(()=>{relayTest.dropNext=true})
    await peer.waitForFunction(()=>relayTest.failures===1)
    const before = (await stats(owner)).frames.length
    await owner.waitForFunction(n=>relayTest.frames.length>=n+4,before)
    const repaired=(await stats(peer)).posts
    const normal=repaired.find(p=>p.targets.length).size
    // Потерянная сотня миллисекунд попадает внутрь следующего пакета.
    // Отдельных повторных запросов и непрерывного удвоения трафика нет.
    assert.equal(repaired.filter(p=>p.size>normal*1.5).length,1)
    assert.ok(repaired.every((p,i)=>!i || p.seq===repaired[i-1].seq+1))
    await sound()
    stage = 'Запоздалый пакет не разрывает исправный маршрут'
    await owner.evaluate(()=>{relayTest.reorder=400})
    await owner.waitForFunction(()=>relayTest.newer && relayTest.posts.at(-1).seq>=relayTest.newer+5,null,{timeout:3500})
    await relayed()
    await sound()
    assert.equal((await stats(owner)).joins.length,1)
    stage = 'Повреждённые пакеты не воспроизводятся'
    await peer.evaluate(()=>{relayTest.corrupt=true})
    await sound(false,true)
    await peer.evaluate(()=>{relayTest.corrupt=false})
    await sound()

    stage = 'Отключение микрофона и наушников'
    const status=(p,name,value)=>p.locator('#channels .listener[data-voice-status="'+value+'"]')
      .filter({hasText:name}).waitFor({state:'attached'})
    await call(peer,'mute')
    await Promise.all([sound(true,false),listenOnly(peer),status(owner,'Борис','mic')])
    stage = 'Сбой реле при выключенном микрофоне'
    const offset=await peer.evaluate(()=>{
      window.beforeDrop=window.mic
      relayTest.outage=5
      return relayTest.posts.length
    })
    await peer.waitForFunction(()=>relayTest.outages===5)
    await relayed()
    await Promise.all([sound(true,false),listenOnly(peer)])
    const restored=await stats(peer)
    assert.equal(restored.joins.length,1)
    assert.equal(restored.captures,1)
    assert.equal(await peer.evaluate(()=>mic===beforeDrop && !mic.enabled),true)
    assert.ok(restored.posts.slice(offset).every((p,i)=>!p.targets.length && p.seq>restored.posts[offset+i-1].seq))
    stage = 'Отказ в доступе не повторяется'
    await peer.evaluate(()=>{relayTest.deny=true;relayTest.outage=1})
    await peer.locator('#call [data-action=retryVoice]').waitFor()
    const blocked=(await stats(peer)).posts.length
    await delay(1500)
    assert.equal((await stats(peer)).posts.length,blocked)
    await peer.evaluate(()=>{relayTest.deny=false})
    await call(peer,'retryVoice')
    await relayed()
    await sound(true,false)
    stage = 'Поздний отказ в доступе останавливает передачу даже после нового ответа'
    await peer.evaluate(()=>{relayTest.reorder=403})
    await peer.locator('#call [data-action=retryVoice]').waitFor()
    const stoppedAt=(await stats(peer)).posts.length
    await delay(650)
    assert.equal((await stats(peer)).posts.length,stoppedAt)
    await call(peer,'retryVoice')
    await relayed()
    await sound(true,false)
    await call(peer,'mute')
    await Promise.all([sound(),status(owner,'Борис','on')])
    await call(owner,'deafen')
    await Promise.all([sound(false,false),listenOnly(owner),status(peer,'Алиса','deaf')])
    await call(owner,'deafen')
    await Promise.all([sound(),status(peer,'Алиса','on')])
    assert.deepEqual((await stats(owner)).status,['deaf','on'])
    assert.deepEqual((await stats(peer)).status,['mic','on'])

    stage = 'Мут на сервере оставляет прослушивание'
    const listener=owner.locator('#channels .listener').filter({hasText:'Борис'})
    await listener.click({button:'right'})
    await owner.click('#actions [data-action=muteVoice][aria-pressed=false]')
    await peer.locator('#call button[aria-label="Микрофон отключён на сервере"]').waitFor()
    await Promise.all([sound(true,false),listenOnly(peer)])
    await listener.click({button:'right'})
    await owner.click('#actions [data-action=muteVoice][aria-pressed=true]')
    await sound()

    stage = 'Выход отменяет ожидающее восстановление'
    await peer.evaluate(()=>{relayTest.outage=5})
    await peer.waitForFunction(()=>relayTest.outages===11)
    await call(peer,'leave')
    await peer.waitForFunction(()=>mic.readyState==='ended')
    await owner.locator('#channels .listener').filter({hasText:'Борис'}).waitFor({state:'detached'})
    const count = (await stats(peer)).posts.length
    const ownerCount = (await stats(owner)).posts.length
    await delay(1600)
    assert.equal((await stats(peer)).posts.length,count)
    assert.equal((await stats(peer)).captures,1)
    stage = 'Таймаут прямого соединения, поздний ответ и задержка сети'
    await Promise.all(pages.map(p=>p.evaluate(()=>{relayTest.hang=true})))
    await join(peer)
    await relayed()
    await delay(1700)
    await sound()
    const again = await stats(peer)
    assert.equal(again.joins.length,2)
    const session = again.joins[1].session
    assert.notEqual(session,initial[1].joins[0].session)
    assert.ok(again.posts.length>count && again.posts.slice(count).every(p=>p.session===session))
    const next = (await stats(owner)).posts.slice(ownerCount)
    assert.ok(next.some(p=>p.targets.includes(session)) && next.every(p=>p.targets.every(id=>id===session)))
    stage = 'Постоянный сбой кодера останавливает автоматические попытки'
    await peer.evaluate(()=>{relayTest.brokenEncoder=true})
    await peer.locator('#call [data-action=retryVoice]').waitFor()
    assert.equal((await stats(peer)).encoderErrors,4)
    stage = 'Один блок тишины при восстановлении с открытым микрофоном'
    const quietAt=await peer.evaluate(()=>{
      testLevel(0)
      relayTest.brokenEncoder=false
      return relayTest.posts.length
    })
    await delay(400)
    await call(peer,'retryVoice')
    await relayed()
    await peer.waitForFunction(n=>relayTest.posts.length>=n+6,quietAt)
    await sound(true,false)
    assert.equal((await stats(peer)).posts.slice(quietAt).filter(p=>p.targets.length).length,1)
    await peer.evaluate(()=>testLevel(.18))
    await sound()
    assert.equal((await stats(peer)).joins.length,2)
    assert.equal((await stats(peer)).captures,2)
    stage = 'Исключение во время восстановления'
    await peer.evaluate(()=>{relayTest.brokenEncoder=true})
    await peer.waitForFunction(()=>relayTest.encoderErrors>=5)
    await listener.click({button:'right'})
    await owner.locator('#actions [data-action=disconnect]').click()
    await peer.waitForFunction(()=>mic.readyState==='ended')
    await peer.evaluate(()=>{relayTest.brokenEncoder=false})
    await call(owner,'leave')
    await Promise.all(pages.map(p=>p.waitForFunction(()=>mic.readyState==='ended')))
    const counts = () => Promise.all(pages.map(p=>p.evaluate(()=>relayTest.posts.length)))
    const stopped = await counts()
    await delay(1600)
    assert.deepEqual(await counts(),stopped)
    assert.equal((await stats(peer)).joins.length,2)
    assert.equal((await stats(peer)).captures,2)

    stage = 'Слушатель принимает резервный голос без доступа к микрофону'
    await Promise.all(pages.map(p=>p.evaluate(()=>{relayTest.hang=false;relayTest.cleanStart=true})))
    await join(owner)
    await owner.locator('#call [data-action=leave]').waitFor()
    await peer.locator('#channels [data-action=voice]').filter({hasText:'Лобби'}).click({button:'right'})
    await peer.click('#actions [data-action=listenVoice]')
    await relayed()
    await Promise.all([sound(true,false),listenOnly(peer),status(owner,'Борис','mic')])
    const listening=await stats(peer)
    assert.equal(listening.captures,2)
    assert.ok(listening.posts.slice(stopped[1]).every(p=>!p.targets.length))
    await Promise.all(pages.map(p=>call(p,'leave')))
    assert.deepEqual(errors,[])
    console.log('OK: резервный голос, потеря POST, восстановление, лимит попыток, мут, выход, исключение и слушатель')
  } catch (error) {
    for (const ctx of browser.contexts()) for (const p of ctx.pages()) {
      console.error(await p.evaluate(()=>({
        status:document.querySelector('#call')?.textContent?.trim(),
        notice:document.querySelector('#notice')?.textContent,
        level:document.querySelector('#listenVolume')?.value, sound:window.measure?.(),
        v6:window.relayTest?.joins.map(j=>j.v6), blocked:window.relayTest?.blocked,
        changes:window.relayTest?.fallback.length,posts:window.relayTest?.posts.length,
        frames:window.relayTest?.frames.length, rejected:window.relayTest?.rejections
      })).catch(()=>null))
    }
    console.error(errors)
    throw error
  } finally {await browser.close()}
}
module.exports={simulate,output,join,call,enter}
if(require.main===module)main().catch(e=>{console.error(stage,e.message.split('\n')[0]);process.exitCode=1})
