// Запускать отдельно на пустом экземпляре Mortcord. Микрофоны синтетические.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const host = 'http://127.0.0.1:4141'

// Сохраняем ссылки на реальные объекты браузера, не подменяя передачу аудио.
function observeAudio() {
  window.cues = []
  const start = AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start = function (...args) {
    const cue = {duration:this.buffer.duration, audible:this.buffer.getChannelData(0).some(x => Math.abs(x) > 0.001)}
    this.addEventListener('ended', () => { cue.finished = true })
    window.cues.push(cue)
    return start.apply(this,args)
  }
  window.RTCPeerConnection = class extends window.RTCPeerConnection {
    constructor(...args) { super(...args); window.call = this }
  }
  window.Audio = class extends window.Audio {
    constructor(...args) { super(...args); window.speaker = this }
  }
  const media = navigator.mediaDevices
  const request = media.getUserMedia.bind(media)
  media.getUserMedia = async constraints => {
    if (window.denyNext) {
      window.denyNext = false
      throw new DOMException('Нет доступа', 'NotAllowedError')
    }
    const stream = await request(constraints)
    window.mic = stream.getAudioTracks()[0]
    return stream
  }
}

async function checkCue(page, count) {
  await page.waitForFunction(n => window.cues[n-1]?.finished, count)
  assert.equal(await page.evaluate(() => window.cues.length), count)
  assert.ok(await page.evaluate(() => window.cues.every(c => c.audible && c.duration < 0.25)))
}

// Только разбор настроек. Синтетические адреса не передаются в RTCPeerConnection.
async function checkIceOptions(page) {
  const result = await page.evaluate(async () => {
    const {iceOptions} = await import('/voice.js')
    const stun = {urls:'stun:demo.invalid:3478'}
    const turn = {urls:['turns:demo.invalid:443?transport=tcp'],username:'test',credential:'fixture'}
    const invalid = [
      {iceTransportPolicy:'relay',iceServers:[stun]},
      {iceTransportPolicy:'unexpected'},
      {iceServers:[{urls:'turn:demo.invalid'}]},
      {iceServers:[{urls:'https://demo.invalid'}]},
      {iceServers:[{urls:'stun:demo.invalid:70000'}]},
      {iceServers:[{...turn,urls:'turn:user@demo.invalid'}]},
      {iceServers:Array(9).fill(stun)},
    ]
    return {
      local: iceOptions(),
      direct: iceOptions({iceServers:[stun]}).iceServers[0].urls,
      relayOnly: iceOptions({iceTransportPolicy:'relay',iceServers:[stun,turn]}).iceServers,
      rejected: invalid.every(options => {
        try { iceOptions(options); return false } catch { return true }
      })
    }
  })
  assert.deepEqual(result.local, {iceServers:[],iceTransportPolicy:'all'})
  assert.deepEqual(result.direct, ['stun:demo.invalid:3478'])
  assert.deepEqual(result.relayOnly, [{urls:['turns:demo.invalid:443?transport=tcp'],username:'test',credential:'fixture'}])
  assert.equal(result.rejected,true)
}

async function waitForAudio(page) {
  for (let i = 0; i < 80; i++) {
    const playing = await page.evaluate(async () => {
      if (window.call?.connectionState !== 'connected' || !window.speaker?.currentTime) return false
      const stats = [...(await window.call.getStats()).values()]
      return stats.some(s => s.type === 'inbound-rtp' && s.bytesReceived > 0 && s.totalAudioEnergy > 0)
        && stats.some(s => s.type === 'outbound-rtp' && s.bytesSent > 0)
    })
    if (playing) return
    await delay(200)
  }
  throw new Error('Нет двустороннего звука в ' + page.url())
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.MORTCORD_CHROMIUM || undefined,
    chromiumSandbox: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only']
  })
  try {
    const context = await browser.newContext({viewport:{width:1440,height:890}})
    const errors = []
    context.setDefaultTimeout(12500)
    await context.route('**/*', route => new URL(route.request().url()).origin === host ? route.continue() : route.abort())
    await context.addInitScript(observeAudio)
    async function submit(input, value) {
      await input.fill(value)
      await input.press('Enter')
    }
    async function open(name, path = '/') {
      const page = await context.newPage()
      page.on('pageerror', e => errors.push(e.message))
      await page.goto(host + path)
      if (name) await submit(page.locator('#welcome input[name=name]'), name)
      else await page.locator('.topic').waitFor()
      assert.equal(await page.evaluate(() => !!window.mic), false)
      return page
    }
    const click = (p, action, id) => p.locator('[data-action="' + action + '"]'
      + (id ? '[data-id="' + id + '"]' : '') + ':visible').first().click()
    const room = (p,name) => p.locator('[data-action=voice]').filter({hasText:name})
    const enter = (p,value) => submit(p.locator('input[name=name]:visible'),value)
    const owner = await open('Алиса')
    await checkIceOptions(owner)
    await click(owner, 'create')
    await enter(owner, 'Студия')
    await owner.locator('.topic').waitFor()
    await click(owner, 'channel', 'voice')
    await enter(owner, 'Переговорная')
    await room(owner, 'Переговорная').waitFor()
    await click(owner, 'invite')
    await click(owner, 'newInvite')
    const code = await owner.locator('[data-code]').first().getAttribute('data-code')
    assert.ok(code)
    await owner.keyboard.press('Escape')
    const peer = await open('Борис','/?profile=2')
    await click(peer, 'join')
    await enter(peer, code)
    await room(peer, 'Переговорная').waitFor()

    await owner.evaluate(() => { window.denyNext = true })
    await room(owner, 'Лобби').click()
    await owner.waitForFunction(() => !window.denyNext)
    assert.equal(await owner.evaluate(() => window.cues.length), 0)
    await room(owner, 'Лобби').click()
    await checkCue(owner,1)
    const otherTab = await open()
    await room(peer, 'Лобби').click()
    await Promise.all([owner, peer].map(waitForAudio))
    for (const page of [owner,peer]) {
      assert.equal(await page.evaluate(() => window.call.getConfiguration().iceServers.length), 0)
    }
    assert.equal(await otherTab.evaluate(() => !!window.mic), false)
    assert.equal(await otherTab.evaluate(() => window.cues.length), 0)
    await otherTab.close()
    await checkCue(peer,1)

    await click(peer, 'mute')
    assert.equal(await peer.evaluate(() => window.mic.enabled), false)
    await click(peer, 'mute')
    assert.equal(await peer.evaluate(() => window.mic.enabled), true)
    await click(owner, 'deafen')
    assert.deepEqual(await owner.evaluate(() => [window.speaker.muted, window.mic.enabled]), [true, false])
    await click(owner, 'deafen')
    assert.deepEqual(await owner.evaluate(() => [window.speaker.muted, window.mic.enabled]), [false, true])

    await click(peer, 'deafen')
    await room(peer, 'Переговорная').click()
    await owner.waitForFunction(() => window.call.connectionState === 'closed')
    await peer.locator('[data-action=voice][aria-current=true]').filter({hasText:'Переговорная'}).waitFor()
    await checkCue(peer,1)
    await click(peer, 'deafen')
    await room(peer, 'Лобби').click()
    await Promise.all([owner, peer].map(waitForAudio))
    await checkCue(peer,2)
    await checkCue(owner,1)
    await owner.locator('#people .member').filter({hasText:'Борис'}).click()
    await owner.selectOption('select[name=role]', 'guest')
    await owner.click('#edit .primary')
    await peer.waitForFunction(() => window.mic.readyState === 'ended')
    await owner.waitForFunction(() => window.call.connectionState === 'closed')
    await click(owner, 'leave')
    assert.equal(await owner.evaluate(() => window.mic.readyState), 'ended')
    assert.deepEqual(errors, [])
    console.log('OK: WebRTC, сигнал входа, отказ, вторая вкладка, микрофон, звук, смена комнаты, отзыв роли и выход')
  } finally { await browser.close() }
}
main().catch(e => { console.error(e.message); process.exitCode = 1 })
