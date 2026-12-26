// Release metadata and ZIP verification, without real requests or downloads.
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {readFileSync}=require('node:fs')
const {createHash,webcrypto}=require('node:crypto')
const {chromium}=require('playwright-core')
globalThis.crypto??=webcrypto
const source=readFileSync(join(__dirname,'../web/updates.js'))
const name='Mortcord-0.10.0-win-x64.zip'
const payload=Buffer.from('test build')
const hash=createHash('sha256').update(payload).digest('hex')
const asset={name,state:'uploaded',digest:'sha256:'+hash,
  browser_download_url:'https://github.com/nookie14883/mortcord/releases/download/v0.10.0/'+name}
const latest={tag_name:'v0.10.0',draft:false,prerelease:false,assets:[asset]}

async function run(){
  const {newer,releaseInfo,verifyZip}=await import('data:text/javascript;base64,'+source.toString('base64'))
  assert.ok(newer('0.10.0','0.9.9'))
  for (const candidate of ['0.2.0','0.3.0','01.1.1','1.2','1.2.3/../','0.3.1-beta',null]) {
    assert.equal(newer(candidate,'0.3.0'),false)
  }
  assert.deepEqual(releaseInfo(latest),{version:'0.10.0',hash,name})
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
    page.setDefaultTimeout(5000)
    await page.route('**/*',async route=>{
      const r=route.request()
      if(r.url()==='http://127.0.0.1:45939/') return route.fulfill({contentType:'text/html',
        body:'<aside id="updateBar" hidden><button></button></aside><dialog></dialog>'})
      if(r.url()==='http://127.0.0.1:45939/updates.js') return route.fulfill({contentType:'text/javascript',body:source})
      if(r.url()==='https://api.github.com/repos/nookie14883/mortcord/releases/latest') {
        calls++
        if(r.headers()['x-mortcord'] || r.headers().authorization || r.headers().cookie || r.headers().referer) return route.abort()
        return route.fulfill({json:latest,headers:{'Access-Control-Allow-Origin':'*'}})
      }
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
    for(const [buffer,state] of [[payload,'valid'],[Buffer.from('wrong'),'invalid']]){
      await page.setInputFiles('#zipInput',{name,mimeType:'application/zip',buffer})
      await page.waitForSelector('#zipResult.'+state)
    }
    assert.equal(calls,1)
  } finally {await browser.close()}
  console.log('OK: версии, уведомления, проверка GitHub, ссылка на ZIP и контрольная сумма')
}
run().catch(e=>{console.error(e.message);process.exitCode=1})
