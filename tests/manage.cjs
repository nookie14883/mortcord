// Отдельный локальный журнал и --test-ui запускает tests/check.cjs.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const host = 'http://127.0.0.1:4142'
const errors = []
let stage = 'Запуск'

async function user(browser,name) {
  const context = await browser.newContext({
    locale:'ru-RU',viewport:{width:1440,height:890},reducedMotion:'reduce',serviceWorkers:'block'
  })
  context.setDefaultTimeout(11000)
  await context.addInitScript(()=>{
    Object.defineProperty(navigator,'clipboard',{value:{async writeText(){}}})
  })
  await context.route('**/*',route=>{
    if(new URL(route.request().url()).origin===host) return route.continue()
    errors.push('Внешний запрос')
    return route.abort()
  })
  const page=await context.newPage()
  page.on('pageerror',err=>errors.push(name+' '+err.name))
  page.on('console',msg=>{if(msg.type()==='error') errors.push(name+' console.error')})
  page.on('response',res=>{if(res.status()>=400) errors.push(name+' HTTP '+res.status())})
  await page.goto(host)
  await page.fill('#welcome input[name=name]',name)
  await page.press('#welcome input[name=name]','Enter')
  await page.locator('#home').waitFor()
  return page
}

const group=(page,role)=>page.locator('#people .group[data-role="'+role+'"]')
const chat=(page,name)=>page.locator('#channels .channel[data-action=open]').filter({hasText:name})
const composer=page=>page.locator('#composer textarea')
const hidden=locator=>locator.waitFor({state:'hidden'})
async function menu(page,target,action) {
  await target.click({button:'right'})
  await page.click('#actions [data-action="'+action+'"]')
  await hidden(page.locator('#actions'))
}
async function save(page,name) {
  if(name) await page.fill('#edit input[name=name]',name)
  await page.click('#edit .primary')
  await hidden(page.locator('#dialog'))
}

async function main() {
  const browser=await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM||undefined,chromiumSandbox:true,
    args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio',
      '--disable-background-networking','--disable-component-update',
      '--no-default-browser-check','--disable-sync','--metrics-recording-only']
  })
  try {
    const [owner,peer]=await Promise.all(['Ника','Борис'].map(name=>user(browser,name)))
    const cover=owner.locator('.cover')
    const person=owner.locator('#people .member').filter({hasText:'Борис'})
    stage='Создание сервера и вход по приглашению из меню'
    await owner.click('#home [data-action=create]')
    await save(owner,'Мастерская')
    await menu(owner,cover,'invite')
    await owner.click('#dialog [data-action=newInvite]')
    const invitation=await owner.locator('.invite-code input').inputValue()
    await owner.keyboard.press('Escape')
    await peer.click('#home [data-action=join]')
    await save(peer,invitation)
    await group(owner,'owner').getByText('Ника',{exact:true}).waitFor()
    await group(owner,'member').getByText('Борис',{exact:true}).waitFor()

    stage='Смена аватара из меню сервера'
    const buffer=await cover.screenshot()
    await menu(owner,cover,'avatar')
    await owner.locator('#avatarFile').setInputFiles({name:'cover.png',mimeType:'image/png',buffer})
    await save(owner)
    assert.equal(await peer.locator('.server-tile img').evaluate(async img=>{
      await img.decode()
      return img.naturalWidth
    }),192)
    const tile=await peer.locator('.server-tile img').elementHandle()
    const first=await tile.getAttribute('src')
    const replacement=await peer.locator('.server-tile').screenshot()
    await menu(owner,cover,'avatar')
    await owner.locator('#avatarFile').setInputFiles({name:'second.png',mimeType:'image/png',buffer:replacement})
    await save(owner)
    await peer.waitForFunction(({tile,first})=>tile.isConnected && tile.src!==first &&
      document.querySelector('.cover img')?.src===tile.src,{tile,first})
    await tile.dispose()

    stage='Отключение и возврат голоса без диалога'
    const voice=peer.locator('#channels .channel[data-action=voice]').first()
    await voice.click()
    const listener=owner.locator('#channels .listener').filter({hasText:'Борис'})
    await listener.waitFor()
    await person.click({button:'right'})
    await owner.locator('#actions [data-action=member]').waitFor()
    assert.equal(await owner.locator('#actions :is(#listenVolume,[data-action=muteVoice],[data-action=disconnect])').count(),0)
    await owner.keyboard.press('Escape')
    stage='Меню участника закрывается при выходе из разговора'
    await listener.click({button:'right'})
    await owner.locator('#actions [data-action=disconnect]').waitFor()
    await peer.click('#call [data-action=leave]')
    await hidden(listener)
    await hidden(owner.locator('#actions'))
    assert.equal(await owner.locator('#actions').getAttribute('aria-label'),null)
    await voice.click()
    await listener.waitFor()
    stage='Отключение и возврат голоса без диалога'
    for(const muted of [true,false]) {
      await menu(owner,listener,'muteVoice')
      const state=muted?'[data-listen-only=true]':':not([data-listen-only=true])'
      await peer.locator('#channels .channel[data-action=voice]'+state).first().waitFor()
      assert.equal(await owner.locator('#dialog').isVisible(),false)
      assert.notEqual(await voice.getAttribute('aria-disabled'),'true')
    }
    await menu(owner,listener,'disconnect')
    await hidden(peer.locator('#call [data-action=leave]'))
    await hidden(listener)

    stage='Назначение роли и отдельная группа участников'
    await menu(owner,person,'member')
    await owner.selectOption('#edit select[name=role]','moderator')
    await save(owner)
    for(const page of [owner,peer]) {
      await group(page,'moderator').getByText('Борис',{exact:true}).waitFor()
      assert.equal(await group(page,'member').locator('.member').count(),0)
    }

    stage='Создание и переименование раздела через ПКМ'
    await menu(owner,cover,'section')
    await save(owner,'Работа')
    const head=owner.locator('#channels .group-head[data-section]').filter({hasText:'Работа'})
    const id=await head.getAttribute('data-section')
    assert.match(id,/^[1-9]\d*$/)
    await menu(owner,head,'section')
    await save(owner,'Проекты')
    const section=owner.locator('#channels .group-head[data-section="'+id+'"]').filter({hasText:'Проекты'})

    stage='Канал в разделе, редактирование и проверка переписки'
    await menu(owner,section,'channel')
    assert.equal(await owner.inputValue('#edit select[name=section]'),id)
    const news=owner.locator('#edit [data-preset=news]')
    await owner.check('#edit input[name=kind][value=voice]')
    await hidden(news)
    assert.match(await owner.innerText('#edit .audience'),/Входят/)
    await owner.check('#edit input[name=kind][value=text]')
    await owner.fill('#edit input[name=name]','планы')
    await owner.click('#edit .new-section')
    await owner.fill('#edit .section-create input','Архив')
    assert.ok(await owner.locator('#edit .primary').isDisabled())
    await owner.keyboard.press('Tab')
    await owner.keyboard.press('Escape')
    await hidden(owner.locator('#edit .section-create'))
    assert.ok(await owner.locator('#channelSection:focus').count())
    assert.equal(await owner.inputValue('#edit input[name=name]'),'планы')
    await owner.click('#edit .new-section')
    assert.equal(await owner.inputValue('#edit .section-create input'),'Архив')
    await owner.click('#edit .section-create button')
    await hidden(owner.locator('#edit .section-create'))
    assert.equal(await owner.textContent('#channelSection option:checked'),'Архив')
    assert.equal(await owner.inputValue('#edit input[name=name]'),'планы')
    await owner.selectOption('#channelSection',id)
    await save(owner)
    const plans=chat(owner,'планы')
    const gear=owner.locator('#channels .channel-line').filter({hasText:'планы'}).locator('[data-action=editChannel]')
    await plans.hover()
    await gear.click({button:'right'})
    await owner.locator('#actions [data-action=accessChannel]').waitFor()
    await owner.keyboard.press('Escape')
    assert.ok(await gear.evaluate(el=>document.activeElement===el))
    await owner.keyboard.press('Shift+F10')
    await owner.locator('#actions [data-action=open]:focus').waitFor()
    await owner.keyboard.press('ArrowDown')
    await owner.locator('#actions [data-action=editChannel]:focus').waitFor()
    await owner.keyboard.press('Enter')
    await owner.locator('#edit input[name=name]').waitFor()
    await owner.keyboard.press('Escape')
    await hidden(owner.locator('#dialog'))
    assert.ok(await gear.evaluate(el=>document.activeElement===el))
    await owner.keyboard.press('ContextMenu')
    await owner.locator('#actions [data-action=open]:focus').waitFor()
    await owner.keyboard.press('Escape')
    assert.ok(await gear.evaluate(el=>document.activeElement===el))
    await plans.hover()
    await gear.click()
    assert.equal(await owner.inputValue('#edit select[name=section]'),id)
    await owner.setViewportSize({width:400,height:420})
    await owner.click('#edit .acl summary')
    stage='Сохранение медленного режима одной кнопкой в небольшом окне'
    await owner.selectOption('#slowModeForm select','15')
    assert.equal(await owner.innerText('#edit .primary'),'Сохранить всё')
    await owner.focus('#edit input[name=view][value=member]')
    assert.ok(await owner.locator('#edit .primary').evaluate(el=>{
      const box=el.getBoundingClientRect()
      return box.bottom<=innerHeight && box.top>=0 && el.closest('dialog').scrollTop===0
    }))
    assert.ok(await owner.locator('#dialog').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    await owner.setViewportSize({width:1440,height:890})
    if(process.argv.includes('--preview')) {
      const path=require('node:path').join(process.env.TEMP,'channel.png')
      await owner.locator('#dialog').screenshot({path,animations:'disabled'})
      console.log(path)
    }
    await save(owner,'заметки')
    const room=chat(owner,'заметки')
    await menu(owner,room,'editChannel')
    assert.equal(await owner.inputValue('#slowModeForm select'),'15')
    await owner.selectOption('#slowModeForm select','0')
    await save(owner)
    await menu(owner,room,'editChannel')
    assert.equal(await owner.inputValue('#slowModeForm select'),'0')
    await owner.keyboard.press('Escape')
    await hidden(owner.locator('#dialog'))
    const sectionOfRoom=()=>room.evaluate(el=>el.closest('.group').querySelector('.group-head').dataset.section)
    await room.click()
    assert.equal(await sectionOfRoom(),id)
    await chat(peer,'заметки').click()
    assert.equal(await peer.locator('#channels [data-action=editChannel]').count(),0)
    const text='Готовим выпуск'
    await composer(peer).fill(text)
    await composer(peer).press('Enter')
    const message=page=>page.locator('#messages').getByText(text,{exact:true})
    await message(owner).waitFor()

    stage='Права канала на отправку и видимость'
    for(const rule of ['use','view']) {
      await menu(owner,room,'accessChannel')
      if(rule==='use') {
        await message(peer).click({button:'right'})
        await peer.locator('#actions [data-action=reply]').waitFor()
      } else {
        await chat(peer,'заметки').click({button:'right'})
        await peer.locator('#actions [data-action=favoriteChannel]').waitFor()
      }
      if(rule==='use') {
        await news.click()
        assert.equal(await owner.textContent('.audience strong:last-child'),'Владелец, Админ')
        await owner.click('#edit [data-preset=public]')
        assert.equal(await owner.isChecked('#edit input[name=useAll]'),true)
      } else assert.equal(await news.getAttribute('aria-pressed'),'true')
      await owner.uncheck('#edit input[name='+rule+'All]')
      await owner.check('#edit input[name='+rule+'][value=admin]')
      if(rule==='view') {
        assert.equal(await owner.textContent('.audience strong:first-of-type'),'Владелец, Админ')
        assert.ok(await owner.isDisabled('#edit input[name=use][value=moderator]'))
      }
      await save(owner)
      await hidden(peer.locator('#actions'))
      assert.equal(await peer.locator('#actions button').count(),0)
      if(rule==='use') {
        await peer.locator('#readonly').waitFor()
        assert.equal(await composer(peer).isVisible(),false)
        assert.ok(await message(peer).isVisible())
      }
    }
    await hidden(chat(peer,'заметки'))
    await peer.locator('.topic').getByText('общий').waitFor()
    await composer(peer).waitFor()
    assert.equal(await message(peer).count(),0)
    assert.ok(await message(owner).isVisible())

    stage='Удаление раздела с сохранением канала и истории'
    await menu(owner,section,'deleteSection')
    await save(owner)
    await hidden(section)
    await room.click()
    await message(owner).waitFor()
    assert.equal(await sectionOfRoom(),'0')
    await menu(owner,room,'deleteChannel')
    await save(owner)
    await hidden(room)

    stage='Удаление назначенной стандартной роли'
    await menu(owner,cover,'roles')
    const moderator=owner.locator('#dialog [data-action=editRole][data-id=moderator]')
    await moderator.click()
    await owner.click('#dialog [data-action=deleteRole]')
    await owner.click('#edit .primary')
    await owner.locator('#dialog [data-action=newRole]').waitFor()
    assert.equal(await moderator.count(),0)
    await owner.keyboard.press('Escape')
    for(const page of [owner,peer]) await group(page,'none').getByText('Борис',{exact:true}).waitFor()
    await peer.locator('#readonly').waitFor()
    assert.equal(await voice.getAttribute('aria-disabled'),'true')
    assert.equal(await composer(peer).isVisible(),false)
    stage='Восстановление роли без автоматического назначения'
    await menu(owner,cover,'roles')
    await owner.click('#dialog [data-action=restoreRole][data-id=moderator]')
    await owner.click('#edit .primary')
    await moderator.waitFor()
    await owner.keyboard.press('Escape')
    await group(owner,'none').getByText('Борис',{exact:true}).waitFor()
    assert.equal(await composer(peer).isVisible(),false)
    assert.deepEqual(errors,[])
    console.log('OK: контекстные меню, аватар, мут, разделы, каналы, права доступа и возврат удалённой роли')
  } finally {await browser.close()}
}
main().catch(error=>{
  console.error(stage,error.message.split('\n')[0].replace(/[a-f0-9]{32,}/gi,'…'))
  process.exitCode=1
})
