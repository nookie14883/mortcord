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
  const fits=(w,h)=>side ? w===side && h===side : w>0 && h>0 && w<=8192 && h<=8192 && w*h<=16*1024*1024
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
  return `<button type="button" class="file-card" data-action="file" data-id="${m.id}" ${expired?'disabled':''}>
    ${icon(previewType(meta.name)?'image':'file',26)}
    <span><strong class="cut">${escape(meta.name)}</strong><small>${sizeLabel(meta.size)} · ${expired?'Срок хранения истёк':'до '+until}</small></span>
    ${icon(expired?'close':'download',18)}</button>`
}

// Каждый файл получает новый случайный ключ. Номер блока уникален внутри файла.
// Ключ и имя передаются только внутри обычного сообщения, зашифрованного в бете.
async function transfer(api,network,channel,meta,file,active,progress) {
  const {id,size}=meta
  const key=await crypto.subtle.importKey('raw',decode(meta.key,32),'AES-GCM',false,[file?'encrypt':'decrypt'])
  const pieces=[]
  const context=new TextEncoder().encode(`mortcord/file/1/${channel}/${id}/${size}`)
  for(let offset=0;offset<size;offset+=step) {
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
        if(bytes.byteLength!==end-offset) throw new Error()
        pieces.push(bytes)
      } catch {throw new Error(invalid)}
    }
    if(!active()) return
    progress.value=end
    // Оставляем запас лимита API для опроса чата, голоса и второго ПК за тем же NAT.
    const wait=50-(performance.now()-start)
    if(network && end<size && wait>0) await new Promise(resolve=>setTimeout(resolve,wait))
  }
  return pieces
}

export function fileControls({api,modal,dialog,notify,network,current,send}) {
  let url,view
  function release() {
    if(view) {
      view.querySelector('button').onclick=null
      view.querySelector('img')?.removeAttribute('src')
      view.querySelector('a')?.removeAttribute('href')
      view=null
    }
    if(url) URL.revokeObjectURL(url)
    url=null
  }
  dialog.addEventListener('close',()=>{if(!dialog.open || !view?.isConnected) release()})
  globalThis.addEventListener?.('pagehide',()=>{
    if(view?.isConnected && dialog.open) dialog.close()
    release()
  })

  async function show(channel,meta,file) {
    const upload=Boolean(file)
    release()
    modal(upload?'Отправить файл?':'Вложение',`<section class="file-view">
      <strong></strong><small>${sizeLabel(meta.size)} · Хранение до 48 часов</small>
      <p>${upload?'Участники канала смогут скачать оригинал вместе с метаданными.':'Открывайте файлы только от тех, кому доверяете.'}</p>
      <progress value="0" max="${meta.size}" aria-label="Передача файла" hidden></progress>
      <div role="alert"></div>
      <button class="primary" type="button">Отправить</button></section>`)
    const box=dialog.querySelector('.file-view')
    view=box
    box.querySelector('strong').textContent=meta.name
    const button=box.querySelector('button')
    const progress=box.querySelector('progress')
    const active=()=>dialog.open && view===box && box.isConnected && channel===current()
    async function run() {
      if(button.hidden || !active()) return
      button.hidden=true
      button.onclick=null
      progress.hidden=false
      try {
        const data=await transfer(api,network(),channel,meta,file,active,progress)
        if(!active()) return
        if(upload) {
          await send(channel,prefix+JSON.stringify(meta))
          if(active()) dialog.close()
          return
        }
        const candidate=previewType(meta.name)
        const type=candidate && canPreview(candidate,data[0]) ? candidate : ''
        url=URL.createObjectURL(new Blob(data,{type:type||'application/octet-stream'}))
        data.length=0
        if(type) {
          const image=new Image()
          image.alt='Предпросмотр недоступен'
          image.src=url
          box.prepend(image)
        } else if(candidate) {
          box.querySelector('p').textContent='Предпросмотр недоступен. Сохраняйте файлы только от тех, кому доверяете.'
        }
        const link=document.createElement('a')
        link.href=url
        link.download=meta.name
        link.className='primary'
        link.textContent='Сохранить файл'
        box.append(link)
      } catch(error) {
        if(active()) box.querySelector('[role=alert]').textContent=error.message
      } finally {progress.hidden=true}
    }
    if(upload) button.onclick=run
    else await run()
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
