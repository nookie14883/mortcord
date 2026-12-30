// Изолированные профили WebView2 и настоящий локальный API беты.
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
const version = '0.76.0'
const hash = text => createHash('sha256').update(text, 'ascii').digest('hex')
const random = size => randomBytes(size).toString('hex')
// Тот же порядок, что у STYLES в src/http.rs.
const styles = ['style', 'setup', 'settings', 'roles', 'manage', 'audio', 'video', 'mentions', 'chat', 'cards', 'switcher']
  .map(name => fs.readFileSync(path.join(root, 'web', name + '.css'), 'utf8')).join('\n')
const assets = new Set(['index.html', 'boot.js', 'app.js', 'profile.js', 'protocol.js', 'icons.js', 'voice.js', 'sounds.js', 'sealed.js','mic.js','audio.js','updates.js','manage.js','invitations.js',
  'roles.js', 'mark.svg', 'files.js', 'base64.js', 'horizon.svg','timeline.js','relay.js','codec.js',
  'video.js','native-media.js','streamsound.js','streamcodec.js','viewer.js','mentions.js','replies.js','cards.js','banner.js','peek.js',
  'drafts.js','bookmarks.js','switcher.js','search.js','screenrelay.js','screencodec.js','playback.js'])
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

function fakeClipboard() {
  Object.defineProperty(navigator,'clipboard',{value:{
    async writeText(value) { window.testCopy = value }
  }})
}

function localVoice() {
  window.mentionCues=0
  const start=AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start=function(...args) {
    if(Math.round(1000*this.buffer.duration)===305) window.mentionCues++
    return start.apply(this,args)
  }
  // AudioWorklet загружает модули в обход перехвата Playwright. Передаём
  // исходники из тестовой страницы, чтобы не зависеть от запущенного EXE.
  const load=Worklet.prototype.addModule
  Worklet.prototype.addModule=async function(url,...args) {
    const file=new URL(url,location.href)
    if(file.origin!==location.origin || !['/mic.js','/playback.js','/codec.js'].includes(file.pathname))
      throw new Error('Неизвестный модуль звука')
    const response=await fetch(file)
    if(!response.ok) throw new Error('Модуль звука недоступен')
    const local=URL.createObjectURL(await response.blob())
    try {await load.call(this,local,...args)}
    finally {URL.revokeObjectURL(local)}
  }
  // Не запускаем ICE и STUN. Реальный звук идёт через локальный резервный API.
  window.RTCPeerConnection=class extends window.RTCPeerConnection {
    constructor() {super({iceServers:[],iceTransportPolicy:'relay'})}
    async setLocalDescription() {throw new DOMException('Локальный тест','OperationError')}
  }
  navigator.mediaDevices.getUserMedia=async()=>{
    const ctx=new AudioContext()
    const tone=ctx.createOscillator(), gain=ctx.createGain(), output=ctx.createMediaStreamDestination()
    gain.gain.value=.15
    tone.connect(gain).connect(output)
    tone.start()
    await ctx.resume()
    const track=output.stream.getAudioTracks()[0], stop=track.stop.bind(track)
    track.stop=()=>{stop();ctx.close()}
    return output.stream
  }
}

async function client(browser, master) {
  const context = await browser.newContext({
    locale:'ru-RU', viewport:{width:1440,height:890}, reducedMotion:'reduce', serviceWorkers:'block'
  })
  context.setDefaultTimeout(11000)
  await context.addInitScript(fakeClipboard)
  await context.addInitScript(localVoice)
  const vault = new Map()
  let protectedDrafts
  let releaseChecks=0
  await context.exposeFunction('testVault',request=>{
    if(request==='drafts:load') return protectedDrafts?'drafts:data:'+protectedDrafts:'drafts:empty'
    if(request.startsWith('drafts:save:')) {
      protectedDrafts=request.slice(12)
      return 'drafts:ok'
    }
    if(request==='keys:load') return 'keys:data:'+Array.from(vault,([id,wrapped])=>id+':'+wrapped).join(',')
    if(request.startsWith('keys:add:')) {
      const [, , id, wrapped] = request.split(':')
      if(!vault.has(id)) vault.set(id,wrapped)
      return 'keys:ok:'+id
    }
  })
  await context.addInitScript(identity => {
    const webview = new EventTarget()
    window.testTray={
      status:'',
      select(action,status=this.status) {
        const key=status.split(':')[1]
        webview.dispatchEvent(new MessageEvent('message',{data:'tray:'+key+':'+action}))
      }
    }
    webview.postMessage = async request => {
      if(request.startsWith('tray:speech:')) {
        window.testTray.speech=request
        return
      }
      if(request==='call:idle' || request.startsWith('tray:')) {
        window.testTray.status=request
        return
      }
      if(request==='identity:bind') window.testBound=true
      if(request==='invites:enable') window.testLinks=true
      const data=['identity:','identity:bind'].includes(request)?identity:await window.testVault(request)
      if(data==='drafts:ok') window.testSaved=JSON.parse(request.slice(12)).rows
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
        const name='Mortcord-'+version+'-win-x64.exe'
        return await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{
          tag_name:'v'+version,prerelease:false,draft:false,assets:[{name,state:'uploaded',size:1024,
            browser_download_url:'https://github.com/nookie14883/mortcord/releases/download/v'+version+'/'+name,
            digest:'sha256:'+hash('test release')}]
        }})
      }
      if (url.origin === host && request.method() === 'GET') {
        if (url.pathname === '/client.json') return await route.fulfill({ json:{ api, version } })
        const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
        if (file === 'style.css') return await route.fulfill({ contentType:'text/css; charset=utf-8', body:styles })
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
        if (result.status >= 300) {
          const op=data.toString('ascii',0,24).split('\0')[0]
          errors.push('HTTP '+result.status+(/^[a-z_]{1,23}$/.test(op)?' '+op:''))
        }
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
  assert.ok(await page.evaluate(()=>window.testLinks))
  assert.equal(await page.locator('[data-action=inviteHandler]').count(),0)
  assert.equal(releaseChecks,1)
  assert.equal(await page.locator('#updateBar').isVisible(),false)
  return page
}

const click = (p, action, id) => p.locator('[data-action="' + action + '"]'
  + (id ? '[data-id="' + id + '"]' : '')+':visible').first().click()
const message = (p, text) => p.locator('#messages .text').filter({hasText:text}).waitFor()
async function enter(p, selector, text) {
  const field = p.locator(selector)
  await field.fill(text)
  await field.press('Enter')
}

async function register(p,nick) {
  assert.equal(await p.locator('#firstInvite').isVisible(),false)
  await enter(p,'#nickname',nick)
  for(const action of ['create','join']) await p.locator('#home [data-action='+action+']').waitFor()
  assert.ok(await p.evaluate(()=>window.testBound===true))
  assert.ok(requests.includes(['start',nick].join('\0')))
}

async function invite(p,reusable=false) {
  await click(p,'invite')
  const single=p.locator('#singleInvite'), ttl=p.locator('#inviteTTL')
  assert.ok(await single.isChecked())
  assert.equal(await ttl.inputValue(),'604800')
  if(reusable) {
    await single.uncheck()
    await ttl.selectOption('0')
  }
  await p.evaluate(()=>{window.testCopy=null})
  await click(p,'newInvite')
  await p.waitForFunction(()=>typeof window.testCopy==='string')
  const invitation=await p.evaluate(()=>window.testCopy)
  const prefix=api+'#join/'
  assert.ok(invitation.startsWith(prefix))
  const match=/^([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(invitation.slice(prefix.length))
  assert.ok(match)
  const [,code,key]=match
  await p.evaluate(()=>{window.testCopy=null})
  await p.locator('dialog [data-action=copy]').first().click()
  assert.ok(await p.evaluate(()=>window.testCopy)===invitation)
  assert.ok(!(await p.locator('dialog').innerHTML()).includes(key))
  const fields=await p.locator('dialog input').evaluateAll(inputs=>inputs.map(input=>input.value))
  assert.ok(fields.every(value=>!value.includes(key)))
  return {invitation,code,key}
}

async function invitationPage(browser) {
  stage = 'Страница приглашения без передачи ключа в HTTP'
  const context = await browser.newContext({serviceWorkers:'block'})
  context.setDefaultTimeout(5000)
  const base = 'https://chat.example.invalid/mortcord/v1'
  const code = random(16), key = random(32), link = base+'#join/'+code+'.'+key
  const seen = []
  try {
    await context.addInitScript(fakeClipboard)
    await context.route('**/*',async route => {
      const request = route.request()
      const suffix = request.url() === base ? '' : request.url() === base+'?open.js' ? '?open.js' : null
      const headers = JSON.stringify(await request.allHeaders())
      if(suffix === null || request.method() !== 'GET' || request.postData() !== null ||
          headers.includes(code) || headers.includes(key) || headers.includes('#join/')) {
        errors.push('Лишний запрос на странице приглашения')
        return route.abort()
      }
      const response = await context.request.get(api+suffix,{timeout:5000,maxRedirects:0,
        headers:{'x-forwarded-proto':'https','x-forwarded-for':'192.0.2.2'}})
      seen.push([suffix,response.status()])
      await route.fulfill({response})
    })
    const page = await context.newPage()
    page.on('pageerror',() => errors.push('Ошибка страницы приглашения'))
    await page.goto(link)
    assert.equal(page.url(),base)
    const open = page.getByRole('link',{name:'Открыть Mortcord'})
    assert.equal(await open.getAttribute('href'),'mortcord://join/#'+code+'.'+key)
    assert.equal(await page.getByRole('link',{name:'Скачать для Windows'}).getAttribute('href'),
      'https://github.com/nookie14883/mortcord/releases/latest/download/Mortcord-Windows-x64.zip')
    await page.locator('#copy').click()
    assert.equal(await page.evaluate(() => window.testCopy),link)
    assert.deepEqual(seen,[['',200],['?open.js',200]])
  } finally {
    await context.close()
  }
}

async function magic(browser,admin,participant,server,history,key) {
  stage='Магия — открытие голосового канала владельцем'
  const room=server.channels.find(c=>c.kind==='voice').id
  await admin.keyboard.press('Escape')
  await admin.click('.cover')
  await click(admin,'magicSettings')
  await admin.check('#edit input[name=enabled]')
  await admin.selectOption('#edit select[name=room]',String(room))
  await admin.click('#edit .primary')
  await participant.locator('#channels .magic-flag').waitFor()
  await click(participant,'voice',room)
  await participant.locator('#channels .listener').waitFor()

  stage='Магия — поиск новичком и чтение истории'
  const master=random(32), guest=await client(browser,master)
  await register(guest,'Тася')
  const start=requests.length
  await guest.click('#home [data-action=magic]')
  await message(guest,history)
  stage='Магия — вход в разговор и подтверждение выдачи ключа'
  await guest.locator('#call [data-action=leave]').waitFor()
  await guest.locator('#channels .listener').filter({hasText:'Лина'}).waitFor()
  await participant.locator('#channels .listener').filter({hasText:'Тася'}).waitFor()
  const state=await call(master,200,'state')
  assert.deepEqual(state.servers.map(s=>s.id),[server.id])
  assert.equal(state.servers[0].members.find(m=>m.id===state.me)?.role,'member')
  assert.equal(state.users.find(u=>u.id===state.me)?.pioneer,true)
  assert.equal(state.voice.members.length,2)
  assert.ok(state.voice.video && state.voice.videoRelay && state.voice.members.every(m=>m.channel===room && m.v4 && m.v5 && m.v6))
  const source=state.voice.members.find(m=>m.id!==state.me)
  const flow=requests.slice(start).map(body=>body.split('\0'))
  const seek=flow.find(r=>r[0]==='magic_seek')
  assert.ok(seek && /^04[0-9a-f]{128}$/.test(seek[1]))
  const grant=flow.find(r=>r[0]==='magic_grant')
  assert.ok(grant && grant[1]===String(source.session) && grant[2]===String(state.me))
  assert.ok(grant[3]===seek[1] && grant[4].length===214 && grant[4].slice(130,134)==='mc1.')
  assert.ok(flow.some(r=>r[0]==='magic_join' && r[1]===seek[1]))
  assert.ok(flow.every(r=>r[0]!=='join_server'))

  stage='Магия — двусторонний звук и повторный вход без новой выдачи ключа'
  for(const [page,id] of [[participant,state.me],[guest,source.id]]) {
    await page.locator('#channels .listener[data-id="'+id+'"] .avatar.speaking').waitFor()
  }
  stage='Управление из трея и защита от устаревших команд'
  const listener=guest.locator('#channels .listener[data-id="'+source.id+'"]')
  const initial=await participant.evaluate(()=>testTray.status)
  assert.match(initial,/^tray:[0-9a-f]{16}:on:on$/)
  await participant.evaluate(()=>testTray.select('sound-off'))
  await guest.waitForFunction(id=>document.querySelector('#channels .listener[data-id="'+id+'"]')?.dataset.voiceStatus==='deaf',source.id)
  assert.match(await participant.evaluate(()=>testTray.status),/:blocked:off$/)
  await participant.evaluate(()=>{
    testTray.select('mic-on')
    if(!testTray.status.endsWith(':blocked:off'))throw Error('При отключённом звуке открылся микрофон')
    testTray.select('sound-on')
  })
  await guest.locator('#channels .listener[data-id="'+source.id+'"][data-voice-status=mic]').waitFor()
  const silent=await participant.evaluate(()=>testTray.status)
  assert.match(silent,/:off:on$/)
  await participant.evaluate(old=>{
    testTray.select('mic-on',old)
    testTray.select('leave',old)
    testTray.select('mic-off')
  },initial)
  assert.equal(await participant.evaluate(()=>testTray.status),silent)
  await participant.evaluate(()=>testTray.select('mic-on'))
  await listener.locator('.avatar.speaking').waitFor()
  assert.match(await participant.evaluate(()=>testTray.status),/:on:on$/)
  await participant.evaluate(()=>testTray.select('mic-off'))
  await participant.evaluate(old=>testTray.select('mic-on',old),silent)
  assert.match(await participant.evaluate(()=>testTray.status),/:off:on$/)
  await guest.locator('#channels .listener[data-id="'+source.id+'"][data-voice-status=mic]').waitFor()
  await guest.evaluate(()=>testTray.select('leave'))
  await guest.waitForFunction(()=>testTray.status==='call:idle')
  await participant.locator('#channels .listener').filter({hasText:'Тася'}).waitFor({state:'hidden'})
  await participant.click('#call [data-action=leave]')
  await guest.reload()
  await message(guest,history)
  assert.equal(requests.filter(body=>body.startsWith('magic_grant\0')).length,1)
  assert.ok(!requests.some(body=>body.includes(history)||body.includes(master)||body.includes(key)))
  const stored=await guest.evaluate(()=>JSON.stringify(localStorage))
  assert.ok(![key,history,master].some(s=>stored.includes(s)))
  return [master,hash(master),seek[1],grant[4]]
}

async function scenario(browser, owner, member) {
  await invitationPage(browser)
  stage = 'Проверка CORS и входа без приглашения'
  const cors = await proxy('OPTIONS', null, Buffer.alloc(0))
  assert.equal(cors.status, 204)
  assert.equal(cors.headers['access-control-allow-origin'], host)
  assert.equal(cors.headers['access-control-max-age'],'300')
  assert.equal(cors.headers['content-length'],undefined)
  assert.equal(cors.headers['x-mortcord-version'], version)
  for(const token of [owner,member]) assert.deepEqual(await call(token,200,'state'),{me:null})

  stage = 'Первый вход и создание сервера'
  const a = await client(browser,owner)
  await register(a,'Лина')
  await click(a,'create')
  await enter(a,'#edit input[name=name]','Тестовая команда')
  await a.locator('.topic').getByText('общий').waitFor()
  const first = 'Встречаемся в восемь? ' + random(8)
  const second = 'Да, до встречи! ' + random(8)
  stage = 'Не закрывать поиск при запоздалом подтверждении отправки'
  await a.evaluate(()=>{
    const fetch=window.fetch
    window.fetch=async (url,options)=>{
      if(options?.body?.startsWith('send\0')) {
        window.fetch=fetch
        await new Promise(resolve=>{window.finishPost=resolve})
      }
      return fetch(url,options)
    }
  })
  await enter(a,'#composer textarea',first)
  await a.waitForFunction(()=>!!window.finishPost)
  assert.ok(await a.isDisabled('#composer .send[aria-busy=true]'))
  await a.press('#composer textarea','Enter')
  assert.ok(await a.isDisabled('#composer [data-action=attach]'))
  await a.keyboard.press('Control+f')
  await a.fill('#search input','Встречаемся')
  await a.evaluate(()=>window.finishPost())
  await message(a,first)
  assert.equal(await a.inputValue('#search input'),'Встречаемся')
  assert.ok(await a.locator('#search input:focus').count())
  assert.equal(await a.getAttribute('#composer .send','aria-busy'),'false')
  await a.keyboard.press('Escape')

  stage = 'Приглашение второго профиля'
  const before=Math.floor(Date.now()/1000)
  const {invitation,code,key}=await invite(a)
  const single=(await call(owner,200,'state')).servers[0].invites.find(i=>i.code===code)
  assert.ok(single?.once && single.expires>=before+604800 && single.expires<=Math.floor(Date.now()/1000)+604800)
  await a.keyboard.press('Escape')
  const b = await client(browser,member)
  await register(b,'Борис')
  const initial=await call(member,200,'state')
  assert.equal(initial.servers.length,0)
  assert.equal(initial.canCreateServer,true)
  await click(b,'join')
  const field=b.locator('#edit input[name=name]')
  await field.fill(invitation)
  assert.equal(await field.evaluate(input=>input.type),'text')
  assert.ok(await field.inputValue()===invitation)
  await field.press('Enter')
  await message(b,first)
  assert.ok(requests.includes(['join_server',code].join('\0')))
  stage='Статус отсутствия по сигналу Windows'
  const idle=state=>b.evaluate(state=>window.chrome.webview.dispatchEvent(new MessageEvent('message',{data:'presence:'+state})),state)
  await idle('idle')
  await a.locator('#people .member').filter({hasText:'Борис'}).locator('.avatar i.away').waitFor()
  await idle('active')
  await a.locator('#people .member').filter({hasText:'Борис'}).locator('.avatar i.online').waitFor()
  const third=random(32)
  await call(third,200,'start','Другой пользователь')
  await call(third,400,'join_server',code)
  assert.equal(await b.locator('[data-action=invite]:visible').count(),0)

  stage = 'Ответ участника и повторное открытие профилей'
  await b.locator('.message').filter({hasText:first}).hover()
  await b.locator('.message [data-action=reply]').click()
  await b.locator('#replying').waitFor()
  const note='Черновик 🦉 '+random(8)
  await b.fill('#composer textarea',note+' @Лин')
  await b.locator('#mentionList [role=option]').filter({hasText:'Лина'}).click()
  await b.waitForFunction(()=>window.testSaved?.[0]?.mentions.length===1)
  assert.ok(!requests.some(r=>r.includes(note)))
  assert.ok(!await b.evaluate(n=>JSON.stringify([localStorage,sessionStorage]).includes(n),note))
  await b.reload()
  await message(b,first)
  await b.locator('#replying').waitFor()
  assert.equal(await b.inputValue('#composer textarea'),note+' @Лина ')
  stage = 'Личное упоминание в зашифрованном ответе'
  await enter(b,'#composer textarea','@Лина, '+second)
  await message(a,second)
  await a.locator('#messages .mention.mine').waitFor()
  await a.waitForFunction(()=>window.mentionCues===1)
  assert.equal(await b.evaluate(()=>window.mentionCues),0)
  await b.waitForFunction(()=>window.testSaved?.length===0)
  await Promise.all([a.reload(), b.reload()])
  for (const p of [a,b]) {
    await message(p,first)
    await message(p,second)
    assert.equal(await p.evaluate(()=>window.mentionCues),0)
    await p.locator('.reply-link').filter({hasText:first}).waitFor()
    assert.equal(await p.inputValue('#composer textarea'),'')
    assert.ok(!await p.locator('#replying').isVisible())
    const storage = await p.evaluate(()=>JSON.stringify(localStorage))
    assert.ok(![owner,member,key,invitation].some(value=>storage.includes(value)))
  }

  stage = 'Права и содержимое API'
  const state = await call(member,200,'state')
  assert.equal(state.canCreateServer,true)
  const raw = await proxy('POST',hash(member),Buffer.from('state'))
  const digest = createHash('sha256').update(raw.body).digest('hex')
  assert.deepEqual(await call(member,200,'state','if-'+digest),{same:true})
  assert.equal((await call(member,200,'state','if-'+'0'.repeat(64))).me,state.me)
  assert.equal(state.servers.length,1)
  const joined = state.servers[0]
  const ownerId=joined.members.find(m=>m.role==='owner').id
  assert.equal(joined.members.find(m=>m.id===state.me).role,'member')
  assert.equal(joined.invites.length,0)
  const chat = joined.channels.find(c=>c.kind==='text')
  assert.equal(chat.messages.length,2)
  assert.ok(chat.messages.every(m=>/^mc1\.[A-Za-z0-9+/]+=*$/.test(m.text)))
  assert.equal(requests.filter(x=>x.startsWith('send\0')).length,2)
  for (const m of chat.messages) assert.ok(requests.includes(['send',chat.id,m.text].join('\0')))
  await call(member,400,'role',joined.id,state.me,'admin')
  await call(member,400,'invite',joined.id,random(16))
  await call(member,400,'send',chat.id,'Проверка отклонения незашифрованного текста')
  const data = JSON.stringify([state,await call(owner,200,'state'),requests])
  // Сохранённый службой проверочный хеш не даёт прав владельца или участника.
  for (const master of [owner,member,third]) {
    assert.deepEqual(await call(hash(master),200,'state'),{me:null})
  }
  const secrets = [owner,member,third].flatMap(master=>[master,hash(master),hash(hash(master))])
  secrets.push(key,first,second,'mc-reply-1:','<@'+ownerId+'>')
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

  stage = 'Резервный голос в сетевом API'
  const pubA='04'+random(64), pubB='04'+random(64)
  const {session:alice}=await call(owner,200,'voice_join',voiceId,'v3',pubA)
  const {session:boris}=await call(member,200,'voice_join',voiceId,'v3',pubB)
  const unbound=await call(owner,200,'state')
  assert.ok(unbound.voice.relay && unbound.voice.members.every(p=>!p.key))
  const packet=randomBytes(384).toString('base64')
  const poll=(who,status,session,n,packets='')=>call(who,status,'voice_media',voiceId,session,n,packets)
  await poll(member,400,boris,1,alice+':'+packet)
  await call(owner,200,'voice_fallback',voiceId,alice,state.me,boris)
  const participants=(await call(member,200,'state',boris)).voice.members
  assert.ok(participants.some(p=>p.session===alice && p.relay && p.key===pubA))
  await poll(member,200,boris,2,alice+':'+packet)
  assert.deepEqual((await poll(owner,200,alice,1)).frames,[{from:boris,seq:2,data:packet}])
  await call(owner,200,'mute',joined.id,state.me,'voice','1')
  await poll(member,200,boris,3,alice+':'+packet)
  assert.deepEqual((await poll(owner,200,alice,2)).frames,[])
  await call(owner,200,'disconnect',joined.id,state.me)
  await poll(member,400,boris,4)
  await call(owner,200,'mute',joined.id,state.me,'voice','0')
  await call(owner,200,'voice_leave',alice)

  stage = 'Передача видео через сетевой API и сброс очереди при остановке'
  const {session:cast}=await call(owner,200,'voice_join',voiceId,'v6',pubA)
  const {session:watch}=await call(member,200,'voice_join',voiceId,'v6',pubB)
  await call(owner,200,'voice_fallback',voiceId,cast,state.me,watch)
  await call(owner,200,'voice_status',cast,'on','screen')
  const wrap=randomBytes(60).toString('base64')
  const block=randomBytes(45000).toString('base64')
  const transmit=n=>call(owner,200,'voice_video',voiceId,cast,n,watch+':'+wrap,block)
  const fetchVideo=n=>call(member,200,'voice_video',voiceId,watch,n,'','')
  await transmit(1)
  const frames=(await fetchVideo(1)).frames
  assert.ok(frames.length===1 && frames[0].key===wrap && frames[0].from===cast && frames[0].data===block)
  await transmit(2)
  await call(owner,200,'voice_status',cast,'on','off')
  assert.deepEqual((await fetchVideo(2)).frames,[])
  await call(owner,200,'voice_leave',cast)
  await call(member,200,'voice_leave',watch)

  stage = 'Свой сервер второго профиля и разграничение видимости'
  await click(b,'create')
  const name='Сервер Бориса'
  await enter(b,'#edit input[name=name]',name)
  await b.locator('.cover').getByText(name,{exact:true}).waitFor()
  const mine=(await call(member,200,'state')).servers.find(s=>s.name===name)
  assert.ok(mine && mine.id!==joined.id)
  assert.equal(mine.members.length,1)
  assert.equal(mine.members[0].id,state.me)
  assert.equal(mine.members[0].role,'owner')
  assert.deepEqual((await call(owner,200,'state')).servers.map(s=>s.id),[joined.id])
  assert.equal((await call(third,200,'state')).servers.length,0)

  stage = 'Бессрочная ссылка, повторное использование и отзыв'
  const shared=await invite(b,true)
  const invites=async()=>(await call(member,200,'state')).servers.find(s=>s.id===mine.id).invites
  const permanent=(await invites()).find(i=>i.code===shared.code)
  assert.ok(permanent && !permanent.once && permanent.expires===0)
  await call(third,200,'join_server',shared.code)
  assert.deepEqual((await call(third,200,'state')).servers.map(s=>s.id),[mine.id])
  assert.ok((await invites()).some(i=>i.code===shared.code))
  stage = 'Ссылка в чате, подтверждение и ключ нового сервера'
  await b.keyboard.press('Escape')
  const greeting='Сообщение на втором сервере '+random(8)
  await enter(b,'#composer textarea',greeting)
  await message(b,greeting)
  await click(b,'server',joined.id)
  await message(b,first)
  await enter(b,'#composer textarea','Жду вас '+shared.invitation)
  const button=a.locator('#messages [data-action=openInvite]')
  await button.waitFor()
  assert.ok(!(await a.locator('#messages').innerHTML()).includes(shared.key))
  await button.click()
  await a.locator('#edit[data-type=join]').waitFor()
  assert.equal((await call(owner,200,'state')).servers.length,1)
  await a.click('#edit .primary')
  await message(a,greeting)
  assert.equal((await call(owner,200,'state')).servers.length,2)
  assert.ok(requests.every(body=>!body.includes(greeting)))
  stage = 'Отзыв бессрочной ссылки'
  await click(b,'server',mine.id)
  await message(b,greeting)
  await click(b,'invite')
  await b.locator('dialog [data-action=revoke]').click()
  await b.locator('dialog [data-action=copy]').waitFor({state:'hidden'})
  assert.equal((await invites()).length,0)
  await call(owner,400,'join_server',shared.code)
  const protectedValues=await magic(browser,b,a,mine,greeting,shared.key)
  assert.ok(requests.every(body=>!body.includes(key) && !body.includes(shared.key)))
  assert.deepEqual(errors,[])
  return [...secrets,...protectedValues,code,shared.code,shared.key,greeting,pubA,pubB,packet]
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
      args:['--use-fake-device-for-media-stream','--mute-audio',
        '--disable-background-networking','--disable-component-update','--disable-sync',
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
  console.log('OK: регистрация, серверы, ссылки и отзыв, Магия, шифрование, журнал, вложения, роли, резервный голос и мут')
}

// Не выводим тела запросов и значения полей приглашения даже при сбое Playwright.
main().catch(error=>{
  console.error(stage + ' — ' + error.name, error.stack?.match(/beta\.cjs:\d+/)?.[0]||'',errors)
  process.exitCode = 1
})
