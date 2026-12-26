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
    const wait = predicate => page.waitForFunction(predicate,null,{timeout:4000})
    await wait(() => mic.testing && mic.level > -30 && !mic.transmitting && !mic.speaking)
    await page.evaluate(() => mic.test(false))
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
    console.log('OK: индикатор, порог, усиление, рация, сброс, смена устройства, отмена доступа')
  } finally { await browser.close() }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
