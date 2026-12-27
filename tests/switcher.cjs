// Изолированный --test-ui и журнал создаёт tests/check.cjs.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const host='http://127.0.0.1:4142'
const errors=[]
const draft=p=>p.locator('#composer textarea')
const room=(p,name)=>p.locator('#channels .channel[data-action=open]').filter({hasText:name})
const hidden=node=>node.waitFor({state:'hidden'})
let stage='Запуск'

async function user(browser,name) {
  const ctx=await browser.newContext({locale:'ru-RU',reducedMotion:'reduce',serviceWorkers:'block',
    viewport:{width:1360,height:820}})
  ctx.setDefaultTimeout(11000)
  await ctx.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{async writeText(){}}}))
  await ctx.route('**/*',route=>{
    const request=route.request()
    if(new URL(request.url()).origin!==host) {
      errors.push('Внешний запрос')
      return route.abort()
    }
    if(request.postData()?.startsWith('voice_join\0'))errors.push('Вход в голос')
    return route.continue()
  })
  const p=await ctx.newPage()
  p.on('pageerror',e=>errors.push(e.name))
  p.on('response',r=>{if(r.status()>=400)errors.push('HTTP '+r.status())})
  await p.goto(host)
  await p.fill('#welcome input[name=name]',name)
  await p.press('#welcome input[name=name]','Enter')
  await p.locator('#home').waitFor()
  return p
}
async function save(p,name) {
  if(name)await p.fill('#edit input[name=name]',name)
  await p.click('#edit .primary')
  await hidden(p.locator('#dialog'))
}
async function scenario(browser) {
  const [a,b]=await Promise.all(['Женя','Ника'].map(n=>user(browser,n)))
  stage='Два сервера и закрытый канал'
  await a.click('#home [data-action=create]')
  await save(a,'Сосны')
  for(const name of ['встречи','вести','секрет']) {
    await a.click('#channels [data-action=channel][data-id=text]')
    if(name==='секрет')await a.check('#edit input[name=private]')
    await save(a,name)
  }
  await a.click('#people [data-action=invite]')
  await a.click('#dialog [data-action=newInvite]')
  const code=await a.locator('.invite-code input').inputValue()
  await a.keyboard.press('Escape')
  await b.click('#home [data-action=join]')
  await save(b,code)
  await room(b,'встречи').waitFor()
  await b.click('#servers [data-action=create]')
  await save(b,'Студия')
  await b.locator('.cover').filter({hasText:'Студия'}).waitFor()
  const note='Закончить черновик'
  await draft(b).fill(note)
  await draft(b).evaluate(el=>el.setSelectionRange(2,7,'backward'))
  await room(a,'встречи').click()
  await draft(a).fill('План на завтра')
  await draft(a).press('Enter')
  await b.locator('.server-tile .unread-badge').waitFor()
  await room(a,'вести').click()
  await draft(a).fill('Привет, @Ника')
  await a.locator('#mentionList [role=option]').filter({hasText:'Ника'}).click()
  await draft(a).press('Enter')
  await b.locator('.server-tile .mention-badge').waitFor()

  const query=b.locator('#switchQuery')
  const options=b.locator('#switchList [role=option]')
  const selected=b.locator('#switchList [aria-selected=true]')
  const open=async()=>{
    await b.keyboard.press('Control+j')
    await query.waitFor()
    assert.ok(await query.evaluate(el=>document.activeElement===el))
  }
  const arrived=async name=>{
    await hidden(query)
    await b.locator('.topic').getByText(name,{exact:true}).waitFor()
    assert.ok(await draft(b).evaluate(el=>document.activeElement===el))
  }
  stage='Порядок упоминаний и непрочитанных, клавиатура и отмена'
  await open()
  assert.equal(await options.count(),4)
  assert.doesNotMatch(await b.innerText('#switchList'),/секрет|Лобби/)
  await selected.filter({hasText:'вести'}).locator('.mention-badge').waitFor()
  if(process.argv.includes('--preview')) {
    const path=require('node:path').join(process.env.TEMP,'switcher.png')
    await b.locator('#dialog').screenshot({path,animations:'disabled'})
    console.log('Превью '+path)
  }
  stage='Фильтры всех серверов и узкое окно'
  const filter=name=>b.locator('#switchFilters [data-filter='+name+']')
  assert.equal(await filter('unread').locator('span').textContent(),'2')
  assert.equal(await filter('mentions').locator('span').textContent(),'1')
  assert.equal(await filter('drafts').locator('span').textContent(),'1')
  await b.setViewportSize({width:384,height:380})
  assert.ok(await b.locator('#switchFilters').evaluate(el=>el.clientWidth>=el.scrollWidth))
  assert.ok(await b.locator('#dialog').evaluate(el=>el.clientHeight>=el.scrollHeight))
  if(process.argv.includes('--preview')) {
    const path=require('node:path').join(process.env.TEMP,'switcher-small.png')
    await b.locator('#dialog').screenshot({path,animations:'disabled'})
  }
  await filter('mentions').click()
  assert.equal(await options.count(),1)
  assert.match(await selected.innerText(),/вести/)
  assert.ok(await query.evaluate(el=>document.activeElement===el))
  await query.fill('студия')
  await b.locator('#switchEmpty').waitFor()
  await filter('drafts').click()
  assert.equal(await query.inputValue(),'студия')
  assert.equal(await options.count(),1)
  await selected.locator('.switch-draft').waitFor()
  await query.fill('')
  await filter('unread').click()
  assert.equal(await options.count(),2)
  await filter('all').click()
  await b.setViewportSize({width:1360,height:820})
  await query.press('ArrowDown')
  await selected.filter({hasText:'встречи'}).locator('.unread-badge').waitFor()
  await query.press('ArrowUp')
  assert.equal(await query.getAttribute('aria-activedescendant'),await options.first().getAttribute('id'))
  await query.fill('#ОБЩИЙ')
  assert.equal(await options.count(),2)
  await query.fill(' #общий   студия ')
  assert.equal(await options.count(),1)
  await selected.locator('.switch-draft').waitFor()
  await query.fill('ничего нет')
  await b.locator('#switchEmpty').waitFor()
  await query.press('Enter')
  assert.ok(await query.isVisible())
  await query.press('Escape')
  await hidden(query)
  assert.equal(await draft(b).inputValue(),note)

  stage='Переход между серверами, возврат к недавнему и черновику'
  await b.click('[data-action=switchChat]:visible')
  await query.press('Enter')
  await arrived('вести')
  await hidden(room(b,'вести').locator('.mention-badge'))
  await open()
  await selected.filter({hasText:'встречи'}).click()
  await arrived('встречи')
  await hidden(room(b,'встречи').locator('.unread-badge'))
  await open()
  assert.match(await selected.innerText(),/вести/)
  await query.fill('студия')
  await query.press('Enter')
  await arrived('общий')
  assert.equal(await draft(b).inputValue(),note)
  assert.deepEqual(await draft(b).evaluate(el=>[el.selectionStart,el.selectionEnd,el.selectionDirection]),
    [2,7,'backward'],'Курсор и выделение в черновике')
  await b.locator('.server-tile[aria-label="Сосны"]').click()
  await b.locator('.topic').getByText('встречи',{exact:true}).waitFor()
  await b.locator('.server-tile[aria-label="Студия"]').click()
  await b.locator('.cover').filter({hasText:'Студия'}).waitFor()
  assert.equal(await draft(b).inputValue(),note)

  stage='Изменение прав во время поиска'
  await open()
  assert.ok(await filter('unread').isDisabled())
  assert.ok(await filter('mentions').isDisabled())
  await query.fill('Сосны #встречи')
  assert.equal(await options.count(),1)
  await room(a,'встречи').click({button:'right'})
  await a.click('#actions [data-action=accessChannel]')
  await a.check('#edit input[name=private]')
  await save(a)
  await b.locator('#switchEmpty').waitFor()
  assert.equal(await query.getAttribute('aria-activedescendant'),null)
  await query.press('Escape')
  assert.equal(await draft(b).inputValue(),note)
  assert.deepEqual(errors,[])
}

async function main() {
  const browser=await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM||undefined,
    chromiumSandbox:true,args:['--use-fake-device-for-media-stream','--disable-background-networking',
      '--disable-component-update','--no-default-browser-check','--disable-sync','--metrics-recording-only']})
  try {
    await scenario(browser)
    console.log('OK: быстрый переход, поиск, черновики, упоминания, обновление прав')
  } finally {await browser.close()}
}
main().catch(error=>{
  console.error(stage,error.message.split('\n')[0].replace(/[a-f0-9]{32,}/gi,'…'))
  process.exitCode=1
})
