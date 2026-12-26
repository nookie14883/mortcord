// Изолированный клиент, два профиля WebView2 и настоящий локальный API закрытой беты.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { createHash, randomBytes } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { chromium } = require('playwright-core')

const root = fs.realpathSync(path.resolve(__dirname, '..'))
const target = fs.realpathSync(path.join(root, 'target'))
const exe = fs.realpathSync(path.join(target, 'debug', 'mortcord.exe'))
assert.equal(path.dirname(target), root)
assert.equal(path.dirname(exe), path.join(target, 'debug'))
const host = 'http://127.0.0.1:4141'
const api = 'http://127.0.0.1:47831/mortcord/v1'
const version = '0.6.2'
const hash = text => createHash('sha256').update(text, 'ascii').digest('hex')
const random = size => randomBytes(size).toString('hex')
const assets = new Set(['index.html', 'app.js', 'profile.js', 'protocol.js', 'icons.js', 'voice.js', 'sounds.js', 'sealed.js','mic.js','audio.js','settings.css','updates.js',
  'style.css', 'setup.css', 'roles.js', 'roles.css', 'mark.svg', 'files.js', 'horizon.svg'])
const errors = []
const requests = []
let stage = 'Запуск тестового API'
let server
let corruptChunk=false

// Прокси теста всегда обращается к одному адресу. Перенаправлений нет.
function proxy(method, auth, body) {
  assert.ok(server && server.exitCode === null && server.signalCode === null)
  const headers = { origin:host, 'x-forwarded-proto':'https', 'x-forwarded-for':'192.0.2.1' }
  if (method === 'OPTIONS') Object.assign(headers,{
    'access-control-request-method':'POST','access-control-request-headers':'x-mortcord'
  })
  else Object.assign(headers, {'x-mortcord':auth, 'content-length':body.length,'content-type':'text/plain;charset=UTF-8'})
  return new Promise((resolve,reject) => {
    const request = http.request(api, { method, headers, agent:false }, response => {
      const data = []
      response.on('data', chunk => data.push(chunk))
      response.on('end', () => resolve({
        status:response.statusCode, headers:response.headers, body:Buffer.concat(data)
      }))
      response.on('error', reject)
    })
    request.on('error', reject)
    request.setTimeout(5000, () => request.destroy(new Error('Локальный API не ответил')))
    request.end(body)
  })
}

async function call(master, expected, ...fields) {
  const result = await proxy('POST', hash(master), Buffer.from(fields.join('\0')))
  assert.equal(result.status, expected)
  return JSON.parse(result.body)
}

async function client(browser, master) {
  const context = await browser.newContext({
    locale:'ru-RU', viewport:{width:1440,height:890}, reducedMotion:'reduce', serviceWorkers:'block'
  })
  context.setDefaultTimeout(11000)
  const vault = new Map()
  let releaseChecks=0
  await context.exposeFunction('testVault',request=>{
    if(request==='keys:load') return 'keys:data:'+Array.from(vault,([id,wrapped])=>id+':'+wrapped).join(',')
    if(request.startsWith('keys:add:')) {
      const [, , id, wrapped] = request.split(':')
      if(!vault.has(id)) vault.set(id,wrapped)
      return 'keys:ok:'+id
    }
  })
  await context.addInitScript(identity => {
    const webview = new EventTarget()
    webview.postMessage = async request => {
      const data=['identity:','identity:bind'].includes(request)?identity:await window.testVault(request)
      if(data) queueMicrotask(()=>webview.dispatchEvent(new MessageEvent('message',{data})))
    }
    window.chrome ??= {}
    window.chrome.webview = webview
  }, master + ':' + random(8))
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    try {
      if(url.href==='https://api.github.com/repos/nookie14883/mortcord/releases/latest') {
        assert.equal(request.method(),'GET')
        for(const h of ['x-mortcord','authorization','cookie','referer']) assert.ok(!request.headers()[h])
        releaseChecks++
        const name='Mortcord-'+version+'-win-x64.zip'
        return await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{
          tag_name:'v'+version,prerelease:false,draft:false,assets:[{name,state:'uploaded',size:1024,
            browser_download_url:'https://github.com/nookie14883/mortcord/releases/download/v'+version+'/'+name,
            digest:'sha256:'+hash('test release')}]
        }})
      }
      if (url.origin === host && request.method() === 'GET') {
        if (url.pathname === '/client.json') return await route.fulfill({ json:{ api, version } })
        const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
        if (assets.has(file)) return await route.fulfill({ path:path.join(root, 'web', file) })
      }
      if (url.href === api && ['OPTIONS','POST'].includes(request.method())) {
        const auth = request.headers()['x-mortcord']
        const data = request.postDataBuffer() || Buffer.alloc(0)
        if (request.method() === 'POST') {
          if (auth !== hash(master)) throw new Error('Проверка заголовка')
          requests.push(data.toString('utf8'))
        }
        const result = await proxy(request.method(), auth, data)
        if(corruptChunk && data.toString('utf8').startsWith('file_get\0')) {
          const {chunk}=JSON.parse(result.body)
          const flipped=(chunk[0]==='A'?'B':'A')+chunk.slice(1)
          result.body=Buffer.from(JSON.stringify({chunk:flipped}))
        }
        if (result.status >= 300) errors.push('HTTP ' + result.status)
        return await route.fulfill(result)
      }
      errors.push('Попытка запроса за пределами теста')
    } catch {
      if (!context.pages().length) return
      errors.push('Сбой тестового прокси')
    }
    await route.abort().catch(()=>{})
  })
  const page = await context.newPage()
  page.on('pageerror', () => errors.push('Ошибка страницы'))
  await page.goto(host)
  await page.locator('#nickname').waitFor()
  assert.equal(releaseChecks,1)
  assert.equal(await page.locator('#updateBar').isVisible(),false)
  return page
}

const click = (p, action) => p.locator('[data-action="' + action + '"]:visible').first().click()
const message = (p, text) => p.locator('#messages').getByText(text, {exact:true}).waitFor()
async function enter(p, selector, text) {
  const field = p.locator(selector)
  await field.fill(text)
  await field.press('Enter')
}

async function scenario(browser, owner, member) {
  stage = 'Проверка CORS и входа без приглашения'
  const cors = await proxy('OPTIONS', null, Buffer.alloc(0))
  assert.equal(cors.status, 204)
  assert.equal(cors.headers['access-control-allow-origin'], host)
  assert.equal(cors.headers['access-control-max-age'],'300')
  assert.equal(cors.headers['content-length'],undefined)
  assert.equal(cors.headers['x-mortcord-version'], version)
  await call(member,400,'start','Без приглашения')
  assert.equal((await call(member,200,'state')).requiresInvite,true)

  stage = 'Первый вход и создание сервера'
  const a = await client(browser,owner)
  assert.equal(await a.locator('#firstInvite').isVisible(), false)
  await enter(a,'#nickname','Лина')
  await click(a,'create')
  await enter(a,'#edit input[name=name]','Тестовая команда')
  await a.locator('.topic').getByText('общий').waitFor()
  const first = 'Встречаемся в восемь? ' + random(8)
  const second = 'Да, до встречи! ' + random(8)
  stage = 'Первое шифрованное сообщение'
  await enter(a,'#composer textarea',first)
  await message(a,first)

  stage = 'Приглашение второго профиля'
  await click(a,'invite')
  assert.ok(await a.locator('#singleInvite').isChecked())
  await click(a,'newInvite')
  await a.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.testCopy=text}}}))
  await a.locator('dialog [data-action=copy]').click()
  const invitation = await a.evaluate(()=>window.testCopy)
  assert.ok(/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(invitation))
  const [code, key] = invitation.split('.')
  assert.ok(!(await a.locator('dialog').innerHTML()).includes(key))
  assert.ok(!(await a.locator('.invite-code input').inputValue()).includes(key))
  await a.keyboard.press('Escape')
  const b = await client(browser,member)
  await b.fill('#nickname','Борис')
  await b.fill('#firstInvite',invitation)
  await b.click('#welcome .primary')
  await message(b,first)
  assert.ok(requests.includes(['start','Борис',code].join('\0')))
  await call(random(32),400,'start','Другой пользователь',code)
  assert.equal(await b.locator('[data-action=create]:visible,[data-action=invite]:visible').count(),0)

  stage = 'Ответ участника и повторное открытие профилей'
  await enter(b,'#composer textarea',second)
  await message(a,second)
  await Promise.all([a.reload(), b.reload()])
  for (const p of [a,b]) {
    await message(p,first)
    await message(p,second)
    const storage = await p.evaluate(()=>JSON.stringify(localStorage))
    assert.ok(![owner,member,key,invitation].some(value=>storage.includes(value)))
  }

  stage = 'Права и содержимое API'
  const state = await call(member,200,'state')
  assert.equal(state.canCreateServer,false)
  const raw = await proxy('POST',hash(member),Buffer.from('state'))
  const digest = createHash('sha256').update(raw.body).digest('hex')
  assert.deepEqual(await call(member,200,'state','if-'+digest),{same:true})
  assert.equal((await call(member,200,'state','if-'+'0'.repeat(64))).me,state.me)
  assert.equal(state.servers.length,1)
  const joined = state.servers[0]
  assert.equal(joined.members.find(m=>m.id===state.me).role,'member')
  assert.equal(joined.invites.length,0)
  const chat = joined.channels.find(c=>c.kind==='text')
  assert.equal(chat.messages.length,2)
  assert.ok(chat.messages.every(m=>/^mc1\.[A-Za-z0-9+/]+=*$/.test(m.text)))
  assert.equal(requests.filter(x=>x.startsWith('send\0')).length,2)
  for (const m of chat.messages) assert.ok(requests.includes(['send',chat.id,m.text].join('\0')))
  await call(member,400,'role',joined.id,state.me,'admin')
  await call(member,400,'create_server','Лишний')
  await call(member,400,'invite',joined.id,random(16))
  await call(member,400,'send',chat.id,'Проверка отклонения незашифрованного текста')
  const data = JSON.stringify([state,await call(owner,200,'state'),requests])
  const secrets = [owner,member,hash(owner),hash(member),key,first,second]
  assert.ok(!secrets.some(value=>data.includes(value)))
  stage = 'Зашифрованное вложение и контроль целостности'
  const buffer=randomBytes(32768*2+9)
  const filename='проверка-'+random(6)+'.txt'
  await a.locator('#attachment').setInputFiles({name:filename,mimeType:'text/plain',buffer})
  await a.click('.file-view button.primary')
  await b.locator('.file-card').click()
  const link=b.locator('.file-view a[download]')
  assert.equal(await link.getAttribute('download'),filename)
  const downloaded=await link.evaluate(async link=>{
    const data=await (await fetch(link.href)).arrayBuffer()
    const hash=await crypto.subtle.digest('SHA-256',data)
    return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')
  })
  assert.equal(downloaded,createHash('sha256').update(buffer).digest('hex'))
  await b.keyboard.press('Escape')
  corruptChunk=true
  await b.locator('.file-card').click()
  await b.locator('.file-view [role=alert]').filter({hasText:'Не удалось проверить файл'}).waitFor()
  assert.equal(await b.locator('.file-view a[download]').count(),0)
  await b.keyboard.press('Escape')
  corruptChunk=false
  assert.equal(requests.filter(r=>r.startsWith('file_put\0')).length,3)
  assert.ok(requests.every(r=>!r.includes(filename)&&!r.includes(buffer.subarray(0,30).toString('base64url'))))
  assert.ok(!JSON.stringify(await call(member,200,'state')).includes(filename))
  stage = 'Повторный вход без локального кэша'
  await b.evaluate(()=>localStorage.clear())
  await b.reload()
  await message(b,first)
  await b.locator('.file-card').waitFor()
  stage = 'Подключение без дополнительного окна Mortcord'
  await b.evaluate(()=>{
    // Проверяем немедленный вход в voice.join, до AudioWorklet, устройства и STUN.
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{
      get(){window.checkedMic=true;return undefined}
    })
  })
  await click(b,'voice')
  await b.waitForFunction(()=>window.checkedMic===true)
  assert.equal(await b.locator('#dialog').isVisible(),false)
  stage = 'Роли, ограничения и отключение в сетевом API'
  const ownerId=joined.members.find(m=>m.role==='owner').id
  const voiceId=joined.channels.find(c=>c.kind==='voice').id
  const {id:editor}=await call(owner,200,'role_save',joined.id,'','Смотритель','write,voice,mute,avatar')
  await call(owner,200,'role',joined.id,state.me,editor)
  const fresh=(await call(member,200,'state')).servers[0]
  assert.ok(fresh.roles.find(r=>r.id===editor).permissions.includes('avatar'))
  assert.equal(fresh.members.find(m=>m.id===ownerId).canMute,false)
  await call(member,400,'mute',joined.id,ownerId,'text','1')
  await call(member,400,'role_save',joined.id,editor,'Смотритель','kick')
  await call(owner,200,'mute',joined.id,state.me,'voice','1')
  await call(member,400,'voice_join',voiceId)
  const listening=await call(member,200,'voice_join',voiceId,'v2')
  assert.equal(listening.muted,true)
  await call(owner,200,'mute',joined.id,state.me,'voice','0')
  const room=await call(member,200,'state',listening.session)
  assert.equal(room.voice.members.find(m=>m.id===state.me).muted,false)
  await call(owner,200,'disconnect',joined.id,state.me)
  assert.ok(!(await call(member,200,'state')).voice.members.some(m=>m.id===state.me))
  await call(owner,200,'role',joined.id,state.me,'member')
  await call(owner,200,'role_delete',joined.id,editor)
  assert.deepEqual(errors,[])
  return [...secrets,code]
}

async function main() {
  const temp = fs.mkdtempSync(path.join(target,'beta-'))
  const journal = path.join(temp,'state','mortcord.secure')
  fs.mkdirSync(path.dirname(journal))
  const owner = random(32), member = random(32)
  fs.writeFileSync(path.join(temp,'owner.sha256'),hash(hash(owner)),{flag:'wx'})
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = temp
  server = spawn(exe,['--test-beta'],{cwd:temp,windowsHide:true,stdio:'ignore'})
  const exited = once(server,'exit')
  const stop = () => { if (server.pid && server.exitCode===null && !server.killed) server.kill() }
  const signals = ['SIGINT','SIGTERM','SIGHUP','SIGBREAK']
  for (const signal of signals) process.on(signal,stop)
  let browser, secrets
  try {
    const deadline = Date.now()+15000
    // Журнал появляется только после успешной привязки порта именно нашим процессом.
    while (!fs.existsSync(journal)) {
      if (Date.now() >= deadline || await Promise.race([exited,delay(50,false)])) {
        throw new Error('Не удалось запустить локальный API')
      }
    }
    stage = 'Открытие Chromium'
    browser = await chromium.launch({
      executablePath:process.env.MORTCORD_CHROMIUM || undefined, chromiumSandbox:true,
      args:['--disable-background-networking','--disable-component-update','--disable-sync',
        '--metrics-recording-only','--no-default-browser-check','--disable-breakpad',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
    })
    secrets = await scenario(browser,owner,member)
  } finally {
    try { await browser?.close() } finally {
      stop()
      await exited
      for (const signal of signals) process.off(signal,stop)
    }
  }
  stage = 'Защищённый журнал'
  const saved = fs.readFileSync(journal,'utf8')
  assert.ok(saved.length>0 && !secrets.some(value=>saved.includes(value)))
  console.log('OK: закрытая бета, приглашение, шифрование, журнал, вложения, роли и голосовой мут')
}

// Не выводим тела запросов и значения полей приглашения даже при сбое Playwright.
main().catch(error=>{
  console.error(stage + ' — ' + error.name, errors)
  process.exitCode = 1
})
