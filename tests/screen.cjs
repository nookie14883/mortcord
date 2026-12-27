// tests/check.cjs --screen. Два клиента и локальный Rust, без внешнего ICE и устройств.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const {setTimeout:delay}=require('node:timers/promises')
const {simulate,output,join,call,enter}=require('./relay.cjs')
const host='http://127.0.0.1:4142'
const errors=[]
let leaving=false
let stage='Запуск'

// Exercise the real packet headers without relying on platform-specific VP8 sizes.
async function fragments(url) {
  const {publisher,subscriber}=await import(url)
  let emit
  const decoded=[]
  const noop=()=>{}
  const tx=publisher({kind:'screen'},noop,(_track,_settings,output)=>{
    emit=(id,key,size=64)=>output(new Uint8Array(size).fill(id),key)
    return {adapt:noop,keyframe:noop,close:noop}
  })
  const rx=subscriber({videoKind:'screen'},noop,noop,noop,()=>({
    push(data,key) {decoded.push([data[0],data.length,key]);return true},
    close:noop, reset:noop
  }))
  const take=()=>tx.take(44500,performance.now())
  try {
    emit(1,true,90000)
    rx.push(take())
    take() // Drop the middle fragment. The tail, delta and next key share one POST.
    emit(2,false)
    emit(3,true)
    rx.push(take())
    tx.restart()
    emit(4,false)
    const sentDelta=!!take()
    rx.reset()
    emit(5,true,90000)
    for(let i=0;i<3;i++)rx.push(take())
    // A full queue must not displace a newly available keyframe.
    for(let i=0;i<12;i++)emit(6,false)
    emit(7,true)
    rx.push(take())
    // Contradictory metadata for the same frame still invalidates the packet.
    emit(8,true,46000)
    rx.push(take())
    emit(9,true)
    const invalid=take()
    invalid[9]^=1 // Timestamp of the second fragment
    rx.push(invalid)
    return {decoded,sentDelta}
  } finally {tx.close();rx.close()}
}
function checkFragments(result) {
  assert.deepEqual(result.decoded,[[3,64,true],[5,90000,true],[7,64,true]],'Восстановление с ближайшего ключевого кадра')
  assert.equal(result.sentDelta,false,'Не отправлять зависимые кадры после сброса')
}

// Устанавливается поверх синтетического микрофона и блокировки WebRTC из relay.cjs.
function syntheticVideo(direct) {
  relayTest.cleanStart=true
  const test=window.screenTest={prompts:[],sources:[],sent:0,received:0,polls:0,seq:0,lost:0,invalid:0}
  if(direct) {
    // Убираем только отказ setLocalDescription из simulate, сохраняем запрет внешнего ICE.
    const pc=window.RTCPeerConnection.prototype
    pc.setLocalDescription=Object.getPrototypeOf(pc).setLocalDescription
    test.links=[]
    window.RTCPeerConnection=class extends window.RTCPeerConnection {
      constructor(options) {super(options);test.links.push(this)}
    }
  }
  const media=navigator.mediaDevices, microphone=media.getUserMedia
  function capture(kind,options) {
    const {video,audio}=options
    test.prompts.push({kind,audio,click:navigator.userActivation.isActive,
      height:video.height?.max,fps:video.frameRate?.max})
    const canvas=document.createElement('canvas')
    canvas.width=480
    canvas.height=270
    const ctx=canvas.getContext('2d')
    let tick=0
    function paint() {
      ctx.fillStyle=kind==='camera'?'#19dd19':test.blue?'#1919dd':'#dd1919'
      ctx.fillRect(0,0,480,270)
      ctx.fillStyle='white'
      ctx.fillRect(10+(tick++*13)%440,12,16,16)
    }
    paint()
    const timer=setInterval(paint,80)
    const stream=canvas.captureStream(12)
    const track=stream.getVideoTracks()[0], stop=track.stop.bind(track)
    track.stop=()=>{clearInterval(timer);stop()}
    test.sources.push(track)
    return stream
  }
  media.getDisplayMedia=async options=>capture('screen',options)
  media.getUserMedia=async options=>options.video?capture('camera',options):microphone(options)

  // Проверяем конверт в браузере. Ни ключи, ни содержимое видео в журнал не попадают.
  const request=window.fetch
  const valid=(key,data)=>/^[a-zA-Z0-9+/]{80}$/.test(key) && data.length>=40 && data.length<=60000 &&
    data.length%4===0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(data)
  window.fetch=async (url,options)=>{
    if(test.hold && options?.body?.startsWith?.('voice_status\0') && options.body.endsWith('\0screen')) {
      test.hold=false
      await new Promise(resolve=>{test.announce=resolve})
    }
    if(!options?.body?.startsWith?.('voice_video\0'))return request(url,options)
    const [,channel,session,seq,targets,data,extra]=options.body.split('\0')
    const current=relayTest.joins.at(-1)
    if(channel!==current?.channel || session!==current?.session || extra!==undefined ||
       !Number.isSafeInteger(+seq) || +seq<=test.seq)test.invalid++
    test.seq=+seq
    if(!targets && !data)test.polls++
    else {
      const [to,key,rest]=targets.split(':')
      if(to!==test.peer || rest!==undefined || !valid(key,data))test.invalid++
      test.sent++
    }
    const response=await request(url,options)
    if(!response.ok)return response
    const body=await response.clone().json()
    for(const frame of body.frames) {
      if(String(frame.from)!==test.peer || !Number.isSafeInteger(frame.seq) || !valid(frame.key,frame.data))test.invalid++
      test.received++
    }
    if(test.drop && body.frames.length) {
      test.drop=false
      test.lost++
      body.frames.shift()
      return Response.json(body)
    }
    return response
  }
}

async function user(browser,name,hz,direct=false) {
  const ctx=await browser.newContext({viewport:{width:1360,height:840},reducedMotion:'reduce',serviceWorkers:'block'})
  ctx.setDefaultTimeout(14000)
  await ctx.route('**/*',route=>{
    if(new URL(route.request().url()).origin===host)return route.continue()
    errors.push('Внешний запрос')
    return route.abort()
  })
  await ctx.addInitScript(simulate,hz)
  await ctx.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{async writeText(){}}}))
  const p=await ctx.newPage()
  let staleAudio=0
  p.on('pageerror',err=>errors.push([stage,name,err.name,err.message.slice(0,120)]))
  p.on('response',res=>{
    const op=res.request().postData()?.split('\0',1)[0]
    // Between voice_leave and the next snapshot a listener may send a
    // final audio batch to a departed session. The server must reject it.
    if(leaving && op==='voice_media' && res.status()===400 && ++staleAudio===1) return
    if(res.status()>=400)errors.push([stage,name,op,res.status()])
  })
  await p.goto(host)
  await p.evaluate(syntheticVideo,direct)
  await enter(p.locator('#welcome input[name=name]'),name)
  await p.locator('#home').waitFor()
  await p.click('#start-tools [data-action=audio]')
  await p.fill('#micCues','0')
  await p.keyboard.press('Escape')
  return p
}

async function frame(p,kind,color) {
  await p.waitForFunction(([kind,color])=>{
    const video=document.querySelector('#videos .video-tile:not(.video-self)[data-kind="'+kind+'"] video')
    if(!video?.videoWidth || video.readyState<2 || !video.muted || video.srcObject?.getAudioTracks().length)return false
    const ctx=document.createElement('canvas').getContext('2d')
    ctx.drawImage(video,0,0,1,1)
    const rgb=ctx.getImageData(0,0,1,1).data
    return [0,1,2].every(i=>i===color ? rgb[i]>145 : rgb[i]<85)
  },[kind,color])
}
const stopped=p=>p.waitForFunction(()=>screenTest.sources.length && screenTest.sources.every(t=>t.readyState==='ended'))
const hidden=p=>p.locator('#videos').waitFor({state:'hidden'})
const sent=p=>p.evaluate(()=>screenTest.sent)
async function start(p) {
  const n=await p.evaluate(()=>screenTest.prompts.length)
  await call(p,'screen')
  assert.equal(await p.locator('#screenOptions').count(),0)
  await p.waitForFunction(n=>screenTest.prompts.length>n,n)
  const prompt=await p.evaluate(()=>screenTest.prompts.at(-1))
  assert.equal(prompt.kind,'screen')
  assert.ok(prompt.click && prompt.audio===false)
  assert.ok(prompt.height>0 && prompt.height<=720 && prompt.fps>0 && prompt.fps<=20)
}

async function invite(a,b) {
  await a.click('#people [data-action=invite]')
  await a.click('#dialog [data-action=newInvite]')
  const code=await a.locator('.invite-code input').first().inputValue()
  await a.keyboard.press('Escape')
  await b.click('#home [data-action=join]')
  await enter(b.locator('#edit input[name=name]'),code)
  await b.locator('#channels [data-action=voice]').first().waitFor()
}

async function scenario(browser) {
  const pages=await Promise.all([user(browser,'Алиса',520),user(browser,'Борис',940)])
  const [a,b]=pages
  stage='Потеря части кадра и ожидание ключевого'
  checkFragments(await a.evaluate(fragments,'/screenrelay.js'))
  const sound=()=>Promise.all([output(a,'Борис',940),output(b,'Алиса',520)])
  stage='Вызов через резервное реле'
  await a.click('#home [data-action=create]')
  await enter(a.locator('#edit input[name=name]'),'Студия')
  await invite(a,b)
  await join(a)
  await a.locator('#call [data-action=leave]').waitFor()
  await join(b)
  await Promise.all(pages.map(p=>p.locator('#call .relay-status').filter({hasText:'Через сервер'}).waitFor()))
  const calls=await Promise.all(pages.map(p=>p.evaluate(()=>({
    blocked:relayTest.blocked,session:relayTest.joins[0]?.session,v6:relayTest.joins[0]?.v6,
    enabled:relayTest.videoRelay,devices:screenTest.prompts.length
  }))))
  assert.ok(calls.some(c=>c.blocked) && calls.every(c=>c.v6 && c.enabled && !c.devices))
  for(const [i,p] of pages.entries())await p.evaluate(id=>{screenTest.peer=id},calls[1-i].session)
  await sound()

  stage='Показ экрана без промежуточного выбора качества'
  await a.evaluate(()=>{screenTest.hold=true})
  await start(a)
  await a.waitForFunction(()=>!!screenTest.announce)
  await delay(350)
  assert.equal(await sent(a),0,'Первый ключевой кадр должен дождаться подтверждения показа')
  await a.evaluate(()=>screenTest.announce())
  await frame(b,'screen',0)
  await sound()
  assert.ok(await sent(a)>0)
  assert.equal(await sent(b),0)
  stage='Пауза экрана без остановки голоса и повторного выбора окна'
  await b.locator('#videos .video-view').click()
  await b.locator('dialog.video-focus .view-plus').click()
  await a.locator('#videos .video-pause').click()
  await a.locator('#call [data-action=screen][data-paused=true]').waitFor()
  await b.locator('dialog.video-focus').waitFor({state:'detached'})
  await hidden(b)
  const paused=await sent(a)
  await sound()
  await delay(350)
  assert.equal(await sent(a),paused)
  assert.ok(await a.evaluate(()=>!screenTest.sources[0].enabled && screenTest.sources[0].readyState==='live'))
  await a.locator('#videos .video-pause').click()
  await frame(b,'screen',0)
  assert.equal(await a.evaluate(()=>screenTest.prompts.length),1)
  stage='Потеря видеокадра и восстановление нового изображения'
  await b.evaluate(()=>{screenTest.drop=true})
  await b.waitForFunction(()=>screenTest.lost===1)
  await a.evaluate(()=>{screenTest.blue=true})
  await frame(b,'screen',2)
  await sound()

  stage='Смена источника на камеру, остановка захвата'
  await call(a,'camera')
  await frame(b,'camera',1)
  assert.ok(await a.evaluate(()=>screenTest.sources[0].readyState==='ended' && screenTest.sources[1].readyState==='live'))
  await a.click('#videos .video-stop')
  await Promise.all([stopped(a),hidden(a),hidden(b)])
  const before=await sent(a)
  await sound()

  stage='Обратная трансляция и серверный запрет передачи'
  await start(b)
  await frame(a,'screen',0)
  assert.equal(await sent(a),before)
  const listener=a.locator('#channels .listener').filter({hasText:'Борис'})
  const mute=async pressed=>{
    await listener.click({button:'right'})
    await a.click('#actions [data-action=muteVoice][aria-pressed='+pressed+']')
  }
  await mute(false)
  await Promise.all([stopped(b),hidden(a),hidden(b)])
  const last=await sent(b)
  await mute(true)
  await sound()
  assert.equal(await sent(b),last)
  assert.equal(await b.evaluate(()=>screenTest.prompts.length),1)

  stage='Выход завершает трансляцию и обмен кадрами'
  await start(b)
  await frame(a,'screen',0)
  leaving=true
  await call(b,'leave')
  await Promise.all([stopped(b),hidden(a),hidden(b)])
  await call(a,'leave')
  const final=await Promise.all(pages.map(p=>p.evaluate(()=>({
    invalid:screenTest.invalid,seq:screenTest.seq,polls:screenTest.polls,received:screenTest.received,
    private:screenTest.prompts.every(q=>q.click && q.audio===false),sessions:relayTest.joins.length
  }))))
  await delay(500)
  for(const [i,p] of pages.entries()) {
    const info=final[i]
    assert.ok(info.private && info.polls>0 && info.received>0)
    assert.equal(info.invalid,0)
    assert.equal(info.sessions,1)
    assert.equal(await p.evaluate(()=>screenTest.seq),info.seq)
  }
  assert.deepEqual(errors,[])
  await Promise.all(pages.map(p=>p.context().close()))
  leaving=false
}

async function mixed(browser) {
  stage='Смешанная группа с прямым соединением и резервом'
  const [a,b,c]=await Promise.all([user(browser,'Анна',520,true),user(browser,'Лев',720,true),user(browser,'Яна',940)])
  await a.click('#home [data-action=create]')
  await enter(a.locator('#edit input[name=name]'),'Мастерская')
  await invite(a,b)
  await invite(a,c)
  for(const p of [c,a]) {
    await join(p)
    // The leave button appears while connecting, before the join response.
    await p.waitForFunction(()=>relayTest.joins.length===1)
  }
  const [sender,remote]=await Promise.all([a,c].map(p=>p.evaluate(()=>relayTest.joins[0].session)))
  await c.evaluate(id=>{screenTest.peer=id},sender)
  await a.evaluate(id=>{screenTest.peer=id},remote)
  stage='Новый зритель во время паузы завершает старый захват'
  await a.locator('#call .relay-status').filter({hasText:'Через сервер'}).waitFor()
  await start(a)
  await frame(c,'screen',0)
  await a.click('#videos .video-pause')
  await hidden(c)
  const before=await sent(a)
  await join(b)
  await stopped(a)
  await Promise.all([hidden(a),hidden(b)])
  assert.equal(await sent(a),before)
  assert.equal(await a.evaluate(()=>screenTest.prompts.length),1)
  stage='Смешанная группа с прямым соединением и резервом'
  for(const p of [a,b]) {
    await p.evaluate(id=>{screenTest.peer=id},remote)
    await p.waitForFunction(()=>screenTest.links.some(pc=>pc.connectionState==='connected') &&
      relayTest.posts.some(row=>row.targets.includes(screenTest.peer)))
  }
  stage='Одновременный приём по WebRTC и через реле'
  await call(a,'screen')
  await a.click('#screenStart')
  await Promise.all([frame(b,'screen',0),frame(c,'screen',0)])
  assert.ok(await b.evaluate(()=>{
    const track=document.querySelector('#videos video').srcObject.getVideoTracks()[0]
    return screenTest.links.some(pc=>pc.connectionState==='connected' && pc.getReceivers().some(r=>r.track===track))
  }))
  assert.ok(await c.evaluate(()=>screenTest.received>0 && !screenTest.invalid))
  await a.click('#videos .video-stop')
  await Promise.all([stopped(a),hidden(a),hidden(b),hidden(c)])
  assert.ok(await a.evaluate(()=>screenTest.sent>0 && !screenTest.invalid),'Ключ только для резервного зрителя')
  assert.equal(await b.evaluate(()=>screenTest.seq),0,'Прямой зритель не запрашивает видеореле')
  leaving=true
  await Promise.all([a,b,c].map(p=>call(p,'leave')))
  assert.deepEqual(errors,[])
}

async function main() {
  if(process.argv.includes('--fragments'))return checkFragments(await fragments('../web/screenrelay.js'))
  const browser=await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM||undefined,
    chromiumSandbox:true,args:['--disable-background-networking','--disable-component-update','--disable-sync',
      '--metrics-recording-only','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio']})
  try {
    await scenario(browser)
    await mixed(browser)
    console.log('OK: резервное видео и голос, потеря кадра, смена источника, мут, смешанная группа')
  } finally {await browser.close()}
}
main().catch(e=>{console.error(stage,(e.message.split('\n')[0]+JSON.stringify(errors)).replace(/[a-f0-9]{32,}/gi,'…'));process.exitCode=1})
