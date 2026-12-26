// Изолированный тестовый профиль. Время анимации меняем через Web Animations API.
const assert=require('node:assert/strict')
const path=require('node:path')
const {chromium}=require('playwright-core')
const host='http://127.0.0.1:4142'
const preview=process.argv.includes('--preview')

async function main(){
  const browser=await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM || undefined,chromiumSandbox:true,
    args:['--disable-background-networking','--disable-component-update','--disable-sync','--metrics-recording-only','--no-default-browser-check']
  })
  try {
    const errors=[]
    const page=await browser.newPage({viewport:{width:1080,height:740},locale:'ru-RU',reducedMotion:'no-preference'})
    page.setDefaultTimeout(7500)
    page.on('pageerror',e=>errors.push(e.message))
    page.on('response',r=>{if(r.status()>=400) errors.push('HTTP '+r.status())})
    await page.route('**/*',route=>{
      if(new URL(route.request().url()).origin===host) return route.continue()
      errors.push('Внешний запрос')
      return route.abort()
    })
    const click=action=>page.locator('[data-action='+action+']:visible').first().click()
    const capture=async name=>{
      if(preview) await page.screenshot({path:path.join(process.env.TEMP,name+'.png'),animations:'disabled'})
    }
    const fit=async selector=>{
      assert.equal(await page.locator(selector).evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,selector)
    }
    const width=async (width,height)=>{await page.setViewportSize({width,height});await fit('body')}
    const enter=async (selector,value)=>{
      const field=page.locator(selector)
      await field.fill(value)
      await field.press('Enter')
    }
    await page.goto(host)
    await page.waitForSelector('#nickname:focus')
    await capture('welcome')
    await width(400,420)
    await fit('#welcome')
    await capture('small')
    await enter('#nickname','   ')
    await page.locator('#nameError').filter({hasText:'Введите ник'}).waitFor()
    await enter('#nickname','Алиса')
    await page.waitForSelector('#home [data-action=create]:focus')
    await fit('#home')
    await width(1080,740)
    await capture('home')
    await page.keyboard.press('Enter')
    await enter('#edit input[name=name]','Полярная студия')
    await page.waitForSelector('#messages .empty')
    await capture('empty')
    // Один настоящий переход. Проверяем три фазы, пока обработчик клика ещё в том же кадре.
    const opacity=await page.evaluate(()=>{
      document.querySelector('#servers [data-action=theme]').click()
      const modal=document.querySelector('dialog')
      const a=modal.getAnimations().find(a=>a.animationName==='lift')
      if(!a) return []
      a.pause()
      const samples=[0,.5,1].map(f=>{
        a.currentTime=f*a.effect.getTiming().duration
        return Number(getComputedStyle(modal).opacity)
      })
      a.finish()
      return samples
    })
    assert.ok(opacity[0]===0 && opacity[1]>0 && opacity[1]<1 && opacity[2]===1,JSON.stringify(opacity))
    await capture('themes')
    await page.keyboard.press('Escape')
    const box='#composer textarea'
    await page.fill(box,'я'.repeat(1995))
    assert.equal(await page.textContent('#remaining'),'5')
    await page.fill(box,'')
    assert.ok(await page.isDisabled('.send'))
    await click('emoji')
    await page.waitForSelector('#emoji')
    await page.keyboard.press('Escape')
    assert.equal(await page.isVisible('#emoji'),false)
    await enter(box,'Первое сообщение')
    await page.getByText('Первое сообщение',{exact:true}).waitFor()
    await page.evaluate(()=>{window.firstRow=document.querySelector('#messages article')})
    await enter(box,'Второе сообщение [1] <b>')
    await page.locator('.message.grouped').waitFor()
    assert.equal(await page.locator('#messages .avatar').count(),1)
    await page.locator('article.grouped').hover()
    await page.locator('article.grouped .react-add').click()
    await page.locator('.choices button').first().click()
    await page.waitForSelector('.reaction.mine')
    assert.ok(await page.evaluate(()=>firstRow===document.querySelector('#messages article')))
    await page.keyboard.press('Control+k')
    await page.fill('#search input','[1] <b>')
    assert.equal(await page.innerText('#messages mark'),'[1] <b>')
    assert.equal(await page.innerText('#results'),'Найдено 1')
    assert.equal(await page.locator('#messages .text b').count(),0)
    await capture('search')
    await page.keyboard.press('Escape')
    await page.waitForSelector(box+':focus')
    await width(400,530)
    for(let i=0;i<5;i++){
      const text='Строка '+i+' '+('летнее небо '.repeat(11))
      await enter(box,text)
      await page.locator('.message .text').filter({hasText:'Строка '+i}).waitFor()
    }
    await page.locator('#feed').evaluate(feed=>{feed.scrollTop=0})
    await page.waitForSelector('#latest')
    await page.keyboard.press('Control+k')
    await page.fill('#search input','[1] <b>')
    await page.keyboard.press('Escape')
    assert.ok(await page.locator('#feed').evaluate(feed=>feed.scrollTop<3))
    await page.waitForSelector('#latest')
    await fit('#messages')
    await fit('#board')
    await capture('narrow')
    await page.click('#latest')
    await page.waitForSelector('#latest',{state:'hidden'})
    await click('menu')
    assert.ok(await page.locator('#channels .channel:focus').count())
    await fit('#sidebar')
    await capture('menu')
    await page.keyboard.press('Escape')
    await page.waitForSelector('#top [data-action=menu]:focus')
    await page.emulateMedia({reducedMotion:'reduce'})
    await click('people')
    await page.locator('#people').waitFor()
    assert.ok(await page.locator('#people button:focus').count())
    await page.keyboard.press('Escape')
    await click('theme')
    assert.deepEqual(await page.evaluate(()=>document.getAnimations().map(a=>a.animationName)),[])
    await page.click('[data-id=white]')
    await width(1080,740)
    await click('invite')
    await fit('dialog')
    await capture('invite')
    await page.keyboard.press('Escape')
    await click('audio')
    await capture('mic')
    assert.deepEqual(errors,[])
    console.log('OK: переходы, reduced motion, ширина 400, группировка, точечное обновление, поиск и возврат вниз')
    if(preview) console.log('Снимки '+process.env.TEMP)
  } finally {await browser.close()}
}
main().catch(e=>{console.error(e.stack);process.exitCode=1})
