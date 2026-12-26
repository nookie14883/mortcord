// Изолированный Web Audio. Страница и модуль отдаются из памяти, устройства синтетические.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')
const source = path.join(__dirname, '../web/mic.js')

async function main() {
  const browser = await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM || undefined, chromiumSandbox:true,
    args:['--use-fake-device-for-media-stream','--disable-background-networking','--disable-sync','--metrics-recording-only']
  })
  try {
    const page = await browser.newPage()
    await page.route('**/*', route => {
      switch (route.request().url()) {
        case 'http://127.0.0.1:45939/':
          return route.fulfill({contentType:'text/html',body:'<button>Test</button>'})
        case 'http://127.0.0.1:45939/mic.js':
          return route.fulfill({contentType:'text/javascript',path:source})
        default: return route.abort()
      }
    })
    await page.goto('http://127.0.0.1:45939/')
    await page.click('button')
    await page.evaluate(async () => {
      // Playwright не перехватывает загрузку модуля самим AudioWorklet.
      const local = URL.createObjectURL(await (await fetch('/mic.js')).blob())
      const {createMic} = await import(local)
      const context = new AudioContext()
      window.playbacks = []
      const start = AudioBufferSourceNode.prototype.start
      AudioBufferSourceNode.prototype.start = function (...args) {
        window.playbackContext = this.context
        const samples = this.buffer.getChannelData(0)
        const playback = {duration:this.buffer.duration, peak:samples.reduce((m,n) => Math.max(m,Math.abs(n)),0)}
        this.addEventListener('ended', () => { playback.done=true })
        playbacks.push(playback)
        return start.apply(this,args)
      }
      const tone = context.createOscillator(), gain = context.createGain()
      gain.gain.value = 0.1
      tone.connect(gain)
      tone.start()
      navigator.mediaDevices.getUserMedia = async ({audio}) => {
        if (audio.deviceId?.exact === 'missing') throw new DOMException('missing','NotFoundError')
        const out = context.createMediaStreamDestination()
        gain.connect(out)
        window.raw = out.stream.getAudioTracks()[0]
        if (window.defer) await new Promise(resolve => { window.complete = resolve })
        return out.stream
      }
      const create = () => createMic('test.', () => false, message => { throw new Error(message) })
      const ctl = create()
      Object.assign(window,{ctl, mic:ctl.mic, context, create, gain})
      await ctl.mic.test(true)
    })
    const wait = predicate => page.waitForFunction(predicate,null,{timeout:6500}).catch(error=>{
      throw new Error(predicate.toString()+' — '+error.message)
    })
    await wait(() => mic.testing && mic.level > -30 && !mic.transmitting && !mic.speaking)
    await wait(() => mic.testPhase==='playing' && raw.readyState==='ended')
    assert.ok(await page.evaluate(() => playbacks[0].duration===3 && playbacks[0].peak>0.05 && playbacks[0].peak<0.06))
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await wait(() => !mic.testing && playbackContext.state==='closed')
    assert.equal(await page.evaluate(() => raw.readyState),'ended')
    await page.evaluate(async () => {
      const output = await ctl.start()
      window.sent = output.getAudioTracks()[0]
      const meter = context.createAnalyser()
      context.createMediaStreamSource(output).connect(meter)
      window.amplitude = () => {
        const data = new Float32Array(meter.fftSize)
        meter.getFloatTimeDomainData(data)
        return Math.max(...data)
      }
      ctl.allow(true)
    })
    await wait(() => mic.transmitting && mic.speaking && amplitude() > 0.08)
    await page.evaluate(() => mic.configure({threshold:-15}))
    await wait(() => !mic.transmitting && !mic.speaking && amplitude() < 0.001)
    await page.evaluate(() => mic.test(true))
    await wait(() => !mic.testing && !!mic.testWarning)
    assert.equal(await page.evaluate(() => playbacks.length),1)
    await page.evaluate(() => mic.configure({mode:'ptt',gain:200,key:'KeyZ'}))
    await wait(() => !raw.enabled && !sent.enabled)
    await page.evaluate(() => mic.press(true))
    await wait(() => mic.transmitting && amplitude() > 0.17)
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await wait(() => !mic.transmitting && !raw.enabled && !sent.enabled)
    await page.evaluate(async () => {
      mic.press(true)
      ctl.allow(false)
      mic.press(true)
      ctl.allow(true)
    })
    assert.equal(await page.evaluate(() => sent.enabled),false)
    await page.evaluate(async () => {
      window.chrome ??= {}
      window.chrome.webview = {}
      document.hasFocus = () => false
      await mic.configure({key:'F8',global:true})
      mic.press(true)
    })
    await wait(() => mic.transmitting && amplitude() > 0.17)
    assert.equal(await page.evaluate(async () => {
      for (let i=0; i<5; i++) {
        await new Promise(resolve => setTimeout(resolve,180))
        mic.press(true)
        if (!mic.transmitting || !sent.enabled) return false
      }
      return true
    }),true)
    await wait(() => !mic.transmitting && !raw.enabled && !sent.enabled)
    await page.evaluate(() => mic.configure({mode:'open',gain:0}))
    await wait(() => !raw.enabled && !sent.enabled)
    await page.evaluate(() => mic.configure({gain:50,deviceId:'second'}))
    await wait(() => mic.transmitting && mic.speaking && amplitude() > 0.04 && amplitude() < 0.065)
    await page.evaluate(() => mic.test(true))
    await wait(() => !sent.enabled && !mic.transmitting && !mic.speaking && amplitude() < 0.001)
    await wait(() => mic.testPhase==='playing' && !raw.enabled && !sent.enabled)
    assert.ok(await page.evaluate(() => playbacks[1].peak>0.025 && playbacks[1].peak<0.03))
    await wait(() => playbacks[1].done && !mic.testing && sent.enabled && mic.transmitting)
    await page.evaluate(async () => { ctl.allow(false); await mic.test(true) })
    await wait(() => mic.testPhase==='recording' && mic.level > -40 && !sent.enabled)
    await page.evaluate(() => mic.test(false))
    await page.waitForTimeout(500)
    assert.equal(await page.evaluate(() => !raw.enabled && !sent.enabled && !mic.transmitting),true)
    await page.evaluate(() => ctl.allow(true))
    await page.evaluate(() => { gain.gain.value = 0 })
    await wait(() => mic.transmitting && !mic.speaking && amplitude() < 0.001)
    await page.evaluate(() => { gain.gain.value = 0.1 })
    await wait(() => mic.speaking)
    await assert.rejects(page.evaluate(() => mic.configure({deviceId:'missing'})))
    assert.equal(await page.evaluate(() => create().mic.settings.deviceId),'second')
    await page.evaluate(async () => {
      ctl.stop()
      window.defer = true
      window.pending = mic.test(true)
    })
    await wait(() => !!window.complete)
    await page.evaluate(async () => {
      Object.defineProperty(document,'hidden',{value:true})
      document.dispatchEvent(new Event('visibilitychange'))
      await mic.test(false)
      complete()
      await pending
      await context.close()
    })
    assert.equal(await page.evaluate(() => !mic.testing && raw.readyState === 'ended' && sent.readyState === 'ended'),true)
    console.log('OK: пробная фраза, приватность, восстановление мута, порог, усиление, рация, смена устройства и отмена')
  } finally { await browser.close() }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
