// Отдельный пустой экземпляр --test-ui запускает tests/check.cjs --magic.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const host = 'http://127.0.0.1:4142'
const history = 'Сообщение до открытия комнаты'
let stage = 'Запуск'

function simulate(hz) {
  window.RTCPeerConnection = class extends window.RTCPeerConnection {
    constructor(options) {
      if (options?.iceServers?.length) throw Error('Внешний ICE запрещён')
      super(options)
      window.pc = this
    }
  }
  navigator.mediaDevices.getUserMedia = async () => {
    const ctx = new AudioContext()
    const tone = ctx.createOscillator(), gain = ctx.createGain()
    const out = ctx.createMediaStreamDestination()
    tone.frequency.value = hz
    gain.gain.value = .18
    tone.connect(gain).connect(out)
    tone.start()
    await ctx.resume()
    const track = window.mic = out.stream.getAudioTracks()[0]
    const stop = track.stop.bind(track)
    track.stop = () => { stop(); ctx.close() }
    return out.stream
  }
}

async function enter(input,value) {
  await input.fill(value)
  await input.press('Enter')
}
const message = p => p.locator('#messages').getByText(history,{exact:true}).waitFor()
const lobby = p => p.locator('#call .call-name').filter({hasText:'Лобби'}).waitFor()
const status = (p,name,value) => p.locator('#channels .listener[data-voice-status="'+value+'"]')
  .filter({hasText:name}).waitFor()
async function hear(p) {
  await p.waitForFunction(() => window.pc?.connectionState==='connected' &&
    document.querySelectorAll('#channels .listener .avatar.speaking').length===2)
  assert.ok(await p.evaluate(async()=>[...(await window.pc.getStats()).values()].some(row =>
    row.type==='inbound-rtp' && row.kind==='audio' && row.bytesReceived>0)))
}
async function configure(owner,enabled) {
  await owner.click('#server .cover')
  await owner.click('#dialog [data-action=magicSettings]')
  const checkbox = owner.locator('#edit input[name=enabled]')
  assert.equal(await checkbox.isChecked(),!enabled)
  await checkbox.setChecked(enabled)
  await owner.click('#edit .primary')
  await owner.locator('#dialog').waitFor({state:'hidden'})
  await owner.locator('#channels .magic-flag').waitFor({state:enabled?'attached':'detached'})
}
async function unavailable(p) {
  await p.click('#home [data-action=magic]')
  await p.locator('#notice').filter({hasText:'нет открытых комнат'}).waitFor()
  assert.ok(await p.locator('#home').isVisible())
  assert.equal(await p.evaluate(()=>!!window.mic || !!window.openedDialog),false)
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
    ctx.setDefaultTimeout(15000)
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
    await p.locator('#home [data-action=magic]').filter({hasText:'Магия'}).waitFor()
    await p.evaluate(()=>{
      new MutationObserver(()=>{ window.openedDialog=true })
        .observe(document.querySelector('#dialog'),{attributeFilter:['open']})
    })
    return p
  }
  try {
    const [owner,peer] = await Promise.all([client('Алиса',520),client('Борис',940)])
    stage = 'Меню Mortcord и настройка Магии'
    await owner.click('#home [data-action=create]')
    await enter(owner.locator('#edit input[name=name]'),'Студия')
    await enter(owner.locator('#composer textarea'),history)
    await message(owner)
    await owner.click('#servers [data-action=homeMenu]')
    await owner.locator('#dialog [data-action=magic]').filter({hasText:'Магия'}).waitFor()
    await owner.keyboard.press('Escape')
    await configure(owner,true)

    stage = 'Пустая комната исключена'
    await unavailable(peer)
    await owner.locator('#channels [data-action=voice]').filter({hasText:'Лобби'}).click()
    await lobby(owner)
    stage = 'Вступление и голос одним нажатием'
    await peer.click('#home [data-action=magic]')
    await lobby(peer)
    assert.equal(await peer.evaluate(()=>!!window.openedDialog),false)
    await message(peer)
    await Promise.all([status(owner,'Борис','on'),status(peer,'Алиса','on'),hear(owner),hear(peer)])
    stage = 'Статусы собеседников'
    await peer.setViewportSize({width:384,height:380})
    await peer.click('#quickCall [data-action=mute]')
    await peer.locator('#quickCall [data-action=mute].off').waitFor()
    assert.ok(await peer.locator('#top').evaluate(el=>el.scrollWidth<=el.clientWidth))
    await peer.locator('#quickCall [data-action=deafen]').click({button:'right'})
    await peer.locator('#actions .listen-mute').waitFor()
    await peer.keyboard.press('Escape')
    await status(owner,'Борис','mic')
    await peer.setViewportSize({width:1440,height:890})
    await peer.locator('#quickCall [data-action=mute]').waitFor({state:'detached'})
    await peer.locator('#call [data-action=mute].off').waitFor()
    await owner.click('#call [data-action=deafen]')
    await status(peer,'Алиса','deaf')
    await owner.click('#call [data-action=deafen]')
    await status(peer,'Алиса','on')

    stage = 'Членство после выхода из звонка и перезагрузки'
    await peer.click('#call [data-action=leave]')
    await peer.waitForFunction(()=>window.mic?.readyState==='ended')
    await owner.locator('#channels .listener').filter({hasText:'Борис'}).waitFor({state:'detached'})
    await peer.reload()
    await message(peer)
    assert.equal(await peer.locator('#call [data-action=leave]').count(),0)
    assert.equal(await peer.evaluate(()=>!!window.mic),false)
    await owner.locator('#people .member').filter({hasText:'Борис'}).waitFor()

    stage = 'Магия выключена, собеседник остался в комнате'
    await configure(owner,false)
    await lobby(owner)
    const next = await client('Вера',720)
    await unavailable(next)
    await next.reload()
    await next.locator('#home [data-action=magic]').waitFor()
    assert.equal(await owner.locator('#people .member').filter({hasText:'Вера'}).count(),0)
    await message(peer)
    await owner.click('#call [data-action=leave]')
    assert.deepEqual(errors,[])
    console.log('OK: Магия, пустая комната, автовход, двусторонний звук, статусы, история и членство')
  } finally { await browser.close() }
}
main().catch(e=>{console.error(stage,e.message.split('\n')[0]);process.exitCode=1})
