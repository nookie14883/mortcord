// node tests/check.cjs --streamsound. Only the test Rust server on loopback.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const {setTimeout:delay} = require('node:timers/promises')
const {simulate,join,call,enter,output} = require('./relay.cjs')
const host = 'http://127.0.0.1:4142'
const errors = []
let stage

// Replace only the OS source. The UI, Opus, transport and gain controls are real.
const source = `
export const desktopCapture = window.__mortcordLoopback = true
export function pauseCapture(){}
export function resizeCapture(){return true}
export function cancelPicker(){}
export function stopCapture(track){track?.stop()}
export function nativeScreen(settings) {
  const c=document.createElement('canvas'), ctx=c.getContext('2d')
  c.width=320;c.height=180
  const stream=c.captureStream(12), track=stream.getVideoTracks()[0]
  track.audioApproved=settings.sound===true
  const stop=track.stop.bind(track)
  let i=0
  const timer=setInterval(()=>{ctx.fillStyle='navy';ctx.fillRect(0,0,320,180)
    ctx.fillStyle='white';ctx.fillRect(i++%300,40,15,10)},80)
  track.stop=()=>{clearInterval(timer);stop()}
  return stream
}
export function connectSound(track,push) {
  if (!track.audioApproved || window.sendingSound) throw Error('Unexpected capture')
  window.sendingSound=true
  let n=0
  const timer=setInterval(()=>push(Int16Array.from({length:1920},(_,i)=>
    Math.round(5000*Math.sin(2*Math.PI*1710*Math.floor(n++/2)/48000)))),20)
  return ()=>{clearInterval(timer);window.sendingSound=false}
}`

async function client(browser,name,hz,direct) {
  const ctx=await browser.newContext({viewport:{width:1360,height:840},reducedMotion:'reduce',serviceWorkers:'block'})
  ctx.setDefaultTimeout(16000)
  await ctx.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(url.origin!==host){errors.push('Внешний запрос');return route.abort()}
    if(url.pathname==='/native-media.js')return route.fulfill({contentType:'text/javascript',body:source})
    return route.continue()
  })
  await ctx.addInitScript(simulate,hz)
  await ctx.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{async writeText(){}}}))
  const page=await ctx.newPage()
  page.on('pageerror',err=>errors.push(err.name))
  await page.goto(host)
  await page.evaluate(direct=>{
    relayTest.cleanStart=true
    if(direct) {
      const pc=RTCPeerConnection.prototype
      pc.setLocalDescription=Object.getPrototypeOf(pc).setLocalDescription
    }
    // Sample both frequency bands at the same output inspected by relay.cjs.
    window.bands=()=>{
      const proto=AnalyserNode.prototype, read=proto.getFloatFrequencyData
      let values
      proto.getFloatFrequencyData=function(data) {
        read.call(this,data)
        values=[520,1710].map(hz=>{
          const bin=Math.round(hz*this.fftSize/this.context.sampleRate)
          return Math.max(-120,...data.slice(bin-2,bin+3))
        })
      }
      try { window.measure();return values } finally { proto.getFloatFrequencyData=read }
    }
  },direct)
  await enter(page.locator('#welcome input[name=name]'),name)
  await page.click('#start-tools [data-action=audio]')
  await page.fill('#micCues','0')
  await page.keyboard.press('Escape')
  return page
}

async function levels(page,voice,sound) {
  let streak=0, measured
  for(let i=0;i<100;i++) {
    await delay(65)
    measured=await page.evaluate(()=>bands())
    const good=measured?.every((db,j)=>[voice,sound][j]?db>-45:db< -62)
    streak=good?streak+1:0
    if(streak===4)return measured
  }
  throw Error('Уровни голос/экран '+measured+' дБ, ожидалось '+[voice,sound])
}
const setLevel=(slider,level)=>slider.evaluate((el,v)=>{
  el.value=String(v)
  for(const event of ['input','change'])el.dispatchEvent(new Event(event,{bubbles:true}))
},level)

async function scenario(browser,direct) {
  const mode=direct?'WebRTC':'резерв'
  stage=mode+' вход'
  const [a,b]=await Promise.all([client(browser,'Алиса',520,direct),client(browser,'Борис',940,direct)])
  await a.click('#home [data-action=create]')
  await enter(a.locator('#edit input[name=name]'),'Студия')
  await a.click('#people [data-action=invite]')
  await a.click('#dialog [data-action=newInvite]')
  const code=await a.locator('.invite-code input').first().inputValue()
  await a.keyboard.press('Escape')
  await b.click('#home [data-action=join]')
  await enter(b.locator('#edit input[name=name]'),code)
  await join(a)
  await a.locator('#call [data-action=leave]').waitFor()
  await join(b)
  await Promise.all([output(a,'Борис',940),output(b,'Алиса',520)])
  assert.equal(await a.evaluate(()=>relayTest.posts.length>0),!direct)
  stage=mode+' запуск'
  await call(a,'screen')
  assert.equal(await a.isChecked('#shareAudio'),false)
  const fps=direct?60:20
  await a.check('#screenOptions input[name=height][value="480"]')
  await a.check('#screenOptions input[name=fps][value="'+fps+'"]')
  await a.setViewportSize({width:400,height:570})
  assert.ok(await a.locator('#dialog').evaluate(el=>el.clientHeight>=el.scrollHeight && el.clientWidth>=el.scrollWidth),
    'Выбор качества и звука должен помещаться в узком окне')
  await a.setViewportSize({width:1360,height:840})
  await a.check('#shareAudio')
  await a.click('#screenStart')
  await a.waitForFunction(()=>window.sendingSound)
  const slider=b.locator('.video-tile:not(.video-self) .stream-volume input[type=range]').first()
  const duck=b.locator('.stream-duck input')
  await slider.waitFor({state:'attached'})
  stage=mode+' звук 100%'
  const normal=await levels(b,true,true)
  await a.click('#videos .video-settings')
  assert.ok(await a.isChecked('#screenOptions input[name=height][value="480"]'))
  assert.ok(await a.isChecked('#screenOptions input[name=fps][value="'+fps+'"]'))
  assert.equal(await a.locator('#shareAudio').count(),0)
  await a.check('#screenOptions input[name=height][value="720"]')
  await a.check('#screenOptions input[name=fps][value="30"]')
  await a.click('#screenStart')
  await levels(b,true,true)
  stage=mode+' просмотр из канала'
  await b.locator('#channels [data-action=watch]').first().click()
  await b.locator('dialog.video-focus.in-channel[open]').waitFor()
  const picture=b.locator('.video-focus .video-view')
  const fill=b.locator('.view-fill')
  await picture.press('KeyF')
  assert.equal(await fill.getAttribute('aria-pressed'),'true')
  await picture.press('KeyF')
  assert.equal(await fill.getAttribute('aria-pressed'),'false')
  await picture.press('ArrowDown')
  assert.equal(await slider.inputValue(),'95')
  assert.match(await b.locator('.view-feedback').textContent(),/95%/)
  await picture.press('KeyM')
  assert.equal(await slider.inputValue(),'0')
  await levels(b,true,false)
  await picture.press('KeyM')
  assert.equal(await slider.inputValue(),'95')
  await picture.press('Enter')
  await picture.press('ArrowDown')
  assert.equal(await slider.inputValue(),'95','При увеличении стрелки двигают картинку')
  await picture.press('0')
  await picture.press('ArrowUp')
  assert.equal(await slider.inputValue(),'100')
  stage=mode+' приоритет разговора'
  await b.locator('.video-focus .stream-toggle').hover()
  await slider.waitFor({state:'visible'})
  assert.equal(await duck.isChecked(),false)
  const baseline=await levels(b,true,true)
  await duck.check()
  await b.waitForFunction(ref=>bands()[1]<ref-5,baseline[1])
  const softer=await levels(b,true,true)
  assert.ok(softer[1]<baseline[1]-4 && Math.abs(softer[0]-baseline[0])<3,'Приглушается только звук экрана')
  assert.equal(await slider.inputValue(),'100')
  await a.evaluate(()=>testLevel(0))
  await levels(b,false,true)
  await b.waitForFunction(ref=>bands()[1]>ref-2,baseline[1])
  await a.evaluate(()=>testLevel(.18))
  await levels(b,true,true)
  await b.waitForFunction(ref=>bands()[1]<ref-5,baseline[1])
  console.log(mode,'при разговоре', (softer[1]-baseline[1]).toFixed(1),'дБ')
  await b.keyboard.press('Escape')
  await slider.waitFor({state:'hidden'})
  await b.locator('.video-focus[open]').waitFor()
  await picture.focus()
  await b.mouse.move(20,30)
  await b.locator('.video-focus .stream-toggle').hover()
  await duck.uncheck()
  await b.waitForFunction(ref=>bands()[1]>ref-2,baseline[1])
  await picture.focus()
  await b.mouse.move(20,30)
  if(process.argv.includes('--preview') && direct) {
    const path=require('node:path'), fs=require('node:fs')
    const dir=fs.mkdtempSync(path.resolve(__dirname,'..','target','stream-view-'))
    console.log(dir)
    await b.locator('.video-focus .stream-toggle').hover()
    await b.screenshot({path:path.join(dir,'stage.png'),animations:'disabled'})
    await b.keyboard.press('Escape')
    await b.locator('dialog.video-focus').waitFor({state:'detached'})
    await b.mouse.move(80,90)
    await b.screenshot({path:path.join(dir,'mini.png'),animations:'disabled'})
  } else {
    await b.keyboard.press('Escape')
    await b.locator('dialog.video-focus').waitFor({state:'detached'})
  }
  const mini=await b.locator('#videos .video-tile').first().boundingBox()
  assert.ok(mini.x>800 && mini.y>390)
  await b.setViewportSize({width:424,height:560})
  await b.locator('#videos .stream-toggle').hover()
  await duck.waitFor()
  assert.ok(await duck.evaluate(el=>{
    const tile=el.closest('.video-tile').getBoundingClientRect()
    const panel=el.closest('.stream-panel').getBoundingClientRect()
    return panel.top>=tile.top && panel.left>=tile.left && panel.right<=tile.right
  }),'Панель звука не помещается на миниатюре')
  await b.setViewportSize({width:1360,height:840})
  await b.locator('#videos .stream-toggle').hover()
  await b.mouse.wheel(0,120)
  await b.waitForFunction(()=>document.querySelector('.stream-panel input').value==='95')
  await b.locator('.stream-panel button').click()
  assert.equal(await slider.inputValue(),'100')
  stage=mode+' звук 0%'
  await setLevel(slider,0)
  await levels(b,true,false)
  stage=mode+' звук 200%'
  await setLevel(slider,200)
  const loud=await levels(b,true,true)
  assert.ok(loud[1]-normal[1]>3,'Нет усиления трансляции')
  await b.locator('#videos .stream-toggle').hover()
  await duck.check()
  stage=mode+' пауза'
  const pause=a.locator('.video-self .video-pause')
  await pause.evaluate(button=>button.click())
  await a.waitForFunction(()=>!window.sendingSound)
  await levels(b,true,false)
  await slider.waitFor({state:'detached'})
  await pause.evaluate(button=>button.click())
  await a.waitForFunction(()=>window.sendingSound)
  await levels(b,true,true)
  await slider.waitFor({state:'attached'})
  assert.equal(await slider.inputValue(),'200')
  assert.equal(await duck.isChecked(),true)
  stage=mode+' голос 0%'
  await b.locator('#channels .listener').filter({hasText:'Алиса'}).click({button:'right'})
  await setLevel(b.locator('#actions #listenVolume'),0)
  await levels(b,false,true)
  await b.waitForFunction(ref=>bands()[1]>ref-2,loud[1])
  stage=mode+' остановка'
  await a.locator('.video-self .video-stop').evaluate(button=>button.click())
  await a.waitForFunction(()=>!window.sendingSound)
  await levels(b,false,false)
  await Promise.all([call(a,'leave'),call(b,'leave')])
  await Promise.all([a.context().close(),b.context().close()])
  assert.deepEqual(errors,[])
  console.log('OK',mode,'голос и трансляция независимы, усиление', (loud[1]-normal[1]).toFixed(1),'дБ')
}

;(async()=>{
  const browser=await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM||undefined,
    chromiumSandbox:true,args:['--disable-background-networking','--disable-component-update','--disable-sync',
      '--metrics-recording-only','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio']})
  try {await scenario(browser,true);await scenario(browser,false)}
  finally {await browser.close()}
})().catch(err=>{console.error(stage,err.message.split('\n')[0],errors);process.exitCode=1})
