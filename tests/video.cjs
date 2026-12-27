// node tests/check.cjs --video. Only the empty local test service is allowed.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const {setTimeout: delay} = require('node:timers/promises')
const host = 'http://127.0.0.1:4142'

// No real source is opened. Distinct moving images go through actual VP8
// encoding/decoding, not mocked RTCPeerConnection events.
function syntheticDevices() {
  const media = navigator.mediaDevices
  window.sources = []
  window.signalCount = 0
  window.videoRequests = 0
  window.prompts = []
  window.RTCPeerConnection = class extends window.RTCPeerConnection {
    constructor(options) {
      if (options?.iceServers?.length) throw new Error('Внешний ICE запрещён')
      super(options)
      window.videoTestPc = this
    }
  }
  const stats = RTCRtpSender.prototype.getStats
  RTCRtpSender.prototype.getStats = async function () {
    const report = await stats.call(this)
    if (!window.stress || this.track?.kind !== 'video') return report
    // Keep the actual video stream and codec. Simulate only the overload
    // flag because headless Chromium and real machines vary in CPU speed.
    return new Map([...report].map(([k,r]) => [k,r.type === 'outbound-rtp' ?
      {...r,qualityLimitationReason:'cpu'} : r]))
  }
  const request = window.fetch
  window.fetch = (...args) => {
    const body = args[1]?.body
    if (body?.startsWith?.('voice_signal\0')) window.signalCount++
    if (body?.startsWith?.('voice_join\0')) window.voiceVersion = body.split('\0')[2]
    if (body?.startsWith?.('voice_video\0')) window.videoRequests++
    return request(...args)
  }
  async function microphone() {
    const audio = new AudioContext()
    const tone = audio.createOscillator(), gain = audio.createGain()
    const output = audio.createMediaStreamDestination()
    gain.gain.value = .1
    tone.connect(gain).connect(output)
    tone.start()
    await audio.resume()
    const track = output.stream.getAudioTracks()[0]
    const stop = track.stop.bind(track)
    track.stop = () => { stop(); audio.close() }
    return output.stream
  }
  async function image(kind, options) {
    window.prompts.push({kind,video:options.video,audio:options.audio,click:navigator.userActivation.isActive})
    if (window.deny) {
      window.deny = false
      throw new DOMException('Пользователь отказался','NotAllowedError')
    }
    if (window.delayCapture) {
      window.delayCapture = false
      await new Promise(resolve => window.finishPicker = resolve)
    }
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 180
    const ctx = canvas.getContext('2d')
    let tick = 0
    function paint() {
      ctx.fillStyle = kind === 'screen' ? '#e41919' : '#19e419'
      ctx.fillRect(0,0,320,180)
      ctx.fillStyle = '#fff'
      ctx.fillRect((tick++ * 5) % 310,10,9,10)
    }
    paint()
    const timer = setInterval(paint,80)
    const stream = canvas.captureStream(12)
    const track = stream.getVideoTracks()[0], stop = track.stop.bind(track)
    track.stop = () => { clearInterval(timer); stop() }
    window.sources.push(track)
    return stream
  }
  media.getUserMedia = options => options.video ? image('camera',options) : microphone()
  media.getDisplayMedia = options => image('screen',options)
}

const click = (p, action) => p.locator('[data-action="' + action + '"]:visible').first().click()
const lobby = p => p.locator('[data-action=voice]').filter({hasText:'Лобби'}).click()
const enter = async (p, name) => {
  const field = p.locator('input[name=name]:visible')
  await field.fill(name)
  await field.press('Enter')
}
async function liveAudio(page) {
  await page.waitForFunction(() => window.videoTestPc?.connectionState === 'connected')
  // waitForFunction can treat an unresolved Promise as a truthy predicate.
  for (let attempt=0;attempt<60;attempt++) {
    const active = await page.evaluate(async () => {
      const stats = [...(await window.videoTestPc.getStats()).values()]
      return stats.some(r => r.type === 'inbound-rtp' && r.kind === 'audio' && r.bytesReceived > 0) &&
        stats.some(r => r.type === 'outbound-rtp' && r.kind === 'audio' && r.bytesSent > 0)
    })
    if (active) return page.locator('#channels .listener .avatar.speaking').first().waitFor()
    await delay(150)
  }
  throw new Error('Нет двустороннего звука в прямом соединении')
}
const noVideo = p => p.locator('#videos').waitFor({state:'hidden'})
const released = p => p.waitForFunction(() => window.sources.every(t => t.readyState === 'ended'))
async function screen(p,expected,selection) {
  const count = await p.evaluate(()=>prompts.length)
  await click(p,'screen')
  const options = p.locator('#screenOptions')
  await options.waitFor()
  assert.equal(await p.evaluate(()=>prompts.length),count)
  const values = name => options.locator('input[name="'+name+'"]').evaluateAll(list=>list.map(i=>+i.value))
  assert.deepEqual(await values('height'),[480,720,1080,1440])
  assert.deepEqual(await values('fps'),[30,60,120])
  const selected = await options.locator('input:checked').evaluateAll(list=>list.map(i=>+i.value))
  assert.deepEqual(selected,expected)
  if (selection) {
    const [h,f] = selection
    await options.locator('input[name=height][value="'+h+'"]').check()
    await options.locator('input[name=fps][value="'+f+'"]').check()
    await p.click('#screenStart')
    await p.waitForFunction(n=>prompts.length>n,count)
    const video = await p.evaluate(()=>prompts.at(-1).video)
    const width = {480:854,720:1280,1080:1920,1440:2560}[h]
    assert.deepEqual(video,{width:{ideal:width,max:width},height:{ideal:h,max:h},frameRate:{ideal:f,max:f}})
  }
}
async function frame(page, kind) {
  const tile = page.locator('#videos .video-tile:not(.video-self)[data-kind="'+kind+'"]')
  await tile.waitFor()
  await page.waitForFunction(kind => {
    const video = document.querySelector('#videos .video-tile:not(.video-self) video')
    if (!video?.videoWidth || video.readyState < 2) return false
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.drawImage(video,0,0,1,1)
    const [r,g] = ctx.getImageData(0,0,1,1).data
    return kind === 'screen' ? r > 140 && g < 80 : g > 140 && r < 80
  },kind)
  assert.ok(await tile.locator('video').evaluate(v => v.muted && v.srcObject.getAudioTracks().length === 0))
}

async function main() {
  const browser = await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM || undefined,
    chromiumSandbox:true, args:['--disable-background-networking','--disable-component-update',
      '--disable-sync','--metrics-recording-only','--disable-breakpad','--no-first-run',
      '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']
  })
  const errors = []
  try {
    async function profile(name) {
      const context = await browser.newContext({viewport:{width:1360,height:840},serviceWorkers:'block'})
      context.setDefaultTimeout(15000)
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin === host) return route.continue()
        errors.push('Внешний запрос')
        return route.abort()
      })
      await context.addInitScript(syntheticDevices)
      const p = await context.newPage()
      p.on('pageerror', e => errors.push(e.message))
      await p.goto(host)
      await enter(p,name)
      return p
    }
    const a = await profile('Алиса')
    await click(a,'create')
    await enter(a,'Студия')
    await click(a,'invite')
    await click(a,'newInvite')
    const code = await a.locator('.invite-code input').first().inputValue()
    await a.keyboard.press('Escape')
    const b = await profile('Борис')
    await click(b,'join')
    await enter(b,code)
    await lobby(a)
    await click(a,'camera')
    assert.equal(await a.evaluate(() => prompts.length),0)
    await lobby(b)
    await Promise.all([liveAudio(a),liveAudio(b)])
    for (const p of [a,b]) {
      assert.equal(await p.evaluate(() => window.voiceVersion),'v6')
      assert.equal(await p.evaluate(() => prompts.length),0)
      assert.equal(await p.evaluate(() => window.videoTestPc.getTransceivers().filter(
        t => t.receiver.track.kind === 'video' && t.currentDirection === 'sendrecv' && !t.sender.track).length),1)
      await noVideo(p)
    }

    await screen(a,[720,30])
    await a.locator('#screenOptions input[value="1440"]').check()
    await a.keyboard.press('Escape')
    assert.equal(await a.evaluate(()=>prompts.length),0)
    await a.evaluate(() => window.deny = true)
    await screen(a,[720,30],[480,60])
    await a.waitForFunction(() => !window.deny)
    await noVideo(a)
    await click(a,'camera')
    await frame(b,'camera')
    await b.locator('#videos .video-view').click()
    await b.locator('dialog.video-focus[open] video').waitFor()
    await b.keyboard.press('Escape')
    await b.locator('dialog.video-focus').waitFor({state:'detached'})
    await screen(b,[720,30],[1440,120])
    await frame(a,'screen')
    await b.locator('.video-self .video-caption').filter({hasText:'320×180'}).waitFor()
    const cap = await b.evaluate(() => {
      const sender = window.videoTestPc.getSenders().find(s=>s.track?.kind==='video')
      window.encoding = () => sender.getParameters().encodings[0]
      return window.encoding()
    })
    assert.ok(cap.maxFramerate<=12 && cap.maxBitrate<=10000000)
    await b.evaluate(() => window.stress = true)
    await b.waitForFunction(before => window.encoding().maxBitrate<before,cap.maxBitrate)
    await b.locator('.video-self .video-caption.limited').waitFor()
    await b.evaluate(() => window.stress = false)
    await frame(b,'camera')
    // Settings dismissal must not interrupt a running camera.
    await screen(a,[480,60])
    await a.keyboard.press('Escape')
    await frame(b,'camera')
    assert.equal(await a.evaluate(() => sources[0].readyState),'live')
    await screen(a,[480,60],[1080,30])
    await frame(b,'screen')
    assert.equal(await a.evaluate(() => sources[0].readyState),'ended')
    await a.locator('#videos .video-stop').click()
    await released(a)
    await b.evaluate(() => {
      const source = sources.at(-1)
      source.stop()
      source.dispatchEvent(new Event('ended'))
    })
    await Promise.all([released(b),noVideo(a),noVideo(b)])
    for (const p of [a,b]) {
      assert.equal(await p.evaluate(() => signalCount),1,'No renegotiation during sharing')
      assert.ok(await p.evaluate(() => prompts.every(p => p.click && p.audio === false)))
      await liveAudio(p)
    }

    // A server mute must stop the source, not merely remove the remote tile.
    await click(b,'camera')
    await frame(a,'camera')
    await a.locator('#channels .listener').filter({hasText:'Борис'}).click()
    await click(a,'muteVoice')
    await released(b)
    await noVideo(a)
    await click(a,'muteVoice')
    await a.keyboard.press('Escape')
    await b.locator('#call [data-action=mute]').waitFor()
    await noVideo(b)
    // A late getDisplayMedia result after hang-up must be stopped immediately.
    await b.evaluate(() => window.delayCapture = true)
    await screen(b,[1440,120],[1440,120])
    await b.waitForFunction(() => !!window.finishPicker)
    await click(b,'leave')
    await b.evaluate(() => window.finishPicker())
    await b.waitForFunction(() => sources.length === 3 && sources.every(t => t.readyState === 'ended'))
    await noVideo(b)
    await click(a,'leave')
    for (const p of [a,b]) assert.equal(await p.evaluate(() => videoRequests),0,'Прямая трансляция не использует реле')
    assert.deepEqual(errors,[])
    console.log('OK: передача видео в обе стороны, смена источника, звук, приватность и завершение захвата')
  } finally { await browser.close() }
}
main().catch(e => { console.error(e.stack); process.exitCode = 1 })
