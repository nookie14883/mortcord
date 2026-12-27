// tests/check.cjs запускает отдельный пустой экземпляр с --test-ui.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const host = 'http://127.0.0.1:4142'
let stage = 'Запуск'

const member = (page,name) => page.locator('#people .member').filter({hasText:name})
const action = (page,name) => page.locator('#dialog [data-action="'+name+'"]')
const permission = (page,name) => page.locator('#edit input[name=permission][value="'+name+'"]')
const privateChat = page => page.locator('#channels .channel').filter({hasText:'монтаж'})
const voice = (page,state='') => page.locator('#channels .channel[data-action=voice]'+state).first()
const composer = page => page.locator('#composer textarea')

async function enter(input,value) {
  await input.fill(value)
  await input.press('Enter')
}
async function submit(page) {
  await page.click('#edit .primary')
  await page.locator('#dialog').waitFor({state:'hidden'})
}
async function settings(page,option) {
  await page.click('#server [data-action=settings]')
  await page.locator('#dialog[open]').waitFor()
  if (option) await action(page,option).click()
}
async function assign(owner,name,role) {
  await member(owner,name).click()
  await owner.selectOption('#edit select[name=role]',role)
  await submit(owner)
}
async function noModeration(page,name) {
  await member(page,name).click()
  await page.locator('#dialog[open]').waitFor()
  for (const key of ['kick','muteVoice','muteText']) assert.equal(await action(page,key).isVisible(),false)
  assert.equal(await page.locator('#dialog select[name=role]').isVisible(),false)
  await page.keyboard.press('Escape')
}
async function muteBoth(moderator,muted) {
  await member(moderator,'Борис').click()
  await action(moderator,'muteText').click()
  await moderator.locator('#dialog [data-action=muteText][aria-pressed='+muted+']').waitFor()
  for(const key of ['muteVoice','disconnect']) assert.equal(await action(moderator,key).count(),0)
  await moderator.keyboard.press('Escape')
  await moderator.locator('#channels .listener').filter({hasText:'Борис'}).click({button:'right'})
  await moderator.click('#actions [data-action=muteVoice][aria-pressed='+!muted+']')
}

async function main() {
  const browser = await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM || undefined,
    chromiumSandbox:true,
    args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio',
      '--disable-background-networking','--disable-component-update',
      '--no-default-browser-check','--disable-sync','--metrics-recording-only']
  })
  const errors = []
  async function user(name) {
    const context = await browser.newContext({viewport:{width:1440,height:890},locale:'ru-RU',reducedMotion:'reduce'})
    context.setDefaultTimeout(12500)
    await context.route('**/*',route=>{
      if (new URL(route.request().url()).origin===host) return route.continue()
      errors.push('Внешний запрос')
      return route.abort()
    })
    const page = await context.newPage()
    page.on('pageerror',err=>errors.push(name+' '+err.name))
    page.on('console',msg=>{if(msg.type()==='error') errors.push(name+' console.error')})
    page.on('response',res=>{if(res.status()>=400) errors.push(name+' HTTP '+res.status())})
    await page.goto(host)
    await enter(page.locator('#welcome input[name=name]'),name)
    await page.locator('#home').waitFor()
    return page
  }
  try {
    const [owner,mod,admin,peer] = await Promise.all(['Алиса','Лев','Марта','Борис'].map(user))
    stage = 'Создание сервера и вход участников'
    await owner.click('#home [data-action=create]')
    await enter(owner.locator('#edit input[name=name]'),'Киноцех')
    await owner.click('#channels [data-action=channel][data-id=text]')
    await owner.fill('#edit input[name=name]','монтаж')
    await owner.check('#edit input[name=private]')
    await submit(owner)
    await owner.locator('.topic').getByText('монтаж').waitFor()
    await settings(owner,'invite')
    await owner.uncheck('#singleInvite')
    await action(owner,'newInvite').click()
    const code = await owner.locator('.invite-code input').inputValue()
    await owner.keyboard.press('Escape')
    await Promise.all([mod,admin,peer].map(async page=>{
      await page.click('#home [data-action=join]')
      await enter(page.locator('#edit input[name=name]'),code)
      await composer(page).waitFor()
      assert.equal(await privateChat(page).count(),0)
    }))

    stage = 'Назначение модератора и защита админа'
    await assign(owner,'Лев','moderator')
    await assign(owner,'Марта','admin')
    await mod.locator('#people [data-role="admin"] .member').filter({hasText:'Марта'}).waitFor()
    await noModeration(mod,'Марта')
    await noModeration(mod,'Алиса')

    stage = 'Мут текста и голоса'
    await voice(peer).click()
    await mod.locator('#channels .listener').filter({hasText:'Борис'}).waitFor()
    await member(owner,'Борис').click()
    const roleSelect=owner.locator('#edit select[name=role]')
    await roleSelect.selectOption('guest')
    assert.match(await owner.innerText('#rolePreview'),/Только чтение/)
    await roleSelect.focus()
    await muteBoth(mod,true)
    await owner.locator('#dialog [data-action=muteText][aria-pressed=true]').waitFor()
    assert.equal(await roleSelect.inputValue(),'guest')
    assert.ok(await roleSelect.evaluate(el=>el===document.activeElement))
    await owner.keyboard.press('Escape')
    await peer.locator('#readonly').waitFor()
    await voice(peer,'[data-listen-only=true]').waitFor()
    assert.notEqual(await voice(peer).getAttribute('aria-disabled'),'true')
    assert.equal(await composer(peer).isVisible(),false)
    await muteBoth(mod,false)
    await composer(peer).waitFor()
    await voice(peer,':not([data-listen-only=true])').waitFor()
    assert.notEqual(await voice(peer).getAttribute('aria-disabled'),'true')
    await peer.click('#call [data-action=leave]')
    await enter(composer(peer),'Снова на связи')
    await mod.locator('#messages').getByText('Снова на связи').waitFor()

    stage = 'Аватар сервера от админа'
    await privateChat(admin).waitFor()
    const buffer = await admin.locator('.cover').screenshot()
    await settings(admin,'avatar')
    await admin.locator('#avatarFile').setInputFiles({name:'studio.png',mimeType:'image/png',buffer})
    await submit(admin)
    const width = await owner.locator('.server-tile img').evaluate(async image=>{
      await image.decode()
      return image.naturalWidth
    })
    assert.equal(width,192)

    stage = 'Создание и назначение своей роли'
    await settings(admin,'roles')
    const focusedRole=admin.locator('.role-list [data-id=member]')
    await focusedRole.focus()
    await settings(owner,'roles')
    await action(owner,'newRole').click()
    await owner.fill('#edit input[name=name]','Редактор')
    await owner.setViewportSize({width:400,height:420})
    const saveVisible=()=>owner.locator('#edit .primary').evaluate(el=>{
      const {top,bottom}=el.getBoundingClientRect()
      return top>=0 && bottom<=innerHeight && el.closest('dialog').scrollTop===0
    })
    assert.ok(await saveVisible())
    await permission(owner,'kick').focus()
    assert.ok(await saveVisible())
    await owner.setViewportSize({width:1440,height:890})
    const presets=owner.locator('.role-presets button')
    await presets.filter({hasText:'Чтение'}).click()
    assert.equal(await owner.locator('.permissions input:checked').count(),0)
    await presets.filter({hasText:'Модерация'}).click()
    if(process.argv.includes('--preview')) {
      const path=require('node:path').join(process.env.TEMP,'roles.png')
      await owner.locator('#dialog').screenshot({path,animations:'disabled'})
      console.log(path)
    }
    for(const key of ['write','voice','mute','kick']) assert.ok(await permission(owner,key).isChecked())
    assert.equal(await owner.locator('.permissions input:checked').count(),4)
    await presets.filter({hasText:'Общение'}).click()
    for (const key of ['write','voice']) assert.equal(await permission(owner,key).isChecked(),true)
    for (const key of ['private','channels']) await permission(owner,key).check()
    assert.equal(await owner.locator('.role-presets [aria-pressed=true]').count(),0)
    await owner.click('#edit .primary')
    const role = action(owner,'editRole').filter({hasText:'Редактор'})
    const roleId = await role.getAttribute('data-id')
    assert.ok(roleId)
    const count=admin.locator('.role-list [data-id="'+roleId+'"] small')
    await count.filter({hasText:/^0$/}).waitFor()
    assert.ok(await focusedRole.evaluate(el=>el===document.activeElement))
    await owner.keyboard.press('Escape')
    await assign(owner,'Борис',roleId)
    await count.filter({hasText:/^1$/}).waitFor()
    assert.ok(await focusedRole.evaluate(el=>el===document.activeElement))
    await admin.keyboard.press('Escape')
    await privateChat(peer).click()
    await peer.locator('.topic').getByText('монтаж').waitFor()
    await peer.locator('#channels [data-action=channel]').first().waitFor()
    await enter(composer(peer),'Кадр готов')
    await owner.locator('#messages').getByText('Кадр готов').waitFor()

    stage = 'Отзыв прав активной роли'
    await member(admin,'Лев').click()
    const pending=admin.locator('#edit select[name=role]')
    await pending.selectOption(roleId)
    assert.match(await admin.innerText('#rolePreview'),/Закрытые каналы/)
    await settings(owner,'roles')
    await role.click()
    await owner.fill('#edit input[name=name]','Зритель')
    for (const key of ['write','voice','private','channels']) await permission(owner,key).uncheck()
    await owner.click('#edit .primary')
    const edited = action(owner,'editRole').filter({hasText:'Зритель'})
    assert.equal(await edited.getAttribute('data-id'),roleId)
    await admin.locator('#rolePreview.changed').waitFor()
    assert.equal(await pending.inputValue(),'moderator')
    assert.ok(await admin.locator('#edit .primary').isHidden())
    await pending.selectOption(roleId)
    assert.match(await admin.innerText('#rolePreview'),/Только чтение/)
    await admin.keyboard.press('Escape')
    await owner.keyboard.press('Escape')
    await peer.locator('#readonly').waitFor()
    await peer.locator('.topic').getByText('общий').waitFor()
    assert.equal(await privateChat(peer).count(),0)
    assert.equal(await peer.locator('#channels [data-action=channel]:visible').count(),0)
    assert.equal(await voice(peer).getAttribute('aria-disabled'),'true')
    assert.equal(await composer(peer).isVisible(),false)

    stage = 'Удаление свободной роли'
    await assign(owner,'Борис','member')
    await settings(owner,'roles')
    await edited.click()
    await action(owner,'deleteRole').click()
    stage = 'Подтверждение удаления роли и возврат к списку'
    await owner.click('#edit .primary')
    await action(owner,'newRole').waitFor()
    assert.equal(await edited.count(),0)
    await owner.keyboard.press('Escape')
    stage = 'Возврат права отправки сообщений'
    await composer(peer).waitFor()

    stage = 'Утрата прав админа после назначения гостем'
    await assign(owner,'Марта','guest')
    await admin.locator('#readonly').waitFor()
    assert.equal(await privateChat(admin).count(),0)
    assert.equal(await composer(admin).isVisible(),false)
    assert.equal(await voice(admin).getAttribute('aria-disabled'),'true')
    await settings(admin)
    for (const key of ['avatar','channel','invite']) assert.equal(await action(admin,key).isVisible(),false)
    await admin.keyboard.press('Escape')
    await noModeration(admin,'Борис')

    stage = 'Исключение участника модератором'
    await member(mod,'Борис').click()
    await action(mod,'kick').click()
    await submit(mod)
    await peer.locator('#home').waitFor()
    assert.equal(await peer.locator('#app').isVisible(),false)
    await member(owner,'Борис').waitFor({state:'hidden'})
    assert.equal(await owner.locator('#people .member').count(),3)
    assert.deepEqual(errors,[])
    console.log('OK: модератор, защита админа, мут, аватар, создание и изменение роли, гость и исключение')
  } finally {await browser.close()}
}
main().catch(e=>{
  console.error(stage, e.message.split('\n')[0].replace(/[a-f0-9]{32,}/gi,'…'))
  process.exitCode=1
})
