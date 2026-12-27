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
  const {publisher,subscriber,voicePressure}=await import(url)
  let emit
  const decoded=[]
  const pressure=[]
  const noop=()=>{}
  const upload=timeline()
  const tx=publisher({kind:'screen'},noop,(_track,_settings,output)=>{
    emit=(id,key,size=64)=>output(new Uint8Array(size).fill(id),key)
    return {adapt:busy=>pressure.push(busy),keyframe:noop,close:noop}
  },upload)
  const rx=subscriber({videoKind:'screen'},noop,noop,noop,()=>({
    push(data,key) {decoded.push([data[0],data.length,key]);return true},
    close:noop, reset:noop
  }))
  const take=()=>tx.take(44500,upload.performance.now())
  function timeline() {
    let now=0,timer
    const clock={
      performance:{now:()=>now},
      setTimeout(run,delay) {return timer={at:now+Math.max(1,Math.ceil(delay)),run}},
      clearTimeout() {timer=null},
      get waiting() {return !!timer}
    }
    clock.advance=end=>{
      while(timer && timer.at<=end) {
        const job=timer
        timer=null
        now=job.at
        job.run()
      }
      now=end
    }
    return clock
  }
  // Replay 30 fps over an irregular delivery clock. Several POSTs may
  // reach the viewer together. No actual sleep, browser timers or network.
  function pacing(fps,batches) {
    const clock=timeline()
    let count=0,largest=0
    const seen=[],arrived=[],gaps=[],waits=[]
    let previous
    const player=subscriber({videoKind:'screen'},noop,noop,noop,()=>({
      push(bytes) {
        const now=clock.performance.now()
        seen.push(bytes[0])
        waits.push(now-arrived[bytes[0]])
        if(previous!==undefined)gaps.push(now-previous)
        previous=now
        return true
      },
      close:noop,reset:noop
    }),clock)
    tx.restart()
    for(const [at,n] of batches) {
      clock.advance(at)
      for(let i=0;i<n;i++) {
        arrived[++count]=at
        emit(count,count===1)
      }
      for(let packet=take();packet;packet=take()) {
        const view=new DataView(packet.buffer,packet.byteOffset,packet.byteLength)
        largest=Math.max(largest,(packet.length-1)/81)
        for(let pos=1;pos<packet.length;pos+=81) {
          // 17-byte header + 64-byte synthetic frame, with a wrapping clock.
          const id=packet[pos+17]
          view.setUint32(pos+5,0xffffff00+Math.round((id-1)*1000/fps))
        }
        player.push(packet)
      }
    }
    clock.advance(1100)
    const result={count,played:seen.length,ordered:seen.every((id,i)=>id===i+1),largest,
      wait:Math.max(...waits),minGap:Math.min(...gaps),maxGap:Math.max(...gaps)}
    emit(41,false)
    emit(42,false)
    player.push(take())
    const waiting=clock.waiting
    player.close()
    result.cancelled=waiting && !clock.waiting
    return result
  }
  function decoderPause() {
    const clock=timeline(),seen=[],missed=[]
    let resume=60
    const player=subscriber({videoKind:'screen'},noop,noop,noop,()=>({
      get busy() {return clock.performance.now()<resume},
      push(bytes,key) {
        if(!key && this.busy) {missed.push(clock.performance.now());return false}
        seen.push([bytes[0],clock.performance.now()])
        return true
      },
      reset:noop,close:noop
    }),clock)
    tx.restart()
    for(let i=1;i<=3;i++)emit(i,i===1)
    player.push(take())
    clock.advance(110)
    resume=Infinity
    emit(4,false)
    player.push(take())
    clock.advance(300)
    emit(5,true)
    player.push(take())
    player.close()
    return {seen,missed}
  }
  function recovery() {
    const clock=timeline(),seen=[]
    let hidden=0
    const player=subscriber({videoKind:'screen'},noop,()=>hidden++,noop,()=>({
      push(bytes) {seen.push(bytes[0]);return true},
      close:noop,reset:noop
    }),clock)
    tx.restart()
    emit(1,true)
    player.push(take())
    // The old image expires between the first and second parts of a new key.
    clock.advance(2910)
    emit(2,true,90000)
    player.push(take())
    clock.advance(3012)
    player.expire(clock.performance.now())
    player.push(take())
    clock.advance(3114)
    player.push(take())
    // The relay can deliver up to six POSTs from a single publisher at once.
    for(let id=3;id<=18;id++) {
      emit(id,id===3 || id===13)
      if((id-2)%4===0)player.push(take())
    }
    clock.advance(3300)
    // A stalled upload has already produced a usable key near the tail.
    for(let id=19;id<=31;id++)emit(id,id===28)
    const packet=take()
    if(packet)player.push(packet)
    clock.advance(3500)
    // An abandoned fragment must not survive the relay retention window.
    emit(32,true,46000)
    player.push(take())
    clock.advance(4600)
    player.expire(clock.performance.now())
    player.push(take())
    // Skip an expired upload, keeping the fresh key already behind it.
    emit(33,false)
    upload.advance(650)
    emit(34,true)
    const fresh=take()
    if(fresh)player.push(fresh)
    // Explicit cancellation must always revoke partial video.
    emit(35,true,46000)
    player.push(take())
    player.reset()
    player.push(take())
    clock.advance(4800)
    const result={seen,hidden}
    player.close()
    return result
  }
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
    const timing=pacing(30,[[0,3],[102,3],[304,6],[393,3],[514,3],[703,6],[783,3],[909,3]])
    const legacy=pacing(20,[[0,2],[102,2],[204,2],[306,2]])
    const recovered=recovery()
    const pause=decoderPause()
    pressure.length=0
    for(let i=0;i<3;i++) {
      for(let n=0;n<5;n++)emit(10,false)
      take()
      tx.adapt(false)
    }
    take()
    tx.adapt(false)
    const backlog=pressure.splice(0)
    for(const low of [true,true,false,true,true,true,false])tx.adapt(false,low)
    tx.adapt(true,false)
    const guard=voicePressure()
    const reserve=(now,rtt,occupied=1,idle=15)=>{
      guard.sample(now,rtt,occupied,idle)
      return guard.active(now)
    }
    const speech=[reserve(0,160),reserve(100,160),reserve(200,225),reserve(300,165),
      reserve(400,230),reserve(500,230),reserve(600,230),reserve(800,160),reserve(1800,160),
      reserve(2000,160,3),reserve(4500,220),reserve(4600,220,1,305)]
    // Include a full-sized stream audio payload in every upload.
    const sizes=[]
    upload.advance(4600)
    emit(11,true,126000)
    for(let i=0;i<6;i++) {
      const now=4600+102*i
      upload.advance(now)
      const packet=tx.take(guard.limit(now)-2563,now)
      if (packet) sizes.push(packet.length-18)
    }
    return {decoded,sentDelta,timing,legacy,backlog,pressure,recovered,pause,speech,sizes}
  } finally {tx.close();rx.close()}
}
function checkFragments(result) {
  assert.deepEqual(result.speech,[false,false,false,false,false,false,true,true,false,true,false,true],
    'Реакция на задержку речи, занятые запросы и восстановление')
  assert.equal(result.sizes.length,6)
  assert.equal(result.sizes.reduce((a,b)=>a+b,0),126000,'Полный опорный кадр при приоритете голоса')
  assert.deepEqual(result.decoded,[[3,64,true],[5,90000,true],[7,64,true]],'Восстановление с ближайшего ключевого кадра')
  assert.equal(result.sentDelta,false,'Не отправлять зависимые кадры после сброса')
  const {count,played,ordered,largest,wait,minGap}=result.timing
  console.log('Резервное видео · %d/%d кадров, очередь до %d мс',played,count,wait)
  assert.ok(ordered && played===count,'Серия кадров не должна сбрасывать декодер')
  assert.ok(wait<=101 && minGap>=8,'Задержка и интервал показа')
  assert.ok(largest<=4,'Совместимость с очередью старых зрителей')
  assert.ok(result.timing.cancelled && result.legacy.cancelled,'Остановка показа отменяет отложенный кадр')
  assert.equal(result.legacy.played,8)
  assert.equal(result.legacy.minGap,50,'Сохранение темпа 20 к/с')
  assert.deepEqual(result.backlog,[false,false,true,false],'Снижение скорости при устойчивом накоплении')
  assert.deepEqual(result.pressure,[false,false,false,false,false,true,false,true],
    'Краткий пик не снижает качество, высокий RTT вызывает немедленную реакцию')
  assert.equal(result.recovered.hidden,1,'Старая картинка исчезает через три секунды')
  assert.deepEqual(result.recovered.seen,[1,2,13,14,15,16,17,18,28,29,30,31,34],
    'Сборка после паузы и сохранение последней цепочки кадров при переполнении')
  assert.deepEqual(result.pause.seen.map(([id])=>id),[1,2,3,5],
    'Краткая перегрузка декодера не должна прерывать показ')
  assert.ok(result.pause.seen[1][1]>=60 && result.pause.seen[2][1]<=100)
  assert.deepEqual(result.pause.missed,[210],'Не ждать декодер дольше 100 мс')
}

// Устанавливается поверх синтетического микрофона и блокировки WebRTC из relay.cjs.
function syntheticVideo(direct) {
  relayTest.cleanStart=true
  const test=window.screenTest={prompts:[],sources:[],sent:0,received:0,polls:0,seq:0,lost:0,invalid:0}
  test.cues=0
  const start=AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start=function(...args) {
    if(this.buffer?.numberOfChannels===2 && Math.round(this.buffer.duration*1000)===280) test.cues++
    return start.apply(this,args)
  }
  test.profiles=[]
  const configure=VideoEncoder.prototype.configure
  VideoEncoder.prototype.configure=function(config) {
    test.profiles.push([config.framerate,config.bitrate])
    return configure.call(this,config)
  }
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

async function user(browser,name,hz,direct=false,cues=0) {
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
  await p.fill('#micCues',String(cues))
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
const selected = p=>p.locator('#screenOptions input[type=radio]:checked').evaluateAll(list=>list.map(i=>+i.value))
async function setQuality(p,height,fps) {
  await p.check('#screenOptions input[name=height][value="'+height+'"]')
  await p.check('#screenOptions input[name=fps][value="'+fps+'"]')
  await p.click('#screenStart')
}
async function start(p,expected=[720,30],settings=expected) {
  const n=await p.evaluate(()=>screenTest.prompts.length)
  await call(p,'screen')
  await p.locator('#screenOptions').waitFor()
  assert.equal(await p.evaluate(()=>screenTest.prompts.length),n)
  for(const [name,values] of [['height',[480,540,720]],['fps',[12,20,30]]]) {
    const options=p.locator('#screenOptions input[name='+name+']')
    assert.deepEqual(await options.evaluateAll(list=>list.map(i=>+i.value)),values)
    assert.ok(await options.first().isVisible())
  }
  assert.deepEqual(await selected(p),expected)
  await setQuality(p,...settings)
  await p.waitForFunction(n=>screenTest.prompts.length>n,n)
  const prompt=await p.evaluate(()=>screenTest.prompts.at(-1))
  assert.equal(prompt.kind,'screen')
  assert.ok(prompt.click && prompt.audio===false)
  assert.deepEqual([prompt.height,prompt.fps],settings)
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
  const pages=await Promise.all([user(browser,'Алиса',520),user(browser,'Борис',940,false,50)])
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

  stage='Отмена настройки до захвата и показ через резерв'
  await call(a,'screen')
  await a.check('#screenOptions input[name=fps][value="12"]')
  await a.keyboard.press('Escape')
  assert.equal(await a.evaluate(()=>screenTest.prompts.length),0)
  await a.evaluate(()=>{screenTest.hold=true})
  await start(a)
  await a.waitForFunction(()=>!!screenTest.announce)
  await delay(350)
  assert.equal(await sent(a),0,'Первый ключевой кадр должен дождаться подтверждения показа')
  await a.evaluate(()=>screenTest.announce())
  await frame(b,'screen',0)
  assert.equal(await b.evaluate(()=>screenTest.cues),1,'Не прозвучал сигнал на резервном соединении')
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

  stage='Выбор качества резервной трансляции без нового захвата'
  let previous=[720,30]
  for(const [height,fps] of [[720,20],[540,12],[720,30],[480,20]]) {
    await a.click('#videos .video-settings')
    assert.deepEqual(await selected(a),previous)
    await setQuality(a,height,fps)
    await a.waitForFunction(f=>screenTest.profiles.at(-1)?.[0]===f,fps)
    if(fps===12)assert.ok(await a.evaluate(()=>screenTest.profiles.at(-1)[1]<=580000))
    await frame(b,'screen',2)
    await a.locator('#videos .video-caption').filter({hasText:height+'p · '+fps+' FPS'}).waitFor()
    previous=[height,fps]
    assert.equal(await a.evaluate(()=>screenTest.prompts.length),1)
  }
  stage='Смена окна на резервном соединении со свёрнутым превью'
  assert.equal(await b.evaluate(()=>screenTest.cues),1,'Настройка качества повторила сигнал')
  await a.locator('#videos .video-fold').click()
  await hidden(a)
  await a.locator('.video-self.folded .video-switch').click()
  await a.waitForFunction(()=>screenTest.sources.length===2 && screenTest.sources[0].readyState==='ended' && screenTest.sources[1].enabled)
  assert.deepEqual(await a.evaluate(()=>[screenTest.prompts[1].height,screenTest.prompts[1].fps]),previous)
  await a.evaluate(()=>{screenTest.blue=false})
  await frame(b,'screen',0)
  assert.ok(await a.locator('.video-self.folded video').evaluate(el=>!el.srcObject))
  await a.locator('.video-self.folded .video-fold').click()
  await a.waitForFunction(()=>{
    const v=document.querySelector('#videos .video-self video')
    return v?.videoWidth && !v.paused && v.srcObject.getVideoTracks()[0]===screenTest.sources[1]
  })
  assert.equal(await a.evaluate(()=>screenTest.prompts.length),2)
  await sound()
  stage='Смена источника на камеру, остановка захвата'
  await call(a,'camera')
  await frame(b,'camera',1)
  assert.ok(await a.evaluate(()=>screenTest.sources[1].readyState==='ended' && screenTest.sources[2].readyState==='live'))
  await a.click('#videos .video-stop')
  await Promise.all([stopped(a),hidden(a),hidden(b)])
  const before=await sent(a)
  await sound()

  stage='Обратная трансляция и серверный запрет передачи'
  await start(b,[720,30],[540,20])
  await frame(a,'screen',0)
  assert.equal(await a.evaluate(()=>screenTest.cues),0,'Сигналы отключены')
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
  await start(b,[540,20])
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
  stage='Показ в пустой комнате до входа первого зрителя через резерв'
  await join(a)
  await a.waitForFunction(()=>relayTest.joins.length===1)
  await a.locator('#call[data-link=waiting] [data-action=screen]').waitFor()
  await call(a,'screen')
  await a.check('#screenOptions input[name=height][value="1440"]')
  await a.check('#screenOptions input[name=fps][value="120"]')
  await a.click('#screenStart')
  await a.waitForFunction(()=>{
    const video=document.querySelector('#videos .video-self video')
    return video?.videoWidth && video.srcObject?.getVideoTracks()[0]===screenTest.sources[0]
  })
  await delay(350)
  assert.ok(await a.evaluate(()=>screenTest.sources[0].readyState==='live' && screenTest.prompts.length===1 &&
    screenTest.prompts[0].click && screenTest.prompts[0].audio===false))
  assert.ok(await a.evaluate(()=>!screenTest.seq && !screenTest.profiles.length),'Без зрителей видео не кодируется и не отправляется')
  const sender=await a.evaluate(()=>relayTest.joins[0].session)
  await c.evaluate(id=>{screenTest.peer=id},sender)
  await join(c)
  await c.waitForFunction(()=>relayTest.joins.length===1)
  const remote=await c.evaluate(()=>relayTest.joins[0].session)
  await a.evaluate(id=>{screenTest.peer=id},remote)
  await a.locator('#call .relay-status').filter({hasText:'Через сервер'}).waitFor()
  await frame(c,'screen',0)
  assert.ok(await c.evaluate(()=>screenTest.received>0 && !screenTest.invalid))
  assert.ok(await a.evaluate(()=>screenTest.profiles.length && screenTest.profiles.every(([fps])=>fps<=30)))
  assert.equal(await a.evaluate(()=>screenTest.prompts.length),1,'Первый зритель видит экран без повторного выбора окна')
  await a.click('#videos .video-settings')
  assert.deepEqual(await selected(a),[720,30])
  await setQuality(a,480,12)
  await a.waitForFunction(()=>screenTest.profiles.at(-1)?.[0]===12)
  stage='Новый зритель во время паузы завершает старый захват'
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
  assert.deepEqual(await selected(a),[1440,120],'Резервная настройка не должна затирать прямую')
  await a.check('#screenOptions input[name=height][value="480"]')
  assert.match(await a.innerText('#screenOptions p'),/480p · 30 FPS/)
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
    console.log('OK: резервное видео и голос, потеря кадра, смена источника, мут, показ в одиночку, смешанная группа')
  } finally {await browser.close()}
}
main().catch(e=>{console.error(stage,(e.message.split('\n')[0]+JSON.stringify(errors)).replace(/[a-f0-9]{32,}/gi,'…'));process.exitCode=1})
