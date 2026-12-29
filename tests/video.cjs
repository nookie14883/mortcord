// node tests/check.cjs --video. Only the empty local test service is allowed.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const {setTimeout: delay} = require('node:timers/promises')
const host = 'http://127.0.0.1:4142'
async function preview(page,name) {
  if (!process.argv.includes('--preview')) return
  const path = require('node:path')
  const dir = require('node:fs').realpathSync(process.env.TEMP)
  assert.equal(path.dirname(dir),path.resolve(__dirname,'../target'))
  const file = path.join(dir,name+'.png')
  await page.screenshot({path:file,animations:'disabled'})
  console.log(file)
}

// No real source is opened. Distinct moving images go through actual VP8
// encoding/decoding, not mocked RTCPeerConnection events.
function syntheticDevices() {
  const media = navigator.mediaDevices
  // Match the actual stereo cue at the output, including its volume and mute gates.
  window.screenCues = 0
  const start = AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start = function (...args) {
    if (this.buffer?.numberOfChannels === 2 && Math.round(this.buffer.duration*1000) === 280) window.screenCues++
    return start.apply(this,args)
  }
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
  let packets = 0, retries = 0
  RTCRtpSender.prototype.getStats = async function () {
    const report = await stats.call(this)
    if (!window.stress || this.track?.kind !== 'video') return report
    // Keep the real stream and codec. Vary only the pressure reported by
    // the sender so that the test works at different machine speeds.
    packets += 100
    if (window.stress === 'retry') retries += 18
    return new Map([...report].map(([k,r]) => [k,r.type === 'outbound-rtp' ?
      {...r,qualityLimitationReason:window.stress === 'cpu' ? 'cpu' : 'none',
        packetsSent:packets,retransmittedPacketsSent:retries} : r]))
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
    const blue = window.nextBlue
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 180
    const ctx = canvas.getContext('2d')
    let tick = 0
    function paint() {
      ctx.fillStyle = kind === 'screen' ? (blue ? '#1919e4' : '#e41919') : '#19e419'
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

async function checkTray(page) {
  const result = await page.evaluate(async () => {
    const {callTray} = await import('/audio.js')
    const host = new EventTarget()
    let update, key=0, stops=0
    host.postMessage = data=>{update=data}
    const issue = data=>host.dispatchEvent(new MessageEvent('message',{data}))
    const video = {active:'screen',captureRevision:1,stop(){stops++;video.active=null}}
    const voice = {session:1,channelId:2,mic:{},video}
    const sync = callTray(voice,host,()=>String(++key).padStart(16,'0'),()=>{})
    sync()
    const first = update
    video.captureRevision++
    issue('tray:0000000000000001:stop-screen')
    issue('tray:0000000000000002:stop-camera')
    const stale = stops
    issue('tray:0000000000000002:stop-screen')
    issue('tray:0000000000000002:stop-screen')
    const screen = stops
    video.active='camera'
    voice.deafened=true
    sync()
    const last = update
    issue('tray:0000000000000004:stop-camera')
    return [first,last,stale,screen,stops]
  })
  assert.deepEqual(result,['tray:0000000000000001:on:on:screen','tray:0000000000000004:blocked:off:camera',0,1,2])
  const sound=await page.evaluate(async()=>{
    const {callTray}=await import('/audio.js')
    const host=new EventTarget(), messages=[]
    host.postMessage=data=>messages.push(data)
    let n=0, count=0
    const video={active:'screen',sharingSound:true,captureRevision:4,
      muteScreen(){count++;video.sharingSound=false}}
    const voice={session:1,channelId:2,mic:{},video}
    const sync=callTray(voice,host,()=>String(++n).padStart(16,'0'),()=>{})
    const command=num=>host.dispatchEvent(new MessageEvent('message',{data:'tray:'+String(num).padStart(16,'0')+':mute-screen'}))
    sync()
    video.captureRevision++
    command(1)
    const stale=count
    command(2)
    command(2)
    command(3)
    return [stale,count,...messages.filter(m=>m.startsWith('tray:'))]
  })
  assert.deepEqual(sound,[0,1,'tray:0000000000000001:on:on:screen-audio',
    'tray:0000000000000002:on:on:screen-audio','tray:0000000000000003:on:on:screen'])
  const badges=await page.evaluate(async()=>{
    const {callTray}=await import('/audio.js')
    const host=new EventTarget(), messages=[]
    host.postMessage=data=>messages.push(data)
    const mic={speaking:false,transmitting:true}
    let id=0
    const voice={session:4,channelId:1,mic}
    const sync=callTray(voice,host,()=>String(++id).padStart(16,'0'),()=>{})
    sync()
    mic.speaking=true
    for(let i=0;i<100;i++) voice.onLocalSpeech()
    mic.transmitting=false
    voice.onLocalSpeech()
    voice.muted=true
    sync()
    mic.transmitting=true
    voice.onLocalSpeech()
    voice.channelId=null
    sync()
    voice.onLocalSpeech()
    return messages
  })
  assert.deepEqual(badges,['call:active','tray:0000000000000001:on:on',
    'tray:speech:0000000000000001:1','tray:speech:0000000000000001:0',
    'tray:0000000000000002:off:on','call:idle'])
}

async function fold(page,viewer,kind) {
  const button = page.locator('.video-self .video-fold')
  const count = await page.evaluate(()=>prompts.length)
  await button.click()
  const bar = page.locator('.video-self.folded')
  assert.equal(await button.getAttribute('aria-expanded'),'false')
  assert.ok(await bar.evaluate(el=>el.offsetHeight<=48 && !el.querySelector('video').srcObject &&
    sources.at(-1).enabled && sources.at(-1).readyState==='live'))
  await frame(viewer,kind)
  if(kind==='camera') {
    await noVideo(page)
  } else {
    await preview(page,'folded')
    await page.setViewportSize({width:360,height:600})
    assert.ok(await bar.evaluate(el=>el.clientWidth>=el.scrollWidth && el.querySelector('.video-stop').offsetWidth>0))
    await preview(page,'folded-small')
    await page.setViewportSize({width:1360,height:840})
    await page.locator('#videos .video-view').click()
    assert.ok(await page.locator('dialog.video-focus .view-right').isHidden())
    await page.keyboard.press('Escape')
    await page.locator('dialog.video-focus').waitFor({state:'detached'})
    await bar.locator('.video-pause').click()
    await viewer.locator('#videos .video-tile:not(.video-self)').waitFor({state:'detached'})
    assert.equal(await button.innerText(),'Показ на паузе')
    await bar.locator('.video-pause').click()
    await frame(viewer,kind)
  }
  await button.click()
  await page.waitForFunction(()=>{
    const v=document.querySelector('#videos .video-self video')
    return v?.videoWidth && !v.paused && v.srcObject.getVideoTracks()[0]===sources.at(-1)
  })
  assert.equal(await page.evaluate(()=>prompts.length),count)
}

async function viewerHost(page) {
  await page.evaluate(()=>{
    // Emulate the native acknowledgement without changing a real window.
    const bridge = new EventTarget()
    window.viewRequests = []
    bridge.postMessage = data=>{
      if (!data.startsWith('viewer:')) return
      viewRequests.push(data)
      bridge.dispatchEvent(new MessageEvent('message',{data}))
    }
    window.chrome ??= {}
    window.chrome.webview = bridge
  })
}

async function viewer(page) {
  const focus = page.locator('dialog.video-focus[open]')
  await viewerHost(page)
  await page.locator('#videos .video-tile:not(.video-self) .video-view').click()
  await focus.locator('.video-caption[data-size$=" FPS"]').waitFor({timeout:6000})
  const zoom = focus.locator('.view-expand')
  assert.equal(await zoom.innerText(),'100%')
  const mini = focus.locator('.view-mini')
  assert.equal(await mini.getAttribute('aria-pressed'),'false')
  await focus.locator('.view-fill').click()
  await focus.locator('.view-phone').waitFor()
  assert.ok(await mini.isHidden() && await zoom.isHidden())
  assert.equal(await focus.locator('.view-tools button:visible').count(),4)
  assert.ok(await focus.locator('.video-view').evaluate(el=>
    el.clientWidth===innerWidth && el.clientHeight===innerHeight))
  await preview(page,'viewer-full')
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('.view-tools')).opacity==='0')
  await page.mouse.move(300,140)
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('.view-tools')).opacity==='1')
  await page.keyboard.press('Escape')
  assert.equal(await focus.locator('.view-fill').getAttribute('aria-pressed'),'false')
  assert.deepEqual(await page.evaluate(()=>viewRequests.splice(0)),['viewer:full','viewer:normal'])
  await mini.click()
  await page.setViewportSize({width:480,height:270})
  await focus.locator('.video-view').click()
  assert.equal(await mini.getAttribute('aria-pressed'),'true')
  assert.ok(await focus.locator('.video-caption').evaluate(caption=>{
    const name=caption.firstElementChild, text=name.textContent
    name.textContent='Ш'.repeat(32)+' · Экран'
    const fits=caption.scrollWidth<=caption.clientWidth && name.scrollWidth>name.clientWidth
    name.textContent=text
    return fits
  }),'Длинное имя не должно вытеснять информацию о видео')
  await preview(page,'viewer-mini')
  // The speaker controls only the author. Changing the level must never
  // zoom the video, switch to another stream, or mute the whole call.
  const speaker = focus.locator('.view-volume')
  const level = focus.locator('.view-level input')
  await page.setViewportSize({width:320,height:200})
  await speaker.hover()
  await page.mouse.wheel(0,120)
  await focus.locator('.view-volume[data-wheel-level="95%"]').waitFor()
  await speaker.click({button:'right'})
  assert.equal(await level.inputValue(),'95')
  await level.press('ArrowLeft')
  assert.equal(await level.inputValue(),'94')
  assert.ok(await focus.locator('.view-level').evaluate(el=>{
    const box=el.getBoundingClientRect()
    return box.right<=innerWidth && box.bottom<=document.querySelector('.view-left').getBoundingClientRect().top
  }))
  await preview(page,'viewer-volume')
  await page.keyboard.press('Escape')
  await level.waitFor({state:'hidden'})
  await speaker.click()
  assert.equal(await speaker.getAttribute('aria-pressed'),'true')
  assert.equal(await focus.locator('.view-tools button.off').count(),0)
  await speaker.click()
  await speaker.press('Shift+F10')
  assert.equal(await level.inputValue(),'94')
  await focus.locator('.view-level button').click()
  assert.equal(await level.inputValue(),'100')
  assert.equal(await zoom.innerText(),'100%')
  await page.setViewportSize({width:480,height:270})
  await focus.locator('.view-right').click()
  await focus.locator('.video-self[data-kind=camera]').waitFor()
  assert.equal(await focus.locator('.view-person').count(),0)
  assert.equal(await mini.getAttribute('title'),'Вернуть размер окна')
  await page.setViewportSize({width:320,height:200})
  await preview(page,'viewer-mini-small')
  await mini.click()
  assert.equal(await mini.getAttribute('aria-pressed'),'false')
  await page.setViewportSize({width:1360,height:840})
  await page.keyboard.press('ArrowLeft')
  await focus.locator('.video-tile:not(.video-self)[data-kind=screen]').waitFor()
  assert.equal(await focus.locator('.view-tools').count(),1)
  assert.equal(await speaker.count(),1)
  assert.ok(await level.isHidden())
  const image = focus.locator('.video-view')
  const position = () => focus.locator('video').boundingBox()
  await image.click()
  assert.equal(await zoom.innerText(),'100%','Один щелчок не закрывает просмотр и не меняет масштаб')
  await page.mouse.dblclick(840,400)
  assert.equal(await zoom.innerText(),'200%')
  const detail = await position()
  assert.ok(Math.abs((840-detail.x)/detail.width-840/1360)<.005,'Приближение сдвинуло точку под курсором')
  await page.mouse.dblclick(840,400)
  assert.equal(await zoom.innerText(),'100%')
  await image.press('Enter')
  assert.equal(await zoom.innerText(),'200%')
  assert.ok(Math.abs((await position()).x+680)<1,'Клавиатура приближает центр кадра')
  await image.press('Enter')
  assert.equal(await zoom.innerText(),'100%')
  const touchpad = await image.evaluate(el=>{
    const level=()=>el.closest('dialog').querySelector('.view-expand').textContent
    const wheel=(deltaX,deltaY)=>el.dispatchEvent(new WheelEvent('wheel',{
      deltaX,deltaY,clientX:680,clientY:420,bubbles:true,cancelable:true
    }))
    wheel(100,-60)
    for(let i=0;i<10;i++) wheel(0,-2)
    const first=level()
    for(let i=0;i<10;i++) wheel(0,-2)
    return [first,level()]
  })
  assert.deepEqual(touchpad,['100%','125%'],'Плавная прокрутка должна давать один шаг масштаба')
  await page.keyboard.press('0')
  await focus.locator('.view-plus').click()
  assert.equal(await zoom.innerText(),'125%')
  await page.mouse.move(840,400)
  await page.mouse.wheel(0,-120)
  await zoom.filter({hasText:'150%'}).waitFor()
  const box = await position()
  assert.ok(box.width>1900 && box.x<-340,'Zoom should follow the pointer')
  await page.mouse.down()
  await page.mouse.move(1060,460,{steps:4})
  await page.mouse.up()
  assert.ok((await position()).x>box.x+200)
  await page.keyboard.press('ArrowRight')
  assert.ok((await position()).x<box.x+180)
  const centre = () => focus.locator('video').evaluate(video=>{
    const box=video.getBoundingClientRect()
    return (innerWidth/2-box.x)/box.width
  })
  const before=await centre()
  await page.setViewportSize({width:480,height:270})
  const resized=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>resolve())))
  await resized()
  assert.ok(Math.abs((await centre())-before)<.005,'Смена размера сдвинула приближённый участок')
  await page.setViewportSize({width:1360,height:840})
  await resized()
  for(let i=0;i<3;i++) await page.keyboard.press('=')
  await focus.locator('.view-plus').click()
  assert.equal(await zoom.innerText(),'400%')
  assert.ok(await zoom.evaluate(el=>document.activeElement===el),'На границе масштаба фокус ушёл из просмотра')
  await page.keyboard.press('0')
  assert.equal(await zoom.innerText(),'100%')
  assert.equal((await position()).x,0)
  await page.bringToFront()
  await page.keyboard.press('Control+Shift+KeyM')
  await focus.locator('.view-mic.off').waitFor()
  await preview(page,'viewer')
  await focus.locator('.view-mic').click()
  await focus.locator('.view-headphones').click()
  assert.equal(await focus.locator('.view-tools button.off').count(),2)
  await page.mouse.wheel(0,120)
  await focus.locator('.view-headphones.off[data-wheel-level="95%"]').waitFor()
  await page.mouse.wheel(0,-120)
  await focus.locator('.view-headphones.off[data-wheel-level="100%"]').waitFor()
  assert.equal(await zoom.innerText(),'100%')
  assert.equal(await focus.locator('.view-tools button.off').count(),2)
  await focus.locator('.view-headphones').click()
  assert.equal(await focus.locator('.view-tools button.off').count(),0)
  await page.setViewportSize({width:400,height:640})
  await page.keyboard.press('=')
  await preview(page,'viewer-narrow')
  await mini.click()
  await focus.locator('.view-close').click()
  await page.locator('dialog.video-focus').waitFor({state:'detached'})
  assert.deepEqual(await page.evaluate(()=>viewRequests),['viewer:mini','viewer:normal','viewer:mini','viewer:normal'])
  await page.setViewportSize({width:1360,height:840})
  await frame(page,'screen')
  assert.equal(await page.locator('#videos .video-tile:not(.video-self) video').evaluate(v=>v.style.scale),'')
  // The next remote pause must release the pin even without a local click.
  await page.locator('#videos .video-tile:not(.video-self) .video-view').click()
  await mini.click()
}

async function changeDisplay(page,viewer) {
  const tile = page.locator('#videos .video-self')
  const settings = tile.locator('.video-settings')
  const swap = tile.locator('.video-switch')
  const count = await page.evaluate(()=>prompts.length)
  await preview(page,'source')
  await tile.locator('.video-view').click()
  await page.setViewportSize({width:320,height:200})
  await page.locator('dialog.video-focus .video-settings').click()
  const panel=page.locator('#dialog:has(#screenOptions)')
  for(const [width,height] of [[320,200],[480,270]]) {
    await page.setViewportSize({width,height})
    assert.ok(await panel.evaluate(el=>el.clientHeight>=el.scrollHeight && el.clientWidth>=el.scrollWidth),
      'Качество не помещается в мини-режиме '+width+'×'+height)
  }
  await preview(page,'quality-mini')
  await page.keyboard.press('Escape')
  await panel.waitFor({state:'hidden'})
  await page.keyboard.press('Escape')
  await page.locator('dialog.video-focus').waitFor({state:'detached'})
  await page.setViewportSize({width:1360,height:840})
  assert.equal(await page.evaluate(()=>prompts.length),count)
  await settings.click()
  await preview(page,'quality')
  await page.locator('#screenOptions input[value="480"]').check()
  await page.click('#screenStart')
  await page.waitForFunction(()=>window.videoTestPc.getSenders().some(s=>
    s.track===sources[1] && s.getParameters().encodings[0].maxBitrate<=900000))
  assert.equal(await page.evaluate(()=>prompts.length),count)
  await frame(viewer,'screen')
  // Rejected constraints should leave the last confirmed settings intact.
  await page.evaluate(()=>{sources[1].applyConstraints=async()=>{throw new DOMException('Denied','OverconstrainedError')}})
  await settings.click()
  await page.locator('#screenOptions input[value="1080"]').check()
  await page.click('#screenStart')
  await settings.click()
  assert.ok(await page.locator('#screenOptions input[value="480"]').isChecked())
  await page.keyboard.press('Escape')
  await page.evaluate(()=>{window.deny=true})
  await swap.click()
  await page.waitForFunction(()=>!window.deny && sources[1].enabled && sources[1].readyState==='live')
  await frame(viewer,'screen')
  await tile.locator('.video-pause').click()
  await page.evaluate(()=>{window.nextBlue=true})
  await swap.click()
  await page.waitForFunction(()=>sources.length===3 && !sources[2].enabled && sources[1].readyState==='ended')
  assert.ok(await page.evaluate(()=>prompts.at(-1).video.height.max===480))
  await viewer.locator('#videos .video-tile:not(.video-self)').waitFor({state:'detached'})
  await tile.locator('.video-pause').click()
  await viewer.waitForFunction(()=>{
    const v=document.querySelector('#videos .video-tile:not(.video-self) video')
    if(!v?.videoWidth)return false
    const ctx=document.createElement('canvas').getContext('2d')
    ctx.drawImage(v,0,0,1,1)
    return ctx.getImageData(0,0,1,1).data[2]>150
  })
  await page.evaluate(()=>{window.delayCapture=true})
  await swap.click()
  await page.waitForFunction(()=>!!window.finishPicker && !sources[2].enabled)
  await tile.locator('.video-stop').click()
  await page.evaluate(()=>window.finishPicker())
  await page.waitForFunction(()=>sources.length===4 && sources.every(t=>t.readyState==='ended'))
}

async function soloScreen(host,viewer) {
  const alone=host.locator('#call[data-link=waiting] [data-action=screen]')
  await host.evaluate(()=>{window.nextBlue=false})
  const start=async expected=>{
    await alone.waitFor()
    await screen(host,expected,[720,30])
    await host.waitForFunction(()=>{
      const video=document.querySelector('#videos .video-self[data-kind=screen] video')
      return video?.videoWidth && !video.paused && video.srcObject?.getVideoTracks()[0]===sources.at(-1) &&
        sources.at(-1).readyState==='live' && sources.at(-1).enabled
    })
    assert.equal(await alone.getAttribute('aria-pressed'),'true')
    assert.equal(await alone.getAttribute('data-paused'),'false')
    await host.locator('.video-self .video-caption').filter({hasText:'Ждём зрителя'}).waitFor()
  }
  await start([480,30])
  assert.ok(await host.locator('.video-self[data-waiting]').isVisible())
  await preview(host,'solo-screen')
  await host.click('.video-self .video-settings')
  await host.locator('#screenOptions input[name=height][value="1080"]').waitFor({state:'attached'})
  await host.keyboard.press('Escape')
  await host.locator('#videos .video-self .video-stop').click()
  await Promise.all([released(host),noVideo(host)])

  await start([720,30])
  const count=await host.evaluate(()=>prompts.length)
  await lobby(viewer)
  await Promise.all([liveAudio(host),liveAudio(viewer),frame(viewer,'screen')])
  assert.doesNotMatch(await host.innerText('.video-self .video-caption'),/Ждём зрителя/)
  assert.equal(await host.locator('.video-self[data-waiting]').count(),0)
  assert.equal(await host.evaluate(()=>prompts.length),count,'Вход зрителя повторно запросил захват')
  assert.ok(await host.evaluate(()=>videoTestPc.getSenders().some(s=>
    s.track===sources.at(-1) && s.getParameters().encodings[0].maxBitrate<=1800000)))
  await click(viewer,'leave')
  await Promise.all([released(host),noVideo(host),noVideo(viewer)])

  // A paused preview must stay private when a viewer enters.
  await start([720,30])
  await host.click('.video-self .video-pause')
  await host.click('.video-self .video-fold')
  await lobby(viewer)
  await Promise.all([liveAudio(host),liveAudio(viewer)])
  await noVideo(viewer)
  assert.ok(await host.evaluate(()=>!sources.at(-1).enabled &&
    !videoTestPc.getSenders().some(s=>s.track?.kind==='video')))
  await host.click('.video-self .video-pause')
  await frame(viewer,'screen')
  await host.locator('.video-self.folded .video-fold').filter({hasText:'Идёт показ экрана'}).waitFor()
  await viewer.locator('#videos .video-view').click()
  await viewer.locator('.video-focus .view-fill').click()
  await viewer.locator('.video-focus.fill .view-phone').click()
  await Promise.all([released(host),noVideo(viewer)])
  await viewer.locator('dialog.video-focus').waitFor({state:'detached'})

  await start([720,30])
  await viewerHost(host)
  await host.locator('#videos .video-view').click()
  await host.locator('.video-focus .view-fill').click()
  await host.locator('.video-focus.fill .view-phone').click()
  await Promise.all([released(host),noVideo(host)])
  await host.locator('dialog.video-focus').waitFor({state:'detached'})
  assert.deepEqual(await host.evaluate(()=>viewRequests),['viewer:full','viewer:normal'])
}

async function checkSpeechPriority(page) {
  const stages = await page.evaluate(async () => {
    const {videoStage}=await import('/video.js')
    const state={stage:0,runs:0,peer:{quality:{jitterMs:3,lossPercent:0}}}
    let now=1000
    const sample=(lossPercent,jitterMs=0)=>{
      if (lossPercent!==null) state.peer.uplink={at:now,lossPercent,jitterMs}
      const step=videoStage(state,{ssrc:2},now)
      if(step!==state.stage) state.runs=0
      now+=3300
      return state.stage=step
    }
    // Re-reading one bad report must neither reduce quality again nor
    // start recovery. After ten seconds the old measurement expires.
    return [sample(5),sample(null),sample(5),sample(0,81),sample(null),sample(12),
      ...Array.from({length:7},()=>sample(null)),...Array.from({length:8},()=>sample(0))]
  })
  assert.deepEqual(stages,[0,0,1,2,2,3,3,3,3,3,3,3,2,2,2,2,1,1,1,1,0])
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
    await checkSpeechPriority(a)
    await checkTray(a)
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
      assert.equal(await p.evaluate(() => window.voiceVersion),'v7')
      assert.equal(await p.evaluate(() => window.videoTestPc.getTransceivers().filter(
        t => t.receiver.track.kind === 'audio' && t.currentDirection === 'sendrecv' && !t.sender.track).length),1)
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
    await a.evaluate(()=>{window.stress='cpu'})
    await a.waitForFunction(()=>videoTestPc.getSenders().find(s=>s.track?.kind==='video')
      ?.getParameters().encodings[0].maxBitrate<750000)
    await a.evaluate(()=>{window.stress=false})
    await liveAudio(b)
    await fold(a,b,'camera')
    await b.locator('#videos .video-view').click()
    await b.locator('dialog.video-focus[open] video').waitFor()
    // The viewer covers the whole chat, including in the pinned window.
    await a.fill('#composer textarea','Сообщение под видео')
    await a.press('#composer textarea','Enter')
    await b.bringToFront()
    await b.locator('#messages .text').filter({hasText:'Сообщение под видео'}).waitFor()
    const unseen=b.locator('#channels [data-action=open].selected .unread-badge')
    await delay(550)
    assert.ok(await unseen.isVisible(),'Полноэкранное видео не должно читать чат')
    assert.equal(await b.locator('.view-mini').count(),0)
    assert.ok(await b.locator('dialog.video-focus .view-right').isHidden())
    await b.keyboard.press('Escape')
    await b.locator('dialog.video-focus').waitFor({state:'detached'})
    await unseen.waitFor({state:'hidden'})
    await screen(b,[720,30],[1440,120])
    await frame(a,'screen')
    assert.equal(await a.evaluate(()=>screenCues),1,'Нет сигнала начала чужой трансляции')
    assert.equal(await b.evaluate(()=>screenCues),0,'Сигнал от камеры или своей трансляции')
    await fold(b,a,'screen')
    assert.equal(await a.evaluate(()=>screenCues),1,'Повторный сигнал после быстрой паузы')
    await b.locator('.video-self .video-caption').filter({hasText:'320×180'}).waitFor()
    const cap = await b.evaluate(() => {
      const sender = window.videoTestPc.getSenders().find(s=>s.track?.kind==='video')
      window.encoding = () => sender.getParameters().encodings[0]
      return window.encoding()
    })
    assert.ok(cap.maxFramerate<=12 && cap.maxBitrate<=10000000)
    // An enlarged window needs a new cap even before congestion. Simulate
    // only its reported size, keeping the small canvas for slow machines.
    await b.evaluate(() => {
      const source = sources.at(-1), settings = source.getSettings.bind(source)
      source.getSettings = () => ({...settings(),width:3840,height:2160,frameRate:8})
      window.stress = 'resize'
    })
    await b.waitForFunction(() => encoding().scaleResolutionDownBy===1.5 && encoding().maxFramerate===8)
    assert.equal(await b.evaluate(() => encoding().maxBitrate),cap.maxBitrate)
    await b.evaluate(() => {
      delete sources.at(-1).getSettings
      window.stress = 'retry'
    })
    await b.waitForFunction(before => window.encoding().maxBitrate<before,cap.maxBitrate)
    const reduced = await b.evaluate(() => encoding())
    assert.equal(reduced.scaleResolutionDownBy,1)
    assert.equal(reduced.maxFramerate,cap.maxFramerate)
    await b.locator('.video-self .video-caption.limited').waitFor()
    await b.evaluate(() => window.stress = 'cpu')
    await b.waitForFunction(before => encoding().maxBitrate<before,reduced.maxBitrate)
    await b.evaluate(() => window.stress = false)
    await frame(b,'camera')
    await viewer(a)
    await b.locator('#videos .video-pause').click()
    await b.locator('#videos .paused').waitFor()
    await a.locator('dialog.video-focus').waitFor({state:'detached'})
    assert.deepEqual(await a.evaluate(()=>{
      delete window.chrome.webview
      return viewRequests.slice(4)
    }),['viewer:mini','viewer:normal'])
    await a.locator('#videos .video-tile:not(.video-self)').waitFor({state:'detached'})
    assert.ok(await b.evaluate(()=>!sources[0].enabled && sources[0].readyState==='live'))
    await preview(b,'paused')
    await b.locator('.video-self .video-view').click()
    await preview(b,'paused-focus')
    await b.locator('dialog.video-focus .video-pause').click()
    await b.keyboard.press('Escape')
    await frame(a,'screen')
    assert.ok(await b.evaluate(()=>sources.length===1 && sources[0].enabled && prompts.length===1))
    await Promise.all([liveAudio(a),liveAudio(b)])
    // Settings dismissal must not interrupt a running camera.
    await screen(a,[480,60])
    await a.keyboard.press('Escape')
    await frame(b,'camera')
    assert.equal(await a.evaluate(() => sources[0].readyState),'live')
    await screen(a,[480,60],[1080,30])
    await frame(b,'screen')
    assert.equal(await b.evaluate(()=>screenCues),1,'Нет сигнала при переходе с камеры на экран')
    assert.equal(await a.evaluate(() => sources[0].readyState),'ended')
    await changeDisplay(a,b)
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
    await click(b,'camera')
    await frame(a,'camera')
    await b.bringToFront()
    await b.locator('.video-self .video-fold').click()
    await b.keyboard.press('Control+Shift+KeyE')
    await Promise.all([released(b),noVideo(a),liveAudio(b)])
    assert.equal(await b.locator('.video-self').count(),0)
    await b.keyboard.press('Control+Shift+KeyE')
    assert.equal(await b.evaluate(()=>sources.length),3)
    // A late getDisplayMedia result after hang-up must be stopped immediately.
    await b.evaluate(() => window.delayCapture = true)
    await screen(b,[1440,120],[1440,120])
    await b.waitForFunction(() => !!window.finishPicker)
    await click(b,'leave')
    await b.evaluate(() => window.finishPicker())
    await b.waitForFunction(() => sources.length === 4 && sources.every(t => t.readyState === 'ended'))
    await noVideo(b)
    await soloScreen(a,b)
    for (const p of [a,b]) assert.equal(await p.evaluate(() => videoRequests),0,'Прямая трансляция не использует реле')
    assert.deepEqual(errors,[])
    console.log('OK: показ без зрителей, вход первого зрителя, видео в обе стороны, адаптация, масштаб, пауза, смена источника, звук и завершение захвата')
  } finally { await browser.close() }
}
main().catch(e => { console.error(e.stack); process.exitCode = 1 })
