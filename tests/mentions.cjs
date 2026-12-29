// Изолированный --test-ui и отдельный журнал создаёт tests/check.cjs.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const path=require('node:path')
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
  await ctx.addInitScript(()=>{
    Object.defineProperty(navigator,'clipboard',{value:{async writeText(){}}})
    window.cues=[]
    const start=AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start=function(...args) {
      const cue={ms:Math.round(1000*this.buffer.duration),context:this.context,at:performance.now()}
      window.cues.push(cue)
      this.addEventListener('ended',()=>{cue.done=true},{once:true})
      return start.apply(this,args)
    }
  })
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

async function sounds(p,count) {
  await p.waitForFunction(n=>window.cues.length>=n &&
    window.cues.every(c=>c.done && c.context.state==='closed'),count)
  assert.deepEqual(await p.evaluate(()=>window.cues.map(c=>c.ms)),Array(count).fill(305))
}

async function inbox(a,b,c,first) {
  stage='Для вас — ответы от тёзки и обычный счётчик упоминаний'
  const common=p=>p.locator('#channels [data-action=open]').filter({hasText:'общий'})
  const question='Во сколько встречаемся?'
  const answer='Собираемся к семи'
  const reply=async(source,text)=>{
    const row=c.locator('#messages .message').filter({has:c.locator('.text').filter({hasText:source})})
    await row.hover()
    await row.locator('[data-action=reply]').click()
    await c.locator('#replying').waitFor()
    await send(c,text)
  }
  await b.setViewportSize({width:1360,height:820})
  await common(b).click()
  await send(b,question)
  await room(b).click()
  await reply(question,answer)
  await common(b).locator('.unread-badge').waitFor()
  await reply(answer,'Уточню время')
  await sounds(b,0)
  await reply(question,'До встречи, @Саша Ким#'+first+'!')
  const counter=common(b).locator('.mention-badge')
  await counter.filter({hasText:'@1'}).waitFor()
  await sounds(b,1)
  await b.bringToFront()

  stage='Для вас — прочитанные и непрочитанные без своих и повторов'
  const query=b.locator('#inboxQuery')
  const rows=b.locator('#inboxList .bookmark-row')
  const row=text=>rows.filter({hasText:text})
  const open=async()=>{
    await b.keyboard.press('Control+i')
    await query.waitFor()
    assert.ok(await query.evaluate(el=>document.activeElement===el))
  }
  await open()
  // В «событиях» одно личное упоминание и четыре по роли. В «общем» два ответа.
  assert.equal(await rows.count(),7)
  assert.equal(await row('До встречи').count(),1)
  assert.doesNotMatch(await b.innerText('#inboxList'),/Проверка|Уточню время|Почта|Старая запись/)
  assert.match(await row('Привет,').textContent(),/Упоминание/)
  assert.match(await row('Ждём').textContent(),/Роль/)
  const caption=await row(answer).textContent()
  for(const name of ['Ответ','Саша Ким','общий','Клуб'])assert.ok(caption.includes(name))
  if(process.argv.includes('--preview')) {
    const shot=name=>b.locator('#dialog').screenshot({path:path.join(process.env.TEMP,name+'.png'),animations:'disabled'})
    await shot('inbox')
    await b.setViewportSize({width:384,height:380})
    assert.ok(await b.locator('#dialog').evaluate(el=>el.clientWidth>=el.scrollWidth))
    await shot('inbox-small')
    await b.setViewportSize({width:1360,height:820})
  }
  stage='Для вас — фильтры и переход только в выбранный чат'
  await query.fill('Ника')
  assert.equal(await rows.count(),5)
  await query.fill('Проверка')
  await b.locator('#inboxEmpty').waitFor()
  await query.press('Enter')
  assert.ok(await query.isVisible())
  await query.fill('Ждём')
  assert.equal(await rows.count(),1)
  await query.press('Enter')
  await b.locator('#messages .reply-target:focus').filter({hasText:'Ждём'}).waitFor()
  assert.equal(await counter.innerText(),'@1')
  await open()
  await query.fill('общий')
  assert.equal(await rows.count(),2)
  await row(answer).locator('.bookmark-open').click()
  await b.locator('#messages .reply-target:focus').filter({hasText:answer}).waitFor()
  await hidden(counter)

  stage='Для вас — смена роли сохраняет личные упоминания и ответы'
  await a.locator('#people .member[data-id="'+first+'"]').click({button:'right'})
  await a.click('#actions [data-action=quickRole]')
  await a.click('#peek [data-pick=member]')
  await b.locator('#people [data-role=member] [data-id="'+first+'"]').waitFor()
  await open()
  assert.equal(await rows.count(),3)
  assert.equal(await row('Привет,').count(),1)
  assert.equal(await row(answer).count(),1)
  assert.equal(await row('До встречи').count(),1)
  stage='Поиск по автору различает участников с одинаковыми именами'
  await a.locator('#people .member[data-id="'+first+'"]').click({button:'right'})
  await a.click('#actions [data-action=searchUser]')
  await a.locator('#allAuthor').filter({hasText:'Саша Ким'}).waitFor()
  await a.locator('#allList .bookmark-text').filter({hasText:question}).waitFor()
  assert.equal(await a.locator('#allList .bookmark-text').filter({hasText:answer}).count(),0)
  await a.keyboard.press('Escape')
  await a.locator('#profile [data-action=profile]').click({button:'right'})
  await a.click('#actions [data-action=searchUser]')
  await a.locator('#allAuthor').filter({hasText:'Ника'}).waitFor()
  await a.locator('#allList .bookmark-text').filter({hasText:'Проверю в пятницу'}).waitFor()
  assert.equal(await a.locator('#allList .bookmark-text').filter({hasText:question}).count(),0)
}

async function main() {
  const browser=await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM||undefined,chromiumSandbox:true,
    args:['--mute-audio','--use-fake-device-for-media-stream','--disable-background-networking','--disable-component-update',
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
    stage='Поиск участников по имени и роли'
    await a.click('#people [data-action=findMember]')
    await a.fill('#memberQuery','@Саша')
    assert.equal(await a.locator('#people .member:visible').count(),2)
    await a.fill('#memberQuery','владелец')
    assert.equal(await a.locator('#people .member:visible').count(),1)
    await a.fill('#memberQuery','никого нет')
    await a.locator('#noMembers').waitFor()
    await a.press('#memberQuery','Escape')
    assert.equal(await a.locator('#people .member:visible').count(),3)

    stage='Вставка в середине строки, замена адресата и повторное открытие списка'
    const options=a.locator('#mentionList [role=option]')
    const chooseAt=async (value,pos,id)=>{
      await draft(a).fill(value)
      await draft(a).evaluate((el,n)=>{
        el.setSelectionRange(n,n)
        el.dispatchEvent(new Event('input',{bubbles:true}))
      },pos)
      await options.filter({hasText:'№'+id}).click()
    }
    const target='@Саша Ким#'+second
    await a.setViewportSize({width:400,height:420})
    await chooseAt('@Са здесь',3,first)
    await a.keyboard.insertText('уже ')
    assert.equal(await draft(a).inputValue(),'@Саша Ким#'+first+' уже здесь')
    await chooseAt(await draft(a).inputValue(),3,second)
    assert.equal(await draft(a).inputValue(),target+' уже здесь')
    await chooseAt('@Са, привет!',3,second)
    assert.equal(await draft(a).inputValue(),target+', привет!')
    await draft(a).fill('@#'+second)
    await options.first().waitFor()
    assert.equal(await options.count(),1)
    assert.ok(await a.locator('#mentionList').evaluate(el=>el.scrollWidth===el.clientWidth))
    await draft(a).press('Escape')
    await hidden(a.locator('#mentionList'))
    await draft(a).press('ArrowDown')
    await options.filter({hasText:'№'+second}).waitFor()
    await draft(a).press('Tab')
    assert.equal(await draft(a).inputValue(),target+' ')
    const prefix='я'.repeat(1999-target.length)+' '
    await draft(a).fill(prefix+'@Са')
    await options.filter({hasText:'№'+second}).click()
    assert.equal(await draft(a).inputValue(),prefix+target)
    await draft(a).fill('')
    await a.setViewportSize({width:1360,height:820})

    stage='Восстановленная отметка не переходит к новому тёзке'
    assert.deepEqual(await a.evaluate(async()=>{
      const {mentionControls}=await import('/mentions.js')
      const server={members:[{id:7,role:'member'}],roles:[]}
      const users=new Map([[7,{name:'Лена'}]])
      const box=document.createElement('textarea')
      box.maxLength=2000
      const control=mentionControls({draft:box,context:()=>({server,users,channel:{id:5}})})
      document.getElementById('board').lastElementChild.remove()
      control.restore(5,[['@лена','6']])
      const missing=control.encode('Ждём @Лена')
      server.members.push({id:6,role:'member'})
      users.set(6,{name:'Новое имя'})
      return [missing,control.encode('Ждём @Лена')]
    }),['Ждём @Лена','Ждём <@6>'])

    stage='Непрочитанное без упоминания, выбор конкретного тёзки'
    await send(a,'Почта example@domain.test')
    await room(b).locator('.unread-badge').waitFor()
    assert.equal(await b.locator('.mention-badge').count(),0)
    await sounds(b,0)
    await draft(a).fill('Привет, @саша к')
    await options.first().waitFor()
    assert.equal(await options.count(),2)
    await draft(a).press('ArrowDown')
    assert.equal(await options.nth(1).getAttribute('aria-selected'),'true')
    await options.filter({hasText:'№'+first}).click()
    await send(a)
    await a.locator('#messages .mention[data-person="'+first+'"]').waitFor()
    await badge(b,1)
    assert.equal(await c.locator('.mention-badge').count(),0)
    await sounds(b,1)

    stage='Карточка по упоминанию, аватару и имени автора'
    const tag=a.locator('#messages .mention[data-person="'+first+'"]')
    await tag.click()
    await a.locator('#peek [data-assign]').waitFor()
    assert.ok((await a.locator('#peek').innerText()).includes('№'+first))
    await a.locator('#peek [data-action=mention]').click()
    assert.equal(await draft(a).inputValue(),'@Саша Ким#'+first+' ')
    await draft(a).fill('')
    for(const selector of ['.author-face .avatar','.meta button']) {
      await a.locator('#messages '+selector).first().click()
      await a.locator('#peek [data-action=profile]').waitFor()
      await a.keyboard.press('Escape')
      await hidden(a.locator('#peek'))
    }
    await tag.focus()
    await tag.press('Enter')
    await a.locator('#peek [data-assign]').click()
    await a.click('#peek [data-pick=admin]')
    await a.locator('#peek [data-approve]').waitFor()
    await a.keyboard.press('Escape')
    assert.equal(await member(first).evaluate(el=>el.closest('.group').dataset.role),'member')

    stage='Упоминание из контекстного меню и групповая роль'
    await member(second).click({button:'right'})
    await a.click('#actions [data-action=mention]')
    assert.ok((await draft(a).inputValue()).startsWith('@Саша Ким'))
    await send(a)
    await badge(c,1)
    await sounds(c,1)
    await a.click('#people [data-action=roles]')
    await a.click('#dialog [data-action=newRole]')
    await a.fill('#edit input[name=name]','На связи')
    await a.click('#edit .primary')
    const role=await a.locator('#dialog [data-action=editRole]').filter({hasText:'На связи'}).getAttribute('data-id')
    await a.keyboard.press('Escape')
    stage='Быстрая смена роли по упоминанию и ПКМ'
    await tag.click()
    await a.click('#peek [data-assign]')
    await a.click('#peek [data-pick="'+role+'"]')
    await a.locator('#people [data-role="'+role+'"] [data-id="'+first+'"]').waitFor()
    await member(second).click({button:'right'})
    await a.click('#actions [data-action=quickRole]')
    await a.click('#peek [data-pick="'+role+'"]')
    await a.locator('#people [data-role="'+role+'"] [data-id="'+second+'"]').waitFor()
    await draft(a).fill('Ждём @на св')
    await draft(a).press('Enter')
    assert.ok((await draft(a).inputValue()).includes('@На связи'))
    await send(a)
    await Promise.all([badge(b,2),badge(c,2)])
    assert.equal(await a.locator('.has-unread,.mention-badge').count(),0)
    await Promise.all([sounds(a,0),sounds(b,1),sounds(c,1)])

    stage='Перезапуск и чтение только после открытия чата'
    await b.reload()
    await b.bringToFront()
    await badge(b,2)
    await sounds(b,0)
    await room(b).click()
    await b.locator('#messages .mention.mine[data-role="'+role+'"]').waitFor()
    stage='Список роли, чужой профиль, узкое окно и отсутствие прав'
    await b.click('#messages .mention[data-role="'+role+'"]')
    assert.equal(await b.locator('#peek button[data-person]').count(),2)
    await b.click('#peek [data-person="'+second+'"]')
    await b.locator('#peek [data-action=mention]').waitFor()
    assert.equal(await b.locator('#peek [data-assign]').count(),0)
    await b.keyboard.press('Escape')
    await b.locator('#messages .meta button').first().click()
    await b.locator('#peek .peek-name').filter({hasText:'Ника'}).waitFor()
    if(process.argv.includes('--preview')) {
      await b.screenshot({path:path.join(process.env.TEMP,'peek.png'),animations:'disabled'})
      console.log('Превью '+path.join(process.env.TEMP,'peek.png'))
    }
    await b.keyboard.press('Escape')
    await b.setViewportSize({width:400,height:550})
    stage='Узкое окно и возврат из карточки к вводу'
    await b.locator('#messages .mention[data-person="'+second+'"]').click()
    const rect=await b.locator('#peek').boundingBox()
    assert.ok(rect && rect.x>=0 && rect.x+rect.width<=400 && rect.y>=0 && rect.y+rect.height<=550)
    await b.click('#composer textarea')
    await hidden(b.locator('#peek'))
    await b.setViewportSize({width:1360,height:820})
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
    await room(b).click({button:'right'})
    const read=b.locator('#actions [data-action=readChannel]')
    assert.ok(await read.isEnabled())
    await b.evaluate(()=>{
      delete document.hidden
      window.dispatchEvent(new Event('visibilitychange'))
    })
    await hidden(room(b).locator('.mention-badge'))
    assert.ok(await read.isDisabled())
    assert.ok(await b.locator('#actions [data-action=favoriteChannel]').isVisible())
    await b.keyboard.press('Escape')
    await send(b,'Проверка @На связи всем')
    await badge(c,4)
    stage='Снять отметки целого сервера без перехода'
    await c.locator('.server-tile').click({button:'right'})
    await c.click('#actions [data-action=readServer]')
    await hidden(room(c).locator('.mention-badge'))
    assert.ok(!(await room(c).evaluate(node=>node.classList.contains('selected'))))
    assert.equal(await b.locator('.channel.has-unread,.mention-badge').count(),0)

    stage='Новые сообщения во время чтения старой истории'
    await send(a,'Длинная запись\n'+'архив\n'.repeat(65)+'конец')
    await b.locator('#messages .text').filter({hasText:'Длинная запись'}).waitFor()
    await hidden(room(b).locator('.unread-badge'))
    await b.locator('#feed').evaluate(el=>{el.scrollTop=0})
    await b.locator('#latest').waitFor()
    await send(a,'Ещё @На связи тут')
    await badge(c,1)
    await room(c).click({button:'right'})
    await c.click('#actions [data-action=readChannel]')
    await hidden(room(c).locator('.mention-badge'))
    await badge(b,1)
    await b.locator('#channels [data-action=open]').filter({hasText:'общий'}).click()
    await room(b).click()
    await b.locator('#latest.unread').waitFor()
    assert.ok(await b.locator('#feed').evaluate(el=>el.scrollTop<3))
    await badge(b,1)
    await b.click('#latest')
    await hidden(room(b).locator('.mention-badge'))
    stage='Длинная переписка под окном выбора чата'
    await b.keyboard.press('Control+j')
    await b.locator('#switchList').waitFor()
    await send(a,'Начало обсуждения для @На связи завтра в шесть')
    await badge(b,1)
    await send(a,'План встречи\n'+'Продолжение обсуждения\n'.repeat(50)+'конец')
    await b.locator('#messages .text').filter({hasText:'План встречи'}).waitFor()
    await b.keyboard.press('Escape')
    await hidden(b.locator('#dialog'))
    const feed=b.locator('#feed')
    const firstNew=b.locator('#messages article').filter({hasText:'Начало обсуждения'})
    const inView=()=>firstNew.evaluate(el=>{
      const box=el.closest('#feed').getBoundingClientRect(),r=el.getBoundingClientRect()
      return r.top>=box.top-2 && r.bottom<=box.bottom
    })
    assert.ok(await inView(),'Начало непрочитанного должно остаться в окне')
    await b.waitForTimeout(500)
    await badge(b,1)
    await firstNew.locator('.new-line').waitFor()
    await feed.evaluate(el=>{el.scrollTop=0})
    const next=b.locator('#firstUnread')
    await next.waitFor()
    assert.equal(await next.innerText(),'Новые · 2')
    await next.click()
    assert.ok(await inView())
    await b.keyboard.press('Control+f')
    await b.fill('#search input','встречи')
    await hidden(next)
    await hidden(b.locator('.new-line'))
    await b.keyboard.press('Escape')
    await next.waitFor()
    assert.ok(await inView())
    if(process.argv.includes('--preview')) {
      await b.screenshot({path:path.join(process.env.TEMP,'unread.png'),animations:'disabled'})
      await b.setViewportSize({width:384,height:480})
      await next.click()
      await b.screenshot({path:path.join(process.env.TEMP,'unread-small.png'),animations:'disabled'})
    }
    await b.click('#latest')
    await room(b).locator('.mention-badge').waitFor({state:'detached'})
    await feed.evaluate(el=>{el.scrollTop=0})
    await b.locator('#latest').waitFor()
    await hidden(next)
    assert.ok(!await b.evaluate(()=>JSON.stringify(localStorage).includes('Длинная запись')))
    stage='Ручная граница непрочитанного, роли и новые сообщения'
    await b.setViewportSize({width:1360,height:820})
    const later=async row=>{
      await row.locator('.text').click({button:'right'})
      await b.click('#actions [data-action=unreadFrom]')
    }
    await later(firstNew)
    await badge(b,1)
    const done=b.locator('.new-line [data-action=readChannel]')
    await done.waitFor()
    await send(a,'Проверю в пятницу')
    const followup=b.locator('#messages article').filter({hasText:'Проверю в пятницу'})
    await followup.waitFor()
    assert.equal(await next.innerText(),'Новые · 3')
    await b.click('#latest')
    await b.waitForTimeout(600)
    await badge(b,1)
    await later(followup)
    await room(b).locator('.unread-badge[aria-label="Непрочитанных: 1"]').waitFor()
    assert.equal(await room(b).locator('.mention-badge').count(),0)
    await b.waitForTimeout(550)
    await done.waitFor()
    if(process.argv.includes('--preview'))
      await b.screenshot({path:path.join(process.env.TEMP,'read-later.png'),animations:'disabled'})
    await done.click()
    await hidden(room(b).locator('.unread-badge'))
    await hidden(done)
    stage='Ручная отметка из поиска, возврат к переписке'
    await b.keyboard.press('Control+f')
    await b.fill('#search input','Начало обсуждения')
    await firstNew.locator('mark').waitFor()
    await later(firstNew)
    await hidden(b.locator('#search'))
    await firstNew.locator('.new-line button').waitFor()
    await b.locator('#channels [data-action=open]').filter({hasText:'общий'}).click()
    await badge(b,1)
    await room(b).click()
    await firstNew.locator('.new-line[role=separator]').waitFor()
    assert.ok(await inView())
    await b.click('#latest')
    await hidden(room(b).locator('.mention-badge'))
    await inbox(a,b,c,first)
    await sounds(a,0)
    await sounds(c,1)
    stage='При закрытом приложении сохраняется отметка, история не звучит'
    await b.goto('about:blank')
    await send(c,'Пока тебя нет, @Саша Ким#'+first+'!')
    await b.goto(host)
    await b.locator('#messages .message').filter({hasText:'Пока тебя нет'}).waitFor()
    await sounds(b,0)
    stage='Личное упоминание в свёрнутом чате и повторы'
    await b.evaluate(()=>Object.defineProperty(document,'hidden',{value:true,configurable:true}))
    await send(c,'Новое @Саша Ким#'+first+' и ещё @Саша Ким#'+first+'!')
    await sounds(b,1)
    await b.evaluate(()=>delete document.hidden)
    await b.bringToFront()
    stage='Личное упоминание при нулевой громкости сигналов'
    await b.click('#profile [data-action=audio]')
    await b.fill('#micCues','0')
    await b.keyboard.press('Escape')
    await b.waitForFunction(()=>performance.now()-cues.at(-1).at>1800)
    await send(c,'Тихо, @Саша Ким#'+first+'!')
    await b.locator('#messages .message').filter({hasText:'Тихо,'}).waitFor()
    await sounds(b,1)
    await b.click('#profile [data-action=audio]')
    await b.click('#readCues')
    await b.keyboard.press('Escape')
    stage='Личное упоминание при «Не беспокоить»'
    await b.click('#profile [data-action=profile]')
    await b.selectOption('#edit select[name=status]','dnd')
    await save(b)
    await b.locator('#profile .avatar i.dnd').waitFor()
    await send(c,'Без звука, @Саша Ким#'+first+'!')
    await b.locator('#messages .message').filter({hasText:'Без звука,'}).waitFor()
    await sounds(b,1)
    stage='Возврат звука после смены статуса'
    await b.click('#profile [data-action=profile]')
    await b.selectOption('#edit select[name=status]','online')
    await save(b)
    await send(c,'Снова в сети, @Саша Ким#'+first+'!')
    await sounds(b,2)
    stage='Без звука только в одном чате · счётчик, перезапуск и возврат сигнала'
    const active=b.locator('#channels [data-action=open].selected')
    await active.click({button:'right'})
    await b.click('#actions [data-action=quietChannel]')
    await b.reload()
    await active.waitFor()
    assert.notEqual(await active.getAttribute('data-quiet'),null)
    assert.equal(await b.locator('#channels [data-quiet]').count(),1)
    await b.evaluate(()=>Object.defineProperty(document,'hidden',{value:true,configurable:true}))
    await send(c,'Только счётчик, @Саша Ким#'+first+'!')
    await active.locator('.mention-badge').waitFor()
    await sounds(b,0)
    await b.evaluate(()=>delete document.hidden)
    await b.bringToFront()
    await active.click({button:'right'})
    await b.click('#actions [data-action=unquietChannel]')
    assert.equal(await active.getAttribute('data-quiet'),null)
    await send(c,'Сигнал включён, @Саша Ким#'+first+'!')
    await sounds(b,1)
    assert.deepEqual(errors,[])
    console.log('OK: личный сигнал, тёзки, роли, «Не беспокоить», громкость, сворачивание, «Для вас», ПКМ, история и перезагрузка')
  } finally {await browser.close()}
}
main().catch(error=>{
  console.error(stage,error.stack.split('\n').slice(0,14).join('\n').replace(/[a-f0-9]{32,}/gi,'…'))
  process.exitCode=1
})
