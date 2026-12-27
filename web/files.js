import {randomHex} from './profile.js'
import {icon} from './icons.js'

const limit=5*1024*1024, step=32768, prefix='mc-file-1:'
const encode=bytes=>btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
function validEncoding(s,expected) {
  if(typeof s!=='string' || s.length!==Math.ceil(expected*8/6) || !/^[A-Za-z0-9_-]+$/.test(s)) return false
  // В последнем символе Base64URL неиспользуемые биты должны быть нулевыми.
  if(expected%3===1) return /[AQgw]$/.test(s)
  return expected%3===0 || /[AEIMQUYcgkosw048]$/.test(s)
}
function decode(s,expected) {
  if(!validEncoding(s,expected)) throw new Error(invalid)
  const raw=atob(s.replaceAll('-','+').replaceAll('_','/'))
  const bytes=new Uint8Array(expected)
  for(let i=0;i<expected;i++) bytes[i]=raw.charCodeAt(i)
  return bytes
}
const sizeLabel=n=>n<1024? n+' Б' : n<1048576?Math.ceil(n/1024)+' КБ':(n/1048576).toFixed(1)+' МБ'
const validSize=n=>Number.isSafeInteger(n) && n>0 && n<=limit
const previewSize=(w,h)=>w>0 && h>0 && w<=8192 && h<=8192 && w*h<=16*1024*1024
const images={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp'}
const extension=name=>name.split('.').pop().toLowerCase()
const previewType=name=>Object.hasOwn(images,extension(name))?images[extension(name)]:''
const invalid='Не удалось проверить файл. Скачивание отменено.'

// Не передаём Windows пути, скрытые расширения, зарезервированные имена или исполняемые типы.
function safeName(value) {
  let name=value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}<>:"/\\|?*]/gu,'_')
    .replace(/\s+/g,' ').replace(/^[. ]+|[. ]+$/g,'') || 'файл'
  if(/^(con|conin\$|conout\$|clock\$|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(name)) name='_'+name
  if(!/\.(png|jpe?g|webp|gif|bmp|avif|ico|txt|log|md|pdf|docx|xlsx|pptx|odt|ods|odp|rtf|csv|json|mp[34]|mov|mkv|avi|webm|wav|flac|ogg|m4a|opus|zip|7z|rar|tar|gz|bin|download)$/i.test(name)) name+='.download'
  if(name.length<=120 && new TextEncoder().encode(name).length<=240) return name
  return Array.from(name).slice(0,50).join('')+'..'+name.slice(name.lastIndexOf('.'))
}

// Ограничиваем и число пикселей, и чтение заголовка первым блоком (32 КиБ).
// Сложные, анимированные и неизвестные варианты можно сохранить без декодирования.
function canPreview(type,first,side=0) {
  const view=new DataView(first), length=view.byteLength
  const byte=i=>view.getUint8(i), word=i=>view.getUint16(i)
  const tag=i=>String.fromCharCode(byte(i),byte(i+1),byte(i+2),byte(i+3))
  const fits=(w,h)=>side ? w===side && h===side : previewSize(w,h)
  if(type==='image/png' && length>=33 && tag(0)==='\x89PNG' && tag(4)==='\r\n\x1a\n' &&
    view.getUint32(8)===13 && tag(12)==='IHDR' && fits(view.getUint32(16),view.getUint32(20))) {
    for(let i=33;i+8<=length;i+=view.getUint32(i)+12) {
      const kind=tag(i+4)
      if(kind==='acTL' || kind==='IHDR' || kind==='IEND') return false
      if(kind==='IDAT') return true
    }
  }
  if(type==='image/jpeg' && length>=4 && word(0)===0xffd8) {
    for(let i=2;i+4<=length && byte(i)===0xff;) {
      const marker=byte(i+1), size=word(i+2)
      if(size<2 || i+2+size>length) return false
      if(marker>=0xc0 && marker<=0xc2)
        return size>=11 && fits(word(i+7),word(i+5))
      if(marker!==0xdb && marker!==0xc4 && marker<0xe0) return false
      i+=2+size
    }
  }
  if(type==='image/webp' && length>=25 && tag(0)==='RIFF' && tag(8)==='WEBP') {
    const u16=i=>view.getUint16(i,true)
    const u24=i=>u16(i)+(byte(i+2)<<16)
    for(let i=12;i+8<=length;) {
      const kind=tag(i), size=view.getUint32(i+4,true), p=i+8
      if(kind==='VP8X') {
        if(i!==12 || size!==10 || p+10>length || (byte(p)&2) || !fits(u24(p+4)+1,u24(p+7)+1)) return false
      } else if(kind==='VP8 ') {
        return size>=10 && p+10<=length && u24(p+3)===0x2a019d &&
          fits(u16(p+6)&0x3fff,u16(p+8)&0x3fff)
      } else if(kind==='VP8L') {
        if(size<5 || p+5>length || byte(p)!==0x2f) return false
        const bits=view.getUint32(p+1,true)
        return fits((bits&0x3fff)+1,((bits>>>14)&0x3fff)+1)
      } else if(kind!=='ICCP' && kind!=='ALPH') return false
      i=p+size+(size&1)
    }
  }
  return false
}

// Аватары попадают в ленту сразу, до щелчка по картинке.
export function thumbnail(value,side) {
  if(typeof value!=='string' || value.length>(side===96?8192:61440)) return null
  try {
    const bytes=Uint8Array.from(atob(value),c=>c.charCodeAt(0))
    return canPreview('image/jpeg',bytes.buffer,side)?value:null
  } catch {return null}
}

export function attachment(text) {
  if(typeof text!=='string' || text.length>2000 || !text.startsWith(prefix)) return
  try {
    const {id,key,size,name}=JSON.parse(text.slice(prefix.length))
    if(typeof id==='string' && /^[a-f0-9]{32}$/.test(id) && validEncoding(key,32) &&
      validSize(size) && typeof name==='string' && name.length<=160)
      return {id,key,size,name:safeName(name)}
  } catch { /* Некорректный заголовок остаётся обычным текстом. */ }
}

export function fileCard(m,meta,escape) {
  if(!Number.isSafeInteger(m.id) || m.id<=0) return ''
  const expiry=new Date((m.time+48*3600)*1000)
  const expired=Date.now()>=expiry.getTime()
  const until=expiry.toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})
  return `<button type="button" class="file-card" data-action="file" data-id="${m.id}" title="${escape(meta.name)}" ${expired?'disabled':''}>
    ${icon(previewType(meta.name)?'image':'file',26)}
    <span><strong class="cut">${escape(meta.name)}</strong><small>${sizeLabel(meta.size)} · ${expired?'Срок хранения истёк':'до '+until}</small></span>
    ${icon(expired?'close':'download',18)}</button>`
}

// Каждый файл получает новый случайный ключ. Номер блока уникален внутри файла.
// Ключ и имя передаются только внутри обычного сообщения, зашифрованного в бете.
async function transfer(api,network,channel,meta,file,pieces,active,progress) {
  const {id,size}=meta
  const key=await crypto.subtle.importKey('raw',decode(meta.key,32),'AES-GCM',false,[file?'encrypt':'decrypt'])
  const context=new TextEncoder().encode(`mortcord/file/1/${channel}/${id}/${size}`)
  // Продолжать можно только скачивание в том же окне. В массив попадают
  // только целые блоки после проверки, отправка всегда начинается с нуля.
  for(let offset=pieces.length*step;offset<size;offset+=step) {
    const index=offset/step
    const iv=new Uint8Array(12)
    new DataView(iv.buffer).setUint32(8,index)
    const params={name:'AES-GCM',iv,additionalData:context}
    const start=performance.now()
    const end=Math.min(offset+step,size)
    if(!active()) return
    if(file) {
      const plain=await file.slice(offset,end).arrayBuffer()
      if(!active()) return
      if(plain.byteLength!==end-offset) throw new Error('Файл изменился. Выберите его заново.')
      const bytes=await crypto.subtle.encrypt(params,key,plain)
      if(!active()) return
      await api('file_put',channel,id,index,size,encode(new Uint8Array(bytes)))
    } else {
      const response=await api('file_get',channel,id,index)
      if(!active()) return
      try {
        const bytes=await crypto.subtle.decrypt(params,key,decode(response?.chunk,end-offset+16))
        if(!active()) return
        if(bytes.byteLength!==end-offset) throw new Error()
        pieces.push(bytes)
      } catch {throw new Error(invalid)}
    }
    if(!active()) return
    progress(end)
    // Оставляем запас лимита API для опроса чата, голоса и второго ПК за тем же NAT.
    const wait=50-(performance.now()-start)
    if(network && end<size && wait>0) await new Promise(resolve=>setTimeout(resolve,wait))
  }
}

// WebView2 обычно принимает только PNG. Используем уже загруженный кадр,
// ограничиваем дополнительный буфер пикселей и освобождаем его сразу.
async function asPng(image) {
  const {naturalWidth:w,naturalHeight:h}=image
  if(w*h>4*1024*1024) return
  const canvas=document.createElement('canvas')
  canvas.width=w
  canvas.height=h
  try {
    canvas.getContext('2d').drawImage(image,0,0)
    const png=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'))
    if(!png || png.type!=='image/png') throw Error()
    if(validSize(png.size)) return png
  } finally {canvas.width=canvas.height=0}
}

// Transform the decoded preview only. Neither zoom nor pan needs a new canvas.
function magnify(dialog,button) {
  const image=button.querySelector('img')
  const reset=document.createElement('button')
  reset.type='button'
  reset.className='file-scale'
  reset.title='Вписать изображение (0) · Масштаб: колесо или + и −'
  dialog.querySelector('header h2').after(reset)
  const events=new AbortController()
  const listen=(target,type,fn)=>target.addEventListener(type,fn,{signal:events.signal})
  let scale=1,x=0,y=0,frame,drag,moved=false
  function draw() {
    frame=null
    const w=button.clientWidth,h=button.clientHeight
    const iw=image.naturalWidth,ih=image.naturalHeight
    if(!iw || !ih || !w || !h) return
    // The bitmap can be narrower or shorter than the object-fit box.
    const fit=Math.min(w/iw,h/ih)*scale
    const limit=(v,d)=>Math.sign(v)*Math.min(Math.abs(v),Math.max(0,d/2))
    x=limit(x,iw*fit-w)
    y=limit(y,ih*fit-h)
    image.style.transform=scale===1?'':`translate(${x}px,${y}px) scale(${scale})`
  }
  function schedule() {
    if(!frame) frame=requestAnimationFrame(draw)
  }
  function zoom(next,event) {
    next=Math.min(8,Math.max(1,next))
    if(next<1.005) next=1
    const ratio=next/scale,box=button.getBoundingClientRect()
    const px=event?event.clientX-box.left-box.width/2:0
    const py=event?event.clientY-box.top-box.height/2:0
    x=px-(px-x)*ratio
    y=py-(py-y)*ratio
    scale=next
    button.classList.toggle('zoomed',scale>1)
    reset.textContent=Math.round(scale*100)+'%'
    reset.setAttribute('aria-label','Масштаб '+reset.textContent+' · Вписать изображение')
    schedule()
  }
  listen(reset,'click',()=>{zoom(1);button.focus({preventScroll:true})})
  listen(button,'wheel',e=>{
    if(e.ctrlKey || e.metaKey || e.altKey || !e.deltaY || drag) return
    e.preventDefault()
    const ticks=e.deltaMode?Math.sign(e.deltaY):Math.max(-1,Math.min(e.deltaY/100,1))
    zoom(scale*1.25**(-ticks),e)
  })
  listen(dialog,'keydown',e=>{
    if(e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || drag) return
    if(e.key==='+' || e.key==='=') zoom(scale*1.25)
    else if(e.key==='-') zoom(scale/1.25)
    else if(e.key==='0') zoom(1)
    else if(scale>1 && e.key.startsWith('Arrow')) {
      if(e.key==='ArrowLeft') x+=48
      if(e.key==='ArrowRight') x-=48
      if(e.key==='ArrowUp') y+=48
      if(e.key==='ArrowDown') y-=48
      schedule()
    } else return
    e.preventDefault()
  })
  listen(button,'pointerdown',e=>{
    if(e.button || !e.isPrimary) return
    moved=false
    if(scale===1) return
    drag={id:e.pointerId,x:e.clientX,y:e.clientY}
    button.setPointerCapture(e.pointerId)
  })
  listen(button,'pointermove',e=>{
    if(drag?.id!==e.pointerId) return
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y
    if(!moved && Math.abs(dx)+Math.abs(dy)<4) return
    moved=true
    x+=dx
    y+=dy
    drag.x=e.clientX
    drag.y=e.clientY
    schedule()
  })
  listen(button,'lostpointercapture',()=>{drag=null})
  const observer=new ResizeObserver(schedule)
  observer.observe(button)
  zoom(1)
  return {
    dragged:e=>moved && e?.detail,
    close() {
      events.abort()
      observer.disconnect()
      cancelAnimationFrame(frame)
      button.classList.remove('zoomed')
      image.style.transform=''
      reset.remove()
    }
  }
}

export function fileControls({api,request=(op,args)=>api(op,...args),modal,dialog,notify,network,current,destination,send}) {
  let url,view,previewButton,copyImage,copyTimer,controller,magnifier
  // Окно может сменить содержимое без события close.
  const cleanup=()=>{if(!dialog.open || !view?.isConnected) release()}
  const observer=globalThis.MutationObserver && new MutationObserver(cleanup)
  function expand(on) {
    previewButton.setAttribute('aria-expanded',String(on))
    previewButton.title=on?'Колесо или + и − для масштаба · 0 для сброса · Esc свернуть':'Увеличить изображение'
    previewButton.setAttribute('aria-label',previewButton.title)
    magnifier?.close()
    magnifier=on && previewButton.isConnected?magnify(dialog,previewButton):null
  }
  dialog.addEventListener('cancel',e=>{
    if(!view?.isConnected || previewButton?.getAttribute('aria-expanded')!=='true') return
    e.preventDefault()
    expand(false)
    previewButton.focus({preventScroll:true})
  })
  dialog.addEventListener('keydown',e=>{
    if(!copyImage || !dialog.open || e.defaultPrevented || e.isComposing || e.code!=='KeyC' ||
      !(e.ctrlKey||e.metaKey) || e.altKey || e.shiftKey || !getSelection()?.isCollapsed ||
      e.target.closest('input,textarea,[contenteditable]')) return
    e.preventDefault()
    if(e.isTrusted && !e.repeat) copyImage()
  })
  function release() {
    observer?.disconnect()
    controller?.abort()
    controller=null
    magnifier?.close()
    magnifier=null
    if(previewButton) previewButton.onclick=null
    previewButton=null
    copyImage=null
    clearTimeout(copyTimer)
    if(view) {
      view.querySelector('button.primary').onclick=null
      view.querySelector('.file-copy').onclick=null
      const image=view.querySelector('img')
      if(image) {
        image.onload=image.onerror=null
        image.removeAttribute('src')
      }
      view.querySelector('a')?.removeAttribute('href')
      view=null
    }
    if(url) URL.revokeObjectURL(url)
    url=null
  }
  dialog.addEventListener('close',cleanup)
  globalThis.addEventListener?.('pagehide',()=>{
    if(view?.isConnected && dialog.open) dialog.close()
    release()
  })

  async function show(channel,meta,file) {
    const upload=Boolean(file)
    release()
    const candidate=previewType(meta.name)
    modal(upload?'Отправить файл':'Вложение',`<section class="file-view${upload?' upload':''}">
      <div class="file-body">
        <div class="file-info"><span>${icon(candidate?'image':'file',22)}</span>
          <div><strong dir="auto"></strong><small>${sizeLabel(meta.size)}${upload?' · Хранение до 48 часов':''}</small></div>
        </div>
        <p>${upload?'Участникам будет доступен оригинал с метаданными.':'Открывайте файлы только от тех, кому доверяете.'}</p>
        <div role="alert"></div>
      </div>
      ${upload?`<div class="file-destination">${icon('hash',16)}<bdi></bdi></div>`:''}
      <div class="file-actions">
        <button class="file-copy icon" type="button" aria-label="Копировать картинку" title="Копировать картинку (Ctrl+C)" aria-keyshortcuts="Control+C" hidden>${icon('copy',18)}</button>
        <output class="file-copy-note"></output>
        <div class="file-status" hidden>
          <span></span><progress value="0" max="${meta.size}" aria-label="Передача файла"></progress>
        </div>
        <button class="secondary" type="button" data-action="close">Отмена</button>
        <button class="primary" type="button">${icon('send',17)}Отправить</button>
      </div></section>`)
    const box=dialog.querySelector('.file-view')
    view=box
    observer?.observe(dialog,{childList:true,attributeFilter:['open']})
    controller=new AbortController()
    const {signal}=controller
    const block=(op,...args)=>request(op,args,signal)
    const data=[]
    signal.addEventListener('abort',()=>{data.length=0},{once:true})
    box.querySelector('strong').textContent=meta.name
    if(upload) box.querySelector('bdi').textContent=destination()
    const button=box.querySelector('button.primary')
    const cancel=box.querySelector('button.secondary')
    const actions=box.querySelector('.file-actions')
    const status=box.querySelector('.file-status')
    const label=box.querySelector('.file-status span')
    const alert=box.querySelector('[role=alert]')
    const progress=box.querySelector('progress')
    const active=()=>!signal.aborted && dialog.open && view===box && box.isConnected && channel===current()
    function preview(blob) {
      url=URL.createObjectURL(blob)
      const image=new Image()
      const zoom=previewButton=document.createElement('button')
      zoom.type='button'
      zoom.className='file-preview'
      zoom.innerHTML=icon('expand',17)
      expand(false)
      zoom.onclick=e=>{
        if(active() && !magnifier?.dragged(e)) expand(zoom.getAttribute('aria-expanded')!=='true')
      }
      image.alt='Предпросмотр вложения'
      image.draggable=false
      const copy=box.querySelector('.file-copy')
      const note=box.querySelector('.file-copy-note')
      function feedback(text) {
        if(!active()) return
        clearTimeout(copyTimer)
        note.textContent=text
        copyTimer=setTimeout(()=>{note.textContent=''},2400)
      }
      async function write() {
        if(!active() || copy.hidden || copy.getAttribute('aria-busy')==='true') return
        clearTimeout(copyTimer)
        note.textContent=''
        copy.setAttribute('aria-busy','true')
        try {
          if(!navigator.clipboard?.write || !globalThis.ClipboardItem) return feedback('Копирование картинок недоступно')
          const direct=blob.type==='image/png' || ClipboardItem.supports?.(blob.type)
          const value=direct?blob:await asPng(image)
          if(!active()) return
          if(!value) return feedback('Картинка слишком большая для буфера')
          await navigator.clipboard.write([new ClipboardItem({[value.type]:value})])
          feedback('Картинка скопирована')
        } catch {feedback('Не удалось скопировать картинку')}
        finally {copy.removeAttribute('aria-busy')}
      }
      image.onload=()=>{
        if(!active() || !previewSize(image.naturalWidth,image.naturalHeight)) return
        copy.hidden=false
        copyImage=write
        copy.onclick=e=>{if(e.isTrusted) write()}
      }
      image.onerror=()=>{
        if(!active()) return
        expand(false)
        copy.hidden=true
        copyImage=copy.onclick=null
        zoom.remove()
        previewButton=null
        box.querySelector('p').textContent='Предпросмотр недоступен. '+box.querySelector('p').textContent
      }
      image.src=url
      zoom.append(image)
      box.querySelector('.file-body').prepend(zoom)
    }
    function update(done) {
      progress.value=done
      const percent=Math.floor(100*done/meta.size)
      label.textContent=upload?`Отправка · ${percent} %`:`Получение · ${percent} %`
    }
    async function run() {
      if(button.hidden || !active()) return
      button.hidden=true
      button.onclick=null
      alert.textContent=''
      status.hidden=false
      update(data.length*step)
      try {
        await transfer(block,network(),channel,meta,file,data,active,update)
        if(!active()) return
        if(upload) {
          // Отмена блоков не затрагивает уже начатую публикацию сообщения.
          label.textContent='Публикация в чате…'
          cancel.hidden=true
          await send(channel,prefix+JSON.stringify(meta))
          if(active()) dialog.close()
          return
        }
        const type=candidate && canPreview(candidate,data[0]) ? candidate : ''
        const blob=new Blob(data,{type:type||'application/octet-stream'})
        data.length=0
        if(type) preview(blob)
        else {
          url=URL.createObjectURL(blob)
          if(candidate) box.querySelector('p').textContent='Предпросмотр недоступен. Сохраняйте файлы только от тех, кому доверяете.'
        }
        cancel.hidden=true
        const link=document.createElement('a')
        link.href=url
        link.download=meta.name
        link.className='primary'
        link.textContent='Сохранить файл'
        actions.append(link)
      } catch(error) {
        if(!active()) return
        const interrupted=error instanceof TypeError || error.name==='TimeoutError'
        if(!interrupted && error.status!==429 && !(error.status>=500 && error.status<600)) data.length=0
        alert.textContent=interrupted?'Связь прервалась. Проверьте подключение к интернету.':error.message
        cancel.hidden=false
        cancel.textContent='Закрыть'
        if(!upload && error.message!==invalid && ![401,403,404,410].includes(error.status)) {
          button.textContent=data.length?'Продолжить':'Повторить'
          button.hidden=false
          button.onclick=run
        }
        alert.scrollIntoView({block:'nearest'})
      } finally {status.hidden=true}
    }
    if(!upload) return run()
    button.onclick=run
    if(!candidate) return
    // Проверяем заголовок локально. Имя и MIME-тип из буфера обмена не
    // должны сами по себе разрешать декодирование неизвестного формата.
    try {
      const first=await file.slice(0,step).arrayBuffer()
      if(active() && canPreview(candidate,first)) preview(new Blob([file],{type:candidate}))
    } catch { /* Отправка остальных файлов остаётся доступной. */ }
  }

  return {
    upload(file) {
      if(!file || dialog.open || !current()) return
      if(!validSize(file.size)) return notify('Выберите непустой файл до 5 МБ.')
      return show(current(),{id:randomHex(16),key:encode(crypto.getRandomValues(new Uint8Array(32))),
        name:safeName(file.name),size:file.size},file)
    },
    open(message) {
      if(dialog.open || !current()) return
      const meta=attachment(message.text)
      if(meta) return show(current(),meta)
    }
  }
}
