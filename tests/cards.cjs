// tests/check.cjs --cards создаёт изолированный сервер и журнал.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {chromium}=require('playwright-core')
const host='http://127.0.0.1:4142'
const root=fs.realpathSync(path.resolve(__dirname,'..'))
const target=fs.realpathSync(path.join(root,'target'))
assert.equal(path.dirname(target),root)
const shots=fs.mkdtempSync(path.join(target,'cards-'))
const errors=[]
let stage='Открытие клиента'

const snapshot=(p,name)=>p.screenshot({path:path.join(shots,name+'.png'),animations:'disabled'})
const hidden=locator=>locator.waitFor({state:'hidden'})
const member=(p,name)=>p.locator('#people .member').filter({hasText:name})
const profile=p=>p.click('#profile [data-action=profile]')
const submit=async p=>{
  await p.click('#edit .primary')
  await hidden(p.locator('#dialog'))
}

// Два кадра с луной и звёздами. Вариант large превышает порог сжатия 46 КиБ.
function moon(mode='large') {
  const w=96,h=32
  const out=[...Buffer.from('GIF89a'),w,0,h,0,129,0,0,
    ...Buffer.from('413771f498921f183effe7be','hex')]
  function blocks(data) {
    for(let i=0;i<data.length;i+=255) out.push(Math.min(255,data.length-i),...data.subarray(i,i+255))
    out.push(0)
  }
  const marker=Buffer.from('private-test-marker')
  out.push(33,255,11,...Buffer.from('NETSCAPE2.0'),3,1,mode==='large'?0:4,0)
  if(mode==='private') blocks(marker)
  else out.push(0)
  if(mode==='large') {
    out.push(33,254)
    blocks(Buffer.alloc(48*1024,65))
  } else if(mode==='private') {
    out.push(33,254)
    blocks(Buffer.concat([Buffer.alloc(270,65),Buffer.from([59,44,33,249]),marker]))
    out.push(33,255,11,...Buffer.from('XMP DataXMP'))
    blocks(marker)
  }
  for(let frame=0;frame<2;frame++) {
    out.push(33,249,4,mode==='large'?0:9,65,0,0,0,44,0,0,0,0,w,0,h,0,0,2)
    // Очистка перед пикселем оставляет длину кода равной трём битам.
    const data=Buffer.alloc(Math.ceil((w*h*6+3)/8))
    let bit=0
    const emit=n=>{for(let i=0;i<3;i++,bit++) data[bit>>3]|=((n>>i)&1)<<(bit&7)}
    for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
      const ridge=16+Math.sin(x/6)*3+Math.cos(x/4)*2
      let color=y>23+Math.cos(x/8)*4?2:y>ridge?1:0
      if((x-67-frame)**2+(y-9)**2<=20 || y<13&&(19*x+31*y+frame)%109===0) color=3
      emit(4)
      emit(color)
    }
    emit(5)
    blocks(data)
  }
  out.push(59)
  if(mode==='private') out.push(...marker)
  return Buffer.from(out)
}

async function landscape(p) {
  const image=await p.evaluate(()=>{
    const canvas=document.createElement('canvas')
    canvas.width=800
    canvas.height=400
    const ctx=canvas.getContext('2d')
    const sky=ctx.createLinearGradient(0,0,0,320)
    sky.addColorStop(0,'#383178')
    sky.addColorStop(.6,'#dd7997')
    sky.addColorStop(1,'#ffb685')
    ctx.fillStyle=sky
    ctx.fillRect(0,0,800,400)
    ctx.fillStyle='#ffe5bc'
    ctx.beginPath()
    ctx.arc(594,181,59,0,Math.PI*2)
    ctx.fill()
    for(let i=0;i<3;i++){
      ctx.fillStyle=['#7b477d','#472f68','#251d48'][i]
      for(let x=0;x<800;x++) ctx.fillRect(x,213+i*60+38*Math.cos(x/64+i)+12*Math.cos(x/22),1,400)
    }
    return canvas.toDataURL('image/png').split(',')[1]
  })
  return Buffer.from(image,'base64')
}

async function art(page,selector,type) {
  await page.waitForFunction(([selector,type])=>{
    const node=document.querySelector(selector)
    return node?.style.getPropertyValue('--art').includes('data:image/'+type+';base64,')
  },[selector,type])
  const info=await page.locator(selector).evaluate(async (node,type)=>{
    const data=node.style.getPropertyValue('--art').match(/base64,([A-Za-z0-9+/=]+)/)[1]
    const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0))
    const decoder=new ImageDecoder({type:'image/'+type,data:bytes,preferAnimation:true})
    try {
      await decoder.tracks.ready
      await decoder.completed
      const frames=decoder.tracks.selectedTrack.frameCount
      const pixels=[]
      let size
      for(let frameIndex=0;frameIndex<frames;frameIndex++) {
        const {image}=await decoder.decode({frameIndex})
        try {
          size=[image.displayWidth,image.displayHeight]
          const ctx=new OffscreenCanvas(...size).getContext('2d')
          ctx.drawImage(image,0,0)
          pixels.push(ctx.getImageData(0,0,...size).data)
        } finally {image.close()}
      }
      return {size,frames,bytes:bytes.length,moving:frames===2&&pixels[0].some((c,i)=>c!==pixels[1][i])}
    } finally {decoder.close()}
  },type)
  assert.ok(info.bytes>0&&info.bytes<=46*1024)
  if(type==='gif') {
    assert.equal(info.frames,2)
    assert.ok(info.moving)
    assert.equal(info.size[0],info.size[1]*3)
  } else assert.deepEqual(info.size,[576,288])
}

async function user(browser,name) {
  const context=await browser.newContext({locale:'ru-RU',reducedMotion:'reduce',
    serviceWorkers:'block',viewport:{width:1360,height:840}})
  context.setDefaultTimeout(11000)
  await context.addInitScript(()=>{Object.defineProperty(navigator,'clipboard',{value:{async writeText(){}}})})
  await context.route('**/*',route=>{
    if(new URL(route.request().url()).origin===host) return route.continue()
    errors.push('Внешний запрос')
    return route.abort()
  })
  const p=await context.newPage()
  p.on('pageerror',e=>errors.push(e.name))
  p.on('requestfailed',request=>{
    const url=new URL(request.url())
    const reason=request.failure()?.errorText
    if(url.origin===host && /^\/[\w.-]*$/.test(url.pathname) && /^net::ERR_[A-Z_]+$/.test(reason) &&
       !(['/client.json','/timeline.js','/app.js','/boot.js','/style.css','/banner.js'].includes(url.pathname) && reason==='net::ERR_FAILED'))
      console.warn('Локальная загрузка',url.pathname,reason)
  })
  p.on('response',res=>{if(res.status()>=400) errors.push('HTTP '+res.status())})
  await p.goto(host)
  await p.fill('#nickname',name)
  await p.press('#nickname','Enter')
  await p.locator('#home').waitFor()
  return p
}
async function setColor(page,color,custom=false) {
  const form=page.locator('#edit[data-type='+(custom?'roleSave':'roleColor')+']')
  await form.locator('input[type=color]').evaluate((el,color)=>{
    el.value=color
    el.dispatchEvent(new Event('input',{bubbles:true}))
  },color)
  assert.equal(await form.getAttribute('data-color'),color)
  await form.locator('.primary').click()
  await page.locator('#dialog .role-list').waitFor()
}
async function painted(page,selector,color) {
  await page.waitForFunction(([selector,color])=>{
    const node=document.querySelector(selector)
    const probe=document.createElement('span')
    probe.style.color=color
    return node && getComputedStyle(node).color===probe.style.color
  },[selector,color])
}
async function assign(page,name,role) {
  await member(page,name).click()
  await page.selectOption('#edit select[name=role]',role)
  await submit(page)
}

async function scenario(browser) {
  const [a,b]=await Promise.all(['Лина','Марк'].map(name=>user(browser,name)))
  stage='Ссылка повтора работает с клавиатуры даже при потере загрузчика'
  const boot=host+'/boot.js'
  await a.route(boot,route=>route.abort('failed'),{times:1})
  await a.reload()
  const restart=a.getByRole('link',{name:'Открыть Mortcord заново'})
  await restart.waitFor()
  assert.equal(await restart.getAttribute('href'),'/')
  await restart.press('Enter')
  await a.locator('#home').waitFor()
  assert.ok(await a.locator('#reloadStart').isHidden())
  stage='Повтор загрузки оформления до запуска приложения'
  const css=host+'/style.css'
  let styles=0, launches=0
  const brokenStyle=route=>++styles===1?route.abort('failed'):route.fallback()
  const countApp=request=>{if(request.url()===host+'/app.js')launches++}
  a.on('request',countApp)
  await a.route(css,brokenStyle)
  await a.reload()
  await a.locator('#home').waitFor()
  await a.unroute(css,brokenStyle)
  a.off('request',countApp)
  assert.equal(styles,2)
  assert.equal(launches,1)
  stage='Восстановление после потери одного модуля интерфейса'
  let modules=0
  const timeline=host+'/timeline.js'
  const dropped=route=>++modules===1?route.abort('failed'):route.fallback()
  await a.route(timeline,dropped)
  await a.reload()
  await a.locator('#home').waitFor()
  assert.equal(modules,2)
  await a.unroute(timeline,dropped)
  stage='Остановка автоповтора при двух сбоях загрузки приложения'
  const app=host+'/app.js'
  const banner=host+'/banner.js*'
  const bannerRequests=[]
  const firstDrop=route=>{
    bannerRequests.push(new URL(route.request().url()).search)
    return bannerRequests.length===1?route.abort('failed'):route.fallback()
  }
  await a.route(banner,firstDrop)
  let requests=0
  const offline=route=>{requests++;return route.abort('failed')}
  await a.route(app,offline)
  await a.reload()
  await a.locator('#retryStart').waitFor()
  assert.equal(requests,2)
  await a.unroute(app,offline)
  await a.click('#retryStart')
  await a.locator('#home').waitFor()
  assert.equal(await a.evaluate(()=>sessionStorage.getItem('mortcord.bootRetry')),null)
  stage='Сервер и участники'
  await a.click('#home [data-action=create]')
  await a.fill('#edit input[name=name]','Вечерний клуб')
  await submit(a)
  await a.click('#people [data-action=invite]')
  await a.click('#dialog [data-action=newInvite]')
  const invite=await a.locator('.invite-code input').inputValue()
  await a.keyboard.press('Escape')
  await b.click('#home [data-action=join]')
  await b.fill('#edit input[name=name]',invite)
  await submit(b)
  await member(b,'Лина').waitFor()
  assert.equal(await a.locator('#channels .add-section').count(),0)
  assert.equal(await a.locator('#top .find kbd').count(),0)
  assert.doesNotMatch(await a.innerText('#top'),/ctrl\s*k/i)
  await a.keyboard.press('Control+k')
  await a.locator('#search input').waitFor()
  await a.keyboard.press('Escape')

  stage='Имя, статус, биография и перекодировка анимированной обложки'
  const name='Арина Ветрова', bio='Собираю звуки города. По вечерам записываю подкасты.'
  await profile(a)
  await a.locator('#edit .pioneer').filter({hasText:'Первая тысяча'}).waitFor()
  await a.fill('#edit input[name=name]',name)
  await a.fill('#edit textarea[name=bio]',bio)
  await a.selectOption('#edit select[name=status]','dnd')
  const pick=a.locator('#edit .art-picker input')
  assert.equal(bannerRequests.length,0,'Редактор обложки загружается при выборе файла')
  await pick.setInputFiles({name:'small.gif',mimeType:'image/gif',buffer:moon('private')})
  await art(a,'#edit .art-picker','gif')
  const cleaned=await a.locator('#edit').evaluate(el=>el.art.split(',')[1])
  assert.ok(Buffer.from(cleaned,'base64').equals(moon('clean')),
    'Удаляем служебные данные GIF, сохраняя кадры, прозрачность, задержки и число повторов')
  await pick.setInputFiles({name:'moon.gif',mimeType:'image/gif',buffer:moon()})
  await a.waitForFunction(()=>!document.querySelector('#edit').artBusy)
  await art(a,'#edit .art-picker','gif')
  assert.deepEqual(bannerRequests,['','?retry=1'],'Повторная обработка использует загруженный модуль')
  await a.unroute(banner,firstDrop)
  stage='Аватар сохраняется вместе с черновиком профиля'
  await a.click('#edit [data-action=userAvatar]')
  await a.press('#avatarFile','Escape')
  await hidden(a.locator('#profileAvatar'))
  await a.click('#edit [data-action=userAvatar]')
  await a.locator('#avatarFile').setInputFiles({name:'pic.png',mimeType:'image/png',buffer:await landscape(a)})
  await a.locator('#edit .portrait-row img').waitFor()
  assert.equal(await a.inputValue('#edit input[name=name]'),name)
  assert.equal(await a.inputValue('#edit textarea[name=bio]'),bio)
  assert.equal(await a.inputValue('#edit select[name=status]'),'dnd')
  await art(a,'#edit .art-picker','gif')
  await snapshot(a,'editor')
  stage='Сохранение профиля и обновление аватара у собеседника'
  await submit(a)
  await member(b,name).locator('.avatar i.dnd').waitFor()
  assert.equal(await member(b,name).locator('.avatar img').evaluate(async img=>{await img.decode();return img.naturalWidth}),96)
  stage='Повтор загрузки конфигурации при временном сбое и восстановление профиля'
  let attempts=0
  const config=host+'/client.json'
  const interrupt=route=>++attempts===1?route.abort('failed'):route.fallback()
  await a.route(config,interrupt)
  await a.reload()
  await a.locator('#profile .bio').getByText('Не беспокоить',{exact:true}).waitFor()
  assert.equal(attempts,2)
  await a.unroute(config,interrupt)
  stage='Повторный запуск вручную после двух обрывов'
  attempts=0
  const unavailable=route=>{attempts++;return route.abort('failed')}
  await a.route(config,unavailable)
  await a.reload()
  await a.locator('#retryStart').waitFor()
  assert.equal(attempts,2)
  await a.unroute(config,unavailable)
  stage='Восстановление профиля после нажатия «Повторить»'
  let navigations=0
  const navigated=()=>navigations++
  a.on('framenavigated',navigated)
  await a.click('#retryStart')
  await a.locator('#profile .bio').getByText('Не беспокоить',{exact:true}).waitFor()
  a.off('framenavigated',navigated)
  assert.equal(navigations,0,'Повтор не перезагружает окно и модули приложения')
  await profile(a)
  assert.equal(await a.inputValue('#edit input[name=name]'),name)
  assert.equal(await a.inputValue('#edit textarea[name=bio]'),bio)
  assert.equal(await a.inputValue('#edit select[name=status]'),'dnd')
  await art(a,'#edit .art-picker','gif')
  await a.keyboard.press('Escape')

  stage='Открытие профиля другим участником'
  await member(b,name).click()
  assert.equal(await b.locator('#dialog .pioneer').innerText(),'Первая тысяча')
  await art(b,'#dialog .card-cover','gif')
  await b.locator('#dialog .member-card').getByText(name,{exact:true}).waitFor()
  await b.locator('#dialog .member-card').getByText(/Не беспокоить/).waitFor()
  assert.equal(await b.textContent('#dialog .about'),bio)
  await snapshot(b,'member')
  await b.keyboard.press('Escape')
  for(const status of ['away','online']) {
    await profile(a)
    await a.selectOption('#edit select[name=status]',status)
    await submit(a)
    await member(b,name).locator('.avatar i.'+status).waitFor()
  }

  stage='Статичная обложка сервера'
  await a.click('.cover')
  await a.click('#dialog [data-action=serverBanner]')
  await a.locator('#edit .art-picker input').setInputFiles({name:'sun.png',mimeType:'image/png',buffer:await landscape(a)})
  await art(a,'#edit .art-picker','jpeg')
  await submit(a)
  await art(b,'#server .cover','jpeg')

  stage='Цвет владельца, администратора и своей роли'
  const owner='#feb372', admin='#70ddc9', custom='#ea93cd'
  await assign(a,'Марк','admin')
  await b.locator('#people .group[data-role=admin] .member-name').waitFor()
  await b.click('#people [data-action=roles]')
  await b.click('#dialog [data-action=editRole][data-id=admin]')
  await setColor(b,admin)
  await b.keyboard.press('Escape')
  await painted(a,'#people .group[data-role=admin] .member-name',admin)
  await a.click('#people [data-action=roles]')
  await a.click('#dialog [data-action=editRole][data-id=owner]')
  await setColor(a,owner)
  await a.click('#dialog [data-action=newRole]')
  await a.fill('#edit input[name=name]','Ведущий')
  await setColor(a,custom,true)
  const role=await a.locator('#dialog [data-action=editRole]').filter({hasText:'Ведущий'}).getAttribute('data-id')
  assert.match(role,/^r\d+$/)
  await snapshot(a,'roles')
  await a.keyboard.press('Escape')
  for(const [p,text] of [[a,'Кто сегодня ведёт эфир?'],[b,'Могу начать в восемь.']]) {
    await p.fill('#composer textarea',text)
    await p.press('#composer textarea','Enter')
    await p.locator('#messages').getByText(text,{exact:true}).waitFor()
  }
  for(const [r,color] of [['owner',owner],['admin',admin]]) {
    await painted(b,'#people .group[data-role='+r+'] .member-name',color)
    const id=await b.locator('#people .group[data-role='+r+'] .member').getAttribute('data-id')
    await painted(b,'#messages [data-user-id="'+id+'"] .meta button',color)
  }
  await snapshot(b,'server')
  await assign(a,'Марк',role)
  await painted(b,'#people .group[data-role='+role+'] .member-name',custom)
  await painted(b,'#profile .bio strong',custom)
  await b.reload()
  await art(b,'#server .cover','jpeg')
  await painted(b,'#people .group[data-role='+role+'] .member-name',custom)

  stage='Карточка остаётся доступной при переименовании и длинном описании'
  await a.setViewportSize({width:400,height:420})
  const author=a.locator('#messages .message:not(.own) .meta [data-action=member]').first()
  await author.click()
  await a.locator('#peek [data-assign]').focus()
  await a.locator('#peek .pioneer').waitFor()
  await profile(b)
  await b.fill('#edit input[name=name]','Марк Серов')
  await b.fill('#edit textarea[name=bio]','Редактор вечернего эфира. '.repeat(6))
  await submit(b)
  await a.locator('#peek .peek-name').filter({hasText:'Марк Серов'}).waitFor()
  assert.ok(await a.locator('#peek [data-assign]:focus').count())
  assert.ok(await a.locator('#peek .peek-tools').evaluate(el=>{
    const box=document.querySelector('#peek')
    return el.getBoundingClientRect().bottom<=box.getBoundingClientRect().bottom &&
      box.getBoundingClientRect().bottom<=document.querySelector('#composer').getBoundingClientRect().top &&
      box.scrollWidth<=box.clientWidth
  }))
  await a.click('#peek [data-action=member]')
  await a.locator('#dialog .member-card').waitFor()
  await a.keyboard.press('Escape')
  await hidden(a.locator('#dialog'))
  assert.ok(await author.evaluate(el=>document.activeElement===el))
  stage='Два обрыва загрузки редактора не блокируют форму профиля'
  let failures=0
  await b.route(banner,route=>{failures++;return route.abort('failed')})
  await profile(b)
  await b.locator('#edit .art-picker input').setInputFiles({name:'moon.gif',mimeType:'image/gif',buffer:moon()})
  await b.locator('#edit #error').filter({hasText:'Не удалось загрузить редактор обложки'}).waitFor()
  assert.equal(failures,2)
  assert.ok(await b.locator('#edit .primary').isEnabled())
  await b.keyboard.press('Escape')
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
    console.log('OK: профили, статусы, обложки GIF и PNG, цвета ролей. Снимки в target/'+path.basename(shots))
  } finally {await browser.close()}
}
main().catch(error=>{
  console.error(stage,error.message.split('\n')[0].replace(/[a-f0-9]{32,}/gi,'…'))
  process.exitCode=1
})
