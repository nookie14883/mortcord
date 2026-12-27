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
async function setPrivate(p,name,value) {
  await room(p,name).click({button:'right'})
  await p.click('#actions [data-action=accessChannel]')
  await p.setChecked('#edit input[name=private]',value)
  await save(p)
}
async function toggleBookmark(p,text,enabled=true) {
  await p.locator('#messages .message .text').filter({hasText:text}).click({button:'right',position:{x:4,y:8}})
  await p.click('#actions [data-action=bookmark]')
  const flag=enabled?'[data-bookmarked]':':not([data-bookmarked])'
  await p.locator('#messages article.message'+flag).filter({hasText:text}).waitFor()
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
  const shoot='Съёмка в субботу'
  await draft(b).fill(shoot)
  await draft(b).press('Enter')
  await toggleBookmark(b,shoot)
  const note='Закончить черновик'
  await draft(b).fill(note)
  await draft(b).evaluate(el=>el.setSelectionRange(2,7,'backward'))
  await room(a,'встречи').click()
  const plan='План на завтра — съёмка в парке'
  await draft(a).fill(plan)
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
  await toggleBookmark(b,'Привет')
  await open()
  await selected.filter({hasText:'встречи'}).click()
  await arrived('встречи')
  await hidden(room(b,'встречи').locator('.unread-badge'))
  await toggleBookmark(b,plan)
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

  stage='Закладки двух серверов, поиск и переход к сообщению'
  const search=b.locator('#bookmarkQuery')
  const rows=b.locator('#bookmarkList .bookmark-row')
  const bookmarks=async()=>{
    await b.keyboard.press('Control+b')
    await search.waitFor()
    assert.ok(await search.evaluate(el=>document.activeElement===el))
  }
  await bookmarks()
  assert.equal(await rows.count(),3)
  const meeting=rows.filter({hasText:plan})
  const studio=rows.filter({hasText:shoot})
  const caption=await meeting.innerText()
  for(const name of ['Женя','Сосны','встречи'])assert.ok(caption.includes(name))
  assert.match(await studio.innerText(),/Студия/)
  assert.ok(await b.evaluate(()=>{
    const saved=Object.entries(localStorage).filter(([key])=>key.startsWith('mortcord.1.bookmarks'))
    return saved.length>0 && !/План на завтра|Съёмка|Привет/.test(JSON.stringify(saved))
  }),'Закладки сохраняются без текста сообщений')
  const preview=async name=>{
    if(!process.argv.includes('--preview'))return
    const path=require('node:path').join(process.env.TEMP,name+'.png')
    await b.locator('#dialog').screenshot({path,animations:'disabled'})
  }
  await preview('bookmarks')
  await b.setViewportSize({width:384,height:380})
  assert.ok(await b.locator('#dialog').evaluate(el=>el.clientWidth>=el.scrollWidth))
  await preview('bookmarks-small')
  await b.setViewportSize({width:1360,height:820})
  await search.press('ArrowUp')
  assert.ok(await studio.evaluate(el=>el.classList.contains('current')))
  await search.press('ArrowDown')
  assert.ok(await meeting.evaluate(el=>el.classList.contains('current')))
  await search.fill('ника #общий съемка')
  assert.equal(await rows.count(),1)
  assert.ok(await studio.isVisible())
  await search.fill('такой закладки нет')
  await b.locator('#bookmarkEmpty').waitFor()
  await search.press('Enter')
  assert.ok(await search.isVisible())
  await search.fill('ЗАВТРА')
  assert.equal(await rows.count(),1)
  await search.press('Enter')
  await b.locator('#messages .reply-target:focus').filter({hasText:plan}).waitFor()
  await bookmarks()
  await studio.locator('.bookmark-open').click()
  await b.locator('#messages .reply-target:focus').filter({hasText:shoot}).waitFor()
  assert.equal(await draft(b).inputValue(),note)

  stage='Поиск по тексту сообщений на двух серверах'
  const all=b.locator('#allQuery')
  const results=b.locator('#allList .bookmark-row')
  const empty=b.locator('#allEmpty')
  const findAll=async text=>{
    await b.keyboard.press('Control+Shift+f')
    await all.waitFor()
    assert.ok(await all.evaluate(el=>document.activeElement===el))
    if(text)await all.fill(text)
  }
  await findAll()
  await empty.waitFor()
  assert.equal(await results.count(),0)
  await all.fill('СЪЕМКА')
  const park=results.filter({hasText:plan})
  const saturday=results.filter({hasText:shoot})
  await park.waitFor()
  await saturday.waitFor()
  assert.equal(await results.count(),2)
  assert.equal(await results.locator('mark').count(),2)
  const parkCaption=await park.textContent()
  for(const name of ['Женя','Сосны','встречи'])assert.ok(parkCaption.includes(name))
  assert.match(await saturday.textContent(),/Студия/)
  await preview('all-search')
  await b.setViewportSize({width:384,height:380})
  assert.ok(await b.locator('#dialog').evaluate(el=>el.clientWidth>=el.scrollWidth))
  await preview('all-search-small')
  await b.setViewportSize({width:1360,height:820})
  await all.fill('Женя')
  await empty.waitFor()
  assert.equal(await results.count(),0,'Имя автора не входит в текст сообщения')
  await all.press('Enter')
  assert.ok(await all.isVisible())
  await all.fill('Привет')
  await results.filter({hasText:'вести'}).waitFor()
  await all.press('Enter')
  await b.locator('#messages .reply-target:focus').filter({hasText:'Привет'}).waitFor()

  stage='Назад и вперёд после поиска, черновик на другом сервере'
  const back=async name=>{
    await b.keyboard.press('Alt+ArrowLeft')
    await b.locator('.topic').getByText(name,{exact:true}).waitFor()
  }
  await back('общий')
  assert.equal(await draft(b).inputValue(),note)
  await b.keyboard.press('Alt+ArrowRight')
  await b.locator('.topic').getByText('вести',{exact:true}).waitFor()
  await room(b,'встречи').click()
  await b.locator('.topic').getByText('встречи',{exact:true}).waitFor()
  await findAll('в субботу')
  await saturday.waitFor()
  assert.equal(await results.count(),1)
  await saturday.locator('.bookmark-open').click()
  await b.locator('#messages .reply-target:focus').filter({hasText:shoot}).waitFor()
  assert.equal(await draft(b).inputValue(),note)

  stage='Изменение прав во время поиска'
  await open()
  assert.ok(await filter('unread').isDisabled())
  assert.ok(await filter('mentions').isDisabled())
  await query.fill('Сосны #встречи')
  assert.equal(await options.count(),1)
  await setPrivate(a,'встречи',true)
  await b.locator('#switchEmpty').waitFor()
  assert.equal(await query.getAttribute('aria-activedescendant'),null)
  await query.press('Escape')
  assert.equal(await draft(b).inputValue(),note)

  stage='Закрытый канал пропускается в истории и исчезает из поиска'
  // Перед отзывом доступа переходили из «вестей» через «встречи» в «Студию».
  await back('вести')
  await b.keyboard.press('Alt+ArrowRight')
  await b.locator('.cover').filter({hasText:'Студия'}).waitFor()
  assert.equal(await draft(b).inputValue(),note)
  // Общий поиск находит и сообщения без закладки.
  await toggleBookmark(b,shoot,false)
  await findAll('съёмка')
  await saturday.waitFor()
  assert.equal(await results.count(),1)
  assert.equal(await park.count(),0)
  await all.press('Escape')
  await hidden(all)
  await toggleBookmark(b,shoot)

  stage='Закладки после перезапуска, отзыва прав и ручного снятия'
  await b.reload()
  await b.locator('#messages .message[data-bookmarked]').filter({hasText:shoot}).waitFor()
  await bookmarks()
  assert.equal(await rows.count(),2)
  assert.equal(await meeting.count(),0)
  const news=rows.filter({hasText:'Привет'})
  await news.waitFor()
  await setPrivate(a,'вести',true)
  await news.waitFor({state:'detached'})
  assert.equal(await rows.count(),1)
  await studio.locator('.bookmark-remove').click()
  await b.locator('#bookmarkEmpty').waitFor()
  await search.press('Escape')
  await hidden(search)
  assert.equal(await b.locator('#messages .message[data-bookmarked]').count(),0)
  await setPrivate(a,'вести',false)
  await b.locator('.server-tile[aria-label="Сосны"]').click()
  await room(b,'вести').click()
  await b.locator('#messages .text').filter({hasText:'Привет'}).waitFor()
  await bookmarks()
  await b.locator('#bookmarkEmpty').waitFor()
  assert.deepEqual(errors,[])
}

async function main() {
  const browser=await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM||undefined,
    chromiumSandbox:true,args:['--use-fake-device-for-media-stream','--disable-background-networking',
      '--disable-component-update','--no-default-browser-check','--disable-sync','--metrics-recording-only']})
  try {
    await scenario(browser)
    console.log('OK: быстрый переход, история, общий поиск, черновики, упоминания, закладки и обновление прав')
  } finally {await browser.close()}
}
main().catch(error=>{
  console.error(stage,error.message.split('\n')[0].replace(/[a-f0-9]{32,}/gi,'…'))
  process.exitCode=1
})
