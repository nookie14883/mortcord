// Изолированный Web Audio. Страница и модуль отдаются из памяти, устройства синтетические.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')
const local='http://127.0.0.1:45939/'

async function fixture(browser,html) {
  const page=await browser.newPage()
  await page.route('**/*',route=>{
    const url=route.request().url()
    if(url===local) return route.fulfill({contentType:'text/html',body:html})
    for(const file of ['mic.js','audio.js','icons.js']) {
      if(url===local+file) return route.fulfill({contentType:'text/javascript',path:path.join(__dirname,'../web',file)})
    }
    return route.abort()
  })
  await page.goto(local)
  return page
}

async function checkMeter(browser) {
  const page=await fixture(browser,'<!doctype html><div id="transmission"></div><dialog id="dialog"></dialog>')
  await page.emulateMedia({reducedMotion:'reduce'})
  for (const file of ['style.css','settings.css','audio.css']) {
    await page.addStyleTag({path:path.join(__dirname,'../web',file)})
  }
  await page.clock.install({time:new Date('2026-01-01T00:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'))
  await page.evaluate(async()=>{
    const {audioControls}=await import('/audio.js')
    const dialog=document.querySelector('dialog')
    // Виртуальный экран 200 Гц. Считаем чтения данных и изменения реального DOM.
    window.requestAnimationFrame=callback=>setTimeout(()=>callback(performance.now()),5)
    window.counts={level:0,status:0,writes:0}
    window.db=-100
    const mic={
      settings:{mode:'voice',key:'F8',gain:100,threshold:-45,noise:true,tone:'natural'},
      speaking:false,canRoute:true,devices:async()=>[],press(){},
      async configure(patch) {this.dismissReport();Object.assign(this.settings,patch)},
      dismissReport(){this.testReport=null;this.canReplay=false},
      async replay(){this.testPhase='playing'},
      get level(){counts.level++;return db},
      get transmitting(){counts.status++;return true},
      testPhase:'',get testing(){return !!this.testPhase},testProgress:0,
      async test(enable){this.testPhase=enable?'recording':''}
    }
    window.voice={mic,sounds:{volume:75,setVolume(){}},setVolume(){},channelId:null,connecting:false}
    window.chrome ??= {}
    window.chrome.webview=Object.assign(new EventTarget(),{postMessage(){}})
    window.nativeWindow=data=>chrome.webview.dispatchEvent(new MessageEvent('message',{data:'window:'+data}))
    window.ui=audioControls(voice,dialog,(title,html)=>{
      dialog.innerHTML='<header><h2>'+title+'</h2><button class="icon">×</button></header>'+html
      dialog.showModal()
    })
    ui.show()
    const observer=new MutationObserver(records=>{counts.writes+=records.length})
    for(const el of document.querySelectorAll('.mic-readout,#transmission'))
      observer.observe(el,{subtree:true,childList:true,attributes:true,characterData:true})
    window.hidden=value=>{
      Object.defineProperty(document,'hidden',{configurable:true,value})
      document.dispatchEvent(new Event('visibilitychange'))
    }
  })
  async function measure() {
    await page.evaluate(()=>{window.counts={level:0,status:0,writes:0}})
    await page.clock.runFor(1000)
    return page.evaluate(()=>counts)
  }
  const idle={level:0,status:0,writes:0}
  assert.deepEqual(await measure(),idle)
  const fits=()=>page.locator('#dialog').evaluate(el=>el.clientHeight>=el.scrollHeight && el.clientWidth>=el.scrollWidth)
  assert.ok(await fits(),'Настройки не помещаются на экране 1280 × 720')
  assert.deepEqual(await page.locator('[data-mode]').evaluateAll(list=>list.map(b=>b.dataset.mode)),['voice','ptt'])
  const click=id=>page.evaluate(id=>document.querySelector(id).click(),id)
  assert.equal(await page.inputValue('#micTone'),'natural')
  assert.ok(await page.isHidden('#micReplay'))
  const tones=['natural','lower','higher']
  assert.deepEqual(await page.locator('#micTone option').evaluateAll(list=>list.map(o=>o.value)),tones)
  for (const tone of tones) {
    await page.selectOption('#micTone',tone)
    assert.equal(await page.evaluate(()=>voice.mic.settings.tone),tone)
    assert.ok(await page.getAttribute('#micTone','title'))
  }
  assert.equal(await page.locator('#micNeural,#micMouse,#micEcho').count(),0)
  assert.equal(await page.locator('.mic-filters [role=switch]').count(),1)
  assert.ok(await page.getByRole('switch',{name:'Шумоподавление',exact:true}).isChecked())
  assert.match(await page.textContent('#noiseHint'),/Эхо.*клавиатура.*мыши/)
  const details=page.getByRole('button',{name:'Параметры шумоподавления'})
  assert.ok(await details.isVisible() && await page.isHidden('#noiseDetails'))
  await details.focus()
  await page.keyboard.press('Enter')
  assert.equal(await details.getAttribute('aria-expanded'),'true')
  assert.ok(await page.isVisible('#noiseAccess'))
  assert.ok(!await page.evaluate(()=>voice.mic.settings.mouseAccess))
  assert.ok(await fits(),'Раскрытые параметры не помещаются на экране 1280 × 720')
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(()=>document.activeElement.id),'micNoise')
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(()=>document.activeElement.id),'noiseAccess')
  await page.keyboard.press('Enter')
  assert.ok(await page.isHidden('#noiseDetails'))
  assert.ok(await page.evaluate(()=>voice.mic.settings.mouseAccess))
  assert.match(await page.textContent('#noiseHint'),/во всех окнах/)
  await click('#micNoise')
  assert.equal(await page.evaluate(()=>voice.mic.settings.noise),false)
  await click('#noiseInfo')
  assert.equal(await page.textContent('#noiseAccess'),'Отозвать')
  await click('#noiseAccess')
  assert.ok(!await page.evaluate(()=>voice.mic.settings.mouseAccess))
  assert.equal(await page.evaluate(()=>document.activeElement.id),'micNoise')
  await page.selectOption('#micTone','lower')
  assert.equal(await page.evaluate(()=>voice.mic.settings.tone),'lower')
  await click('label[for=micNoise]')
  assert.ok(await page.evaluate(()=>voice.mic.settings.noise))
  assert.ok(!await page.evaluate(()=>voice.mic.settings.mouseAccess))
  await click('#noiseInfo')
  await click('#noiseAccess')
  await click('#micNoise')
  await click('#micReset')
  assert.ok(await page.isChecked('#micNoise'))
  assert.ok(!await page.evaluate(()=>voice.mic.settings.mouseAccess))
  await click('#noiseInfo')
  await page.evaluate(()=>{voice.mic.krisp=true;navigator.mediaDevices.dispatchEvent(new Event('devicechange'))})
  await page.waitForSelector('#micKrisp')
  for(const id of ['#micNoise','#noiseInfo','#noiseAccess','#micAgc']) assert.ok(await page.isHidden(id))
  await page.evaluate(()=>{voice.mic.krisp=false;navigator.mediaDevices.dispatchEvent(new Event('devicechange'))})
  await page.waitForSelector('#noiseInfo')
  assert.ok(await page.isHidden('#noiseDetails'))
  assert.equal(await page.evaluate(()=>'neural' in voice.mic.settings),false)
  assert.equal(await page.inputValue('#micTone'),'natural')
  await click('[data-mode=ptt]')
  assert.ok(await fits(),'Настройки рации не помещаются на экране 1280 × 720')
  await click('#noiseInfo')
  assert.ok(await fits(),'Доступ к нажатиям не помещается при включённой рации')
  await click('#noiseInfo')
  await page.evaluate(()=>{voice.mic.canReplay=true;voice.mic.testReport={text:'Громкость в норме.'};ui.sync()})
  assert.ok(await page.isVisible('#micReplay'))
  assert.ok(await fits(),'Кнопка повтора не помещается на экране 1280 × 720')
  await click('#micReplay')
  assert.equal(await page.textContent('#micTest'),'Остановить')
  assert.ok(await page.isHidden('#micReplay'))
  await click('#micTest')
  assert.ok(await page.isVisible('#micReplay'))
  await page.evaluate(()=>navigator.mediaDevices.dispatchEvent(new Event('devicechange')))
  assert.ok(await page.isHidden('#micReplay'))
  await click('[data-mode=voice]')
  await click('#micCalibrate')
  for (const id of ['#micGain','#micThreshold','#micAgc']) assert.equal(await page.isVisible(id),false)
  await page.setViewportSize({width:380,height:760})
  assert.ok(await fits(),'Настройки с автокалибровкой помещаются при ширине 380')
  await page.setViewportSize({width:1280,height:720})
  await page.evaluate(()=>{voice.mic.calibration={gain:4,threshold:-41};ui.sync()})
  assert.equal(await page.textContent('#autoHint'),'Порог -37 дБ · Усиление +4 дБ')
  assert.equal(await page.locator('#micGate').evaluate(el=>el.style.left),'63%')
  await click('[data-mode=ptt]')
  assert.equal(await page.textContent('#autoHint'),'Усиление +4 дБ')
  assert.equal(await page.isVisible('#micKey'),true)
  await page.setViewportSize({width:340,height:360})
  await page.selectOption('#micTone','higher')
  assert.equal(await page.evaluate(()=>voice.mic.settings.tone),'higher')
  assert.ok(await page.locator('#micTone').evaluate(el=>el.clientWidth>=el.scrollWidth))
  const capture=()=>page.locator('#micKey').evaluate(button=>{button.focus();button.click()})
  await capture()
  assert.ok(await page.locator('#dialog').evaluate(el=>el.clientWidth>=el.scrollWidth),'Горизонтальная прокрутка на узком экране')
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(()=>document.activeElement.id),'micGlobal')
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(()=>document.activeElement.id),'micCalibrate')
  await capture()
  await page.keyboard.press('Control+KeyZ')
  assert.equal(await page.textContent('#micKey'),'F8')
  await capture()
  await page.keyboard.press('ArrowDown')
  assert.match(await page.textContent('#pttHint'),/F1–F12/)
  await page.keyboard.press('Escape')
  assert.equal(await page.getAttribute('#micKey','aria-pressed'),'false')
  assert.ok(await page.isVisible('#micPanel'))
  await capture()
  await page.locator('#micCalibrate').evaluate(el=>el.focus())
  await page.keyboard.press('F9')
  assert.equal(await page.textContent('#micKey'),'F8')
  await page.evaluate(()=>{
    document.querySelector('#dialog').scrollTop=0
    voice.mic.test=async()=>{throw new Error('Нет доступа к микрофону')}
  })
  await click('#micTest')
  assert.equal(await page.textContent('#micError'),'Нет доступа к микрофону')
  assert.ok(await page.locator('#micError').evaluate(el=>{
    const box=el.getBoundingClientRect(), panel=el.closest('dialog').getBoundingClientRect()
    return box.top>=panel.top && box.bottom<=panel.bottom
  }),'Ошибка проверки ушла под прокрутку')
  await page.evaluate(()=>{voice.mic.test=async function(enable){this.testPhase=enable?'recording':''}})
  await page.setViewportSize({width:1280,height:720})
  await click('#micCalibrate')
  assert.equal(await page.isVisible('#micGain'),true)
  assert.equal(await page.isVisible('#micThreshold'),false)
  await click('[data-mode=voice]')
  assert.equal(await page.isVisible('#micThreshold'),true)
  await page.fill('#micGain','0')
  assert.ok(await page.isDisabled('#micTest'))
  assert.match(await page.textContent('#micHint'),/выше 0 %/)
  await click('#readGain')
  assert.equal(await page.inputValue('#micGain'),'100')
  assert.equal(await page.evaluate(()=>voice.mic.settings.gain),100)
  await page.fill('#micGain','0')
  await click('#micCalibrate')
  assert.ok(await page.isEnabled('#micTest'))
  await click('#micCalibrate')
  await page.fill('#micGain','100')
  await page.evaluate(()=>{voice.channelId=7;window.db=-32;ui.sync()})
  const stable=await measure()
  assert.ok(stable.level>=20 && stable.level<=30)
  assert.equal(stable.writes,0)
  assert.equal(await page.textContent('#micStatus'),'Ожидание голоса')
  assert.equal(await page.locator('#micMeter.sending').count(),0)
  await page.evaluate(()=>{window.db=-22;voice.mic.speaking=true})
  await page.clock.runFor(50)
  assert.equal(await page.textContent('#micLevel'),'-22 дБ')
  assert.ok(await page.locator('#transmission.speaking').count())
  assert.equal(await page.textContent('#micStatus'),'Передача голоса')
  assert.equal(await page.locator('#micMeter.sending').count(),1)
  await page.evaluate(()=>{voice.link='waiting';ui.sync()})
  assert.equal(await page.textContent('#micStatus'),'Вы одни в канале')
  assert.equal(await page.locator('#micMeter.sending').count(),0)
  await page.evaluate(()=>{voice.link='partial';ui.sync()})
  assert.equal(await page.textContent('#micStatus'),'Связь не со всеми')
  assert.equal(await page.locator('#micMeter.sending').count(),1)
  await page.evaluate(()=>{voice.link='ready';ui.sync()})
  await page.evaluate(()=>nativeWindow('background'))
  assert.deepEqual(await measure(),idle)
  await page.evaluate(()=>{window.db=-39;nativeWindow('foreground')})
  assert.equal(await page.textContent('#micLevel'),'-39 дБ')
  await page.evaluate(()=>hidden(true))
  assert.deepEqual(await measure(),idle)
  await page.evaluate(()=>{window.db=-45;hidden(false)})
  assert.equal(await page.textContent('#micLevel'),'-45 дБ')
  await page.evaluate(()=>{voice.muted=true;window.db=-100;ui.sync()})
  assert.equal(await page.locator('#micMeter.sending').count(),0)
  assert.deepEqual(await measure(),idle)
  await page.evaluate(()=>{document.querySelector('#micTest').click();window.db=-27})
  for (const id of ['#micNoise','#noiseInfo','#micTone']) assert.ok(await page.isDisabled(id))
  await page.evaluate(()=>{voice.mic.switching=true;ui.sync()})
  assert.ok(await page.isEnabled('#micTest'),'Во время подключения должна работать отмена пробы')
  await page.evaluate(()=>{voice.mic.switching=false;ui.sync()})
  await page.clock.runFor(50)
  assert.equal(await page.textContent('#micLevel'),'-27 дБ')
  await page.evaluate(()=>{voice.mic.testPhase='playing';voice.mic.testProgress=0.5})
  await page.clock.runFor(50)
  assert.equal(await page.locator('#micProgress').evaluate(el=>el.value),0.5)
  const ignored=await page.evaluate(async()=>{
    const {checkSilence}=await import('/mic.js')
    const phrase=Array.from({length:86},(_,i)=>i>=20 && i<52?-34:-54)
    const manual={mode:'voice',threshold:-20}
    Object.assign(voice.mic.settings,manual)
    voice.mic.testReport=checkSilence(phrase,manual)
    voice.mic.testPhase=''
    window.db=-100
    const flat=value=>phrase.map(()=>value)
    return [
      checkSilence(flat(-100),manual),checkSilence(flat(-35),manual),
      checkSilence(phrase.map((v,i)=>i===17?-22:-65),manual),
      checkSilence(phrase.map((v,i)=>i%4?-65:-30),manual),
      checkSilence(phrase.map(v=>Math.max(v,-41)),manual),
      checkSilence(phrase,{...manual,calibrate:true}),
      checkSilence(phrase,{...manual,mode:'ptt'})
    ].every(r=>!r.threshold && !r.text.includes('порог'))
  })
  assert.ok(ignored,'Не предлагать снижение порога для шума, щелчков, рации или автокалибровки')
  await page.clock.runFor(50)
  assert.equal(await page.textContent('#micFix'),'Снизить порог до -40 дБ')
  assert.equal(await page.evaluate(()=>voice.mic.settings.threshold),-20)
  await click('#micFix')
  assert.equal(await page.inputValue('#micThreshold'),'-40')
  assert.equal(await page.inputValue('#micGain'),'100')
  assert.ok(await page.isHidden('#micFix'))
  assert.deepEqual(await measure(),idle)
  console.log('OK: на 200 Гц за секунду при постоянном уровне',stable.level,'чтений, 0 записей. В простое и фоне нет опроса')
  await page.evaluate(()=>{
    voice.mic.canReplay=true
    document.querySelector('dialog').close()
    voice.muted=false
    Object.assign(voice.mic.settings,{mode:'ptt',key:'F10'})
    window.transmissions=0
    voice.mic.press=on=>{if(on) transmissions++}
    ui.sync()
  })
  assert.ok(await page.evaluate(()=>!voice.mic.canReplay),'Проба осталась после закрытия настроек')
  await page.keyboard.press('Shift+F10')
  assert.equal(await page.evaluate(()=>transmissions),0,'Меню не должно включать рацию')
  await page.keyboard.press('F10')
  assert.equal(await page.evaluate(()=>transmissions),1)
  await page.keyboard.up('F10')
  // Смена выхода может завершиться уже после закрытия панели.
  await page.evaluate(()=>{
    voice.mic.outputId='headset'
    voice.mic.setOutput=()=>new Promise(resolve=>{window.finishOutput=resolve})
    voice.mic.settings.mouseAccess=true
    ui.show()
    document.querySelector('#noiseInfo').click()
    document.querySelector('#micReset').click()
  })
  assert.ok(await page.isHidden('#noiseDetails'))
  await page.evaluate(()=>{
    const dialog=document.querySelector('dialog')
    dialog.close()
    dialog.replaceChildren()
    finishOutput()
  })
  assert.equal(await page.evaluate(()=>voice.mic.settings.mouseAccess),false)
  await page.close()
}

// Настоящий процессор в OfflineAudioContext. Никаких записей, разрешений или устройств.
async function checkFilter(browser,rate,neural=false) {
  const page=await fixture(browser,'<p>Аудиотест</p>')
  const result=await page.evaluate(async ({rate,neural}) => {
    const url=URL.createObjectURL(await (await fetch('/mic.js')).blob())
    const length=rate*3
    let ms=0, rendered=0
    async function render(input,noise,calibrate=false,automatic=true) {
      const ctx=new OfflineAudioContext(1,length,rate)
      await ctx.audioWorklet.addModule(url)
      // Offline rendering can finish before port messages arrive.
      const source=ctx.createBufferSource(), node=new AudioWorkletNode(ctx,'mortcord-mic',{
        processorOptions:{reset:true,enabled:true,automatic,gain:1,gainDb:0,threshold:-45,noise,calibrate,neural},
      })
      let processorError
      node.onprocessorerror = e => { processorError = e.message || 'Ошибка AudioWorklet' }
      source.buffer=ctx.createBuffer(1,length,rate)
      source.buffer.copyToChannel(input,0)
      source.connect(node).connect(ctx.destination)
      source.start()
      const start=performance.now()
      const buffer=await ctx.startRendering()
      if (noise) { ms+=performance.now()-start; rendered+=buffer.duration }
      if (processorError) throw Error(processorError)
      return buffer.getChannelData(0)
    }
    function rms(samples,start,end,reference) {
      let sum=0
      for (let i=Math.round(rate*start); i<Math.round(rate*end); i++) {
        sum+=(samples[i]-(reference?.[i]||0))**2
      }
      return Math.sqrt(sum/((end-start)*rate))
    }
    const clean=new Float32Array(length), adapt=new Float32Array(length)
    let seed=123, room=0
    const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
    const sine=hz=>Math.sin(2*Math.PI*hz)
    for(let i=0;i<length;i++) {
      const t=i/rate, phase=t*(121+11*t)
      // Переменный основной тон и гармоники речи, пауза перед первой гласной.
      if (t>=.7 && t<2) clean[i]=(.08+.024*sine(3*t))*(sine(phase)+.42*sine(3*phase)+.25*sine(8*phase))
      room=.85*room+.15*random()
      adapt[i]=t<.65 ? room*.08 : t<.9 ? 0 : sine(phase)*(t<1.9?.018:.45)
    }
    const mixed=clean.slice()
    // Удары и отпускания клавиш с затухающим низким резонансом, в тишине и поверх речи.
    for (const start of [.08,.12,.19,.3,.44,.51,.92,1.28,1.7]) {
      for(let j=0;j<rate*.025;j++) {
        const t=j/rate
        mixed[Math.round(start*rate)+j]+=.65*random()*Math.exp(-t*520)+.12*sine(710*t)*Math.exp(-t*220)
      }
    }
    const baseline=await render(mixed,false), filtered=await render(mixed,true)
    const speech=await render(clean,true), auto=await render(adapt,true,true)
    // Низкочастотный фон вентилятора выше ручного порога, гул и шипение.
    // В рации тракт открыт, так что закрытие порога не улучшит измерение.
    const fan=new Float32Array(length), both=new Float32Array(length), soft=new Float32Array(length)
    for(let i=0;i<length;i++) {
      room=.984*room+.016*random()
      fan[i]=room*.15+.006*sine(54*i/rate)+.001*random()
      both[i]=fan[i]+clean[i]
      soft[i]=clean[i]*.16
    }
    const floor=await render(fan,true), held=await render(fan,true,false,false)
    const noisy=await render(both,true), quiet=await render(soft,true)
    const mixedQuiet=await render(soft.map((x,i)=>x+fan[i]*.4),true)
    // Быстрый набор. Два разных затухающих корпуса, стук вниз и отпускание.
    const keys=new Float32Array(length)
    for (let k=0;k<23;k++) {
      const start=Math.round((.09+k*.122+.016*random())*rate)
      const hz=470+180*random(), level=.12+.036*random()
      for (let j=0;j<rate*.084;j++) {
        const t=j/rate
        keys[start+j]+=level*(sine(hz*t)*Math.exp(-t*82)+.72*sine(1720*t)*Math.exp(-t*133)+
          1.5*random()*Math.exp(-t*435))
        if (t>.046) keys[start+j]+=(.06*sine(2830*t)+.18*random())*Math.exp(-295*(t-.046))
      }
    }
    // Удары с двумя резонансами в полосе 1,5–2,4 кГц на фоне около −48 дБ.
    // Открытая рация исключает ложное улучшение за счёт порога активации.
    async function checkPercussion() {
      let state=719, air=0
      const noise=()=>((state=Math.imul(state,1664525)+1013904223>>>0)/2147483648)-1
      const board=new Float32Array(length)
      for(let i=0;i<length;i++) {
        air=.976*air+.024*noise()
        board[i]=.052*air+.0009*noise()+.003*sine(71*i/rate)
      }
      for(let at=.24;at<2.8;at+=.137+.029*noise()) {
        const hz=1710+163*noise(), low=430+142*noise(), start=Math.round(at*rate)
        for(let j=0;j<rate*.10;j++) {
          const t=j/rate
          board[start+j]+=.054*sine(hz*t)*Math.exp(-45*t)+.028*sine(1.28*hz*t)*Math.exp(-88*t)+
            .014*sine(low*t)*Math.exp(-85*t)+.024*noise()*Math.exp(-410*t)
        }
      }
      const only=await render(board,true,true), held=await render(board,true,false,false)
      const mixed=await render(board.map((x,i)=>x+clean[i]),true)
      return {deskOnly:rms(only,0,2.95),deskHeld:rms(held,0,2.95),deskMix:rms(mixed,.8,2,speech)}
    }
    const percussion=neural ? await checkPercussion() : {}

    const typing=await render(keys,true), radio=await render(keys,true,false,false)
    const automatic=await render(keys,true,true)
    const desk=await render(keys.map((x,i)=>x+fan[i]*.35),true,true)
    const talk=await render(clean.map((x,i)=>x+keys[i]),true)
    // Меняется фон комнаты, затем после громкой фразы собеседник говорит тихо.
    const change=fan.map((x,i)=>{
      const t=i/rate, voice=sine(180*t)+.32*sine(540*t)+.2*sine(1080*t)
      return x*(t<.45?.15:t<1.6?1.6:.6)+voice*(t>=1&&t<1.6?.46:t>=1.8&&t<2.8?.017:0)
    })
    const adjusted=await render(change,true,true)
    const loudRoom=await render(fan.map(x=>8*x),true,true)
    // Ускорение вентилятора, гул с плавающей частотой и долгий звон корпуса
    // клавиатуры. Независимый шумовой фон для сравнения с тихой речью.
    async function checkRoomNoise() {
      const ramp=new Float32Array(length), motor=new Float32Array(length), clicks=new Float32Array(length)
      const blend=new Float32Array(length), reference=new Float32Array(length)
      const single=new Float32Array(length), conversation=new Float32Array(length)
      const strike=(x,d)=>.21*x*Math.exp(-460*d)+.088*sine(460*d)*Math.exp(-51*d)+.07*sine(1620*d)*Math.exp(-121*d)
      let state=421, slow=0, fast=0
      for(let i=0;i<length;i++) {
        const t=i/rate, x=((state=Math.imul(state,1664525)+1013904223>>>0)/2147483648)-1
        slow=.982*slow+.018*x
        fast=.86*fast+.14*x
        const air=slow*.085+fast*.009+.0007*x, rise=Math.max(0,Math.min(1,(t-.6)/.32))
        ramp[i]=air*(.26+rise*(2.3+.6*sine(1.14*t)+.45*sine(4.5*t)))
        const rpm=172*t+.37*sine(1.31*t)
        const hum=.009*(sine(rpm)+.34*sine(2*rpm)+.11*sine(3*rpm))
        motor[i]=air*.22+hum*(.32+.8*rise)
        const key=(t-.66)%.165
        clicks[i]=.22*air+(t<=.66?0:strike(x,key))
        single[i]=air*(.67+.12*sine(.46*t)+.06*sine(1.37*t))+(t>2.5 && t<=2.65?strike(x,t-2.5):0)
        const p=t*139+3.1*sine(t*.78)+1.2*sine(t*2.7)
        if(t>1.5) reference[i]=.017*(.82+.15*sine(4*t)+.06*sine(6.7*t))*
          (sine(p)+.31*sine(2*p)+.24*sine(4*p)+.17*sine(11*p))
        blend[i]=air*.32+hum*(.8+.12*sine(t*.8))+reference[i]
        // Если гул возвращается между двумя фразами, важно закрыть
        // передачу в паузе и сохранить первые 65 мс следующего слова.
        const word=(t>1 && t<1.46) || (t>2.14 && t<2.77)
        conversation[i]=blend[i]-reference[i]+(word ? .017*(sine(135*t)+.4*sine(405*t)+.22*sine(1215*t)) : 0)
      }
      const speech=await render(blend,true,true)
      const dialogue=await render(conversation,true,true)
      // При тишине периодический фон около −55 дБ раньше сам опускал
      // порог до своего уровня. Следующая тихая фраза должна пройти.
      const distant=await render(reference.map((_,i)=>{
        const t=i/rate, p=156*t+.7*sine(1.5*t)
        const level=t<.6 ? 0 : t<1.6 ? .0023 : .006
        return level*(sine(p)+.42*sine(3*p)+.19*sine(9*p)+.14*sine(14*p))
      }),true,true)
      const delay=Math.round(.04*rate)
      let cross=0, ref=0, energy=0
      for(let i=Math.round(rate*1.5);i<rate*2.9;i++) {
        const y=speech[i+delay]
        cross+=reference[i]*y
        ref+=reference[i]**2
        energy+=y*y
      }
      return {
        fanRamp:rms(await render(ramp,true,true),.6,2.95),
        motor:rms(await render(motor,true,true),.7,2.95),
        keyRing:rms(await render(clicks,true,true),.6,2.95),
        singleKey:rms(await render(single,true,true),2.45,2.95),
        motorGap:rms(dialogue,1.8,2.1), motorStart:rms(dialogue,2.18,2.245),
        distant:rms(distant,.65,1.55), nearby:rms(distant,1.7,2.3),
        motorVoice:cross/ref, motorMatch:cross/Math.sqrt(energy*ref||1),
      }
    }
    const roomNoise=await checkRoomNoise()

    // Приглушённый микрофоном удар, длинный звон корпуса и отпускание
    // через 41–73 мс. Периодический хвост не должен открывать микрофон.
    async function checkMechanical() {
      let state=8123, air=0, key=0
      const noise=()=>((state=Math.imul(state,1664525)+1013904223>>>0)/2147483648)-1
      const board=new Float32Array(length)
      for(let i=0;i<length;i++) {
        air=.98*air+.02*noise()
        board[i]=.023*air+.0006*noise()+.001*sine(50*i/rate)
      }
      for(let at=.14;at<2.8;at+=.117+.027*noise()) {
        const hz=(key++%5===1?290:516)+21*noise(), level=.93+.21*noise()
        for(const up of [false,true]) {
          const start=Math.round((at+(up ? .057+.016*noise() : 0))*rate)
          let x=0
          for(let j=0;j<rate*.105;j++) {
            const t=j/rate
            x=.63*x+.37*noise()
            board[start+j]+=level*(up ? .47 : 1)*(.18*x*Math.exp(-460*t)+.066*sine(hz*t)*Math.exp(-40*t)+
              .026*sine(1320*t)*Math.exp(-108*t)+.019*sine((up?3200:2570)*t)*Math.exp(-174*t))
          }
        }
      }
      const only=await render(board,true,true)
      const mixed=await render(board.map((x,i)=>x+clean[i]),true,true)
      // Первые 120 мс гласной на фоне продолжающейся печати.
      let cross=0, ref=0, energy=0
      for(let i=Math.round(rate*.7);i<rate*.82;i++) {
        const y=mixed[i+Math.round(.04*rate)]
        cross+=clean[i]*y
        ref+=clean[i]**2
        energy+=y*y
      }
      return {mechanical:rms(only,0,2.95),keyOnset:cross/ref,keyMatch:cross/Math.sqrt(energy*ref||1)}
    }
    const mechanical=neural ? await checkMechanical() : {}

    // Условные «ш» и «с» до появления основного тона. Полосовой шум
    // с плавным фронтом, затем гласная. Считаем долю исходного сигнала
    // в первых 65 мс, чтобы громкий фон не выдавать за сохранённую речь.
    function bandNoise(hz,pole) {
      const a=2*pole*Math.cos(2*Math.PI*hz/rate)
      let prev=0, prev2=0, last=0, last2=0
      return () => {
        const x=random(), y=.09*(x-last2)+a*prev-pole*pole*prev2
        last2=last; last=x; prev2=prev; prev=y
        return y
      }
    }
    async function initial(hz,level,calibrate,afterLoud=false) {
      const input=clean.slice(), consonant=new Float32Array(length)
      const noise=bandNoise(hz,.91)
      for (let i=0;i<length;i++) {
        const t=i/rate, y=noise()
        const envelope=Math.max(0,Math.min(1,(t-.61)/.012,(.704-t)/.012))
        consonant[i]=level*envelope*y
        const lead=afterLoud ? (t>.05 && t<.24 ? .5*sine(171*t) : 0) : (t<.42?keys[i]:0)
        input[i]+=consonant[i]+fan[i]*.2+lead
      }
      const voice=await render(input,true,calibrate)
      let cross=0, energy=0, ref=0
      for (let i=Math.round(rate*.655);i<rate*.72;i++) {
        const expected=consonant[i-Math.round(.04*rate)]
        cross+=expected*voice[i]
        energy+=voice[i]**2
        ref+=expected**2
      }
      return {gain:cross/ref,match:cross/Math.sqrt(energy*ref||1)}
    }
    const sh=await initial(3800,.05,false), hiss=await initial(6100,.026,true)
    const below=await initial(3800,.009,false)
    const steady=await render(fan.map(x=>x*.4+random()*.035),true,true)
    // Удар и более тихий щелчок отпускания на непрерывной речи.
    // Сравниваем с выходом того же процессора на чистой фразе.
    const clacks=clean.slice()
    for(let k=0;k<8;k++) {
      const start=Math.round((.816+k*.145)*rate)
      for (let j=0;j<rate*.06;j++) {
        const t=j/rate
        clacks[start+j]+=(.72*random()+.10*sine(3300*t))*Math.exp(-t*480)
          +.15*sine((470+k*41)*t)*Math.exp(-t*140)
        if (t>.036) clacks[start+j]+=(.24*random()+.07*sine(2150*t))*Math.exp(-330*(t-.036))
      }
    }
    const hammered=await render(clacks,true)
    // Уровень и фаза основной частоты баса в смеси с сетевым гулом.
    // Начало тона и окно измерения разделены паузой для оценки фона.
    const bass=clean.map((_,i)=>{
      const t=i/rate
      return t<.7||t>=2.1 ? 0 : .04*(sine(84*t)+.46*sine(168*t)+.22*sine(420*t))
    })
    const low=await render(bass,true)
    async function mains(hz) {
      const tone=bass.map((_,i)=>.05*sine(hz*i/rate+.31))
      const only=await render(tone,true,true)
      const blend=await render(bass.map((x,i)=>x+tone[i]),true)
      const held=await render(tone,true,false,false)
      return [rms(only,0,2.9),rms(blend,.9,2,low),rms(held,.5,2.9)]
    }
    const hum50=await mains(50), hum60=await mains(60)
    const stopped=await render(bass.map((_,i)=>i<rate*.875 ? .6*sine(60*i/rate+.17) : 0),true,false,false)
    const vibration=clean.map((_,i)=>.05*sine(19*i/rate)+.032*sine(34*i/rate))
    const tremor=await render(vibration,true,true)
    const shaking=await render(clean.map((x,i)=>x+vibration[i]),true)
    // Громкая фраза, полсекунды на вдох с фоном и клавишами, затем ответ.
    // Время измеряем от выхода с учётом уже существующего буфера 40 мс.
    const phrase=(t,level)=>{
      const phase=t*(148+3*t)
      return level*(sine(phase)+.43*sine(3*phase)+.24*sine(7*phase))
    }
    async function reply(level,pause) {
      const start=1+pause
      const input=fan.map((x,i)=>{
        const t=i/rate, typing=t>1.3 && t<start-.07
        const voice=t>=.2 && t<1 ? .46 : t>=start && t<start+.88 ? level : 0
        return x*.11+phrase(t,voice)+(typing?keys[i]:0)
      })
      const audio=await render(input,true,true), at=start+.04
      let cross=0, energy=0, ref=0
      for (let i=Math.round(rate*at);i<rate*(at+.12);i++) {
        const expected=phrase(i/rate-.04,level)
        cross+=expected*audio[i]
        energy+=audio[i]**2
        ref+=expected**2
      }
      return {first:rms(audio,at,at+.12),late:rms(audio,at+.64,at+.86),
        match:cross/Math.sqrt(energy*ref||1),gap:pause?rms(audio,1.34,start):0}
    }
    const answer=await reply(.012,.5), direct=await reply(.012,0), repeat=await reply(.46,.5)
    const softStart=await initial(6100,.026,true,true)
    // У низкого голоса между короткими импульсами есть провалы энергии.
    // Проверяем амплитуду исходной волны в начале и в середине гласной.
    const pulses=clean.map((_,i)=>{
      const t=i/rate, phase=t*(88+2*t)
      if (t<.7 || t>=2) return 0
      let sample=0
      for (let k=1;k<=12;k++) sample+=.012*sine(k*phase)
      return sample
    })
    const lowVoice=await render(pulses,true)
    function pulseGain(start,end) {
      let cross=0,ref=0
      for(let i=Math.round(rate*start);i<rate*end;i++) {
        cross+=lowVoice[i+Math.round(.04*rate)]*pulses[i]
        ref+=pulses[i]**2
      }
      return cross/ref
    }
    // При быстром наборе слабый хвост предыдущей клавиши может дать
    // ложное совпадение периода прямо перед следующим нажатием.
    const rapid=new Float32Array(length)
    for(let k=0;k<28;k++) {
      const start=Math.round((.15+k*.089)*rate)
      for(let j=0;j<rate*.085;j++) {
        const t=j/rate
        rapid[start+j]+=.07*sine(530*t)*Math.exp(-85*t)+.03*sine(1750*t)*Math.exp(-155*t)+
          .1*random()*Math.exp(-375*t)+(t>.049?.058*random()*Math.exp(-350*(t-.049)):0)
      }
    }
    const rapidKeys=await render(rapid,true,true)
    const startSh=await initial(2700,.064,true)
    // У длительного шипения после тишины то же начало, что у «ш».
    // Если гласной нет, оно не должно продлевать передачу.
    const hissNoise=bandNoise(2700,.98)
    const air=clean.map((_,i)=>.057*hissNoise()*Math.max(0,Math.min(1,(i/rate-.51)/.015)))
    const newHiss=await render(air,true,true)
    // Быстрый набор и ровный фон без длинных пауз между нажатиями.
    // Тихие шипящие попадают прямо на удары клавиш.
    let keySeed=4142, airState=0
    const noiseSample=()=>((keySeed=Math.imul(keySeed,1664525)+1013904223>>>0)/2147483648)-1
    const keyboard=new Float32Array(length)
    for(let i=0;i<length;i++) {
      airState=.977*airState+.023*noiseSample()
      keyboard[i]=.047*airState+.002*noiseSample()+.004*sine(50*i/rate)+.002*sine(140*i/rate)
    }
    for(let at=.15;at<2.8;at+=.127+noiseSample()*.04) {
      for(let j=0;j<rate*.085;j++){
        const t=j/rate
        keyboard[Math.round(at*rate)+j]+=.07*sine(530*t)*Math.exp(-85*t)+.03*sine(1750*t)*Math.exp(-155*t)+
          .1*noiseSample()*Math.exp(-375*t)+(t>.049?.058*noiseSample()*Math.exp(-350*(t-.049)):0)
      }
    }
    const shNoise=bandNoise(4100,.91)
    const syllable=keyboard.map((_,i)=>{
      const t=i/rate
      const x=.08*shNoise()
      return t<1 || t>=2.6 || (t-1)%.18>.10 ? 0 : x*(.8+.2*sine(t*4))
    })
    // В рации тракт открыт. Отдельно проверяем фон, амплитуду и сходство
    // с чистой речью, чтобы тишина сама по себе не считалась улучшением.
    const tapping=await render(keyboard,true,false,false)
    // Короткое начало следующего слова через 300 мс после гласной.
    // Щелчки перед фразой дают автокалибровке профиль клавиатуры.
    const counting=keyboard.map((x,i)=>{
      const t=i/rate
      if(t<.78) return x
      if(t>=.88 && t<1.28) return .064*sine(t*184)
      if(t>=1.58 && t<1.6) return .008*sine(t*1800)
      if(t>=1.645 && t<1.85) return .044*sine(t*198)
      if(t>=2.5 && t<2.515) return .004*sine(t*1800)
      return 0
    })
    const words=await render(counting,true,true)
    const combined=await render(keyboard.map((x,i)=>x+syllable[i]),true,false,false)
    // Тихое «с» до первой гласной во время печати. Меряем долю сигнала
    // по чистому образцу, чтобы громкая клавиша не могла пройти за речь.
    seed=772
    const softNoise=bandNoise(5500,.94)
    const first=keyboard.map((_,i)=>{
      const t=i/rate
      return .028*softNoise()*Math.max(0,Math.min(1,(t-.86)/.014,(.973-t)/.014))
    })
    const firstWord=await render(keyboard.map((x,i)=>x+first[i]+
      (i/rate>.98 && i/rate<1.27 ? .028*sine(172*i/rate) : 0)),true,true)
    let firstPower=0, firstSignal=0
    for(let i=Math.round(rate*.876);i<rate*.954;i++) {
      firstPower+=first[i]**2
      firstSignal+=first[i]*firstWord[i+Math.round(.04*rate)]
    }
    let hissPower=0, mixPower=0, common=0
    for(let i=Math.round(rate*1.1);i<rate*2.56;i++){
      const sample=combined[i+Math.round(.04*rate)]
      hissPower+=syllable[i]**2
      mixPower+=sample**2
      common+=sample*syllable[i]
    }
    // Measure the keyboard component during speech in 10 ms slices.
    // Project the known clean consonant out of both signals first.
    let leak=0, taps=0
    for(let start=Math.round(rate*1.1);start<rate*2.55;start+=rate/100){
      let voice=0, noise=0, cross=0, spoken=0, typed=0
      for(let i=start;i<start+rate/100;i++){
        const y=combined[i+Math.round(.04*rate)]
        voice+=syllable[i]**2
        noise+=keyboard[i]**2
        cross+=keyboard[i]*syllable[i]
        spoken+=y*syllable[i]
        typed+=y*keyboard[i]
      }
      if(voice<.005 || noise<.005) continue
      const key=noise-cross*cross/voice
      taps+=key
      leak+=(typed-cross*spoken/voice)**2/key
    }
    let sin=0,cos=0
    for(let i=rate;i<2*rate;i++) {
      const phase=84*(i/rate-.04)
      sin+=low[i]*sine(phase)
      cos+=low[i]*sine(phase+.25)
    }
    let peakError=0
    for(let i=Math.round(rate*.8);i<rate*2;i++)
      peakError=Math.max(peakError,Math.abs(hammered[i]-speech[i]))
    // Убедиться, что восстановлена именно фраза, а не только усилен шум.
    let cross=0, signal=0, target=0
    for (let i=Math.round(rate*1.9); i<rate*2.8; i++) {
      const t=i/rate-.04
      const expected=sine(180*t)+.32*sine(540*t)+.2*sine(1080*t)
      cross+=adjusted[i]*expected
      signal+=adjusted[i]**2
      target+=expected**2
    }
    URL.revokeObjectURL(url)
    return {
      clicks:rms(baseline,0,.68), residual:rms(filtered,0,.68),
      speech:rms(speech,.74,2), onset:rms(speech,.74,.77),
      mixed:rms(baseline,.8,2,speech), reduced:rms(filtered,.8,2,speech),
      room:rms(auto,.4,.65), quiet:rms(auto,1.6,1.9), loud:rms(auto,2.4,2.95),
      fan:rms(fan,.7,2.8), paused:rms(floor,.7,2.8), held:rms(held,.7,2.8),
      underVoice:rms(noisy,.8,2,speech), soft:rms(quiet,.8,2), reference:rms(soft,.76,1.96),
      quietError:rms(quiet,.8,2,speech.map(x=>x*.16)), msPerSecond:ms/rendered,
      softInFan:rms(mixedQuiet,.8,2), softError:rms(mixedQuiet,.8,2,quiet),
      keys:rms(keys,0,2.9), typing:rms(typing,0,2.9), radio:rms(radio,0,2.9),
      autoTyping:rms(automatic,0,2.9), desk:rms(desk,.4,2.9),
      typingVoice:rms(talk,.8,2,speech), newRoom:rms(adjusted,.75,1),
      ...roomNoise,
      ...mechanical,
      ...percussion,
      afterLoud:rms(adjusted,1.9,2.15), settled:rms(adjusted,2.5,2.8),
      loudRoom:rms(loudRoom,.8,2.9), similarity:cross/Math.sqrt(signal*target||1),
      sh:sh.gain, shMatch:sh.match, hiss:hiss.gain, hissMatch:hiss.match,
      below:below.gain, steady:rms(steady,0,2.9),
      clacks:rms(hammered,.8,2,speech), peakError,
      hum50:hum50[0],voice50:hum50[1],ptt50:hum50[2],
      hum60:hum60[0],voice60:hum60[1],ptt60:hum60[2],
      tremor:rms(tremor,0,2.9), vibration:rms(shaking,.85,2,speech),
      bassGain:2*sin/(rate*.04),phase:Math.atan2(cos,sin),
      humTail:rms(stopped,.915,1.1),
      answer:answer.first, answerEnd:answer.late, answerMatch:answer.match, answerGap:answer.gap,
      direct:direct.first, repeat:repeat.first, repeatEnd:repeat.late,
      softStart:softStart.gain, softMatch:softStart.match,
      lowStart:pulseGain(.7,.81),lowBody:pulseGain(.81,2),
      rapidKeys:rms(rapidKeys,0,2.95),startSh:startSh.gain,matchSh:startSh.match,
      newHiss:rms(newHiss,.83,2.95),
      tapping:rms(tapping,1.14,2.60),retained:common/hissPower,
      withKeys:common/Math.sqrt(hissPower*mixPower||1),
      keyLeak:Math.sqrt(leak/taps),
      quietS:firstSignal/firstPower,beforeS:rms(firstWord,0,.84),
      nextWord:rms(words,1.62,1.64),afterWords:rms(words,2.4,2.85),
    }
  },{rate,neural})
  console.log(neural?'Neural RMS':'RMS',rate,Object.fromEntries(Object.entries(result).map(([k,v])=>[k,+v.toFixed(5)])))
  assert.ok(result.clicks>.005 && result.residual<.00001,'Щелчки открыли микрофон')
  assert.ok(result.lowStart>.8 && result.lowBody>.94,'Паузы между импульсами низкого голоса закрыли микрофон')
  assert.ok(result.rapidKeys<.00005,'Хвост предыдущего нажатия пропускает клавиши')
  assert.ok(result.startSh>.7 && result.matchSh>.86,'Теряется низкая шипящая в начале фразы')
  assert.ok(result.newHiss<.00005,'Резкое появление шипящего фона удерживает передачу')
  assert.ok(result.tapping<.0008,'Повторные удары клавиш и шум комнаты слышны в рации')
  assert.ok(result.retained>.74 && result.withKeys>.77,'Фильтр искажает шипящие поверх стука клавиатуры')
  if(neural) assert.ok(result.keyLeak < (rate===44100 ? .17 : .21),'Стук клавиш проходит поверх согласных')
  if(neural) assert.ok(result.quietS>.6 && result.beforeS<.00005,'Слышны клавиши или потеряно начало тихой фразы')
  assert.ok(result.nextWord>.007 && result.afterWords<.00005,'Потеряно начало следующего слова или передача не завершилась')
  assert.ok(result.onset>.02 && result.speech>.05,'Потеряно начало фразы или голос')
  assert.ok(result.reduced<result.mixed*.15,'Щелчки поверх речи почти не ослаблены')
  assert.ok(result.paused<.00005 && result.held<result.fan*.2,'Постоянный фон в паузе или на рации')
  assert.ok(result.underVoice<result.fan*.75,'Фон поверх речи или искажения голоса')
  assert.ok(result.quietError<result.reference*.05,'Потеря тихой речи')
  assert.ok(result.softInFan>result.reference*.8 && result.softError<result.reference*.4,'Потеря тихой речи на фоне вентилятора')
  assert.ok(result.room<.001 && result.quiet>.02 && result.loud>.06 && result.loud<.13,'Адаптация к фону и громкости')
  assert.ok(result.typing<.00005 && result.radio<result.keys*.13,'Набор и отпускание клавиш в паузе или на рации')
  assert.ok(result.autoTyping<.00005 && result.desk<.00005,'Клавиатура открывает микрофон при автокалибровке')
  assert.ok(result.typingVoice<result.keys*.38,'Резонанс клавиатуры во время разговора')
  assert.ok(result.newRoom<.001 && result.loudRoom<.001,'Изменившийся фон открывает передачу')
  assert.ok(result.fanRamp<.00005,'Разгон вентилятора принят за речь')
  assert.ok(result.motor<.00005,'Автокалибровка усиливает гул мотора')
  assert.ok(result.keyRing<.00005,'Затухающий звон клавиатуры открывает микрофон')
  if(neural) {
    assert.ok(result.mechanical<.00005,'При отпускании механических клавиш открывается микрофон')
    assert.ok(result.keyOnset>.75 && result.keyMatch>.86,'Во время печати пропало начало гласной')
    assert.ok(result.deskOnly<.0006 && result.deskHeld<.0016,'Звон клавиш слышен в паузах или на рации')
    assert.ok(result.deskMix<.0057,'Искажение голоса или остаточный звон клавиш поверх речи')
  }
  assert.ok(result.singleKey<.00005,'Первое нажатие клавиши на фоне вентилятора открывает микрофон')
  assert.ok(result.motorGap<.00005 && result.motorStart>.01,'Гул в паузе или пропущенное начало второй фразы')
  assert.ok(result.distant<.00005 && result.nearby>.005,'Слабый фон меняет порог или пропущена тихая фраза')
  assert.ok(result.motorVoice>.85 && result.motorMatch>.84,'Тихая речь теряется на фоне мотора')
  assert.ok(result.afterLoud>.008 && result.settled>.016 && result.similarity>.8,'После громкой фразы пропала тихая речь')
  assert.ok(result.shMatch>.93 && result.hissMatch>.93,'Обрезано начало шипящей или свистящей согласной')
  assert.ok([result.sh,result.hiss].every(g=>g>.9 && g<1.1),'Искажение уровня начальной согласной')
  assert.ok(result.below===0 && result.steady<.00005,'Обойдён ручной порог или постоянный шум открыл передачу')
  assert.ok(result.held<result.fan*.1,'Фон в рации ослаблен менее чем на 20 дБ')
  assert.ok(result.clacks<.004 && result.peakError<.05,'Щелчок отпускания клавиши поверх речи')
  assert.ok(result.reduced<.00091,'Искажение гармоник гласной во время сильного удара')
  assert.ok(!result.hum50 && !result.hum60 && !result.tremor,'Гул или дрожание открыли микрофон')
  assert.ok(result.ptt50<.0001 && result.ptt60<.0001 && result.humTail<.0001,'Гул в рации или после остановки')
  assert.ok(result.voice50<.003 && result.voice60<.003 && result.vibration<.004,'Гул или дрожание перекрывают речь')
  assert.ok(Math.abs(result.bassGain-1)<.01 && Math.abs(result.phase)<.01,'Искажён низкий голос')
  assert.ok(result.answer>.012 && result.answer>result.answerEnd*.72 && result.answerMatch>.92,
    'Ослаблено начало тихого ответа после паузы')
  assert.ok(result.direct>.0065 && result.softStart>.7 && result.softMatch>.95,
    'Ослаблен переход к тихой речи или начальная согласная')
  assert.ok(result.answerGap<.00005 && Math.abs(result.repeat/result.repeatEnd-1)<.06,
    'Автонастройка подняла щелчки в паузе или повторную громкую фразу')
  await page.close()
  return result
}

async function checkInputClipping(browser) {
  const page=await fixture(browser,'<p>Проверка уровня входа</p>')
  const results=await page.evaluate(async()=>{
    const url=URL.createObjectURL(await (await fetch('/mic.js')).blob())
    const cases=[]
    for (const rate of [44100,48000]) {
      for (const kind of ['clean','click','gain','clipped']) {
        const n=3*rate, ctx=new OfflineAudioContext(1,n,rate)
        await ctx.audioWorklet.addModule(url)
        const source=ctx.createBufferSource(), gain=kind==='gain'?2:.1
        const node=new AudioWorkletNode(ctx,'mortcord-mic',{processorOptions:{
          reset:true,enabled:true,testing:true,automatic:false,noise:kind==='clipped',
          gain,gainDb:20*Math.log10(gain),threshold:-45,clip:new Float32Array(n)
        }})
        const clip=new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>reject(Error('Не получен результат проверки входа')),3000)
          node.port.onmessage=({data})=>{
            if(!data.clip)return
            clearTimeout(timer)
            resolve([data.inputClipped,data.hot>0])
          }
        })
        source.buffer=ctx.createBuffer(1,n,rate)
        const samples=source.buffer.getChannelData(0)
        for(let i=0;i<n;i++) {
          const wave=Math.sin(2*Math.PI*180*i/rate)
          samples[i]=kind==='clipped'?Math.max(-1,Math.min(.999969,1.3*wave)):
            kind==='click'?(i<rate*.006?1:0):kind==='gain'?.7*wave:wave
        }
        source.connect(node).connect(ctx.destination)
        source.start()
        const output=await ctx.startRendering()
        if(output.getChannelData(0).some(x=>x!==0))throw Error('Проверка попала в канал')
        cases.push(await clip)
      }
    }
    URL.revokeObjectURL(url)
    return cases
  })
  const expected=[[false,false],[false,false],[false,true],[true,false]]
  assert.deepEqual(results,[...expected,...expected])
  await page.close()
}

// Virtual endpoints exercise both the real worklet and the native bridge.
// No system microphone or mouse state is read.
async function checkAssist(browser) {
  const page=await fixture(browser,'<button>Test</button>')
  await page.click('button')
  await page.exposeFunction('clickHere',()=>page.mouse.click(15,15))
  await page.evaluate(async()=>{
    const check=(v,msg)=>{if(!v) throw Error(msg)}
    const wait=async predicate=>{
      const until=performance.now()+3500
      while(!predicate()) {
        if(performance.now()>until) throw Error('Не дождались '+predicate.toString())
        await new Promise(r=>setTimeout(r,20))
      }
    }
    const requests=[], pulses=[], grants=[]
    const host=Object.assign(new EventTarget(),{postMessage(s){requests.push(s)}})
    window.chrome??={}
    window.chrome.webview=host
    const send=data=>host.dispatchEvent(new MessageEvent('message',{data}))
    const arm=()=>requests.at(-1)?.startsWith('mouse:on:')
    let config,raw,options,processorPort
    const defaultLabel='Default - Krisp Microphone'
    const post=MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage=function(message,...rest){
      if(typeof message?.gainDb==='number'){
        config=message
        processorPort=this
      }
      if(message?.pulse!==undefined)pulses.push(message)
      return post.call(this,message,...rest)
    }
    const devices=[
      {kind:'audioinput',deviceId:'usb',label:'USB NotKrisp'},
      {kind:'audioinput',deviceId:'virtual',label:'Микрофон (Krisp Audio)'},
      {kind:'audiooutput',deviceId:'speakers',label:'Krisp Speaker'},
    ]
    navigator.mediaDevices.enumerateDevices=async()=>devices
    const audio=new AudioContext({sampleRate:48000})
    const osc=audio.createOscillator()
    osc.start()
    navigator.mediaDevices.getUserMedia=async ({audio:constraints})=>{
      options=constraints
      const target=audio.createMediaStreamDestination()
      osc.connect(target)
      raw=target.stream.getAudioTracks()[0]
      const name=devices.find(d=>d.deviceId===constraints.deviceId?.exact)?.label??defaultLabel
      Object.defineProperty(raw,'label',{value:name})
      raw.applyConstraints=async opts=>{grants.push(opts)}
      return target.stream
    }
    const url=URL.createObjectURL(await (await fetch('/mic.js')).blob())
    const {createMic}=await import(url)
    for(const [saved,noise,access] of [
      [{noise:false,echo:true,mouse:true},false,true],
      [{noise:true,echo:false,mouse:false},true,false],
      [{mouse:'true'},true,false],
      [{mouse:true,mouseAccess:false},true,false],
    ]) {
      localStorage.setItem('prior.mic',JSON.stringify(saved))
      const prefs=createMic('prior.',()=>false,()=>{}).mic.settings
      check(prefs.noise===noise && prefs.mouseAccess===access,'Перенос настроек')
      check(!('echo' in prefs) && !('mouse' in prefs),'Независимые фильтры прежней версии')
    }
    const ctl=createMic('hint-test',()=>false,err=>{throw Error(err)})
    const {mic}=ctl
    await mic.devices()
    await mic.configure({deviceId:'usb',agc:true})
    await ctl.start()
    ctl.allow(true)
    await wait(()=>ctl.ready)
    check(config.neural && config.mouse && !config.mouseAccess && options.noiseSuppression &&
      options.echoCancellation && !requests.length,'Шумоподавление без глобальных событий')
    window.dispatchEvent(new MouseEvent('mousedown'))
    check(!pulses.length,'Искусственное нажатие')
    await clickHere()
    check(pulses.length===2 && !requests.length && pulses.every(p=>Object.keys(p).sort().join()==='epoch,pulse'),
      'Локальный щелчок должен передавать только время и номер сеанса')
    pulses.length=0
    await mic.configure({mouseAccess:true})
    await wait(arm)
    await clickHere()
    check(!pulses.length && config.mouseAccess,'Двойная метка внутри приложения')
    const command=requests.at(-1)
    await wait(()=>requests.filter(s=>s===command).length>=2)
    const prefix='mouse:pulse:'+command.slice('mouse:on:'.length)+':'
    send(prefix+'1')
    send(prefix+(Date.now()-300))
    send(prefix+(Date.now()+300))
    send(prefix+Date.now()+':4')
    send('mouse:pulse:0:'+Date.now())
    check(!pulses.length,'Принята неверная метка')
    send(prefix+Date.now())
    check(pulses.length===1 && Object.keys(pulses[0]).sort().join()==='epoch,pulse','Формат метки')
    const stale={epoch:config.epoch,level:-80,open:false,speaking:false,audioTime:-1}
    processorPort.dispatchEvent(new MessageEvent('message',{data:stale}))
    check(requests.at(-1)==='mouse:off','Просроченный отчёт продлил опрос')
    await wait(arm)
    send(prefix+Date.now())
    check(requests.at(-1)!==command && pulses.length===1,'Старая сессия после задержки аудио')
    ctl.allow(false)
    send(prefix+Date.now())
    check(!config.mouse && !config.enabled && requests.at(-1)==='mouse:off' && pulses.length===1,'Мут')
    ctl.allow(true)
    await wait(arm)
    send(prefix+Date.now())
    check(requests.at(-1)!==command && pulses.length===1,'Метка пережила сброс')
    await mic.test(true)
    check(config.testing && !config.mouse && !arm(),'Самопроверка')
    await mic.test(false)
    await wait(arm)
    await mic.configure({deviceId:'virtual'})
    check(mic.krisp && !options.noiseSuppression && !options.echoCancellation && !options.autoGainControl &&
      !config.noise && !config.neural && !config.mouse && !arm(),'Двойная обработка Krisp')
    check(mic.settings.noise && mic.settings.mouseAccess && mic.settings.agc,'Затёрты настройки обычного микрофона')
    await mic.configure({deviceId:''})
    check(mic.krisp && grants.length===1 && !grants[0].noiseSuppression && !grants[0].echoCancellation &&
      !grants[0].autoGainControl && !config.neural && !arm(),'Krisp по умолчанию')
    await mic.configure({deviceId:'usb'})
    await wait(arm)
    check(!mic.krisp && options.noiseSuppression && options.echoCancellation && options.autoGainControl &&
      config.neural && config.mouse,'Не восстановился локальный фильтр')
    await mic.configure({mode:'ptt'})
    check(!config.enabled && !arm(),'Рация закрыта')
    mic.press(true)
    await wait(arm)
    mic.press(false)
    check(!arm() && !config.mouse,'Рация отпущена')
    await mic.configure({mode:'voice'})
    await wait(arm)
    await mic.configure({noise:false})
    await clickHere()
    check(!config.mouse && !config.mouseAccess && !config.neural && !config.noise && !arm() &&
      !options.noiseSuppression && !options.echoCancellation && pulses.length===1,'Шумоподавление отключено')
    await mic.configure({noise:true})
    await wait(arm)
    const device=raw
    await mic.configure({mouseAccess:false})
    check(!arm() && config.mouse && !config.mouseAccess && device===raw,'Отзыв доступа без перезапуска')
    await clickHere()
    check(pulses.length===3,'Локальные нажатия после отзыва доступа')
    ctl.allow(false)
    await clickHere()
    check(pulses.length===3,'Щелчок при выключенном микрофоне')
    ctl.allow(true)
    await mic.test(true)
    await clickHere()
    check(pulses.length===3,'Щелчок во время пробы')
    await mic.test(false)
    await mic.configure({mouseAccess:true})
    await wait(arm)
    ctl.stop()
    check(!arm() && raw.readyState==='ended','Выход из звонка')
    const count=requests.length
    await ctl.listen()
    await clickHere()
    check(pulses.length===3,'Щелчок в режиме слушателя')
    check(!arm() && requests.length===count,'Вход слушателем')
    ctl.stop()
    osc.stop()
    await audio.close()
    URL.revokeObjectURL(url)
  })
  await page.close()
}

async function main() {
  const browser = await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM || undefined, chromiumSandbox:true,
    args:['--use-fake-device-for-media-stream','--disable-background-networking','--disable-sync','--metrics-recording-only']
  })
  try {
    if (process.argv.includes('--dsp')) {
      for (const rate of [44100,48000]) await checkFilter(browser,rate,process.argv.includes('--neural'))
      return
    }
    await checkMeter(browser)
    await checkAssist(browser)
    await checkInputClipping(browser)
    for (const rate of [44100,48000]) {
      const standard=await checkFilter(browser,rate)
      const neural=await checkFilter(browser,rate,true)
      assert.ok(neural.held<standard.held*.6 && neural.tapping<standard.tapping*.6,
        'В режиме рации нейрофильтр должен уменьшать шум вентилятора и повторных нажатий')
      assert.ok(neural.retained>standard.retained*.94 && neural.hissMatch>.98,
        'Нейрофильтр слишком сильно подавляет шипящие')
    }
    const page=await fixture(browser,'<button>Test</button>')
    await page.click('button')
    await page.evaluate(async () => {
      // Playwright не перехватывает загрузку модуля самим AudioWorklet.
      const local = URL.createObjectURL(await (await fetch('/mic.js')).blob())
      const {createMic} = await import(local)
      // Simulate a device whose preferred rate differs from the voice graph.
      const context = new AudioContext({sampleRate:44100})
      window.playbacks = []
      window.captures = 0
      let previous
      const start = AudioBufferSourceNode.prototype.start
      AudioBufferSourceNode.prototype.start = function (...args) {
        window.playbackContext = this.context
        const samples = this.buffer.getChannelData(0)
        const playback = {duration:this.buffer.duration, peak:samples.reduce((m,n) => Math.max(m,Math.abs(n)),0)}
        playback.repeat=previous===this.buffer
        previous=this.buffer
        this.addEventListener('ended', () => { playback.done=true })
        playbacks.push(playback)
        return start.apply(this,args)
      }
      const tone = context.createOscillator(), gain = context.createGain()
      gain.gain.value = 0.1
      tone.connect(gain)
      tone.start()
      navigator.mediaDevices.getUserMedia = async ({audio}) => {
        window.captures++
        if (audio.deviceId?.exact === 'missing') throw new DOMException('missing','NotFoundError')
        window.hardwareAgc = audio.autoGainControl
        const out = context.createMediaStreamDestination()
        gain.connect(out)
        window.raw = out.stream.getAudioTracks()[0]
        if (window.defer) await new Promise(resolve => { window.complete = resolve })
        return out.stream
      }
      const create = () => createMic('test.', () => false, message => { throw new Error(message) })
      const post=MessagePort.prototype.postMessage
      MessagePort.prototype.postMessage=function(data,...args) {
        if (typeof data?.gainDb==='number') {
          window.micConfig={neural:data.neural,tone:data.tone,testing:data.testing,reset:data.reset}
        }
        return post.call(this,data,...args)
      }
      for(const tone of ['studio','broadcast','soft','focus','warm','clear','unknown']) {
        localStorage.setItem('test.mic',JSON.stringify({mode:'open',neural:false,tone}))
        if (create().mic.settings.tone!=='natural') throw Error('Legacy tone changed pitch')
      }
      const ctl = create()
      Object.assign(window,{ctl, mic:ctl.mic, context, create, gain})
      await ctl.mic.test(true,true)
    })
    const wait = predicate => page.waitForFunction(predicate,null,{timeout:6500}).catch(error=>{
      throw new Error(predicate.toString()+' — '+error.message)
    })
    assert.equal(await page.evaluate(()=>mic.settings.mode),'voice')
    assert.equal(await page.evaluate(()=>ctl.context.sampleRate),48000)
    assert.deepEqual(await page.evaluate(()=>micConfig),{neural:true,tone:'natural',testing:true,reset:true})
    await wait(() => mic.testing && mic.level > -30 && !mic.transmitting && !mic.speaking)
    await wait(() => mic.testPhase==='playing' && raw.readyState==='ended')
    assert.ok(await page.evaluate(() => playbacks[0].duration===3 && playbacks[0].peak>0.05 && playbacks[0].peak<0.06))
    await wait(()=>!mic.testing && mic.canReplay && mic.canCompare && playbackContext.state==='closed')
    await page.evaluate(async()=>{
      for(const tone of ['lower','higher','natural']) {
        await mic.configure({tone})
        if(!mic.canReplay || !mic.canCompare || captures!==1) throw Error('Смене тембра нужна новая запись')
      }
    })
    await page.evaluate(()=>mic.replay())
    assert.ok(await page.evaluate(()=>playbacks[1].repeat && captures===1 && raw.readyState==='ended'))
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await wait(() => !mic.testing && playbackContext.state==='closed')
    assert.ok(await page.evaluate(()=>!mic.canReplay && !mic.canCompare))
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
    assert.equal(await page.evaluate(()=>ctl.context.sampleRate),48000)
    for (const tone of ['lower','higher','natural']) {
      assert.ok(await page.evaluate(async tone=>{
        const before=captures
        await mic.configure({tone})
        return captures===before && micConfig.tone===tone && create().mic.settings.tone===tone
      },tone))
    }
    const changed=await page.evaluate(async()=>{
      const original=raw
      await mic.configure({tone:'lower'})
      const live=micConfig, saved=create().mic.settings
      await mic.test(true)
      const preview=micConfig, privateTest=!sent.enabled
      await mic.test(false)
      await mic.configure({neural:false,tone:'natural'})
      return {live,preview,privateTest,same:raw===original,neural:Object.hasOwn(saved,'neural'),tone:saved.tone}
    })
    assert.deepEqual(changed,{
      live:{neural:true,tone:'lower',testing:false,reset:false},
      preview:{neural:true,tone:'lower',testing:true,reset:true},
      privateTest:true,same:true,neural:false,tone:'lower'
    })
    await page.evaluate(() => mic.configure({threshold:-15}))
    await wait(() => !mic.transmitting && !mic.speaking && amplitude() < 0.001)
    await page.evaluate(() => mic.test(true))
    await wait(() => !mic.testing && !!mic.testWarning)
    assert.ok(await page.evaluate(()=>!mic.testReport),'Постоянный тон не должен менять порог')
    await page.evaluate(()=>{
      const now=context.currentTime
      for (const [at,value] of [[0,.002],[.6,.1],[1.35,.002],[2.25,.1]]) {
        gain.gain.setValueAtTime(value,now+at)
      }
      return mic.test(true)
    })
    await wait(()=>!mic.testing && !!mic.testReport?.threshold)
    assert.ok(await page.evaluate(()=>{
      gain.gain.cancelScheduledValues(0)
      gain.gain.value=.1
      return mic.settings.threshold===-15 && mic.testReport.threshold>=-32 && mic.testReport.threshold<=-26
    }))
    assert.equal(await page.evaluate(() => playbacks.length),2)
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
    await page.evaluate(() => mic.configure({mode:'voice',threshold:-45,gain:0}))
    await wait(() => !raw.enabled && !sent.enabled)
    await page.evaluate(() => mic.configure({gain:50,deviceId:'second'}))
    await wait(() => mic.transmitting && mic.speaking && amplitude() > 0.04 && amplitude() < 0.065)
    await page.evaluate(() => mic.test(true,true))
    await wait(() => !sent.enabled && !mic.transmitting && !mic.speaking && amplitude() < 0.001)
    await wait(() => mic.testPhase==='playing' && !raw.enabled && !sent.enabled)
    assert.ok(await page.evaluate(() => playbacks[2].peak>0.025 && playbacks[2].peak<0.03))
    await wait(() => playbacks[2].done && !mic.testing && sent.enabled && mic.transmitting)
    assert.ok(await page.evaluate(async()=>{
      const before=captures
      await mic.replay()
      return captures===before && playbacks[3].repeat && !raw.enabled && !sent.enabled
    }))
    await wait(()=>mic.testing && amplitude()<.001)
    await wait(()=>playbacks[3].done && !mic.testing && sent.enabled && mic.transmitting)
    await page.evaluate(async()=>{
      await mic.replay()
      ctl.allow(false)
      await mic.test(false)
    })
    await page.waitForTimeout(500)
    assert.ok(await page.evaluate(()=>!raw.enabled && !sent.enabled && mic.canReplay))
    const compared=await page.evaluate(async()=>{
      const n=captures
      await mic.configure({tone:'higher'})
      if(!mic.canReplay || !mic.canCompare) return false
      await mic.replay()
      const privateClip=mic.testing && !sent.enabled && !raw.enabled && captures===n && !playbacks.at(-1).repeat
      await mic.test(false)
      return privateClip
    })
    assert.ok(compared,'Сравнение включает микрофон или повторяет прежний тембр')
    await page.evaluate(()=>mic.configure({tone:'natural'}))
    assert.ok(await page.evaluate(()=>mic.canReplay))
    await page.evaluate(()=>mic.configure({gain:50}))
    assert.ok(await page.evaluate(()=>!mic.canReplay))
    await page.evaluate(async () => { ctl.allow(false); await mic.test(true) })
    await wait(() => mic.testPhase==='recording' && mic.level > -40 && !sent.enabled)
    await page.evaluate(() => mic.test(false))
    await page.waitForTimeout(500)
    assert.equal(await page.evaluate(() => !raw.enabled && !sent.enabled && !mic.transmitting),true)
    await page.evaluate(() => ctl.allow(true))
    await page.evaluate(() => { gain.gain.value = 0 })
    await wait(() => !mic.transmitting && !mic.speaking && amplitude() < 0.001)
    await page.evaluate(() => { gain.gain.value = 0.1 })
    await wait(() => mic.speaking)
    await page.evaluate(() => mic.configure({agc:true,calibrate:true,threshold:-15,gain:0}))
    await wait(() => mic.transmitting && amplitude()>.105)
    await wait(() => mic.calibration?.threshold< -25 && mic.calibration.gain>=1)
    assert.equal(await page.evaluate(()=>create().mic.settings.calibrate),true)
    assert.equal(await page.evaluate(()=>hardwareAgc),false)
    await page.evaluate(() => ctl.allow(false))
    await wait(() => !sent.enabled && !raw.enabled && !mic.transmitting)
    assert.equal(await page.evaluate(()=>mic.calibration),null)
    await page.evaluate(() => ctl.allow(true))
    await page.evaluate(() => mic.configure({calibrate:false}))
    await wait(() => !sent.enabled && !raw.enabled && !mic.transmitting)
    assert.equal(await page.evaluate(()=>hardwareAgc),true)
    await page.evaluate(() => mic.configure({gain:50,threshold:-45}))
    await assert.rejects(page.evaluate(() => mic.configure({deviceId:'missing'})))
    assert.equal(await page.evaluate(() => create().mic.settings.deviceId),'second')
    // A clipped source can sound quiet after software gain. It needs a
    // device-level adjustment, never a suggestion to raise Mortcord's gain.
    await page.evaluate(async()=>{
      ctl.allow(false)
      await mic.configure({mode:'ptt',gain:1,noise:false,agc:false,neural:true,tone:'higher'})
      gain.gain.value=1.6
      await mic.test(true,true)
    })
    assert.ok(await page.evaluate(()=>!Object.hasOwn(mic.settings,'neural') && !micConfig.neural && micConfig.tone==='higher'))
    await wait(()=>mic.testPhase==='playing' && !raw.enabled && !sent.enabled)
    await wait(()=>!mic.testing)
    assert.ok(await page.evaluate(()=>!mic.testReport && mic.testWarning.includes('Windows') &&
      mic.settings.gain===1 && !sent.enabled && !raw.enabled))
    await page.evaluate(async()=>{
      ctl.allow(true)
      await mic.replay()
      mic.press(true)
      await mic.test(false)
    })
    await page.waitForTimeout(500)
    assert.ok(await page.evaluate(()=>mic.canReplay && !raw.enabled && !sent.enabled))
    // Exercise Chromium's real sink selection with a nonexistent device. No
    // fallback to another output and no open microphone after a failed start.
    await page.evaluate(async () => {
      ctl.stop()
      await mic.setOutput('mortcord-test-unavailable-headset')
    })
    assert.ok(await page.evaluate(()=>!mic.canReplay))
    if(await page.evaluate(()=>mic.canRoute)) {
      assert.equal(await page.evaluate(()=>create().mic.outputId),'mortcord-test-unavailable-headset')
      await assert.rejects(page.evaluate(()=>ctl.start()),/Устройство вывода недоступно/)
      await wait(()=>raw.readyState==='ended' && !ctl.context)
      await page.evaluate(()=>mic.setOutput(''))
      assert.equal(await page.evaluate(()=>create().mic.outputId),'')
    }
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
