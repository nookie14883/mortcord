// tests/check.cjs --replies запускает отдельный локальный движок.
const assert=require('node:assert/strict')
const {chromium}=require('playwright-core')
const host='http://127.0.0.1:4142'
const errors=[]
let stage='Открытие чата', blocked=0

async function user(browser,name) {
  const ctx=await browser.newContext({locale:'ru-RU',viewport:{width:1360,height:820},
    reducedMotion:'reduce',serviceWorkers:'block'})
  ctx.setDefaultTimeout(11000)
  await ctx.addInitScript(()=>{Object.defineProperty(navigator,'clipboard',{value:{async writeText(text){
    if(window.denyClipboard) throw Error('Denied')
    window.copied=text
  }}})})
  await ctx.route('**/*',route=>{
    if(new URL(route.request().url()).origin===host) return route.continue()
    errors.push('Внешний запрос')
    return route.abort()
  })
  const p=await ctx.newPage()
  p.on('pageerror',err=>errors.push(err.name))
  p.on('response',response=>{
    if(response.status()<400) return
    if(stage==='Антиспам' && response.status()===400 && response.request().postDataBuffer()?.toString('ascii',0,5)==='send\0') blocked++
    else errors.push('HTTP '+response.status())
  })
  await p.goto(host)
  await p.fill('#nickname',name)
  await p.press('#nickname','Enter')
  await p.locator('#home').waitFor()
  return p
}
const input=p=>p.locator('#composer textarea')
const message=(p,text)=>p.locator('#messages .message').filter({has:p.locator('.text').filter({hasText:text})})
const hidden=loc=>loc.waitFor({state:'hidden'})
async function send(p,text) {
  await input(p).fill(text)
  await input(p).press('Enter')
  await message(p,text).waitFor()
}
async function reply(row) {
  await row.hover()
  await row.locator('[data-action=reply]').click()
}
async function copy(p,target,expected,file=false) {
  await target.click({button:'right'})
  await p.locator('#actions [data-action=copyMessage]').filter({hasText:file?'Копировать имя файла':'Копировать текст'}).click()
  await hidden(p.locator('#actions'))
  await p.locator('#notice').filter({hasText:file?'Имя файла скопировано':'Текст скопирован'}).waitFor()
  assert.ok(await p.evaluate(text=>window.copied===text,expected),'Ожидался только видимый текст сообщения или имя файла')
}
async function slow(p,seconds) {
  await p.locator('#channels .channel.selected').click({button:'right'})
  await p.click('#actions [data-action=editChannel]')
  await p.fill('#edit input[name=name]','Несохранённое название')
  assert.equal(await p.locator('#slowModeForm button').isVisible(),false)
  await p.selectOption('#slowModeForm select',String(seconds))
  await p.click('#slowModeForm button')
  await p.locator('#slowModeForm output').filter({hasText:seconds?'сохранён':'выключен'}).waitFor()
  assert.equal(await p.inputValue('#edit input[name=name]'),'Несохранённое название')
  await p.keyboard.press('Escape')
  await p.locator('.topic').getByText('общий').waitFor()
}
async function fileTransfer(p,bytes) {
  const card=p.locator('#messages .file-card')
  const view=p.locator('#dialog .file-view')
  await p.evaluate(()=>{
    const fetch=window.fetch
    const probe=window.transferTest={get:[],put:0,canceled:0,breaks:2,restore:()=>{window.fetch=fetch}}
    window.fetch=(url,options)=>{
      const body=options?.body
      if(typeof body!=='string' || !body.startsWith('file_')) return fetch(url,options)
      const [op,,,index]=body.split('\0')
      if(op==='file_put') probe.put++
      else probe.get.push(+index)
      // Зависший первый блок и по одному обрыву после проверенного блока.
      if(op==='file_put' || probe.get.length===1) {
        return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{
          probe.canceled++
          reject(options.signal.reason)
        },{once:true}))
      }
      if(+index===1 && probe.breaks>0) {
        probe.breaks--
        return Promise.reject(new TypeError('Offline'))
      }
      return fetch(url,options)
    }
  })
  stage='Отмена отправки и скачивания сразу освобождает очередь'
  await input(p).fill('Черновик при отмене')
  await p.locator('#attachment').setInputFiles({name:'отмена.txt',mimeType:'text/plain',buffer:bytes})
  await view.locator('button.primary').click()
  await p.waitForFunction(()=>transferTest.put===1)
  await view.locator('button.secondary').click()
  await p.waitForFunction(()=>transferTest.canceled===1,null,{timeout:2500})
  await card.click()
  await p.waitForFunction(()=>transferTest.get.length===1)
  await p.keyboard.press('Escape')
  await p.waitForFunction(()=>transferTest.canceled===2,null,{timeout:2500})
  assert.equal(await input(p).inputValue(),'Черновик при отмене')
  assert.equal(await p.evaluate(()=>transferTest.put),1)
  await input(p).fill('')

  stage='Закрытие сбрасывает блоки, ручное продолжение берёт только недостающие'
  const resume=view.getByRole('button',{name:'Продолжить'})
  await card.click()
  await resume.waitFor()
  assert.equal(await view.locator('a[download]').count(),0)
  await p.keyboard.press('Escape')
  await card.click()
  await resume.click()
  const [download]=await Promise.all([p.waitForEvent('download'),view.locator('a[download]').click()])
  const chunks=[]
  for await(const part of await download.createReadStream()) chunks.push(part)
  assert.ok(Buffer.concat(chunks).equals(bytes))
  assert.deepEqual(await p.evaluate(()=>{transferTest.restore();return transferTest.get}),[0,0,1,0,1,1,2])
  await p.keyboard.press('Escape')
  await hidden(view)
}
async function imageZoom(p) {
  stage='Масштаб под курсором, границы перетаскивания и сброс'
  const png=await p.evaluate(()=>{
    const canvas=document.createElement('canvas')
    canvas.width=2048
    canvas.height=512
    canvas.getContext('2d').fillText('Мелкий текст',1434,256)
    return canvas.toDataURL().split(',')[1]
  })
  await p.locator('#attachment').setInputFiles({name:'макет.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')})
  const preview=p.locator('.file-preview')
  const image=preview.locator('img')
  const scale=p.locator('#dialog .file-scale')
  await image.evaluate(el=>el.decode())
  await preview.click()
  await scale.filter({hasText:'100%'}).waitFor()
  const box=await preview.boundingBox()
  const x=Math.round(box.x+box.width*.7),y=Math.round(box.y+box.height*.5)
  await p.mouse.move(x,y)
  await p.mouse.wheel(0,-100)
  await p.waitForFunction(()=>document.querySelector('.file-preview img').style.transform.includes('scale(1.25)'))
  const large=await image.boundingBox()
  assert.ok(Math.abs((x-large.x)/large.width-(x-box.x)/box.width)<.005)
  assert.ok(Math.abs(large.y+large.height/2-y)<2,'Широкая картинка остаётся по центру по вертикали')
  assert.equal(await scale.innerText(),'125%')
  await p.mouse.down()
  await p.mouse.move(x-50,y-10,{steps:4})
  await p.mouse.up()
  await p.waitForFunction(left=>document.querySelector('.file-preview img').getBoundingClientRect().left<left-40,large.x)
  assert.equal(await preview.getAttribute('aria-expanded'),'true')
  await p.keyboard.press('ArrowLeft')
  await p.waitForFunction(left=>document.querySelector('.file-preview img').getBoundingClientRect().left>left-8,large.x)
  await p.keyboard.press('0')
  await scale.filter({hasText:'100%'}).waitFor()
  await p.keyboard.press('Equal')
  await scale.filter({hasText:'125%'}).waitFor()
  await p.setViewportSize({width:360,height:480})
  await scale.click()
  assert.ok(await preview.evaluate(el=>document.activeElement===el))
  assert.equal(await scale.innerText(),'100%')
  assert.ok(await p.locator('#dialog').evaluate(el=>el.scrollWidth===el.clientWidth))
  await p.keyboard.press('Equal')
  await p.keyboard.press('Escape')
  await p.locator('.file-preview[aria-expanded=false]:focus').waitFor()
  assert.equal(await scale.count(),0)
  assert.equal(await image.evaluate(el=>el.style.transform),'')
  await p.keyboard.press('Escape')
  await hidden(preview)
  await p.setViewportSize({width:1360,height:820})
}
async function scenario(browser) {
  const [a,b]=await Promise.all(['Лина','Иван'].map(name=>user(browser,name)))
  await a.click('#home [data-action=create]')
  await a.fill('#edit input[name=name]','Читальный зал')
  await a.click('#edit .primary')
  await a.click('#people [data-action=invite]')
  await a.click('#dialog [data-action=newInvite]')
  const invite=await a.locator('.invite-code input').inputValue()
  await a.keyboard.press('Escape')
  await b.click('#home [data-action=join]')
  await b.fill('#edit input[name=name]',invite)
  await b.click('#edit .primary')
  await input(b).waitFor()

  stage='Панель реакций рядом с сообщением и возврат фокуса'
  const first='Встречаемся в пятницу? <img src=x>'
  await send(a,first)
  const source=message(b,first)
  const add=source.locator('[data-action=addReaction]')
  const picker=b.locator('#quickReactions')
  await b.setViewportSize({width:400,height:420})
  await source.hover()
  await add.click()
  await picker.locator('button:first-child:focus').waitFor()
  assert.equal(await b.locator('#dialog').isVisible(),false)
  const box=await picker.boundingBox()
  assert.ok(box && box.x>=0 && box.y>=0 && box.x+box.width<=400 && box.y+box.height<=420)
  await b.keyboard.press('Escape')
  await hidden(picker)
  assert.equal(await add.evaluate(el=>document.activeElement===el),true)
  await add.click()
  await picker.waitFor()
  await add.click()
  await hidden(picker)
  await add.click()
  await picker.waitFor()
  await input(b).click()
  await hidden(picker)

  stage='Двойной клик и быстрая реакция'
  await source.locator('.text').dblclick()
  assert.equal(await b.locator('#dialog').isVisible(),false)
  await b.keyboard.press('ArrowLeft')
  await b.locator('#quickReactions .choices button:last-child:focus').waitFor()
  await b.keyboard.press('ArrowRight')
  await b.keyboard.press('ArrowRight')
  await b.locator('#quickReactions [data-emoji="💜"]:focus').waitFor()
  await b.keyboard.press('Enter')
  await message(a,first).locator('.reaction').filter({hasText:'💜'}).waitFor()
  await hidden(b.locator('#quickReactions'))

  stage='Своя реакция и снятие с клавиатуры'
  await source.locator('.reaction.mine').waitFor()
  await add.press('Enter')
  await picker.locator('button:first-child:focus').waitFor()
  await b.keyboard.press('ArrowRight')
  await picker.locator('[data-emoji="💜"][aria-pressed=true]:focus').waitFor()
  assert.equal(await picker.locator('[aria-pressed=true]').count(),1)
  await b.keyboard.press('Enter')
  await hidden(picker)
  await hidden(source.locator('.reaction.mine'))
  await hidden(message(a,first).locator('.reaction'))
  await b.setViewportSize({width:1360,height:820})

  stage='Отмена ответа и сохранение текста'
  await input(b).fill('Черновик')
  await reply(source)
  await b.locator('#replying').filter({hasText:first}).waitFor()
  await b.keyboard.press('Escape')
  await hidden(b.locator('#replying'))
  assert.equal(await input(b).inputValue(),'Черновик')
  await reply(source)
  await b.click('#replying [data-action=cancelReply]')
  await hidden(b.locator('#replying'))

  stage='Ответ с упоминанием, перезагрузка, переход из поиска'
  const answer='До встречи,\n@Лина завтра'
  await reply(source)
  await send(b,answer)
  const row=message(a,answer)
  await row.locator('.reply-link').filter({hasText:first}).waitFor()
  await row.locator('.mention.mine').waitFor()
  await a.reload()
  await row.waitFor()
  assert.equal(await a.locator('#messages .text img,#messages .reply-link img').count(),0)
  await a.keyboard.press('Control+k')
  await a.fill('#search input','До встречи')
  await hidden(message(a,first))
  stage='Копирование ответа без цитаты с упоминанием, переносом и подсветкой'
  const mark=row.locator('.text mark').first()
  assert.ok(await mark.evaluate(el=>{
    const selection=getSelection()
    selection.selectAllChildren(el)
    const native=el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}))
    const retained=selection.toString()===el.textContent
    selection.removeAllRanges()
    return native && retained
  }),'Пользователь должен иметь возможность скопировать выделенный фрагмент')
  await hidden(a.locator('#actions'))
  await copy(a,mark,answer)
  await row.locator('.reply-link').click()
  await a.locator('#messages .reply-target').filter({hasText:first}).waitFor()
  await hidden(a.locator('#search'))

  await imageZoom(a)
  stage='Безопасное превью вложения'
  const bytes=Buffer.from('Привет'.repeat(5500))
  await a.locator('#attachment').setInputFiles({name:'список.txt',mimeType:'text/plain',buffer:bytes})
  await a.click('.file-view button.primary')
  await copy(b,b.locator('#messages .file-card'),'список.txt',true)
  await fileTransfer(b,bytes)
  await reply(b.locator('#messages .message').filter({has:b.locator('.file-card')}))
  await b.locator('#replying').filter({hasText:'список.txt'}).waitFor()
  assert.equal((await b.locator('#replying').innerHTML()).includes('mc-file-1:'),false)
  await send(b,'Список получил')
  await message(a,'Список получил').locator('.reply-link').filter({hasText:'список.txt'}).waitFor()

  stage='Медленный режим и сохранение черновика'
  await slow(a,5)
  await b.locator('#chatPace').filter({hasText:'5 с'}).waitFor()
  await send(b,'Первый в очереди')
  await b.locator('#chatPace.waiting').waitFor()
  await input(b).fill('Текст сохранён')
  assert.equal(await b.locator('#composer .send').isDisabled(),true)
  assert.equal(await b.locator('#composer [data-action=attach]').isDisabled(),true)
  await send(a,'Объявление 1')
  await send(a,'Объявление 2')
  await hidden(b.locator('#chatPace.waiting'))
  assert.equal(await input(b).inputValue(),'Текст сохранён')
  assert.equal(await b.locator('#composer .send').isDisabled(),false)
  await slow(a,0)
  await hidden(b.locator('#chatPace'))

  stage='Антиспам'
  for(let i=1;i<=8;i++) await send(b,'Серия '+i)
  await input(b).fill('Серия 9')
  await input(b).press('Enter')
  await b.locator('#chatPace.waiting').filter({hasText:'Пауза'}).waitFor()
  assert.equal(blocked,1)
  assert.equal(await input(b).inputValue(),'Серия 9')
  assert.equal(await b.locator('#composer .send').isDisabled(),true)
  assert.equal(await message(b,'Серия 9').count(),0)
  await b.reload()
  await b.locator('#chatPace.waiting').filter({hasText:'Пауза'}).waitFor()
  await message(a,'Серия 8').waitFor()
  assert.equal(await message(a,'Серия 9').count(),0)

  stage='Позиция чтения при ответе и изменении размера окна'
  const feed=a.locator('#feed')
  const bottom=()=>a.waitForFunction(()=>{
    const el=document.querySelector('#feed')
    return el.scrollHeight>el.clientHeight && el.scrollHeight-el.scrollTop-el.clientHeight<8
  })
  await a.setViewportSize({width:400,height:470})
  await bottom()
  await reply(message(a,'Серия 8'))
  await a.locator('#replying').waitFor()
  await bottom()
  await input(a).fill('Черновик\nещё строка\nи ещё одна\nпоследняя')
  await bottom()
  await a.setViewportSize({width:400,height:420})
  await bottom()
  assert.ok(await feed.evaluate(el=>el.scrollWidth===el.clientWidth))
  await feed.evaluate(el=>{el.scrollTop=0})
  await a.locator('#latest').waitFor()
  await a.keyboard.press('Escape')
  await hidden(a.locator('#replying'))
  await a.setViewportSize({width:420,height:470})
  assert.ok(await feed.evaluate(el=>el.scrollTop<3))

  stage='Поиск в конце длинного сообщения и переход после щелчка по стрелке'
  await a.setViewportSize({width:400,height:420})
  const phrase='Код встречи'
  const long='Строка для проверки\n'.repeat(35)
  await send(a,long+phrase+' 1')
  await send(a,long+phrase+' 2')
  await input(a).fill('Незаконченная мысль')
  await a.keyboard.press('Control+f')
  await a.fill('#search input',phrase)
  const visibleHit=async index=>{
    assert.equal(await a.innerText('#results'),index+' из 2')
    assert.ok(await feed.evaluate(el=>{
      const box=el.getBoundingClientRect()
      const mark=el.querySelector('[data-hit] mark').getBoundingClientRect()
      return mark.top>=box.top && mark.bottom<=box.bottom
    }),'Подсвеченное совпадение должно быть в окне ленты')
  }
  await visibleHit(1)
  await a.keyboard.press('ArrowDown')
  await visibleHit(2)
  await a.keyboard.press('ArrowUp')
  await visibleHit(1)
  await a.locator('#searchSteps button').last().click()
  await visibleHit(2)
  assert.equal(await a.locator('#search input:focus').count(),1)
  await a.keyboard.press('Enter')
  await hidden(a.locator('#search'))
  await a.locator('#messages .reply-target:focus').filter({hasText:phrase+' 2'}).waitFor()
  assert.ok(await feed.evaluate(el=>{
    const range=CSS.highlights.get('found-word').values().next().value
    const box=el.getBoundingClientRect(),line=range.getBoundingClientRect()
    return range.toString()==='Код встречи' && line.top>=box.top && line.bottom<=box.bottom
  }),'Переход в чат должен показывать найденное слово, даже если сообщение выше окна')
  assert.equal(await input(a).inputValue(),'Незаконченная мысль')
  stage='Копирование приглашения без ключа и отказ буфера обмена'
  await input(a).fill('Заходи mortcord://join/#'+'a'.repeat(32)+' сегодня')
  await input(a).press('Enter')
  const link=a.locator('#messages .chat-invite')
  await copy(a,link,'Заходи [Приглашение на сервер] сегодня')
  await a.keyboard.press('Control+Shift+f')
  await a.fill('#allQuery','заходи')
  assert.equal(await a.locator('#allList .bookmark-text').textContent(),'Заходи Приглашение на сервер сегодня')
  await a.fill('#allQuery','a'.repeat(32))
  assert.equal(await a.locator('#allList .bookmark-row').count(),0)
  await a.fill('#allQuery',phrase)
  assert.equal(await a.locator('#allList .bookmark-text mark').count(),2)
  await a.keyboard.press('Enter')
  await a.locator('#messages .reply-target:focus').filter({hasText:phrase+' 2'}).waitFor()
  assert.equal(await a.evaluate(()=>CSS.highlights.get('found-word')?.values().next().value.toString()),phrase)
  await a.evaluate(()=>{window.denyClipboard=true})
  await link.press('Shift+F10')
  await a.click('#actions [data-action=copyMessage]')
  await a.locator('#notice').filter({hasText:'Нет доступа к буферу обмена'}).waitFor()
  assert.deepEqual(errors,[])
}

async function main() {
  const browser=await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM||undefined,chromiumSandbox:true,
    args:['--use-fake-device-for-media-stream','--disable-background-networking','--disable-component-update',
      '--no-default-browser-check','--disable-sync','--metrics-recording-only']
  })
  try {
    await scenario(browser)
    console.log('OK: быстрые реакции, ответы, копирование, поиск, вложения, медленный режим и антиспам')
  } finally {await browser.close()}
}
main().catch(error=>{
  console.error(stage,error.message.split('\n')[0].replace(/[a-f0-9]{32,}/gi,'…'))
  process.exitCode=1
})
