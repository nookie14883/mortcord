// Запускать на пустом экземпляре Mortcord. Для превью используем те же тестовые профили.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')
const host = 'http://127.0.0.1:4142'
const preview = process.argv.includes('--preview')

const click = (p, action, id) => p.locator('[data-action="' + action + '"]'
  + (id ? '[data-id="' + id + '"]' : '') + ':visible').first().click()
const channel = (p, name) => p.locator('.channel').filter({hasText:name})
const member = (p, name) => p.locator('#people .member').filter({hasText:name})
const message = (p, text) => p.locator('#messages').getByText(text, {exact:true})

async function enter(input, value) {
  await input.fill(value)
  await input.press('Enter')
}
async function submit(p) {
  await p.click('#edit .primary')
  await p.locator('#dialog').waitFor({state:'hidden'}).catch(async e=>{
    const error=await p.locator('#error').textContent()
    throw new Error(error||e.message)
  })
}
async function checkUpdates(p,scope) {
  await p.click(scope+' [data-action=updates]')
  await p.locator('#releasePanel').waitFor()
  await p.keyboard.press('Escape')
  await p.locator('#dialog').waitFor({state:'hidden'})
}
async function start(p, name, suffix = '/') {
  const headers=(await p.goto(host + suffix)).headers()
  assert.equal(headers['cache-control'],'no-store')
  assert.equal(headers['referrer-policy'],'no-referrer')
  const csp=headers['content-security-policy']
  for(const policy of ["default-src 'none'","script-src 'self'","frame-ancestors 'none'","form-action 'none'"]) {
    assert.ok(csp.includes(policy))
  }
  assert.doesNotMatch(csp,/unsafe-inline|unsafe-eval/)
  await checkUpdates(p,'#start-tools')
  assert.equal(await p.locator('#welcome input').count(),1)
  await enter(p.locator('#welcome input[name=name]'), name)
  await p.locator('#home').waitFor()
  assert.equal(await p.locator('#app').isVisible(), false)
}
async function send(p, text) {
  await enter(p.locator('#composer textarea'), text)
  await message(p, text).waitFor()
}

async function main() {
  const browser = await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM || undefined,
    chromiumSandbox:true,
    args:['--use-fake-device-for-media-stream','--disable-background-networking','--disable-component-update','--no-default-browser-check','--disable-sync','--metrics-recording-only']
  })
  const errors = []
  let rejected = 0
  try {
    const desktop = {width:1440,height:890}
    async function openUser() {
      const context = await browser.newContext({viewport:desktop,locale:'ru-RU',reducedMotion:'reduce'})
      await context.route('**/*', route=>{
        if(new URL(route.request().url()).origin===host) return route.continue()
        errors.push('External resource blocked')
        return route.abort()
      })
      context.on('page',p=>{
        p.on('pageerror',err=>errors.push(err.message))
        p.on('console',msg=>{
          if(msg.type()!=='error') return
          // Chromium также сообщает об ожидаемом HTTP 400 для отозванного кода.
          if(msg.location().url===host+'/api' && msg.text().includes('400')) return
          errors.push(msg.text())
        })
        p.on('response',res=>{
          if(res.status()===400 && res.url()===host+'/api' && res.request().postData()?.startsWith('join_server\0')) rejected++
          else if(res.status()>=400) errors.push('HTTP '+res.status()+' '+new URL(res.url()).pathname)
        })
      })
      context.setDefaultTimeout(12500)
      return context.newPage()
    }
    const page = await openUser()
    await start(page,'Анна')
    assert.equal(await page.locator('html').getAttribute('data-theme'),'polaris')
    await click(page,'create')
    await enter(page.locator('#edit input[name=name]'),'Полярная студия')
    await page.locator('.topic').getByText('общий').waitFor()
    await member(page,'Анна').waitFor()
    assert.equal(await page.locator('#people .member').count(),1)
    assert.equal(await page.locator('#messages .message').count(),0)
    await page.locator('#messages .empty').waitFor()
    await page.locator('.channel').first().focus()
    await page.keyboard.press('ArrowDown')
    assert.equal(await channel(page,'Лобби').evaluate(el=>el===document.activeElement),true)

    await click(page,'profile')
    assert.equal(await page.locator('#dialog a[target="_blank"]').count(),0)
    await checkUpdates(page,'#dialog')
    await click(page,'profile')
    await page.fill('#edit input[name=name]','   ')
    await page.click('#edit .primary')
    await page.getByText('Заполните поле').waitFor()
    await page.fill('#edit input[name=name]','Алиса')
    await submit(page)
    await member(page,'Алиса').waitFor()
    await page.reload()
    await member(page,'Алиса').waitFor()

    await click(page,'channel','text')
    await page.fill('#edit input[name=name]','редакция')
    await page.check('[name=private]')
    await submit(page)
    await page.locator('.topic').getByText('редакция').waitFor()
    await click(page,'channel','voice')
    await enter(page.locator('#edit input[name=name]'),'Монтажная')
    await channel(page,'Монтажная').waitFor()
    await page.fill('#composer textarea','Черновик для редакции')
    await channel(page,'общий').click()
    await channel(page,'редакция').locator('.draft').waitFor()
    assert.ok(await page.isDisabled('.send'))
    await channel(page,'редакция').click()
    assert.equal(await page.inputValue('#composer textarea'),'Черновик для редакции')
    assert.ok(await page.isEnabled('.send'))
    await page.fill('#composer textarea','')
    await channel(page,'общий').click()
    assert.equal(await page.locator('#channels .draft').count(),0)

    await click(page,'invite')
    const copy = page.locator('dialog .invite-code input')
    assert.deepEqual(await page.locator('#inviteTTL option').evaluateAll(nodes=>nodes.map(n=>n.value)),
      ['3600','86400','604800','2592000','0'])
    await page.selectOption('#inviteTTL','3600')
    await click(page,'newInvite')
    const revoked = await copy.inputValue()
    assert.match(revoked,/^mortcord:\/\/join\/#[0-9a-f]{32}$/)
    await page.locator('.invites footer').filter({hasText:'До '}).waitFor()
    await click(page,'revoke')
    await copy.waitFor({state:'detached'})
    await page.selectOption('#inviteTTL','0')
    await click(page,'newInvite')
    const code = await copy.inputValue()
    assert.match(code,/^mortcord:\/\/join\/#[0-9a-f]{32}$/)
    await page.locator('.invites footer').filter({hasText:'Бессрочно'}).waitFor()
    assert.notEqual(code,revoked)
    await page.keyboard.press('Escape')

    const peer = await openUser()
    await start(peer,'Макс')
    await click(peer,'join')
    const invite = peer.locator('#edit input[name=name]')
    await enter(invite,revoked)
    await peer.getByText('Приглашение недействительно или истекло').waitFor()
    assert.equal(await peer.locator('#app').isVisible(),false)
    await enter(invite,code)
    await channel(peer,'Монтажная').waitFor()
    assert.equal(await channel(peer,'редакция').count(),0)
    const max = member(page,'Макс')
    const peerId = await max.getAttribute('data-id')
    assert.equal(await page.locator('#people .member').count(),2)
    async function setRole(role) {
      await max.click()
      await page.selectOption('select[name=role]',role)
      await submit(page)
    }
    await setRole('admin')
    await channel(peer,'редакция').waitFor()
    const admins=page.locator('#people [data-role="admin"]')
    await admins.locator('h3').filter({hasText:'Админ'}).waitFor()
    await admins.locator('.member').filter({hasText:'Макс'}).waitFor()

    const first = 'Вчера наконец сняли северное сияние. Посмотрим материал вместе?'
    await send(peer,first)
    await message(page,first).hover()
    await click(page,'addReaction')
    await page.locator('.choices button').first().click()
    await peer.locator('.reaction').waitFor()
    if(preview) {
      await send(page,'Да! Во сколько собираемся в Монтажной?')
      await send(peer,'В восемь. Хочу начать с общего плана озера, где ещё видны звёзды.')
      await send(peer,'Потом перейдём к крупным планам.')
      await send(page,'Тогда оставим в начале звук ветра. Там хорошо слышно, как трещит лёд.')
      await send(peer,'Согласен. Я уже собрал короткую версию, покажу на встрече.')
      await send(page,'Отлично, до вечера!')
    }

    for(const theme of ['white','polaris']) {
      await click(page,'theme')
      assert.equal(await page.locator('dialog [data-action=setTheme]').count(),2)
      const current = await page.locator('html').getAttribute('data-theme')
      assert.equal(await page.locator('dialog [data-id="'+current+'"]').getAttribute('aria-pressed'),'true')
      await click(page,'setTheme',theme)
      await page.reload()
      await message(page,first).waitFor()
      assert.equal(await page.locator('html').getAttribute('data-theme'),theme)
      if(preview) {
        await page.mouse.move(1,1)
        await page.locator('#notice').waitFor({state:'hidden'})
        await page.waitForFunction(()=>[...document.images].every(x=>x.complete&&x.naturalWidth))
        await page.screenshot({path:path.join(__dirname,'..','designs',theme+'.png')})
      }
      await page.setViewportSize({width:390,height:820})
      await click(page,'menu')
      await channel(page,'общий').click()
      await page.locator('#sidebar').waitFor({state:'hidden'})
      await click(page,'people')
      await max.waitFor()
      await page.keyboard.press('Escape')
      await page.locator('#people').waitFor({state:'hidden'})
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390)
      await page.setViewportSize(desktop)
    }
    await page.setViewportSize({width:900,height:720})
    await page.locator('#sidebar').waitFor()
    await page.locator('#people').waitFor({state:'hidden'})
    await click(page,'people')
    await max.waitFor()
    await page.keyboard.press('Escape')
    await page.setViewportSize(desktop)

    const escaped = 'привет <script>test</script> & "Rust"'
    await send(peer,escaped)
    await message(page,escaped).waitFor()
    assert.equal(await page.locator('#messages script').count(),0)
    await enter(peer.locator('#composer textarea'),'Приглашаю '+code)
    await page.locator('#messages .chat-invite').waitFor()
    assert.equal((await page.locator('#messages').innerHTML()).includes(code),false)
    await page.locator('#messages .chat-invite').click()
    await page.locator('#edit[data-type=join]').waitFor()
    assert.equal((await page.locator('#dialog').innerHTML()).includes(code),false)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+k')
    await page.fill('#search input','несуществующая строка')
    await page.getByText('Ничего не найдено').waitFor()
    await page.keyboard.press('Escape')
    await message(page,escaped).waitFor()

    await channel(peer,'редакция').click()
    await peer.locator('.topic').getByText('редакция').waitFor()
    await setRole('guest')
    await peer.locator('#readonly').waitFor()
    assert.equal(await channel(peer,'редакция').count(),0)
    assert.equal(await peer.locator('#composer textarea').isVisible(),false)

    const buffer = await page.locator('.cover').screenshot()
    await click(page,'profile')
    await click(page,'userAvatar')
    await page.locator('#avatarFile').setInputFiles({name:'me.png',mimeType:'image/png',buffer})
    await submit(page)
    await member(peer,'Алиса').locator('.avatar img').evaluate(img=>img.decode())
    await page.goto(host+'/?profile=2')
    assert.equal(await page.locator('#profile img').evaluate(async img=>{await img.decode();return img.naturalWidth}),96)
    await page.locator('#attachment').setInputFiles({name:'preview.png',mimeType:'image/png',buffer})
    await page.click('.file-view button.primary')
    await peer.locator('.file-card').click()
    await peer.locator('.file-view img').evaluate(img=>img.decode())
    const [download]=await Promise.all([peer.waitForEvent('download'),peer.locator('.file-view a[download]').click()])
    assert.equal(download.suggestedFilename(),'preview.png')
    const chunks=[]
    for await(const part of await download.createReadStream()) chunks.push(part)
    assert.ok(Buffer.concat(chunks).equals(buffer))
    await peer.keyboard.press('Escape')
    await page.locator('#attachment').setInputFiles({name:'large.bin',mimeType:'application/octet-stream',buffer:Buffer.alloc(5*1024*1024+1)})
    await page.getByText('Выберите непустой файл до 5 МБ.').waitFor()
    assert.equal(await page.locator('.file-card').count(),1)
    await click(page,'profile')
    await click(page,'userAvatar')
    await click(page,'clearAvatar')
    await submit(page)
    await member(peer,'Алиса').locator('.avatar img').waitFor({state:'detached'})
    await click(page,'settings')
    await click(page,'avatar')
    await page.locator('#avatarFile').setInputFiles({name:'studio.png',mimeType:'image/png',buffer})
    await submit(page)
    await page.locator('.server-tile img').waitFor()
    await page.reload()
    await page.locator('.server-tile img').evaluate(img=>img.decode())
    await message(page,escaped).waitFor()

    await click(page,'settings')
    await click(page,'leaveServer')
    await page.selectOption('select[name=successor]',peerId)
    await submit(page)
    await page.locator('#home').waitFor()
    await member(peer,'Макс').locator('.crown').waitFor()
    assert.equal(await peer.locator('#people .member').count(),1)
    await click(peer,'settings')
    await click(peer,'leaveServer')
    await submit(peer)
    await peer.locator('#home [data-action=restore]').click()
    await channel(peer,'общий').click()
    await message(peer,escaped).waitFor()
    await peer.locator('.server-tile img').evaluate(img=>img.decode())
    await member(peer,'Макс').locator('.crown').waitFor()
    assert.equal(rejected,1)
    assert.deepEqual(errors,[])
    console.log('OK: профиль, сервер, каналы, ссылки, роли, чат, поиск, темы, аватар, передача прав и восстановление')
  } finally {await browser.close()}
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
