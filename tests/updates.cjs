// Release metadata and ZIP verification, without real requests or downloads.
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {readFileSync}=require('node:fs')
const {createHash,webcrypto}=require('node:crypto')
const {chromium}=require('playwright-core')
globalThis.crypto??=webcrypto
const source=readFileSync(join(__dirname,'../web/updates.js'))
const protocol=readFileSync(join(__dirname,'../web/protocol.js'))
const name='Mortcord-0.10.0-win-x64.zip'
const payload=Buffer.from('test build')
const hash=createHash('sha256').update(payload).digest('hex')
const asset={name,state:'uploaded',digest:'sha256:'+hash,
  browser_download_url:'https://github.com/nookie14883/mortcord/releases/download/v0.10.0/'+name}
const latest={tag_name:'v0.10.0',draft:false,prerelease:false,assets:[asset]}
const exe={name:name.replace('.zip','.exe'),state:'uploaded',size:1024,digest:'sha256:'+'5'.repeat(64),
  browser_download_url:asset.browser_download_url.replace('.zip','.exe')}
const bundle={...latest,assets:[asset,exe]}

async function automatic(page) {
  await page.reload()
  await page.clock.install({time:new Date('2026-01-01T10:00:00Z')})
  await page.clock.pauseAt(new Date('2026-01-01T10:00:01Z'))
  await page.evaluate(async()=>{
    const dialog=document.querySelector('dialog')
    const bridge=new EventTarget()
    window.chrome??={}
    window.chrome.webview=bridge
    window.commands=[]
    bridge.postMessage=s=>commands.push(s)
    window.reply=data=>bridge.dispatchEvent(new MessageEvent('message',{data}))
    window.checks=0
    window.fetch=(url,options)=>{
      if(url!=='https://api.github.com/repos/nookie14883/mortcord/releases/latest' ||
         options.credentials!=='omit' || options.redirect!=='error' || options.referrerPolicy!=='no-referrer' ||
         options.cache!=='no-store' || options.headers || options.body || !options.signal) throw Error()
      checks++
      return new Promise(resolve=>{window.finish=release=>resolve(new Response(JSON.stringify(release),{status:release?200:503}))})
    }
    window.reason=''
    window.center=(await import('/updates.js')).releaseCenter(dialog,(_,html)=>{
      dialog.innerHTML=html
      dialog.showModal()
    },()=>reason)
    center.start('0.3.0',{auto:true})
    center.observe('0.4.0')
    center.observe('0.4.0')
    center.show()
    reply('update:unavailable')
  })
  const checks=async n=>assert.equal(await page.evaluate(()=>checks),n)
  const commands=async(...expected)=>assert.deepEqual(await page.evaluate(()=>commands.splice(0)),expected)
  const reply=message=>page.evaluate(message=>reply(message),message)
  const tick=ms=>page.clock.fastForward(ms)
  const respond=async(release=bundle)=>{
    await page.evaluate(release=>finish(release),release)
    await page.locator('#checkRelease:enabled').waitFor()
  }
  await checks(1)
  await commands('update:status')
  assert.equal(await page.isDisabled('#checkRelease'),true)
  await respond()
  assert.equal(await page.isVisible('#downloadRelease'),false)
  assert.equal(await page.textContent('#openRelease'),'Скачать ZIP')
  await page.evaluate(()=>{center.dismiss();center.observe('0.10.0')})
  assert.equal(await page.isVisible('#updateBar'),false)
  for(const invalid of ['ptt:up','update:ready','update:ready:0.1.0','update:ready:0.10.0:x',
    'update:downloading:0.10.0:100:50','update:downloading:0.10.0:10:16777217']) await reply(invalid)
  assert.equal(await page.isVisible('#installRelease'),false)
  assert.equal(await page.isVisible('#releaseProgress'),false)
  await reply('update:idle')
  await commands()
  const download='update:download:0.10.0:1024:'+exe.digest.slice(7)
  await page.click('#downloadRelease')
  await commands(download)
  await reply('update:downloading:0.10.0:256:1024')
  assert.equal(await page.locator('#releaseProgress').evaluate(el=>el.position),0.25)
  await tick(299)
  await commands()
  await tick(1)
  await commands('update:status')
  await page.click('#cancelRelease')
  await commands('update:cancel')
  await reply('update:idle')
  await tick(500)
  await commands()
  await page.click('#downloadRelease')
  await reply('update:error:Ошибка: <b>проверка</b>')
  assert.equal(await page.textContent('#nativeStatus'),'Ошибка: <b>проверка</b>')
  assert.equal(await page.locator('#nativeStatus b').count(),0)
  await page.click('#downloadRelease')
  await commands(download,download)
  await page.evaluate(()=>document.querySelector('dialog').close())
  await reply('update:ready:0.10.0')
  await tick(600)
  await commands()
  await page.evaluate(()=>center.show())
  await commands('update:status')
  await reply('update:ready:0.10.0')
  for(const reason of ['Сохраните черновик','Завершите звонок']) {
    await page.evaluate(s=>window.reason=s,reason)
    await page.click('#installRelease')
    assert.equal(await page.textContent('#nativeStatus'),reason)
    await commands()
  }
  await page.evaluate(()=>window.reason='')
  await page.click('#installRelease')
  await commands('update:install:0.10.0')
  await reply('update:installing:0.10.0')
  assert.equal(await page.isDisabled('#installRelease'),true)
  await tick(300)
  await commands('update:status')
  await reply('update:ready:0.10.0')
  assert.equal(await page.isEnabled('#installRelease'),true)
  await tick(500)
  await commands()
  await checks(1)

  const halfHour=30*60_000
  await tick(halfHour)
  await checks(2)
  await respond(null)
  await tick(59_999)
  await checks(2)
  await tick(1)
  await checks(3)
  await respond(null)
  await tick(119_999)
  await checks(3)
  await tick(1)
  await checks(4)
  await respond()
  await page.evaluate(()=>dispatchEvent(new Event('online')))
  await checks(4)
  for(const event of ['online','visibilitychange']) {
    const now=await page.evaluate(()=>Date.now())
    await page.clock.setSystemTime(new Date(now+halfHour))
    await page.evaluate(event=>{
      const target=event==='online'?window:document
      target.dispatchEvent(new Event(event))
      dispatchEvent(new Event('focus'))
    },event)
    await checks(event==='online'?5:6)
    await respond()
  }
  await page.evaluate(()=>{center.observe('0.11.0');center.observe('0.11.0')})
  await checks(7)
  assert.equal(await page.isVisible('#updateBar'),true)
  assert.equal(await page.isVisible('#installRelease'),false)
  await respond()
  assert.equal(await page.textContent('#openRelease'),'Открыть GitHub')
  await page.click('#checkRelease')
  await checks(8)
  await respond(JSON.parse(JSON.stringify(bundle).replaceAll('0.10.0','0.11.0')))
  assert.equal(await page.isVisible('#downloadRelease'),true)
  await commands('update:cancel')
  await reply('update:idle')
  await page.click('#downloadRelease')
  await commands(download.replace('0.10.0','0.11.0'))
  await reply('update:ready:0.11.0')
  await page.click('#checkRelease')
  await respond(JSON.parse(JSON.stringify(bundle).replaceAll('0.10.0','0.11.0').replace(exe.digest,'sha256:'+'1'.repeat(64))))
  await commands('update:cancel')
  assert.equal(await page.isVisible('#installRelease'),false)
}

async function run(){
  const moduleSource=source.toString().replace('./protocol.js','data:text/javascript;base64,'+protocol.toString('base64'))
  const {newer,releaseInfo,verifyZip}=await import('data:text/javascript;base64,'+Buffer.from(moduleSource).toString('base64'))
  assert.ok(newer('0.10.0','0.9.9'))
  for (const candidate of ['0.2.0','0.3.0','01.1.1','1.2','1.2.3/../','0.3.1-beta',null]) {
    assert.equal(newer(candidate,'0.3.0'),false)
  }
  assert.deepEqual(releaseInfo(latest),{version:'0.10.0',hash,name})
  assert.deepEqual(releaseInfo(bundle).exe,{name:exe.name,hash:exe.digest.slice(7),size:1024})
  for(const item of [{state:'new'},{digest:hash},{digest:exe.digest+'0'},{name:'Mortcord.exe'},
    {browser_download_url:exe.browser_download_url+'?token=a'},{browser_download_url:asset.browser_download_url},
    ...[0,-1,'8',1.2,NaN,16*1024*1024+1].map(size=>({size}))]) {
    assert.deepEqual(releaseInfo({...latest,assets:[asset,{...exe,...item}]}),releaseInfo(latest))
  }
  assert.equal(releaseInfo({...latest,assets:[asset,exe,exe]}).exe,undefined)
  for(const item of [{prerelease:true},{draft:true},{tag_name:'v4.0.0'},{assets:[]},
    {assets:[{...asset,browser_download_url:'https://example.org/a'}]},
    {assets:[{...asset,digest:'sha256:00'}]}]) assert.throws(()=>releaseInfo({...latest,...item}))
  assert.equal(await verifyZip(new Blob([payload]),hash),true)
  assert.equal(await verifyZip(new Blob(['bad']),hash),false)
  const browser=await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM||undefined,chromiumSandbox:true,
    args:['--disable-background-networking','--disable-component-update','--disable-sync','--metrics-recording-only']
  })
  try {
    let calls=0
    const page=await browser.newPage()
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(5000)
    await page.route('**/*',async route=>{
      const r=route.request()
      if(r.url()==='http://127.0.0.1:45939/') return route.fulfill({contentType:'text/html',
        body:'<aside id="updateBar" hidden><button></button></aside><dialog></dialog>'})
      if(r.url()==='http://127.0.0.1:45939/updates.js') return route.fulfill({contentType:'text/javascript',body:source})
      if(r.url()==='http://127.0.0.1:45939/protocol.js') return route.fulfill({contentType:'text/javascript',body:protocol})
      if(r.url()==='https://api.github.com/repos/nookie14883/mortcord/releases/latest') {
        calls++
        if(r.headers()['x-mortcord'] || r.headers().authorization || r.headers().cookie || r.headers().referer) return route.abort()
        return route.fulfill({json:latest,headers:{'Access-Control-Allow-Origin':'*'}})
      }
      errors.push('Неожиданный сетевой запрос')
      return route.abort()
    })
    await page.goto('http://127.0.0.1:45939/')
    await page.evaluate(async()=>{
      const dialog=document.querySelector('dialog')
      window.chrome??={}
      window.chrome.webview={postMessage:s=>window.releaseAction=s}
      window.center=(await import('/updates.js')).releaseCenter(dialog,(_,html)=>{
        dialog.innerHTML=html
        dialog.showModal()
      })
      center.start('0.3.0')
      center.observe('0.2.0')
    })
    assert.equal(await page.isVisible('#updateBar'),false)
    await page.evaluate(()=>center.observe('0.4.0'))
    assert.equal(await page.isVisible('#updateBar'),true)
    await page.evaluate(()=>{center.dismiss();center.observe('0.4.0');center.show()})
    assert.equal(await page.isVisible('#updateBar'),false)
    assert.equal(calls,0)
    await page.click('#checkRelease')
    await page.getByText('Скачать ZIP',{exact:true}).waitFor()
    assert.equal(calls,1)
    await page.click('#openRelease')
    assert.equal(await page.evaluate(()=>window.releaseAction),'download:0.10.0')
    await page.click('#integrity summary')
    for(const [buffer,state] of [[payload,'valid'],[Buffer.from('wrong'),'invalid']]){
      await page.setInputFiles('#zipInput',{name,mimeType:'application/zip',buffer})
      await page.waitForSelector('#zipResult.'+state)
    }
    assert.equal(calls,1)
    await automatic(page)
    assert.equal(calls,1)
    assert.deepEqual(errors,[])
  } finally {await browser.close()}
  console.log('OK: версии, автоматическая и ручная проверка, интервалы, ZIP, скачивание, отмена и перезапуск')
}
run().catch(e=>{console.error(e.message);process.exitCode=1})
