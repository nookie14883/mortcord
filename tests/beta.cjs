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
const version = '0.3.0'
const hash = text => createHash('sha256').update(text, 'ascii').digest('hex')
const random = size => randomBytes(size).toString('hex')
const assets = new Set(['index.html', 'app.js', 'profile.js', 'icons.js', 'voice.js', 'sealed.js','mic.js','audio.js','settings.css','updates.js',
  'style.css', 'setup.css', 'mark.svg', 'avatars.svg', 'horizon.svg'])
const errors = []
const requests = []
let stage = 'Запуск тестового API'
let server

// Прокси теста всегда обращается к одному адресу. Перенаправлений нет.
function proxy(method, auth, body) {
  assert.ok(server && server.exitCode === null && server.signalCode === null)
  const headers = { origin:host, 'x-forwarded-proto':'https', 'x-forwarded-for':'192.0.2.1' }
  if (method === 'OPTIONS') headers['access-control-request-method'] = 'POST'
  else Object.assign(headers, {'x-mortcord':auth, 'content-length':body.length})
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
  await context.addInitScript(identity => {
    const webview = new EventTarget()
    webview.postMessage = request => {
      if (request === 'identity:') queueMicrotask(() =>
        webview.dispatchEvent(new MessageEvent('message', {data:identity})))
    }
    window.chrome ??= {}
    window.chrome.webview = webview
  }, master + ':' + random(8))
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    try {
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
  await click(a,'newInvite')
  const invitation = await a.locator('dialog [data-action=copy][data-code]').getAttribute('data-code')
  assert.ok(/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(invitation))
  const [code, key] = invitation.split('.')
  await a.keyboard.press('Escape')
  const b = await client(browser,member)
  await b.fill('#nickname','Борис')
  await b.fill('#firstInvite',invitation)
  await b.click('#welcome .primary')
  await message(b,first)
  assert.ok(requests.includes(['start','Борис',code].join('\0')))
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
  console.log('OK: закрытая бета, два профиля, приглашение, права, шифротекст, перезагрузка и журнал')
}

// Не выводим тела запросов и значения полей приглашения даже при сбое Playwright.
main().catch(error=>{
  console.error(stage + ' — ' + error.name, errors)
  process.exitCode = 1
})
