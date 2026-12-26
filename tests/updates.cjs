// Браузер получает только тестовые ответы. Вызовы Windows заменены очередью строк.
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {readFileSync}=require('node:fs')
const {chromium}=require('playwright-core')
const asset=name=>readFileSync(join(__dirname,'../web',name))
const source=asset('updates.js'), protocol=asset('protocol.js')
const host='http://127.0.0.1:45939/'
const url='https://api.github.com/repos/nookie14883/mortcord/releases/latest'
const hash='5'.repeat(64)
function release(version='0.10.0',digest=hash) {
  const name='Mortcord-'+version+'-win-x64.exe'
  return {tag_name:'v'+version,draft:false,prerelease:false,assets:[{
    name,state:'uploaded',size:1024,digest:'sha256:'+digest,
    browser_download_url:'https://github.com/nookie14883/mortcord/releases/download/v'+version+'/'+name
  }]}
}

async function metadata() {
  const moduleSource=source.toString().replace('./protocol.js','data:text/javascript;base64,'+protocol.toString('base64'))
  const {newer,releaseInfo}=await import('data:text/javascript;base64,'+Buffer.from(moduleSource).toString('base64'))
  assert.ok(newer('0.10.0','0.9.9'))
  for(const candidate of ['0.2.0','0.3.0','01.1.1','1.2','1.2.3/../','0.3.1-beta',null]) {
    assert.equal(newer(candidate,'0.3.0'),false)
  }
  const latest=release(), exe=latest.assets[0]
  assert.deepEqual(releaseInfo(latest),{version:'0.10.0',hash,size:1024})
  for(const item of [{state:'new'},{digest:hash},{digest:exe.digest+'0'},{name:'Mortcord.exe'},
    {browser_download_url:exe.browser_download_url+'?extra=1'},{browser_download_url:'https://example.org/a'},
    ...[0,-1,'8',1.2,NaN,16*1024*1024+1].map(size=>({size}))]) {
    assert.throws(()=>releaseInfo({...latest,assets:[{...exe,...item}]}))
  }
  for(const item of [{prerelease:true},{draft:true},{tag_name:'v4.0.0'},{assets:[]},{assets:[exe,exe]}]) {
    assert.throws(()=>releaseInfo({...latest,...item}))
  }
}

async function setup({auto,fake,desktop=false,session=null,block=''}) {
  const dialog=document.querySelector('dialog')
  const bridge=new EventTarget()
  window.chrome??={}
  window.chrome.webview=bridge
  window.commands=[]
  bridge.postMessage=s=>commands.push(s)
  window.reply=data=>bridge.dispatchEvent(new MessageEvent('message',{data}))
  window.checks=0
  if(fake) window.fetch=(url,options)=>{
    if(url!=='https://api.github.com/repos/nookie14883/mortcord/releases/latest' ||
       options.credentials!=='omit' || options.redirect!=='error' || options.referrerPolicy!=='no-referrer' ||
       options.cache!=='no-store' || options.headers || options.body || !options.signal) throw Error()
    checks++
    return new Promise(resolve=>{window.finish=release=>resolve(new Response(JSON.stringify(release),{status:release?200:503}))})
  }
  window.reason=block
  window.currentCall=session
  // voice.leave() сразу освобождает сессию, затем ждёт ответа сервера.
  const call=desktop?{
    session:()=>window.currentCall,
    leave:()=>{
      commands.push('call:leave:'+window.currentCall)
      window.currentCall=null
      return new Promise(resolve=>{window.finishLeave=resolve})
    }
  }:null
  window.center=(await import('/updates.js')).releaseCenter(dialog,(title,html)=>{
    dialog.innerHTML='<header><h2>'+title+'</h2></header>'+html
    if(!dialog.open) dialog.showModal()
  },()=>window.reason,call)
  center.start('0.3.0',{auto})
}

async function automatic(page) {
  await page.reload()
  await page.clock.install({time:new Date('2026-01-01T10:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T10:00:01Z'))
  await page.evaluate(setup,{auto:true,fake:true})
  const checks=async n=>assert.equal(await page.evaluate(()=>checks),n)
  const commands=async(...expected)=>assert.deepEqual(await page.evaluate(()=>commands.splice(0)),expected)
  const reply=message=>page.evaluate(message=>reply(message),message)
  const tick=ms=>page.clock.fastForward(ms)
  const respond=async(data=release())=>{
    await page.evaluate(data=>finish(data),data)
    await page.locator('#checkRelease:enabled').waitFor()
  }
  const open=async()=>{
    await page.evaluate(()=>center.show())
    await commands('update:status')
    await reply('update:idle')
  }
  const download='update:download:0.10.0:1024:'+hash
  const begin=async()=>{
    await page.click('#downloadRelease')
    await commands(download)
  }
  await page.evaluate(()=>{
    document.querySelector('#welcome').hidden=false
    center.observe('0.4.0')
    center.observe('0.4.0')
    finish(null)
  })
  await checks(1)
  await tick(60_000)
  await checks(2)
  await page.evaluate(data=>finish(data),release())
  await page.locator('#updateBar').filter({hasText:'0.10.0'}).waitFor()
  await commands()
  assert.equal(await page.isVisible('#releasePanel'),false)
  await page.evaluate(()=>{
    document.querySelector('#welcome').hidden=true
    const dialog=document.querySelector('dialog')
    dialog.innerHTML='<p id="micPanel">Микрофон</p>'
    dialog.showModal()
    center.offer()
  })
  assert.equal(await page.isVisible('#micPanel'),true)
  await page.evaluate(()=>document.querySelector('dialog').close())
  for(const reason of ['Сохраните черновик','Завершите звонок','Идёт проверка микрофона']) {
    await page.evaluate(s=>{window.reason=s;center.offer()},reason)
    assert.equal(await page.isVisible('#releasePanel'),false)
  }
  await page.evaluate(()=>{window.reason='';center.offer()})
  await commands('update:status')
  await reply('update:idle')
  assert.match(await page.textContent('#releaseStatus'),/перезапустится/)
  assert.equal(await page.innerText('#downloadRelease'),'Обновить')
  assert.equal(await page.locator('#releasePanel input, #releasePanel a').count(),0)
  assert.doesNotMatch(await page.innerText('#releasePanel'),/ZIP|распаку/i)
  await page.setViewportSize({width:320,height:540})
  assert.equal(await page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth),true)
  await page.click('#laterRelease')
  await page.evaluate(()=>{center.observe('0.10.0');center.offer()})
  assert.equal(await page.isVisible('#releasePanel'),false)
  assert.equal(await page.isVisible('#updateBar'),true)
  await commands()
  await open()
  for(const reason of ['Завершите звонок','Сохраните черновик','Идёт проверка микрофона']) {
    await page.evaluate(s=>window.reason=s,reason)
    await page.click('#downloadRelease')
    assert.equal(await page.textContent('#nativeStatus'),reason)
    await commands()
  }
  await page.evaluate(()=>window.reason='')
  await begin()
  for(const invalid of ['ptt:up','update:ready','update:ready:0.11.0','update:ready:0.10.0:x',
    'update:downloading:0.10.0:100:50','update:downloading:0.10.0:1025:1024']) await reply(invalid)
  await commands()
  await reply('update:downloading:0.10.0:256:1024')
  assert.equal(await page.locator('#releaseProgress').evaluate(el=>el.position),0.25)
  await tick(299)
  await commands()
  await tick(1)
  await commands('update:status')
  await page.click('#cancelRelease')
  await commands('update:cancel')
  await reply('update:ready:0.10.0')
  await reply('update:idle')
  await tick(500)
  await commands()
  await begin()
  await reply('update:error:Ошибка: <b>проверка</b>')
  assert.equal(await page.textContent('#nativeStatus'),'Ошибка: <b>проверка</b>')
  assert.equal(await page.locator('#nativeStatus b').count(),0)
  await begin()
  await page.evaluate(()=>document.querySelector('dialog').close())
  await reply('update:ready:0.10.0')
  await commands('update:cancel')
  await open()
  await begin()
  await page.evaluate(()=>document.querySelector('dialog').innerHTML='<p id="micPanel">Микрофон</p>')
  await reply('update:ready:0.10.0')
  assert.equal(await page.isVisible('#micPanel'),true)
  await commands('update:cancel')
  await page.evaluate(()=>document.querySelector('dialog').close())
  await open()
  await begin()
  await page.evaluate(()=>window.reason='Сохраните черновик')
  await reply('update:ready:0.10.0')
  await commands()
  assert.equal(await page.textContent('#nativeStatus'),'Сохраните черновик')
  await page.evaluate(()=>window.reason='')
  await reply('update:ready:0.10.0')
  await commands()
  await page.click('#checkRelease')
  await respond(release('0.10.0','1'.repeat(64)))
  await commands('update:cancel')
  assert.equal(await page.isVisible('#installRelease'),false)
  await reply('update:idle')
  await page.click('#checkRelease')
  await respond()

  await begin()
  await reply('update:downloading:0.10.0:1024:1024')
  assert.match(await page.textContent('#releaseStatus'),/Проверяем файл/)
  await reply('update:ready:0.10.0')
  await commands('update:install:0.10.0')
  await reply('update:installing:0.10.0')
  await tick(300)
  await commands('update:status')
  await reply('update:ready:0.10.0')
  assert.equal(await page.innerText('#installRelease'),'Установить')
  await tick(500)
  await commands()
  await page.click('#installRelease')
  await commands('update:install:0.10.0')
  await reply('update:ready:0.10.0')
  await checks(4)
  const halfHour=30*60_000
  await tick(halfHour)
  await checks(5)
  await respond(null)
  await commands('update:cancel')
  await reply('update:idle')
  await tick(59_999)
  await checks(5)
  await tick(1)
  await checks(6)
  await respond(null)
  await tick(119_999)
  await checks(6)
  await tick(1)
  await checks(7)
  await respond()
  await page.evaluate(()=>dispatchEvent(new Event('online')))
  await checks(7)
  for(const event of ['online','visibilitychange']) {
    const now=await page.evaluate(()=>Date.now())
    await page.clock.setSystemTime(new Date(now+halfHour))
    await page.evaluate(event=>{
      const target=event==='online'?window:document
      target.dispatchEvent(new Event(event))
      dispatchEvent(new Event('focus'))
    },event)
    await checks(event==='online'?8:9)
    await respond()
  }
  await page.click('#laterRelease')
  await page.evaluate(()=>{center.observe('0.11.0');center.observe('0.11.0')})
  await checks(10)
  await page.evaluate(data=>finish(data),release('0.11.0'))
  await page.locator('#releasePanel').waitFor()
  await commands('update:status')
  await reply('update:unavailable')
  assert.equal(await page.isVisible('#downloadRelease'),false)
  await reply('update:idle')
  await page.click('#laterRelease')
  await page.reload()
  await page.evaluate(setup,{auto:true,fake:true})
  await page.evaluate(data=>finish(data),release('0.11.0'))
  await page.locator('#updateBar').filter({hasText:'0.11.0'}).waitFor()
  assert.equal(await page.isVisible('#releasePanel'),false)
  await commands()
  await page.evaluate(()=>center.show())
  await commands('update:status')
  await reply('update:ready:0.11.0')
  await commands('update:cancel')
  await page.evaluate(()=>center.dismiss())
  assert.equal(await page.isVisible('#updateBar'),false)
}

async function desktopUpdates(page) {
  const version='0.11.0'
  const download='update:download:'+version+':1024:'+hash
  const ready='update:ready:'+version
  const install='update:install:'+version
  const draft='В чате есть черновик. Отправьте или очистите его перед перезапуском.'
  const commands=async(...expected)=>assert.deepEqual(await page.evaluate(()=>commands.splice(0)),expected)
  const reply=message=>page.evaluate(message=>reply(message),message)
  const offer=block=>page.evaluate(block=>{window.reason=block;center.offer()},block)
  const session=async id=>assert.equal(await page.evaluate(()=>currentCall),id)
  const panel=async visible=>assert.equal(await page.isVisible('#releasePanel'),visible)
  const start=async(session=null,block='')=>{
    await page.reload()
    await page.evaluate(setup,{auto:true,fake:true,desktop:true,session,block})
    await page.evaluate(data=>finish(data),release(version))
    await page.locator('#updateBar').filter({hasText:version}).waitFor()
    assert.equal(await page.evaluate(()=>checks),1)
  }
  const begin=async()=>{
    await commands('update:status')
    await reply('update:idle')
    await commands(download)
    await panel(false)
  }

  // После запуска не требуется нажимать ни одну кнопку. Сохранённое
  // «Позже» старого клиента не блокирует проверку на следующем запуске.
  await page.evaluate(v=>localStorage.setItem('mortcord.update.later',v),version)
  await start()
  await begin()
  await reply('update:downloading:'+version+':512:1024')
  await reply('update:ready:0.10.0')
  await offer('')
  await commands()
  await reply(ready)
  await commands(install)
  await panel(false)
  await reply('update:installing:'+version)
  await offer('')
  await reply(ready)
  await commands()

  // Черновик до начала проверки и новый черновик во время загрузки.
  await start(null,draft)
  await commands()
  await panel(false)
  await offer('')
  await begin()
  await offer(draft)
  await reply(ready)
  await offer(draft)
  await panel(false)
  await commands()
  await offer('')
  await commands(install)

  // Звонок уже идёт. Отложенное обновление не разрывает его и не
  // начинается самопроизвольно после окончания разговора.
  await start(21)
  await commands('update:status')
  await reply('update:idle')
  await panel(true)
  assert.equal(await page.innerText('#downloadRelease'),'Выйти и обновить')
  assert.match(await page.textContent('#releaseStatus'),/выйдете из звонка/)
  await page.click('#laterRelease')
  await session(21)
  await page.evaluate(()=>{window.currentCall=null;center.offer()})
  await panel(false)
  await commands()

  // Явное согласие касается только текущей сессии. До проверки файла
  // звонок сохраняется, до завершения выхода установка не начинается.
  await start(22)
  await commands('update:status')
  await reply('update:idle')
  await page.click('#downloadRelease')
  await commands(download)
  await session(22)
  await reply(ready)
  await commands('call:leave:22')
  await page.evaluate(()=>finishLeave())
  await commands(install)

  // Новый звонок начался уже после старта автоматической загрузки.
  // Даже повторный ответ Windows о готовности не служит подтверждением.
  await start()
  await begin()
  await page.evaluate(()=>window.currentCall=23)
  await reply(ready)
  await commands('update:status')
  await reply(ready)
  await panel(true)
  await session(23)
  await commands()
  assert.equal(await page.innerText('#installRelease'),'Выйти и установить')
  await page.click('#installRelease')
  await commands('call:leave:23')
  await page.evaluate(reason=>{window.reason=reason;finishLeave()},draft)
  await commands('update:cancel')

  // Смена комнаты во время загрузки и новый звонок во время выхода.
  await start(24)
  await commands('update:status')
  await reply('update:idle')
  await page.click('#downloadRelease')
  await commands(download)
  await page.evaluate(()=>window.currentCall=25)
  await reply(ready)
  await session(25)
  await commands()
  await page.click('#installRelease')
  await commands('call:leave:25')
  await page.evaluate(()=>{window.currentCall=26;finishLeave()})
  await commands('update:cancel')
  await session(26)
}

async function run(){
  await metadata()
  const browser=await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM||undefined,chromiumSandbox:true,
    args:['--disable-background-networking','--disable-component-update','--disable-sync','--metrics-recording-only']
  })
  try {
    let calls=0
    const page=await browser.newPage({reducedMotion:'reduce',serviceWorkers:'block'})
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(5000)
    await page.route('**/*',async route=>{
      const r=route.request()
      if(r.url()===host) return route.fulfill({contentType:'text/html',
        body:'<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/setup.css"><link rel="stylesheet" href="/settings.css">'+
          '<aside id="updateBar" hidden><button></button></aside><dialog id="dialog"></dialog><div id="welcome" hidden>Ник</div>'})
      if(r.url()===host+'updates.js') return route.fulfill({contentType:'text/javascript',body:source})
      if(r.url()===host+'protocol.js') return route.fulfill({contentType:'text/javascript',body:protocol})
      for(const path of ['mark.svg','style.css','setup.css','settings.css']) {
        if(r.url()===host+path) return route.fulfill({contentType:path.endsWith('css')?'text/css':'image/svg+xml',body:asset(path)})
      }
      if(r.url()===url) {
        calls++
        if(r.headers()['x-mortcord'] || r.headers().authorization || r.headers().cookie || r.headers().referer) return route.abort()
        return route.fulfill({json:release(),headers:{'Access-Control-Allow-Origin':'*'}})
      }
      errors.push('Неожиданный сетевой запрос')
      return route.abort()
    })
    await page.goto(host)
    await page.evaluate(setup,{auto:false})
    await page.evaluate(()=>{center.observe('0.2.0');center.show()})
    assert.equal(await page.isVisible('#updateBar'),false)
    assert.equal(calls,0)
    await page.click('#checkRelease')
    await page.getByText('Встроенная установка недоступна в этой сборке.').waitFor()
    assert.equal(calls,1)
    await automatic(page)
    await desktopUpdates(page)
    assert.equal(calls,1)
    assert.deepEqual(errors,[])
  } finally {await browser.close()}
  console.log('OK: автоматическая установка, отсрочка в звонке, смена сессии, защита черновиков, проверка релиза и отмена')
}
run().catch(e=>{console.error(e.stack);process.exitCode=1})
