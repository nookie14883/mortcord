// Изолированный --test-ui и отдельный журнал создаёт tests/check.cjs.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const host='http://127.0.0.1:4142'
const errors=[]
let stage='Запуск'
const draft=p=>p.locator('#composer textarea')
const room=p=>p.locator('#channels [data-action=open]').filter({hasText:'события'})
const id=p=>p.locator('#profile .avatar').getAttribute('data-user-id')
const hidden=locator=>locator.waitFor({state:'hidden'})

async function user(browser,name) {
  const ctx=await browser.newContext({locale:'ru-RU',reducedMotion:'reduce',serviceWorkers:'block',
    viewport:{width:1360,height:820}})
  ctx.setDefaultTimeout(11000)
  await ctx.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{async writeText(){}}}))
  await ctx.route('**/*',route=>{
    if(new URL(route.request().url()).origin===host) return route.continue()
    errors.push('Внешний запрос')
    return route.abort()
  })
  const p=await ctx.newPage()
  p.on('pageerror',err=>errors.push(err.name))
  p.on('response',res=>{if(res.status()>=400) errors.push('HTTP '+res.status())})
  await p.goto(host)
  await p.fill('#welcome input[name=name]',name)
  await p.press('#welcome input[name=name]','Enter')
  await p.locator('#home').waitFor()
  return p
}
async function save(p,value) {
  if(value) await p.fill('#edit input[name=name]',value)
  await p.click('#edit .primary')
  await hidden(p.locator('#dialog'))
}
async function send(p,value) {
  if(value!==undefined) await draft(p).fill(value)
  await draft(p).press('Enter')
  await p.waitForFunction(()=>!document.querySelector('#composer textarea').value)
}
async function badge(p,count) {
  const label='@'+count
  for(const root of [room(p),p.locator('.server-tile')]) {
    await root.locator('.mention-badge').filter({hasText:label}).waitFor()
  }
}

async function main() {
  const browser=await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM||undefined,chromiumSandbox:true,
    args:['--use-fake-device-for-media-stream','--disable-background-networking','--disable-component-update',
      '--no-default-browser-check','--disable-sync','--metrics-recording-only']
  })
  try {
    const [a,b,c]=await Promise.all(['Ника','Саша Ким','Саша Ким'].map(name=>user(browser,name)))
    stage='История до вступления и два одинаковых имени'
    await a.click('#home [data-action=create]')
    await save(a,'Клуб')
    await a.click('#channels [data-action=channel][data-id=text]')
    await save(a,'события')
    await a.locator('.topic').getByText('события').waitFor()
    await send(a,'Старая запись')
    await a.click('#people [data-action=invite]')
    await a.uncheck('#singleInvite')
    await a.click('#dialog [data-action=newInvite]')
    const invitation=await a.locator('.invite-code input').inputValue()
    await a.keyboard.press('Escape')
    for(const p of [b,c]) {
      await p.click('#home [data-action=join]')
      await save(p,invitation)
      await room(p).waitFor()
      assert.equal(await p.locator('.channel.has-unread').count(),0)
    }
    const first=await id(b), second=await id(c)
    const member=n=>a.locator('#people .member[data-id="'+n+'"]')
    await member(second).waitFor()

    stage='Непрочитанное без упоминания, выбор конкретного тёзки'
    await send(a,'Почта example@domain.test')
    await room(b).locator('.unread-badge').waitFor()
    assert.equal(await b.locator('.mention-badge').count(),0)
    await draft(a).fill('Привет, @саша к')
    const options=a.locator('#mentionList [role=option]')
    await options.first().waitFor()
    assert.equal(await options.count(),2)
    await draft(a).press('ArrowDown')
    assert.equal(await options.nth(1).getAttribute('aria-selected'),'true')
    await options.filter({hasText:'№'+first}).click()
    await send(a)
    await a.locator('#messages .mention[data-person="'+first+'"]').waitFor()
    await badge(b,1)
    assert.equal(await c.locator('.mention-badge').count(),0)

    stage='Упоминание из контекстного меню и групповая роль'
    await member(second).click({button:'right'})
    await a.click('#actions [data-action=mention]')
    assert.ok((await draft(a).inputValue()).startsWith('@Саша Ким'))
    await send(a)
    await badge(c,1)
    await a.click('#people [data-action=roles]')
    await a.click('#dialog [data-action=newRole]')
    await a.fill('#edit input[name=name]','На связи')
    await a.click('#edit .primary')
    const role=await a.locator('#dialog [data-action=editRole]').filter({hasText:'На связи'}).getAttribute('data-id')
    await a.keyboard.press('Escape')
    for(const n of [first,second]) {
      await member(n).click()
      await a.selectOption('#edit select[name=role]',role)
      await save(a)
    }
    await a.locator('#people [data-role="'+role+'"] [data-id="'+second+'"]').waitFor()
    await draft(a).fill('Ждём @на св')
    await draft(a).press('Enter')
    assert.ok((await draft(a).inputValue()).includes('@На связи'))
    await send(a)
    await Promise.all([badge(b,2),badge(c,2)])
    assert.equal(await a.locator('.has-unread,.mention-badge').count(),0)

    stage='Перезапуск и чтение только после открытия чата'
    await b.reload()
    await b.bringToFront()
    await badge(b,2)
    await room(b).click()
    await b.locator('#messages .mention.mine[data-role="'+role+'"]').waitFor()
    assert.equal(await b.locator('#messages .mention.mine').count(),2)
    await hidden(room(b).locator('.mention-badge'))
    assert.equal(await b.locator('.channel.has-unread').count(),0)
    await b.keyboard.press('Control+k')
    await b.fill('#search input','@На связи')
    await b.locator('#messages .mention mark').waitFor()
    await b.keyboard.press('Escape')

    stage='Свёрнутый клиент и собственная отметка'
    await b.evaluate(()=>{
      Object.defineProperty(document,'hidden',{value:true,configurable:true})
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await send(a,'Для @На связи привет')
    await badge(b,1)
    await b.bringToFront()
    await b.evaluate(()=>{
      delete document.hidden
      window.dispatchEvent(new Event('visibilitychange'))
    })
    await hidden(room(b).locator('.mention-badge'))
    await send(b,'Проверка @На связи всем')
    await badge(c,4)
    assert.equal(await b.locator('.channel.has-unread,.mention-badge').count(),0)

    stage='Новые сообщения во время чтения старой истории'
    await send(a,'Длинная запись\n'+'архив\n'.repeat(65)+'конец')
    await b.locator('#messages .text').filter({hasText:'Длинная запись'}).waitFor()
    await hidden(room(b).locator('.unread-badge'))
    await b.locator('#feed').evaluate(el=>{el.scrollTop=0})
    await b.locator('#latest').waitFor()
    await send(a,'Ещё @На связи тут')
    await badge(b,1)
    await b.click('#latest')
    await hidden(room(b).locator('.mention-badge'))
    assert.ok(!await b.evaluate(()=>JSON.stringify(localStorage).includes('Длинная запись')))
    assert.deepEqual(errors,[])
    console.log('OK: упоминания людей и ролей, ПКМ, подсказки, непрочитанные, история и перезагрузка')
  } finally {await browser.close()}
}
main().catch(error=>{
  console.error(stage,error.message.split('\n')[0].replace(/[a-f0-9]{32,}/gi,'…'))
  process.exitCode=1
})
