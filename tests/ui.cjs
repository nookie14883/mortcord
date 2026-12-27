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

async function checkPicture(p,action,bytes) {
  const picture=p.locator('.file-view .file-preview')
  const img=picture.locator('img')
  await img.evaluate(image=>image.decode())
  const copy=p.locator('.file-view .file-copy')
  const note=p.locator('.file-copy-note')
  await copy.waitFor()
  await p.evaluate(()=>{
    window.pictureWrites=0
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      async write([item]) {
        window.pictureWrites++
        if(window.pictureWrites===2) throw Error('Denied')
        const blob=await item.getType('image/png')
        window.pictureBytes=Array.from(new Uint8Array(await blob.arrayBuffer()))
      }
    }})
  })
  assert.ok(await copy.evaluate(el=>{
    const r=el.getBoundingClientRect()
    el.focus()
    const selection=getSelection()
    selection.selectAllChildren(document.querySelector('.file-info strong'))
    const native=el.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyC',ctrlKey:true,bubbles:true,cancelable:true}))
    selection.removeAllRanges()
    return native && !window.pictureWrites && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight
  }),'Копирование фрагмента имени сохраняет стандартное поведение')
  await copy.click()
  await note.filter({hasText:'Картинка скопирована'}).waitFor()
  assert.ok(Buffer.from(await p.evaluate(()=>window.pictureBytes)).equals(bytes))
  assert.equal(await picture.getAttribute('aria-expanded'),'false')
  const initial=await img.boundingBox()
  await img.click()
  assert.equal(await picture.getAttribute('aria-expanded'),'true')
  assert.ok((await img.boundingBox()).height>initial.height)
  await p.keyboard.press('Control+c')
  await note.filter({hasText:'Не удалось скопировать'}).waitFor()
  assert.equal(await p.evaluate(()=>window.pictureWrites),2)
  assert.equal(await picture.evaluate(el=>el===document.activeElement),true)
  assert.equal(await picture.getAttribute('aria-expanded'),'true')
  await p.evaluate(()=>{
    delete navigator.clipboard
    delete window.pictureWrites
    delete window.pictureBytes
  })
  assert.ok(await p.locator('.file-view '+action).evaluate(el=>{
    const r=el.getBoundingClientRect()
    return r.width>0 && r.height>0 && r.top>=0 && r.bottom<=innerHeight && r.left>=0 && r.right<=innerWidth
  }))
  await p.keyboard.press('Escape')
  await p.locator('.file-preview[aria-expanded=false]:focus').waitFor()
  assert.equal(await p.locator('#dialog').isVisible(),true)
  await p.keyboard.press('Enter')
  assert.equal(await picture.getAttribute('aria-expanded'),'true')
  await img.click()
  assert.equal(await picture.getAttribute('aria-expanded'),'false')
}

async function checkInviteCopy(page) {
  const button=page.locator('.invites [data-action=copy]')
  const field=page.locator('.invite-code input')
  const hint=page.locator('.invite-manual')
  assert.ok(await button.evaluate(el=>el===document.activeElement &&
    el.getBoundingClientRect().bottom<=el.closest('dialog').getBoundingClientRect().bottom),
    'Новая ссылка должна быть видна и доступна с клавиатуры')
  // Do not touch the actual system clipboard.
  await page.evaluate(()=>{
    let request=0
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      async writeText(value) {
        const current=++request
        if(current===1) await new Promise(resolve=>{window.finishCopy=resolve})
        if(current!==2) throw new Error('Буфер недоступен')
        window.copiedInvite=value
      }
    }})
  })
  await button.click()
  await button.click()
  await button.filter({hasText:'Скопировано'}).waitFor()
  assert.ok(await field.evaluate(el=>el.value===window.copiedInvite))
  await page.evaluate(()=>window.finishCopy())
  assert.equal(await hint.isVisible(),false)
  assert.ok(await button.evaluate(el=>el===document.activeElement))
  await button.click()
  await hint.waitFor()
  assert.equal(await button.innerText(),'Копировать')
  assert.ok(await field.evaluate(el=>el===document.activeElement &&
    el.selectionStart===0 && el.selectionEnd===el.value.length))
  await page.keyboard.press('Tab')
  assert.equal(await hint.isVisible(),false)
  await page.evaluate(()=>{
    delete navigator.clipboard
    delete window.finishCopy
    delete window.copiedInvite
  })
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
        p.on('requestfailed',req=>{
          const reason=req.failure()?.errorText
          const path=new URL(req.url()).pathname
          if(reason!=='net::ERR_ABORTED' && /^\/[\w.-]*$/.test(path) && /^net::ERR_\w+$/.test(reason))
            console.error('Локальный запрос',path,reason)
        })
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
    // Keep the refresh of the first closed form in flight until the next
    // form has been submitted. Neither submit may be dropped.
    await page.evaluate(()=>{
      const request=window.fetch
      let saved=false
      window.fetch=async (url,options)=>{
        const op=options?.body?.split('\0',1)[0]
        if(op==='channel_save') saved=true
        if(saved && op==='state') {
          window.fetch=request
          await new Promise(resolve=>{window.finishRefresh=resolve})
        }
        return request(url,options)
      }
    })
    await submit(page)
    await page.waitForFunction(()=>!!window.finishRefresh)
    await click(page,'channel','voice')
    await enter(page.locator('#edit input[name=name]'),'Монтажная')
    await page.evaluate(()=>window.finishRefresh())
    await page.locator('.topic').getByText('редакция').waitFor()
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
    await page.setViewportSize({width:360,height:380})
    await click(page,'newInvite')
    const revoked = await copy.inputValue()
    assert.match(revoked,/^mortcord:\/\/join\/#[0-9a-f]{32}$/)
    await page.locator('.invites footer').filter({hasText:'До '}).waitFor()
    await checkInviteCopy(page)
    await click(page,'revoke')
    await copy.waitFor({state:'detached'})
    assert.ok(await page.locator('.invites [data-action=newInvite]').evaluate(el=>el===document.activeElement))
    assert.equal(await page.inputValue('#inviteTTL'),'3600')
    await page.setViewportSize(desktop)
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
    const refusal=peer.waitForResponse(r=>r.url()===host+'/api' && r.request().postData()?.startsWith('join_server\0'))
    await enter(invite,revoked)
    assert.equal((await refusal).status(),400,'Отозванное приглашение должно быть отклонено')
    await peer.locator('#edit #error').filter({hasText:'Приглашение недействительно или истекло'}).waitFor()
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
    // Drop asks for confirmation even for a single image. A multiple drop
    // must not silently select and send the first file.
    const drop=async count=>page.evaluate(count=>{
      const dataTransfer=new DataTransfer()
      for(let i=0;i<count;i++)dataTransfer.items.add(new File(['hello'],'file'+i+'.txt'))
      const target=document.querySelector('#feed')
      const event=name=>target.dispatchEvent(new DragEvent(name,{bubbles:true,cancelable:true,dataTransfer}))
      event('dragover')
      const shown=document.querySelector('#dropHint').offsetHeight>0
      event('drop')
      return shown && document.querySelector('#dropHint').hidden
    },count)
    assert.ok(await drop(2))
    await page.locator('#notice').filter({hasText:'по одному'}).waitFor()
    assert.equal(await page.locator('.file-view').count(),0)
    assert.ok(await drop(1))
    await page.locator('.file-view strong').filter({hasText:'file0.txt'}).waitFor()
    assert.equal(await page.locator('.file-copy').isVisible(),false)
    await page.click('.file-view .secondary')
    const pictureBytes=Buffer.from(await page.evaluate(()=>{
      const canvas=document.createElement('canvas')
      canvas.width=1280
      canvas.height=720
      const ctx=canvas.getContext('2d')
      ctx.fillStyle='#242438'
      ctx.fillRect(0,0,1280,720)
      ctx.fillStyle='#bba6ff'
      ctx.font='bold 76px sans-serif'
      ctx.fillText('Mortcord',450,390)
      return canvas.toDataURL('image/png').split(',')[1]
    }),'base64')
    const attachment={name:'preview.png',mimeType:'image/png',buffer:pictureBytes}
    await page.fill('#composer textarea','Черновик к картинке')
    await page.locator('#attachment').setInputFiles(attachment)
    await page.locator('.file-view img').evaluate(img=>img.decode())
    assert.ok((await page.innerText('.file-destination')).includes(await page.innerText('.topic .cut')))
    if(process.env.MORTCORD_PREVIEW==='1') {
      await page.locator('#dialog').screenshot({path:path.join(process.env.TEMP,'upload.png'),animations:'disabled'})
      console.log('Превью '+process.env.TEMP)
    }
    await page.setViewportSize({width:384,height:380})
    await checkPicture(page,'button.primary',pictureBytes)
    if(process.env.MORTCORD_PREVIEW==='1') {
      await page.locator('.file-copy-note:empty').waitFor({state:'attached'})
      await page.screenshot({path:path.join(process.env.TEMP,'upload-small.png'),animations:'disabled'})
    }
    assert.ok(await page.locator('.file-view .primary').evaluate(el=>{
      const r=el.getBoundingClientRect()
      return r.bottom<=innerHeight && r.left>=0 && r.right<=innerWidth
    }))
    await page.keyboard.press('Escape')
    assert.equal(await page.inputValue('#composer textarea'),'Черновик к картинке')
    assert.equal(await peer.locator('.file-card').count(),0)
    // JPEG в буфере WebView2, отмена предпросмотра во время записи.
    const jpeg=await page.evaluate(()=>{
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
        async write([item]) {
          window.pictureType=item.types[0]
          await new Promise(resolve=>{window.finishPictureCopy=resolve})
          throw Error('Denied')
        }
      }})
      return document.createElement('canvas').toDataURL('image/jpeg').split(',')[1]
    })
    await page.locator('#attachment').setInputFiles({name:'кадр.jpg',mimeType:'image/jpeg',buffer:Buffer.from(jpeg,'base64')})
    await page.click('.file-copy')
    await page.waitForFunction(()=>!!window.finishPictureCopy)
    assert.equal(await page.evaluate(()=>window.pictureType),
      await page.evaluate(()=>ClipboardItem.supports?.('image/jpeg')?'image/jpeg':'image/png'))
    await page.keyboard.press('Escape')
    await page.setViewportSize({width:1440,height:890})
    await page.locator('#attachment').setInputFiles(attachment)
    await page.locator('.file-copy').waitFor()
    await page.evaluate(()=>{
      window.finishPictureCopy()
      delete window.finishPictureCopy
      delete window.pictureType
      delete navigator.clipboard
    })
    assert.equal(await page.locator('.file-copy-note').textContent(),'')
    await page.locator('.file-preview').press('Space')
    await page.locator('.file-preview[aria-expanded=true]').waitFor()
    await page.click('.file-view button.primary')
    await peer.locator('.file-card').click()
    assert.equal(await page.inputValue('#composer textarea'),'Черновик к картинке')
    await page.fill('#composer textarea','')
    await checkPicture(peer,'a[download]',pictureBytes)
    await peer.locator('.file-preview').click()
    const [download]=await Promise.all([peer.waitForEvent('download'),peer.locator('.file-view a[download]').click()])
    assert.equal(download.suggestedFilename(),'preview.png')
    const chunks=[]
    for await(const part of await download.createReadStream()) chunks.push(part)
    assert.ok(Buffer.concat(chunks).equals(pictureBytes))
    await peer.keyboard.press('Escape')
    await peer.locator('.file-preview[aria-expanded=false]').waitFor()
    await peer.keyboard.press('Escape')
    await peer.locator('.file-card').click({button:'right'})
    await peer.click('#actions [data-action=bookmark]')
    await peer.locator('.message[data-bookmarked] .file-card').waitFor()
    await peer.click('#servers [data-action=homeMenu]')
    await peer.click('#dialog [data-action=bookmarks]')
    const saved=peer.locator('#bookmarkList .bookmark-text')
    await saved.waitFor()
    assert.equal(await saved.textContent(),'preview.png')
    await peer.keyboard.press('Escape')
    await peer.keyboard.press('Control+Shift+f')
    await peer.fill('#allQuery','preview.png')
    assert.equal(await peer.textContent('#allList .bookmark-text'),'preview.png')
    await peer.fill('#allQuery','mc-file-1:')
    assert.equal(await peer.locator('#allList .bookmark-row').count(),0)
    await peer.keyboard.press('Escape')
    assert.equal(await page.locator('.message[data-bookmarked]').count(),0)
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
    await page.locator('.topic').waitFor()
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
