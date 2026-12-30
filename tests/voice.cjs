// Запускать отдельно на пустом экземпляре Mortcord. Микрофоны синтетические.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const { quietCall } = require('./quiet.cjs')
const { setTimeout: delay } = require('node:timers/promises')
const host = 'http://127.0.0.1:4142'

// Стандартные короткие сигналы Chromium иногда целиком подавляет шумодав.
// Через штатный тестовый микрофон подаём непрерывный цикл с гармониками речи.
function testMicrophone() {
  const fs=require('node:fs'),path=require('node:path')
  const temp=fs.realpathSync(process.env.TEMP)
  const target=fs.realpathSync(path.join(__dirname,'../target'))
  assert.equal(path.dirname(temp),target,'Запустите через tests/check.cjs --voice')
  const rate=48000, count=2*rate
  const pcm=Buffer.alloc(44+2*count)
  pcm.write('RIFF',0)
  pcm.writeUInt32LE(pcm.length-8,4)
  pcm.write('WAVEfmt ',8)
  pcm.writeUInt32LE(16,16)
  pcm.writeUInt16LE(1,20)
  pcm.writeUInt16LE(1,22)
  pcm.writeUInt32LE(rate,24)
  pcm.writeUInt32LE(rate*2,28)
  pcm.writeUInt16LE(2,32)
  pcm.writeUInt16LE(16,34)
  pcm.write('data',36)
  pcm.writeUInt32LE(count*2,40)
  const sine=x=>Math.sin(2*Math.PI*x)
  for(let i=0;i<count;i++) {
    const t=i/rate,phase=t*(121+11*t)
    const sample=(.15+.04*sine(3*t))*(sine(phase)+.42*sine(3*phase)+.25*sine(8*phase))
    pcm.writeInt16LE(Math.round(32767*sample),44+2*i)
  }
  const file=path.join(temp,'microphone.wav')
  fs.writeFileSync(file,pcm,{flag:'wx'})
  return file
}

// WebRTC, кодеки и обработка микрофона настоящие. У первого профиля
// тестовый микрофон Chromium, у второго — сигнал с известной амплитудой.
function observeAudio(synthetic) {
  window.cues = []
  window.playbacks = []
  window.voiceStatuses = []
  window.descriptions = 0
  const connect=AudioNode.prototype.connect
  AudioNode.prototype.connect=function(node,...args){
    if(this instanceof AudioWorkletNode && node===this.context.destination && this.numberOfInputs===7) window.hasMix=true
    if(this instanceof MediaStreamAudioSourceNode && node instanceof GainNode) {
      const meter=window.playbackMeter=this.context.createAnalyser()
      meter.fftSize=2048
      connect.call(node,meter)
      window.remoteGain=node.gain
    }
    return connect.call(this,node,...args)
  }
  window.level=()=>{
    const meter=window.playbackMeter
    if(!meter) return -1
    const data=new Float32Array(meter.fftSize)
    meter.getFloatTimeDomainData(data)
    return Math.sqrt(data.reduce((sum,v)=>sum+v*v,0)/data.length)
  }
  const requestApi = window.fetch
  window.fetch = (url,options) => {
    if (typeof options?.body==='string' && options.body.startsWith('voice_signal\0')) {
      window.descriptions++
      if (window.dropSignal) {
        window.dropSignal=false
        return Promise.reject(new TypeError('Имитация обрыва при согласовании'))
      }
    }
    if (typeof options?.body==='string' && options.body.startsWith('voice_status\0'))
      voiceStatuses.push(options.body.split('\0')[2])
    return requestApi(url,options)
  }
  const start = AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start = function (...args) {
    if (this.context===window.testTone?.output.context) return start.apply(this,args)
    const data = this.buffer.getChannelData(0)
    const cue = {duration:Math.round(1000 * this.buffer.duration), peak:data.reduce((peak,x)=>Math.max(peak,Math.abs(x)),0)}
    cue.sink=this.context.sinkId
    this.addEventListener('ended', () => { cue.finished = true })
    if (this.buffer.duration > 1) window.playbacks.push(cue)
    else window.cues.push(cue)
    return start.apply(this,args)
  }
  window.RTCPeerConnection = class extends window.RTCPeerConnection {
    get connectionState() { return this.interrupted ? 'disconnected' : super.connectionState }
    constructor(options) {
      if (options?.iceServers?.length) throw new Error('Внешний ICE запрещён в локальном тесте')
      super(options)
      window.call = this
    }
  }
  window.Audio = class extends window.Audio {
    constructor(...args) { super(...args); window.speaker = this }
    play(...args) {
      const started = super.play(...args)
      const barrier = window.playBarrier
      if (!barrier || !this.srcObject?.getAudioTracks().length) return started
      // Chromium уже воспроизводит удалённую дорожку. Задерживаем только
      // подтверждение для приложения, в том числе при повторном play().
      return started.then(() => {
        window.playPending = true
        return barrier
      })
    }
  }
  const media = navigator.mediaDevices
  // Only virtual endpoints. The live WebRTC graph and its microphone must
  // survive both a successful switch and a rejected one.
  const devices=media.enumerateDevices.bind(media)
  media.enumerateDevices=async()=>[...await devices(),
    {kind:'audioinput',deviceId:'denied-input',label:'Тестовый микрофон без разрешения'},
    {kind:'audiooutput',deviceId:'phones',label:'Тестовые наушники'},
    {kind:'audiooutput',deviceId:'gone',label:'Недоступны'}]
  const nativeSink=AudioContext.prototype.setSinkId
  AudioContext.prototype.setSinkId=async function(id) {
    if(id==='gone') throw new DOMException('missing','NotFoundError')
    if(window.delayOutput && id==='') {
      window.delayOutput=false
      await new Promise(resolve=>{window.releaseOutput=resolve})
    }
    if(id!=='phones' && id!=='') return nativeSink.call(this,id)
    Object.defineProperty(this,'sinkId',{value:id,configurable:true})
  }
  const request = media.getUserMedia.bind(media)
  window.inputRequests=0
  media.getUserMedia = async constraints => {
    if(constraints.audio) window.inputRequests++
    if(constraints.audio?.deviceId?.exact==='denied-input') {
      await new Promise(resolve=>{window.releaseInput=resolve})
      throw new DOMException('Нет доступа', 'NotAllowedError')
    }
    if (window.denyNext) {
      window.denyNext = false
      throw new DOMException('Нет доступа', 'NotAllowedError')
    }
    window.constraints = constraints.audio
    if (synthetic) {
      const source = new AudioContext()
      const tone = source.createOscillator()
      tone.frequency.value = typeof synthetic==='number' ? synthetic : 550
      const gain = source.createGain()
      gain.gain.value = 0.15
      const output = source.createMediaStreamDestination()
      tone.connect(gain).connect(output)
      tone.start()
      await source.resume()
      window.amplitude = gain.gain
      window.testTone = {gain,output}
      const track = output.stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => { stop(); source.close() }
      window.mic = track
      return output.stream
    }
    const stream = await request(constraints)
    window.mic = stream.getAudioTracks()[0]
    return stream
  }
}

// oldValue сохраняет и краткую смену статуса между двумя проверками Playwright.
function traceLink(blockPlayback) {
  const panel = document.querySelector('#call')
  const seen = new Set([panel.dataset.link])
  const collect = records => { for (const r of records) seen.add(r.oldValue) }
  const observer = new MutationObserver(collect)
  observer.observe(panel,{attributes:true,attributeFilter:['data-link'],attributeOldValue:true})
  let release
  if (blockPlayback) window.playBarrier = new Promise(resolve => { release = resolve })
  window.finishLinkTrace = () => {
    collect(observer.takeRecords())
    observer.disconnect()
    seen.add(panel.dataset.link)
    if (release) {
      window.playBarrier = null
      window.playPending = false
      release()
    }
    return [...seen]
  }
}
const link = (page,state) => page.locator('#call[data-link="'+state+'"]').waitFor({state:'attached'})

// Два соседних окна на приёмнике должны соответствовать ожидаемому уровню.
// Chromium считает totalAudioEnergy по штатному проигрывателю, который теперь
// заглушён. Измеряем после GainNode и проверяем, что пакеты продолжают идти.
async function received(page, matches, label) {
  const stats = () => page.evaluate(async () => {
    const report = [...(await window.call.getStats()).values()]
    const incoming = report.find(s => s.type === 'inbound-rtp' && s.kind === 'audio')
    return [window.level(),incoming.packetsReceived]
  })
  let [,packets] = await stats()
  let count = 0, rms
  for (let i = 0; i < 30; i++) {
    await delay(180)
    const [next,received] = await stats()
    if (received===packets || next<0) continue
    rms = next
    count = matches(rms) ? count+1 : 0
    if (count === 2) return rms
    packets = received
  }
  throw new Error(label + ', RMS на приёмнике ' + rms)
}

const silent = (p,label) => received(p, rms=>rms < .003, label)
const audible = (p,label) => received(p, rms=>rms > .05, label)
const listener = page => page.locator('#channels .listener').filter({hasText:'Борис'})
const status = (page,name,value) => page.locator('#channels .listener[data-voice-status="'+value+'"]')
  .filter({hasText:name}).waitFor({state:'attached'})
async function speaking(page, active) {
  // При отключении из канала исчезает вся строка участника.
  await listener(page).locator('.avatar.speaking').waitFor({state:active?'attached':'detached'})
  assert.equal(await page.locator('.avatar.speaking:not(#channels .listener .avatar)').count(),0)
}
const click = (p, action, id) => p.locator('[data-action="' + action + '"]'
  + (id ? '[data-id="' + id + '"]' : '') + ':visible').first().click()

async function audioPanel(page) {
  await click(page,'audio')
  await page.locator('dialog #micPanel').waitFor()
}

// Two keydowns for one hold must toggle once, even with a draft focused.
async function heldShortcut(page,code) {
  await page.bringToFront()
  await page.waitForFunction(()=>document.hasFocus() && !document.hidden)
  await page.keyboard.down('Control')
  await page.keyboard.down('Shift')
  await page.keyboard.down(code)
  await page.keyboard.down(code)
  await page.keyboard.up(code)
  await page.keyboard.up('Shift')
  await page.keyboard.up('Control')
}

async function inactiveShortcuts(page) {
  const ignored=await page.evaluate(()=>{
    // No browser accelerators or actual foreground-window changes.
    const send=(code,extra)=>document.body.dispatchEvent(new KeyboardEvent('keydown',{
      bubbles:true,cancelable:true,ctrlKey:true,shiftKey:true,code,...extra
    }))
    const modified=send('KeyM',{altKey:true}) && send('KeyD',{isComposing:true})
    Object.defineProperty(document,'hasFocus',{value:()=>false,configurable:true})
    try {return modified && send('KeyM') && send('KeyD')}
    finally {delete document.hasFocus}
  })
  assert.ok(ignored,'В фоне, при вводе IME и с лишними модификаторами команды не работают')
}

async function checkListenerVolume(owner,peer) {
  const server=owner.locator('.server-tile.current')
  await server.hover()
  await owner.locator('#server-preview').filter({hasText:'Борис'}).waitFor()
  assert.equal(await owner.locator('#server-preview .avatar').count(),2)
  const listener=owner.locator('#channels .listener').filter({hasText:'Борис'})
  await listener.click({button:'right'})
  await owner.locator('#server-preview').waitFor({state:'hidden'})
  const level=owner.locator('#actions #listenVolume')
  assert.equal(await level.inputValue(),'100')
  assert.deepEqual(await level.evaluate(slider=>{
    const scroll=(deltaY,options={})=>slider.dispatchEvent(new WheelEvent('wheel',
      {bubbles:true,cancelable:true,deltaY,...options}))
    const ignored=[scroll(120,{ctrlKey:true}),scroll(1,{deltaX:90})]
    for(let i=0;i<10;i++) scroll(1)
    const initial=slider.value
    const handled=!scroll(-120)
    const increased=[slider.value,slider.getAttribute('aria-valuetext'),slider.parentElement.querySelector('output').value]
    scroll(1,{deltaMode:1})
    return [ignored,initial,handled,increased,slider.value]
  }),[[true,true],'100',true,['105','105%','105%'],'100'])
  await owner.waitForFunction(()=>window.level()>.03)
  const normal=await owner.evaluate(()=>window.level())
  await level.fill('35')
  await owner.waitForFunction(r=>level()>r*.25 && level()<r*.45,normal)
  await level.fill('0')
  await owner.waitForFunction(()=>level()===0)
  assert.equal(await peer.evaluate(()=>window.mic.enabled),true)
  await level.fill('175')
  await owner.waitForFunction(r=>level()>r*1.5 && level()<r*2,normal)
  const muted=owner.locator('#actions .listen-mute')
  const reports=await owner.evaluate(()=>voiceStatuses.length)
  await muted.click()
  await owner.waitForFunction(()=>level()===0)
  await listener.locator('.local-silent').waitFor()
  assert.equal(await level.inputValue(),'0')
  assert.equal(await listener.getAttribute('data-voice-status'),'on')
  assert.equal(await peer.locator('.local-silent').count(),0)
  // The owner's loop is processed by Chromium's AGC. Unlike the 550 Hz
  // reference in the other direction its RMS varies during the phrase.
  assert.ok(await owner.evaluate(()=>mic.enabled && call.getSenders().some(s=>s.track?.kind==='audio' && s.track.enabled)))
  await received(peer,rms=>rms>.01,'После личного отключения пропал обратный звук')
  await owner.keyboard.press('Escape')
  const phones=owner.locator('#call [data-action=deafen]')
  await phones.hover()
  await owner.mouse.wheel(0,120)
  await owner.locator('#call [data-wheel-level="95%"]').waitFor()
  await phones.click({button:'right'})
  assert.equal(await level.inputValue(),'95')
  await level.hover()
  await owner.mouse.wheel(0,-120)
  await owner.locator('#actions #listenVolume[aria-valuetext="100%"]').waitFor()
  await level.fill('40')
  await owner.keyboard.press('Escape')
  await listener.click({button:'right'})
  assert.equal(await muted.innerText(),'Вернуть звук')
  await muted.click()
  assert.equal(await level.inputValue(),'175')
  await listener.locator('.local-silent').waitFor({state:'detached'})
  await owner.waitForFunction(r=>level()>r*.62 && level()<r*.78,normal)
  await owner.keyboard.press('Escape')
  await phones.click({button:'right'})
  assert.equal(await level.inputValue(),'40')
  await muted.click()
  await owner.waitForFunction(()=>level()===0)
  assert.ok(await owner.evaluate(()=>window.mic.enabled))
  await owner.keyboard.press('Escape')
  await owner.click('#call [data-action=restoreVoices]')
  await owner.waitForFunction(r=>level()>r*.62 && level()<r*.78,normal)
  await audioPanel(owner)
  assert.equal(await owner.inputValue('#micVoices'),'40')
  assert.equal(await owner.inputValue('#micCues'),'75')
  await owner.fill('#micVoices','100')
  await owner.waitForFunction(r=>level()>r*1.5 && level()<r*2,normal)
  assert.equal(await owner.evaluate(()=>voiceStatuses.length),reports)
  await owner.keyboard.press('Escape')
  await owner.locator('#people .member').filter({hasText:'Борис'}).click({button:'right'})
  await owner.locator('#actions [data-action=member]').waitFor()
  assert.equal(await level.count(),0)
  assert.equal(await owner.locator('#actions :is([data-action=muteVoice],[data-action=disconnect])').count(),0)
  await owner.keyboard.press('Escape')
  await listener.click({button:'right'})
  assert.equal(await level.inputValue(),'175')
  await owner.locator('#actions .listen-reset').click()
  await owner.waitForFunction(r=>level()>r*.9 && level()<r*1.1,normal)
  assert.equal(await level.inputValue(),'100')
    await level.fill('65')
    await muted.click()
    await owner.waitForFunction(()=>level()===0)
    await owner.keyboard.press('Escape')
    await owner.locator('#call [data-action=callHealth]').click()
    await owner.locator('#callHealth [data-action=restoreListener]').click()
    await owner.waitForFunction(r=>level()>r*.57 && level()<r*.73,normal)
    assert.equal(await owner.evaluate(()=>voiceStatuses.length),reports)
    assert.equal(await owner.isVisible('#callHealth [data-action=restoreListener]'),false)
    await owner.keyboard.press('Escape')
    await listener.click({button:'right'})
    assert.equal(await level.inputValue(),'65')
    await owner.locator('#actions .listen-reset').click()
  await owner.keyboard.press('Escape')
}

async function checkMicSetup(page) {
  await audioPanel(page)
  await page.selectOption('#micOutput','phones')
  assert.equal(await page.locator('#micDevice option[value=phones]').count(),0)
  assert.ok(await page.isChecked('#micBalance'))
  await page.uncheck('#micBalance')
  await page.keyboard.press('Escape')
  await audioPanel(page)
  assert.equal(await page.isChecked('#micBalance'),false)
  await page.check('#micBalance')
  assert.equal(await page.evaluate(()=>!!window.mic),false)
  await page.click('#micTest')
  await page.locator('#micTest[aria-pressed=true]').waitFor()
  assert.equal(await page.isDisabled('#cuePreview'),true)
  await page.waitForFunction(()=>document.querySelector('#micMeter').value > -40)
  assert.equal(await page.evaluate(()=>window.call instanceof RTCPeerConnection || !!window.cues.length),false)
  assert.equal(await page.locator('#call [data-action=leave]').count(),0)
  await page.click('#micTest')
  await page.waitForFunction(()=>window.mic.readyState === 'ended')
  assert.equal(await page.isVisible('#micFix'),false)
  await page.fill('#micGain','20')
  await page.click('#micTest')
  await page.locator('#micPanel[data-phase=playing]').waitFor()
  assert.equal(await page.isVisible('#micFix'),false)
  await page.locator('#micFix').filter({hasText:'Усилить до 40 %'}).waitFor()
  assert.equal(await page.inputValue('#micGain'),'20')
  assert.equal(await page.evaluate(()=>window.mic.readyState),'ended')
  await page.click('#micFix')
  assert.equal(await page.inputValue('#micGain'),'40')
  assert.equal(await page.isVisible('#micFix'),false)
  assert.equal(await page.evaluate(()=>window.mic.readyState),'ended')
  await page.click('[data-mode=voice]')
  await page.check('#micCalibrate')
  assert.equal(await page.locator('#micManual').isVisible(),false)
  await page.uncheck('#micCalibrate')
  await page.fill('#micThreshold','-30')
  assert.equal(await page.locator('#micGate').evaluate(el=>el.style.left),'70%')
  await page.fill('#micGain','50')
  assert.equal(await page.locator('#micEcho,#micMouse').count(),0)
  await page.uncheck('#micNoise')
  await page.check('#micAgc')
  await page.click('[data-mode=ptt]')
  assert.equal(await page.isVisible('#micGate'),false)
  assert.equal(await page.innerText('#micKey'),'F8')
  await page.click('#micKey')
  await page.keyboard.press('F9')
  await page.keyboard.press('Escape')
  await page.reload()
  await page.locator('.topic').waitFor()
  await audioPanel(page)
  assert.equal(await page.evaluate(()=>!!window.mic),false)
  assert.equal(await page.getAttribute('[data-mode=ptt]','aria-pressed'),'true')
  assert.equal(await page.inputValue('#micOutput'),'phones')
  assert.equal(await page.inputValue('#micThreshold'),'-30')
  assert.equal(await page.inputValue('#micGain'),'50')
  assert.equal(await page.isChecked('#micNoise'),false)
  assert.equal(await page.isChecked('#micAgc'),true)
  assert.equal(await page.innerText('#micKey'),'F9')
  await page.click('#micKey')
  await page.keyboard.press('F8')
  assert.equal(await page.innerText('#micKey'),'F8')
  await page.click('[data-mode=voice]')
  await page.fill('#micGain','100')
  await page.click('#micTest')
  await page.waitForFunction(()=>window.mic?.readyState === 'live')
  await page.keyboard.press('Escape')
  await page.waitForFunction(()=>window.mic.readyState === 'ended')
}

async function checkSpeakingAvatars(sender,receiver) {
  const message = 'Проверка индикации речи'
  const input = sender.locator('#composer textarea')
  await input.fill(message)
  await input.press('Enter')
  async function check(page, image) {
    const own = page===sender ? '.own' : ':not(.own)'
    const avatar = image ? '.avatar img' : '.avatar b'
    await page.locator('#messages .message'+own).filter({hasText:message}).locator(avatar).waitFor()
    await page.locator('#people .member').filter({hasText:'Борис'}).locator(avatar).waitFor()
    if (page===sender) await page.locator('#profile '+avatar).waitFor()
    await listener(page).locator(avatar).waitFor()
    await speaking(page,true)
    assert.notEqual(await listener(page).locator('.avatar').evaluate(node=>getComputedStyle(node).boxShadow),'none')
    assert.equal(await page.locator('#messages .avatar, #people .avatar, #profile .avatar')
      .evaluateAll(nodes=>nodes.every(node=>getComputedStyle(node).boxShadow==='none')),true)
  }
  await Promise.all([check(sender,false),check(receiver,false)])

  // Смена аватара во время непрерывной речи заново отрисовывает канал, профиль и чат.
  const buffer = await sender.locator('#server .cover').screenshot()
  await click(sender,'profile')
  await click(sender,'userAvatar')
  await sender.locator('#avatarFile').setInputFiles({name:'avatar.png',mimeType:'image/png',buffer})
  await sender.click('#edit .primary')
  await Promise.all([check(sender,true),check(receiver,true)])
}

async function checkTransmission(sender,receiver) {
  assert.deepEqual(await sender.evaluate(()=>{
    const c = window.constraints
    return [c.echoCancellation,c.noiseSuppression,c.autoGainControl]
  }),[false,false,true])
  const normal = await audible(receiver,'Голос не слышен')
  await Promise.all([speaking(sender,true),speaking(receiver,true)])
  await checkSpeakingAvatars(sender,receiver)
  await sender.evaluate(()=>{ window.amplitude.value = .02 })
  await silent(receiver,'Голос ниже порога пропущен')
  await Promise.all([speaking(sender,false),speaking(receiver,false)])
  await sender.evaluate(()=>{ window.amplitude.value = .15 })
  await speaking(sender,true)
  await audible(receiver,'Голос выше порога не открыл передачу')
  await audioPanel(sender)
  assert.equal(await sender.locator('#micTest').isVisible(),true)
  assert.equal(await sender.isVisible('#cuePreview'),false)
  await sender.fill('#micGain','50')
  await received(receiver,rms=>rms > normal*.35 && rms < normal*.65,'Усиление 50%')
  await sender.click('#micTest')
  await sender.locator('#micPanel[data-phase=recording]').waitFor()
  await sender.keyboard.press('Control+Shift+KeyD')
  await silent(receiver,'Пробная фраза попала в канал')
  await sender.locator('#micPanel[data-phase=playing]').waitFor()
  const preview = await sender.evaluate(() => window.playbacks.at(-1))
  assert.equal(preview.duration,3000)
  assert.ok(preview.peak > .035 && preview.peak < .05)
  await silent(receiver,'Прослушивание попало в канал')
  await sender.waitForFunction(()=>window.playbacks.at(-1).finished)
  await sender.locator('#micHint').filter({hasText:'Громкость в норме'}).waitFor()
  await received(receiver,rms=>rms > normal*.35 && rms < normal*.65,'Микрофон не восстановился после пробы')
  await sender.fill('#micGain','0')
  await silent(receiver,'Усиление 0%')
  await sender.fill('#micGain','100')
  await audible(receiver,'Восстановление усиления')
  await sender.fill('#micThreshold','-15')
  await silent(receiver,'Повышенный порог не закрыл передачу')
  assert.equal(await sender.locator('[data-mode=open]').count(),0)
  await sender.fill('#micThreshold','-55')
  await audible(receiver,'Понижение порога активации')
  await sender.evaluate(()=>{ window.amplitude.value = 0 })
  await silent(receiver,'Тишина при низком пороге')
  await Promise.all([speaking(sender,false),speaking(receiver,false)])
  await sender.evaluate(()=>{ window.amplitude.value = .15 })
  await Promise.all([speaking(sender,true),speaking(receiver,true)])
  await sender.evaluate(()=>{ window.oldMic = window.mic })
  await sender.check('#micNoise')
  await sender.waitForFunction(()=>window.oldMic.readyState === 'ended' && window.mic.readyState === 'live')
  assert.deepEqual(await sender.evaluate(()=>{
    const c=window.constraints
    return [c.echoCancellation,c.noiseSuppression,c.autoGainControl]
  }),[true,true,true])
  await audible(receiver,'Смена обработки микрофона во время звонка')
  await quietCall(sender,receiver)
  await audible(receiver,'Голос после щелчков и шелеста')
  await sender.click('[data-mode=ptt]')
  await sender.click('#micKey')
  await sender.keyboard.press('Control+Shift+KeyM')
  assert.equal(await sender.innerText('#micKey'),'F8')
  await sender.keyboard.down('F8')
  await silent(receiver,'Рация включилась в настройках')
  await sender.keyboard.up('F8')
  await sender.keyboard.press('Escape')
  await sender.bringToFront()
  await silent(receiver,'Рация открыта без кнопки')
  await sender.keyboard.down('F8')
  await audible(receiver,'F8 не открыла рацию')
  await sender.keyboard.up('F8')
  await silent(receiver,'Передача осталась после отпускания F8')
  await sender.keyboard.down('F8')
  await audible(receiver,'Повторное нажатие F8')
  await sender.evaluate(()=>window.dispatchEvent(new Event('blur')))
  await silent(receiver,'Передача осталась после потери фокуса')
  await sender.keyboard.up('F8')
  await audioPanel(sender)
  await sender.click('[data-mode=voice]')
  await sender.fill('#micThreshold','-30')
  await sender.keyboard.press('Escape')
  await audible(receiver,'Возврат к активации голосом')
}

async function setServerMute(owner,peer,muted) {
  await listener(owner).click({button:'right'})
  await owner.locator('#actions [data-action=muteVoice][aria-pressed='+!muted+']').click()
  await peer.waitForFunction(on=>document.querySelector('#transmission')?.textContent.includes('отключён на сервере')===on,muted)
  await owner.waitForFunction(on=>window.speaker.muted && (window.remoteGain.value===0)===on && window.speaker.srcObject.getAudioTracks()[0].enabled!==on,muted)
  for (const page of [owner,peer]) {
    assert.equal(await page.evaluate(()=>window.call.connectionState),'connected')
  }
  if (muted) {
    assert.equal(await peer.evaluate(()=>window.call.getSenders()[0].track.enabled),false)
    assert.equal(await peer.evaluate(()=>window.remoteGain.value),1)
    await Promise.all([speaking(peer,false), speaking(owner,false)])
  }
}

// Длительности служат отпечатками локальных эффектов.
const cueLength = {join:350, leave:320, mute:120, unmute:134, deafen:200, undeafen:235, peerIn:215, peerOut:195, mention:305}
const history = new WeakMap()
async function checkCues(page, ...events) {
  const expected = [...(history.get(page) || []), ...events.map(e => cueLength[e])]
  history.set(page,expected)
  await page.waitForFunction(n => window.cues.length >= n && window.cues.every(c => c.finished), expected.length)
  const cues = await page.evaluate(() => window.cues)
  assert.deepEqual(cues.map(c => c.duration),expected)
  assert.ok(cues.every(c => c.peak > 0.08 && c.peak < 0.2))
}

async function checkCueVolume(page) {
  await audioPanel(page)
  assert.equal(await page.inputValue('#micCues'),'75')
  await page.fill('#micVoices','125')
  assert.equal(await page.textContent('#readVoices'),'125 %')
  await page.fill('#micCues','0')
  assert.equal(await page.isDisabled('#cuePreview'),true)
  await page.reload()
  await audioPanel(page)
  assert.equal(await page.inputValue('#micCues'),'0')
  assert.equal(await page.inputValue('#micVoices'),'125')
  await page.click('#readCues')
  assert.equal(await page.inputValue('#micCues'),'75')
  assert.equal(await page.inputValue('#micVoices'),'125')
  await page.fill('#micCues','42')
  await page.selectOption('#micOutput','phones')
  assert.equal(await page.textContent('#readCues'),'42 %')
  await page.click('#cuePreview')
  await checkCues(page,'join')
  assert.equal(await page.evaluate(()=>cues[0].sink),'phones')
  assert.equal(await page.evaluate(()=>!!window.mic || window.call instanceof RTCPeerConnection),false)
  await page.click('#micReset')
  await page.locator('#readCues').filter({hasText:'75 %'}).waitFor()
  assert.equal(await page.inputValue('#micVoices'),'100')
  assert.equal(await page.inputValue('#micOutput'),'')
  await page.keyboard.press('Escape')
}

async function checkOutput(page) {
  await audioPanel(page)
  assert.equal(await page.evaluate(()=>window.cues[0].sink),'phones')
  await page.evaluate(()=>{window.originalCall=call;window.originalMic=mic})
  const input=await page.inputValue('#micDevice')
  const gain=await page.inputValue('#micGain')
  await page.selectOption('#micDevice','denied-input')
  await page.waitForFunction(()=>!!window.releaseInput)
  assert.equal(await page.getAttribute('#micDevice','aria-busy'),'true')
  assert.ok(await page.isDisabled('#micTest'))
  await page.fill('#micGain','85')
  await page.evaluate(()=>releaseInput())
  await page.locator('#micError').filter({hasText:'Нет доступа к микрофону'}).waitFor()
  assert.equal(await page.inputValue('#micDevice'),input,'Ошибка подключения вернула прежний микрофон')
  assert.equal(await page.getAttribute('#micDevice','aria-busy'),'false')
  assert.equal(await page.inputValue('#micGain'),'85','Независимое изменение усиления должно сохраниться')
  assert.ok(await page.isEnabled('#micTest'))
  await page.fill('#micGain',gain)
  await page.selectOption('#micOutput','gone')
  await page.locator('#micError').filter({hasText:'Устройство вывода недоступно'}).waitFor()
  assert.equal(await page.inputValue('#micOutput'),'phones')
  assert.equal(await page.evaluate(()=>playbackMeter.context.sinkId),'phones')
  // The host can complete a sink switch after a device list refresh or
  // after the user has already closed and reopened the settings panel.
  await page.evaluate(()=>{window.delayOutput=true})
  await page.selectOption('#micOutput','')
  await page.waitForFunction(()=>!!window.releaseOutput)
  await page.keyboard.press('Escape')
  await page.locator('#micPanel').waitFor({state:'detached'})
  await audioPanel(page)
  await page.locator('#micOutput option[value=phones]').waitFor({state:'attached'})
  assert.equal(await page.inputValue('#micOutput'),'')
  assert.equal(await page.getAttribute('#micOutput','aria-busy'),'true')
  assert.ok(await page.isDisabled('#micOutput'))
  await page.evaluate(()=>releaseOutput())
  await page.waitForFunction(()=>playbackMeter.context.sinkId==='')
  assert.equal(await page.getAttribute('#micOutput','aria-busy'),'false')
  assert.ok(await page.isEnabled('#micOutput'))
  assert.equal(await page.inputValue('#micOutput'),'')
  assert.ok(await page.evaluate(()=>call===originalCall && mic===originalMic && mic.enabled))
  await page.keyboard.press('Escape')
}

// Только разбор настроек. Синтетические адреса не передаются в RTCPeerConnection.
async function checkBuffer(page) {
  const late=await page.evaluate(async () => {
    const {tuneBuffer,playoutLoss}=await import('/voice.js')
    const peer={stable:0}, receiver={jitterBufferTarget:null}
    return [12,16,30,30,30,30,30,30,30,0,undefined,44].map(count=>{
      tuneBuffer(peer,receiver,3,playoutLoss(peer,count,180,0))
      return receiver.jitterBufferTarget
    })
  })
  assert.deepEqual(late,[null,55,100,100,100,80,55,null,null,null,null,null])
  const steps=await page.evaluate(async () => {
    const {tuneBuffer}=await import('/voice.js')
    const peer={stable:0}, receiver={jitterBufferTarget:null}
    return [1,41,23,37,29,25,22,10,9,8].map(j=>{
      tuneBuffer(peer,receiver,j,0)
      return receiver.jitterBufferTarget
    })
  })
  assert.deepEqual(steps,[null,100,100,100,100,100,55,55,55,null])

  const bursts=await page.evaluate(async () => {
    const {audioWindow}=await import('/voice.js')
    const peer={receiver:{jitterBufferTarget:null}}
    const row={ssrc:1,packetsReceived:0,packetsLost:0,packetsDiscarded:0,totalSamplesReceived:0,
      concealedSamples:0,silentConcealedSamples:0}
    function sample(jitter=3,concealed=0,silent=0,lost=0) {
      row.jitter=jitter/1000
      row.packetsReceived+=100-lost
      row.packetsLost+=lost
      row.totalSamplesReceived+=96000
      row.concealedSamples+=960*concealed
      row.silentConcealedSamples+=960*silent
      const {lossPercent}=audioWindow(peer,row)
      return [peer.receiver.jitterBufferTarget,lossPercent]
    }
    // Equal amounts of lost and concealed audio describe one event.
    // A silent pause, counter reset or new source must not look like a spike.
    const results=[sample(3,8),sample(3,8,8),sample(3,4,0,4),sample(3,8),sample(41,4),sample(72,10)]
    for(let i=0;i<9;i++) results.push(sample())
    row.ssrc++
    results.push(sample(3,9,0,10))
    row.packetsReceived=0
    results.push(sample(3,8,0,8))
    delete row.concealedSamples
    results.push(sample(20))
    return results
  })
  assert.deepEqual(bursts,[
    [null,0],[null,0],[55,4],[100,0],[140,0],[140,0],
    [140,0],[140,0],[100,0],[80,0],[55,0],[null,0],[null,0],[null,0],[null,0],
    [null,0],[null,0],[55,0]
  ])

  const gaps=await page.evaluate(async () => {
    const {audioWindow}=await import('/voice.js')
    const peer={receiver:{jitterBufferTarget:null}}
    const row={ssrc:2,jitter:.001,packetsReceived:0,packetsLost:0,totalSamplesReceived:0,
      concealedSamples:0,silentConcealedSamples:0,concealmentEvents:0,timestamp:0}
    function sample(ms=0,events=1,silent=0,lost=0) {
      row.timestamp+=2000
      row.packetsReceived+=100-lost
      row.packetsLost+=lost
      row.totalSamplesReceived+=96000
      row.concealedSamples+=48*ms
      row.silentConcealedSamples+=48*silent
      if(ms) row.concealmentEvents+=events
      audioWindow(peer,row)
      return peer.receiver.jitterBufferTarget
    }
    // Same 27 ms over two seconds, but only a single continuous gap of
    // late speech justifies extra delay. Jitter has settled by the poll.
    return [sample(),sample(27,3),sample(27,1,27),sample(27,1,0,1),sample(27),sample(27),
      sample(),sample(),sample()]
  })
  assert.deepEqual(gaps,[null,null,null,null,100,140,140,140,100])

  const recovery=await page.evaluate(async () => {
    const {audioWindow}=await import('/voice.js')
    const peer={receiver:{jitterBufferTarget:null}}
    const row={ssrc:2,packetsReceived:0,packetsLost:0}
    function sample(jitter=2,count=75) {
      row.packetsReceived+=count
      row.jitter=jitter/1000
      audioWindow(peer,row)
      return peer.receiver.jitterBufferTarget
    }
    // Neither readiness probes nor short retries establish a trend.
    // A second burst during recovery restores the reserve immediately.
    return [sample(60,4),sample(45),sample(),sample(),sample(1,10),sample(),
      sample(40),sample(),sample(),sample(),sample(17),sample(17),sample(17)]
  })
  assert.deepEqual(recovery,[null,100,100,100,100,80,100,100,100,80,80,80,55])

  const playout=await page.evaluate(async()=>{
    const {audioWindow}=await import('/voice.js')
    const run=(receiver,reset=false)=>{
      const p={receiver},s={ssrc:7,packetsReceived:0,packetsLost:0,jitter:.001,timestamp:0,
        totalSamplesReceived:0,concealedSamples:0,concealmentEvents:0,silentConcealedSamples:0,
        jitterBufferEmittedCount:0,jitterBufferDelay:0,jitterBufferMinimumDelay:0}
      function step(gap=0,delay=30,min=20) {
        s.timestamp+=1500
        s.packetsReceived+=75
        s.totalSamplesReceived+=72000
        s.jitterBufferEmittedCount+=72000
        s.jitterBufferDelay+=72*delay
        s.jitterBufferMinimumDelay+=72*min
        if(gap) s.concealmentEvents++
        s.concealedSamples+=gap*48
        const report=audioWindow(p,s)
        if(report.lossPercent!==0 || report.jitterMs!==1) throw Error('Изменились сетевые показатели')
        return receiver.jitterBufferTarget ?? receiver.playoutDelayHint ?? null
      }
      const start=[step(),step(),step(75,80,60)]
      if(reset) s.ssrc++
      // A second stall raises the network minimum. The reserve prevented
      // concealment, so keep it even while the reported jitter is 1 ms.
      const next=[step(0,130),step(0,130),step(0,130,110),step(0,130),step(0,130),step(0,130)]
      for(let i=0;i<10;i++) step()
      return [...start,...next,step()]
    }
    return [run({jitterBufferTarget:null}),run({playoutDelayHint:null}),run({jitterBufferTarget:null},true)]
  })
  assert.deepEqual(playout[0],[null,null,130,130,130,130,130,130,130,null])
  assert.deepEqual(playout[1],playout[0].map(n=>n&&n/1000))
  assert.deepEqual(playout[2],[null,null,130,130,130,100,80,55,null,null])
}

async function checkUplink(page) {
  const result=await page.evaluate(async () => {
    const {adaptUplink}=await import('/voice.js')
    let settings={priority:'high'}
    const writes=[]
    const peer={soundMid:'2',voiceSender:{
      getParameters:()=>({encodings:[{...settings}]}),
      async setParameters({encodings}){
        settings=encodings[0]
        writes.push(settings.maxBitrate??null)
      }
    }}
    const out={id:'mic',remoteId:'rr',codecId:'opus',kind:'audio',type:'outbound-rtp',
      mid:'0',ssrc:99,packetsSent:90}
    const rr={type:'remote-inbound-rtp',kind:'audio',ssrc:99,localId:'mic',jitter:.052,
      roundTripTime:1.75,timestamp:0}
    const stats=new Map([['rr',rr],['opus',{mimeType:'audio/opus'}]])
    async function report(loss,advance=1000) {
      rr.fractionLost=loss
      rr.timestamp+=advance
      out.timestamp=rr.timestamp+200
      await adaptUplink(peer,out,stats)
      return settings.maxBitrate??null
    }
    // Screen audio, another sender and high RTT alone should not cap speech.
    out.mid='2'
    await report(.95)
    out.mid='0'
    rr.localId='other'
    await report(.95)
    rr.localId='mic'
    const states=[]
    for (const args of [[0],[.06],[.06,0],[.08],[.11],[.11,0],[0],[0],[0]]) {
      states.push(await report(...args))
    }
    await report(.125)
    const uplink=[peer.uplink.lossPercent,peer.uplink.jitterMs]
    peer.uplink.at-=12000
    out.timestamp+=12000
    await adaptUplink(peer,out,stats)
    return {writes,states,priority:settings.priority,uplink}
  })
  assert.deepEqual(result,{
    writes:[32000,24000,32000,null,32000,null],uplink:[12.5,52],priority:'high',
    states:[null,null,null,32000,24000,24000,24000,32000,null]
  })
}

async function checkListenOnly(page,room) {
  const before=await page.evaluate(()=>inputRequests)
  await room(page,'Лобби').click({button:'right'})
  await page.click('#actions [data-action=listenVoice]')
  await page.locator('#transmission').filter({hasText:'Слушатель'}).waitFor()
  await status(page,'Алиса','mic')
  await page.keyboard.press('Control+Shift+KeyM')
  await click(page,'reconnectMic')
  await page.selectOption('#micDevice','denied-input')
  await page.evaluate(()=>navigator.mediaDevices.dispatchEvent(new Event('devicechange')))
  await page.click('#micReset')
  await page.keyboard.press('Escape')
  await room(page,'Переговорная').click()
  await room(page,'Переговорная').and(page.locator('[aria-current=true]')).waitFor()
  await page.locator('#transmission').filter({hasText:'Слушатель'}).waitFor()
  await click(page,'leave')
  await page.locator('#call [data-action=leave]').waitFor({state:'detached'})
  assert.equal(await page.evaluate(()=>inputRequests),before,'Вход, настройки и переход слушателя не открывают устройство')
  await room(page,'Лобби').click()
  await page.waitForFunction(()=>mic.readyState==='live')
  assert.equal(await page.evaluate(()=>inputRequests),before+1)
  assert.equal(await page.evaluate(()=>mic.enabled),false,'Состояние мута сохраняется после выхода')
  await click(page,'leave')
  await page.waitForFunction(()=>mic.readyState==='ended')
}

async function checkDisconnectedMic(owner,peer) {
  await peer.evaluate(()=>{
    window.beforeUnplug=window.call
    window.previousInput=window.mic
    mic.stop()
    mic.dispatchEvent(new Event('ended'))
  })
  await peer.locator('#call [data-action=reconnectMic]').waitFor()
  await peer.bringToFront()
  await peer.keyboard.press('Control+Shift+KeyM')
  assert.ok(await peer.evaluate(()=>previousInput===mic && !document.querySelector('#dialog').open))
  await status(owner,'Борис','mic')
  await silent(owner,'Микрофон не закрылся после потери устройства')
  await waitForAudio(peer)
  await click(peer,'reconnectMic')
  await peer.locator('#micTest').filter({hasText:'Подключить'}).waitFor()
  assert.ok(await peer.evaluate(()=>previousInput===mic && call===beforeUnplug))
  await peer.evaluate(()=>{window.denyNext=true})
  await peer.click('#micTest')
  await peer.locator('#micError').filter({hasText:'Нет доступа'}).waitFor()
  await peer.click('#micTest')
  await peer.waitForFunction(()=>mic!==previousInput && mic.readyState==='live' && !mic.enabled)
  await peer.keyboard.press('Escape')
  await silent(owner,'Микрофон открылся без явного включения')
  await click(peer,'mute')
  await audible(owner,'Не восстановился голос после переподключения')
  await status(owner,'Борис','on')
  assert.ok(await peer.evaluate(()=>call===beforeUnplug && call.connectionState==='connected'))
  await checkCues(peer,'unmute')
}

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
      return stats.some(s => s.type === 'inbound-rtp' && s.kind==='audio' && s.bytesReceived > 0 && window.level()>.003)
        && stats.some(s => s.type === 'outbound-rtp' && s.bytesSent > 0)
    })
    if (playing) return
    await delay(200)
  }
  const info=await page.evaluate(async()=>({
    connection:window.call?.connectionState,signaling:window.call?.signalingState,
    playing:!!window.speaker?.currentTime,mic:window.mic?.enabled,level:window.level?.(),synthetic:!!window.amplitude,
    rec:window.speaker?.srcObject?.getAudioTracks()[0]?.enabled, ctx:window.playbackMeter?.context.state,
    tx:window.call?.getSenders()?.find(t=>t.track?.kind==='audio')?.track.enabled,
    route:document.querySelector('#call .relay-status')?.textContent,
    audio:[...(await window.call?.getStats())?.values()??[]].filter(s=>s.kind==='audio'&&s.type.endsWith('-rtp'))
      .map(s=>[s.type,s.bytesReceived??s.bytesSent,s.totalAudioEnergy])
  }))
  throw new Error('Нет двустороннего звука '+JSON.stringify(info))
}

async function checkFlow(page) {
  const samples=await page.evaluate(async()=>{
    const {microphoneFlow}=await import('/voice.js')
    const peer={voiceMid:'0',soundMid:'2',rxSsrc:12,txSsrc:13,lastRx:800,lastTx:980,lastEmitted:900}
    const input={kind:'audio',type:'inbound-rtp',mid:'0',ssrc:18,packetsReceived:7,
      jitterBufferEmittedCount:4,timestamp:20000,lastPacketReceivedTimestamp:19980}
    const output={kind:'audio',type:'outbound-rtp',mid:'0',ssrc:19,packetsSent:10}
    const retired={...input,ssrc:12,packetsReceived:800,lastPacketReceivedTimestamp:17000}
    const screen={...input,mid:'2',lastPacketReceivedTimestamp:20000,ssrc:50}
    const test=patch=>microphoneFlow(peer,[{...input,...patch},retired,screen,output,
      {...output,ssrc:20,mid:'2',packetsSent:0}],true).flowing
    return [test({}),test({ssrc:12}),test({packetsReceived:0}),test({jitterBufferEmittedCount:0}),
      test({lastPacketReceivedTimestamp:18000}),microphoneFlow(peer,[input],false).flowing,
      microphoneFlow(peer,[input],true).flowing]
  })
  assert.deepEqual(samples,[true,true,false,false,false,true,false])
}

// Hold one chat snapshot. Microphone feedback and the watchdog must keep
// running locally, even while the regular HTTPS poll cannot make progress.
async function checkDelayedState(page) {
  await page.evaluate(()=>{
    const fetch=window.fetch
    window.fetch=async (...args)=>{
      if (args[1]?.body?.startsWith('state\0')) {
        window.fetch=fetch
        const result=await fetch(...args)
        await new Promise(resolve=>{window.resumeState=resolve})
        return result
      }
      return fetch(...args)
    }
  })
  await page.waitForFunction(()=>window.resumeState!==undefined)
  await page.evaluate(()=>{
    window.sampleCount=0
    const read=call.getStats.bind(call)
    call.getStats=async ()=>{
      const report=new Map(await read())
      sampleCount++
      const mic=[...report.values()].find(r=>r.type==='outbound-rtp' && r.kind==='audio' && r.packetsSent>0)
      if(mic) {
        report.set(mic.id,{...mic,remoteId:'feedback'})
        report.set('feedback',{type:'remote-inbound-rtp',kind:'audio',ssrc:mic.ssrc,localId:mic.id,
          timestamp:mic.timestamp-100,fractionLost:.0625,jitter:.02})
      }
      return report
    }
  })
  try {
    await page.waitForFunction(()=>sampleCount>=2,null,{timeout:5500})
    await page.locator('#callHealth [data-state=weak] small').filter({hasText:'От вас 6,3 %'}).waitFor({timeout:1500})
    assert.equal(await page.evaluate(()=>call.connectionState),'connected')
  } finally {
    await page.evaluate(()=>{delete call.getStats;resumeState()})
  }
  // One late audio burst after a healthy connection. Even increasing
  // counters cannot prove a fresh packet arrived. Recovery stays direct.
  await page.evaluate(()=>{
    window.beforeStall=call
    const read=call.getStats.bind(call)
    call.getStats=async ()=>{
      const report=new Map(await read())
      for (const [id,row] of report) {
        if(row.type==='inbound-rtp' && row.kind==='audio')
          report.set(id,{...row,lastPacketReceivedTimestamp:row.timestamp-1700})
      }
      return report
    }
  })
  await link(page,'recovering')
  await page.evaluate(()=>{delete call.getStats})
  await link(page,'ready')
  assert.ok(await page.evaluate(()=>call===beforeStall && call.connectionState==='connected'))
  // The transport stays up while a local stats read never settles. A late
  // response from the abandoned read must not overwrite the next sample.
  await page.evaluate(traceLink,false)
  await page.evaluate(()=>{
    const read=call.getStats.bind(call)
    window.slowChecks=0
    call.getStats=()=>{
      if (++slowChecks===1) return new Promise(resolve=>{window.releaseStats=()=>resolve(new Map())})
      if (slowChecks===2) return Promise.reject(Error('Temporary stats error'))
      return read()
    }
  })
  try {
    // A successful retry can finish between two locator polls.
    await page.waitForFunction(()=>slowChecks>=3)
    await link(page,'ready')
    assert.ok((await page.evaluate(()=>finishLinkTrace())).includes('recovering'))
    assert.ok(await page.evaluate(()=>{
      releaseStats()
      return slowChecks>=3 && call===beforeStall && call.connectionState==='connected'
    }))
  } finally { await page.evaluate(()=>{delete call.getStats;delete window.releaseStats}) }
}

// Отдельная пара. Только первый клиент видит нулевые входящие счётчики.
// Нативный WebRTC, подтверждение play(), кодеки и резервный тракт не заменяем.
function monitorRtp(stalled) {
  const probe=window.rtpProbe={joins:0,fallback:0,masked:0}
  const send=window.fetch
  window.fetch=(url,options)=>{
    if(options?.body?.startsWith?.('voice_join\0')) probe.joins++
    if(options?.body?.startsWith?.('voice_fallback\0')) probe.fallback++
    return send(url,options)
  }
  const connect=AudioNode.prototype.connect
  AudioNode.prototype.connect=function(node,...args) {
    if(this instanceof AudioWorkletNode && this.numberOfInputs===7 && node===this.context.destination) {
      const meter=window.mixMeter=this.context.createAnalyser()
      meter.fftSize=2048
      meter.smoothingTimeConstant=0
      connect.call(this,meter)
    }
    // Звуки интерфейса выключены, после закрытия PC буферы играет декодер.
    // Обработчик регистрируется до onended, подтверждающего вывод в приложении.
    if(stalled && this instanceof AudioBufferSourceNode && window.call?.connectionState==='closed')
      this.addEventListener('ended',()=>{probe.beforePlayback??=window.finishLinkTrace()},{once:true})
    return connect.call(this,node,...args)
  }
  if(!stalled)return
  const read=RTCPeerConnection.prototype.getStats
  RTCPeerConnection.prototype.getStats=async function(...args) {
    const report=new Map(await read.apply(this,args))
    for (const [id,row] of report) {
      if(row.kind!=='audio')continue
      if(row.type==='outbound-rtp' && row.packetsSent>0)probe.sending=true
      if(row.type!=='inbound-rtp')continue
      if(this.connectionState==='connected' && window.speaker?.currentTime>0 && row.packetsReceived>0)
        probe.masked++
      report.set(id,{...row,packetsReceived:0,bytesReceived:0,jitterBufferEmittedCount:0})
    }
    return report
  }
}

async function checkMissingRtp(profile,open,enter) {
  const tones=[520,940]
  const pages=await Promise.all(tones.map(async(hz,i)=>{
    const p=await open(await profile(hz),i?'Денис':'Вера')
    await p.evaluate(monitorRtp,i===0)
    await p.click('#start-tools [data-action=audio]')
    await p.fill('#micCues','0')
    await p.keyboard.press('Escape')
    return p
  }))
  const [a,b]=pages
  await click(a,'create')
  await enter(a,'Резерв')
  await click(a,'invite')
  await click(a,'newInvite')
  const code=await a.locator('.invite-code input').first().inputValue()
  await a.keyboard.press('Escape')
  await click(b,'join')
  await enter(b,code)
  await a.evaluate(traceLink,false)
  await click(a,'voice')
  await link(a,'waiting')
  await click(b,'voice')
  await a.waitForFunction(()=>rtpProbe.masked && rtpProbe.sending)
  await a.waitForFunction(()=>rtpProbe.fallback>0,null,{timeout:7500})
  await Promise.all(pages.map(async(p,i)=>{
    await p.locator('#call[data-link=ready] .relay-status').filter({hasText:'Через сервер'}).waitFor()
    assert.equal(await p.evaluate(()=>window.call.connectionState),'closed')
    assert.equal(await p.evaluate(()=>rtpProbe.joins),1,'Резерв не должен требовать повторного входа')
    // Три непересекающихся окна на выходе микшера с частотой другого клиента.
    await p.waitForFunction(hz=>{
      const meter=window.mixMeter
      const samples=new Float32Array(meter.fftSize), bins=new Float32Array(meter.frequencyBinCount)
      meter.getFloatTimeDomainData(samples)
      meter.getFloatFrequencyData(bins)
      const peak=bins.indexOf(Math.max(...bins))*meter.context.sampleRate/samples.length
      const energy=samples.reduce((sum,x)=>sum+x*x,0)/samples.length
      rtpProbe.streak=energy>.025**2 && Math.abs(peak-hz)<70 ? (rtpProbe.streak||0)+1 : 0
      return rtpProbe.streak>=3
    },tones[1-i],{polling:70,timeout:6000})
  }))
  const before=await a.evaluate(()=>rtpProbe.beforePlayback)
  assert.ok(before?.includes('checking') && !before.includes('ready'),'Готовность до первого блока резервного звука')
  await Promise.all(pages.map(p=>click(p,'leave')))
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.MORTCORD_CHROMIUM || undefined,
    chromiumSandbox: true,
    args: ['--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+testMicrophone(), '--use-fake-ui-for-media-stream',
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only']
  })
  try {
    const errors = []
    async function profile(synthetic) {
      const context = await browser.newContext({viewport:{width:1440,height:890}})
      context.setDefaultTimeout(12500)
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin === host) return route.continue()
        errors.push('Попытка внешнего запроса')
        return route.abort()
      })
      await context.addInitScript(observeAudio,synthetic)
      return context
    }
    async function submit(input, value) {
      await input.fill(value)
      await input.press('Enter')
    }
    async function open(context,name) {
      const page = await context.newPage()
      page.on('pageerror', e => errors.push(e.message))
      await page.goto(host)
      if (name) await submit(page.locator('#welcome input[name=name]'), name)
      else await page.locator('.topic').waitFor()
      assert.equal(await page.evaluate(() => !!window.mic), false)
      return page
    }
    const room = (p,name) => p.locator('[data-action=voice]').filter({hasText:name})
    const enter = (p,value) => submit(p.locator('input[name=name]:visible'),value)
    const first = await profile(false)
    const owner = await open(first,'Алиса')
    await checkIceOptions(owner)
    await checkBuffer(owner)
    await checkFlow(owner)
    await checkUplink(owner)
    await click(owner, 'create')
    await enter(owner, 'Студия')
    await owner.locator('.topic').waitFor()
    await click(owner, 'channel', 'voice')
    await enter(owner, 'Переговорная')
    await room(owner, 'Переговорная').waitFor()
    await click(owner, 'invite')
    await click(owner, 'newInvite')
    const code = await owner.locator('.invite-code input').first().inputValue()
    assert.ok(code)
    await owner.keyboard.press('Escape')
    const peer = await open(await profile(true),'Борис')
    await click(peer, 'join')
    await enter(peer, code)
    await room(peer, 'Переговорная').waitFor()
    await checkMicSetup(peer)

    const clients = [owner,peer]
    await Promise.all(clients.map(p=>p.evaluate(traceLink,true)))
    await owner.evaluate(() => { window.denyNext = true })
    await room(owner, 'Лобби').click()
    await owner.waitForFunction(() => !window.denyNext)
    await owner.locator('#call [data-action=reconnectMic]').waitFor()
    await link(owner,'waiting')
    assert.equal(await owner.locator('#call [data-action=callHealth]').count(),0)
    await checkCues(owner,'join')
    const otherTab = await open(first)
    await owner.evaluate(()=>{window.dropSignal=true})
    await room(peer, 'Лобби').click()
    await status(peer,'Алиса','mic')
    await Promise.all(clients.map(async p=>{
      await p.waitForFunction(()=>window.playPending && window.call?.connectionState==='connected')
      await link(p,'checking')
    }))
    for (const p of clients) {
      const states = await p.evaluate(()=>window.finishLinkTrace())
      assert.ok(!states.includes('ready'),'Готовность до завершения воспроизведения: '+states.join(', '))
    }
    await waitForAudio(owner)
    await silent(peer,'Передача без разрешения на захват')
    await Promise.all(clients.map(p=>link(p,'ready')))
    await checkCues(owner,'peerIn')
    assert.ok(await owner.evaluate(()=>!window.mic && !call.getSenders()[0].track.enabled))
    await click(owner,'reconnectMic')
    await owner.click('#micTest')
    await owner.waitForFunction(()=>window.mic?.readyState==='live' && !mic.enabled)
    await owner.keyboard.press('Escape')
    await silent(peer,'Самопроизвольное включение после выдачи доступа')
    await click(owner,'mute')
    await checkCues(owner,'unmute')
    await Promise.all([owner, peer].map(waitForAudio))
    for (const page of [owner,peer]) assert.equal(await page.evaluate(()=>window.hasMix),true)
    assert.equal(await owner.evaluate(()=>descriptions),2,'Одна повторная доставка предложения')
    assert.equal(await peer.evaluate(()=>descriptions),1)
    const health=owner.locator('#callHealth')
    await owner.getByRole('button',{name:'Качество связи'}).click()
    await health.getByText('Борис',{exact:true}).waitFor()
    await health.getByText('Напрямую',{exact:true}).waitFor()
    await health.locator('small').filter({hasText:'Потери'}).waitFor()
    // A changed measurement must not replace active controls or the focused dialog.
    await owner.evaluate(()=>{
      window.controlsBefore=document.querySelector('#call .controls')
      const read=call.getStats.bind(call)
      call.getStats=async (...args)=>{
        const rows=new Map(await read(...args))
        for(const [key,row] of rows) {
          if(row.type==='inbound-rtp' && row.kind==='audio') rows.set(key,{...row,jitter:.077})
          if(row.type==='candidate-pair') rows.set(key,{...row,currentRoundTripTime:.128})
        }
        return rows
      }
    })
    await health.locator('[data-state=weak] small').filter({hasText:'Джиттер 77 мс'}).waitFor()
    assert.match(await health.locator('small').innerText(),/Пинг 128 мс/)
    assert.ok(await owner.evaluate(()=>{
      const mic=call.getReceivers().find(r=>r.track.kind==='audio')
      return !('jitterBufferTarget' in mic) || mic.jitterBufferTarget>=100
    }),'Подстройка приёмника WebRTC при джиттере')
    assert.ok(await owner.evaluate(()=>{
      delete call.getStats
      return controlsBefore===document.querySelector('#call .controls') &&
        !!document.querySelector('#call .quality.weak') && document.querySelector('#dialog').contains(document.activeElement)
    }))
    await checkDelayedState(owner)
    const interrupted = await owner.evaluate(()=>{
      window.beforeDrop=window.call
      call.interrupted=true
      call.dispatchEvent(new Event('connectionstatechange'))
      return document.querySelector('#call').dataset.link
    })
    assert.equal(interrupted,'recovering','В момент обрыва статус должен сразу смениться')
    await owner.locator('#call .relay-status').filter({hasText:'Восстанавливаем'}).waitFor()
    assert.equal(await health.locator('[data-state=recovering] small').innerText(),'Напрямую')
    await owner.evaluate(()=>{
      call.interrupted=false
      call.dispatchEvent(new Event('connectionstatechange'))
    })
    await waitForAudio(owner)
    await link(owner,'ready')
    await health.locator('[data-state=ready] small').filter({hasText:'Потери'}).waitFor()
    await owner.keyboard.press('Escape')
    assert.equal(await owner.evaluate(()=>call===beforeDrop && descriptions===2),true)
    for (const page of [owner,peer]) {
      assert.equal(await page.evaluate(() => window.call.getConfiguration().iceServers.length), 0)
      assert.equal(await page.evaluate(()=>call.getSenders().find(s=>s.track?.kind==='audio').getParameters().encodings[0].priority),'high')
      assert.ok(await page.evaluate(async () => {
        const stats=await window.call.getStats()
        const sender=[...stats.values()].find(s=>s.type==='outbound-rtp' && s.kind==='audio')
        const codec=stats.get(sender?.codecId)
        const params=window.call.remoteDescription.sdp.split('\r\n').find(s=>s.startsWith('a=fmtp:'+codec?.payloadType+' '))
        return codec?.mimeType.toLowerCase()==='audio/opus' && params?.includes('useinbandfec=1') &&
          params.includes('maxaveragebitrate=48000') && params.includes('stereo=0')
      }), 'Согласованный Opus и исправление потерь')
      assert.equal(await page.locator('#call .relay-status').count(),0)
      assert.equal(await page.evaluate(()=>window.mic.readyState),'live')
    }
    assert.equal(await otherTab.evaluate(() => !!window.mic), false)
    assert.equal(await otherTab.evaluate(() => window.cues.length), 0)
    await checkCueVolume(otherTab)
    await otherTab.close()
    await checkCues(peer,'join')
    await submit(owner.locator('#composer textarea'),'Проверка в звонке, @Борис!')
    await checkCues(peer,'mention')
    assert.equal(await peer.evaluate(()=>cues.at(-1).sink),'phones')
    await checkCues(owner)
    await checkOutput(peer)

    await checkListenerVolume(owner,peer)
    await checkTransmission(peer,owner)
    await owner.locator('#people .member').filter({hasText:'Борис'}).click()
    await owner.locator('#dialog [data-action=muteText]').waitFor()
    assert.equal(await owner.locator('#dialog :is([data-action=muteVoice],[data-action=disconnect])').count(),0)
    await owner.keyboard.press('Escape')
    await setServerMute(owner,peer,true)
    await peer.bringToFront()
    await peer.keyboard.press('Control+Shift+KeyM')
    assert.equal(await peer.evaluate(()=>mic.enabled),false)
    await audioPanel(peer)
    await peer.click('#micTest')
    await peer.waitForFunction(()=>document.querySelector('#micMeter').value > -40)
    assert.equal(await peer.evaluate(()=>window.call.getSenders()[0].track.enabled),false)
    await peer.keyboard.press('Escape')
    await peer.waitForFunction(()=>!window.mic.enabled)
    await setServerMute(owner,peer,false)
    await audible(owner,'Не восстановился голос после снятия серверного мута')
    // Ни PTT, ни локальная проба, ни модератор не меняют публичный переключатель.
    assert.deepEqual(await peer.evaluate(()=>voiceStatuses),[])
    await inactiveShortcuts(peer)
    const draft=peer.locator('#composer textarea')
    await draft.fill('Черновик звонка')
    await Promise.all(clients.map(p=>p.evaluate(traceLink,false)))
    await heldShortcut(peer,'KeyM')
    assert.equal(await draft.inputValue(),'Черновик звонка')
    await draft.fill('')
    assert.equal(await peer.evaluate(() => window.mic.enabled), false)
    await silent(owner,'Микрофон не выключился')
    await status(owner,'Борис','mic')
    await Promise.all([speaking(peer,false),speaking(owner,false)])
    for (const p of clients) {
      assert.deepEqual(await p.evaluate(()=>window.finishLinkTrace()),['ready'],'Мут не прерывает связь')
    }
    await setServerMute(owner,peer,true)
    await setServerMute(owner,peer,false)
    await silent(owner,'Снятие серверного мута включило локально выключенный микрофон')
    assert.equal(await peer.evaluate(()=>window.mic.enabled),false)
    await click(peer, 'mute')
    assert.equal(await peer.evaluate(() => window.mic.enabled), true)
    await audible(owner,'Микрофон не включился')
    await status(owner,'Борис','on')
    assert.deepEqual(await peer.evaluate(()=>voiceStatuses),['mic','on'])
    await heldShortcut(owner,'KeyD')
    await owner.waitForFunction(()=>window.remoteGain.value===0 && window.level()===0 && !window.mic.enabled)
    const output=owner.locator('#call [data-action=deafen]')
    await output.hover()
    await owner.mouse.wheel(0,-120)
    await owner.locator('#call .off[data-wheel-level="105%"]').waitFor()
    assert.ok(await owner.evaluate(()=>window.remoteGain.value===0 && !window.mic.enabled))
    await owner.mouse.wheel(0,120)
    await owner.locator('#call .off[data-wheel-level="100%"]').waitFor()
    await speaking(owner,false)
    await status(peer,'Алиса','deaf')
    await submit(peer.locator('#composer textarea'),'Тихая отметка, @Алиса!')
    await owner.locator('#messages .mention.mine').waitFor()
    await click(owner, 'deafen')
    await owner.waitForFunction(()=>window.remoteGain.value===1 && window.level()>.03 && window.mic.enabled)
    await speaking(owner,true)
    await status(peer,'Алиса','on')
    await checkCues(owner,'deafen','undeafen')

    await click(peer, 'deafen')
    await peer.waitForFunction(()=>window.remoteGain.value===0 && window.level()===0)
    await silent(owner,'Отключение звука не выключило микрофон')
    await owner.locator('#call [data-action=callHealth]').click()
    await health.getByText('Микрофон выключен').waitFor()
    await room(peer, 'Переговорная').click()
    await owner.waitForFunction(() => window.call.connectionState === 'closed')
    await peer.locator('[data-action=voice][aria-current=true]').filter({hasText:'Переговорная'}).waitFor()
    await Promise.all(clients.map(p=>link(p,'waiting')))
    await health.waitFor({state:'detached'})
    await checkCues(peer,'mute','unmute','deafen')
    await checkCues(owner,'peerOut')
    await click(peer, 'deafen')
    await checkCues(peer,'undeafen')
    await room(peer, 'Лобби').click()
    await Promise.all([owner, peer].map(waitForAudio))
    await Promise.all(clients.map(p=>link(p,'ready')))
    await checkCues(peer,'join')
    await checkCues(owner,'peerIn')
    await setServerMute(owner,peer,true)
    await listener(owner).click({button:'right'})
    await owner.locator('#actions [data-action=disconnect]').click()
    await peer.waitForFunction(()=>window.mic.readyState==='ended')
    await owner.waitForFunction(()=>window.call.connectionState==='closed')
    await checkCues(peer,'leave')
    await checkCues(owner,'peerOut')
    const beforeListen=await peer.evaluate(()=>inputRequests)
    await peer.locator('[data-action=voice][data-listen-only=true]').filter({hasText:'Лобби'}).waitFor()
    await room(peer,'Лобби').click()
    await waitForAudio(peer)
    await checkCues(peer,'join')
    await checkCues(owner,'peerIn')
    await audioPanel(peer)
    assert.ok(await peer.isDisabled('#micTest'),'При ограничении сервера слушатель не подключает микрофон')
    await peer.keyboard.press('Escape')
    await setServerMute(owner,peer,false)
    await silent(owner,'Микрофон слушателя открылся без его участия')
    await status(owner,'Борис','mic')
    assert.equal(await peer.evaluate(()=>inputRequests),beforeListen)
    await click(peer,'reconnectMic')
    await peer.click('#micTest')
    await peer.waitForFunction(()=>mic.readyState==='live' && !mic.enabled)
    assert.equal(await peer.evaluate(()=>inputRequests),beforeListen+1)
    await peer.keyboard.press('Escape')
    await silent(owner,'Автоматическая передача после подключения микрофона слушателем')
    await click(peer,'mute')
    await checkCues(peer,'unmute')
    await audible(owner,'Не удалось включить микрофон после снятия ограничений')
    await checkDisconnectedMic(owner,peer)
    await owner.locator('#people .member').filter({hasText:'Борис'}).click()
    await owner.selectOption('select[name=role]', 'guest')
    await owner.click('#edit .primary')
    await peer.waitForFunction(() => window.mic.readyState === 'ended')
    await owner.waitForFunction(() => window.call.connectionState === 'closed')
    await speaking(owner,false)
    await checkCues(peer,'leave')
    await checkCues(owner,'peerOut')
    await audioPanel(owner)
    await owner.fill('#micCues','0')
    await owner.keyboard.press('Escape')
    await click(owner,'mute')
    assert.equal(await owner.evaluate(()=>window.mic.enabled),false)
    await checkCues(owner)
    await audioPanel(owner)
    await owner.fill('#micCues','75')
    await owner.keyboard.press('Escape')
    await owner.evaluate(()=>{window.originalMic=window.mic})
    await owner.click('#servers [data-action=create]')
    await enter(owner,'Архив')
    await owner.locator('.cover').filter({hasText:'Архив'}).waitFor()
    await owner.click('#call [data-action=returnCall]')
    await owner.locator('.cover').filter({hasText:'Студия'}).waitFor()
    assert.ok(await owner.locator('#channels [data-action=voice][aria-current=true]').evaluate(el=>el===document.activeElement))
    assert.ok(await owner.evaluate(()=>originalMic===mic && !mic.enabled && mic.readyState==='live'))
    await click(owner, 'leave')
    assert.equal(await owner.evaluate(() => window.mic.readyState), 'ended')
    await checkCues(owner,'leave')
    await checkListenOnly(owner,room)
    assert.deepEqual(errors, [])
    await checkMissingRtp(profile,open,enter)
    assert.deepEqual(errors, [])
    console.log('OK: WebRTC, приоритет голоса, вход слушателем, устройства, приватная проба, мут, порог, усиление, F8 и права')
  } finally { await browser.close() }
}
main().catch(e => { console.error(e.stack); process.exitCode = 1 })
