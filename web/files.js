import {randomHex} from './profile.js'
import {icon} from './icons.js'

const limit=5*1024*1024, step=32768, prefix='mc-file-1:'
const encode=bytes=>btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
const decode=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0))
const sizeLabel=n=>n<1024? n+' Б' : n<1048576?Math.ceil(n/1024)+' КБ':(n/1048576).toFixed(1)+' МБ'
const validSize=n=>Number.isSafeInteger(n) && n>0 && n<=limit
const images={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp'}
const extension=name=>name.split('.').pop().toLowerCase()
const previewType=name=>Object.hasOwn(images,extension(name))?images[extension(name)]:''
const invalid='Не удалось проверить файл. Скачивание отменено.'

// Не передаём Windows пути, скрытые расширения, зарезервированные имена или исполняемые типы.
function safeName(value) {
  let name=value.replace(/[\x00-\x1f\x7f<>:"/\\|?*\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,'_')
    .trim().replace(/^\.+|[. ]+$/g,'') || 'файл'
  if(/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) name='_'+name
  if(!/\.(png|jpe?g|webp|gif|bmp|avif|ico|txt|log|md|pdf|docx|xlsx|pptx|odt|ods|odp|rtf|csv|json|mp[34]|mov|mkv|avi|webm|wav|flac|ogg|m4a|opus|zip|7z|rar|tar|gz|bin|download)$/i.test(name)) name+='.download'
  const dot=name.lastIndexOf('.')
  return name.length<=120 ? name : Array.from(name).slice(0,50).join('')+'…'+name.slice(dot)
}

export function attachment(text) {
  if(!text.startsWith(prefix)) return
  try {
    const {id,key,size,name}=JSON.parse(text.slice(prefix.length))
    if(typeof id==='string' && /^[a-f0-9]{32}$/.test(id) && typeof key==='string' &&
      /^[A-Za-z0-9_-]{43}$/.test(key) && validSize(size) && typeof name==='string' && name.length<=160)
      return {id,key,size,name:safeName(name)}
  } catch { /* Некорректный заголовок остаётся обычным текстом. */ }
}

export function fileCard(m,meta,escape) {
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
  const key=await crypto.subtle.importKey('raw',decode(meta.key),'AES-GCM',false,[file?'encrypt':'decrypt'])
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
      if(plain.byteLength!==end-offset) throw new Error('Файл изменился. Выберите его заново.')
      const bytes=await crypto.subtle.encrypt(params,key,plain)
      if(!active()) return
      await api('file_put',channel,id,index,size,encode(new Uint8Array(bytes)))
    } else {
      const {chunk}=await api('file_get',channel,id,index)
      try {
        if(typeof chunk!=='string'||chunk.length>43712) throw new Error()
        const bytes=await crypto.subtle.decrypt(params,key,decode(chunk))
        if(bytes.byteLength!==end-offset) throw new Error()
        pieces.push(bytes)
      } catch {throw new Error(invalid)}
    }
    progress.value=end
    // Оставляем запас лимита API для опроса чата, голоса и второго ПК за тем же NAT.
    const wait=50-(performance.now()-start)
    if(network && end<size && wait>0) await new Promise(resolve=>setTimeout(resolve,wait))
  }
  return pieces
}

export function fileControls({api,modal,dialog,notify,network,current,send}) {
  let url
  function release() {
    if(url) URL.revokeObjectURL(url)
    url=null
  }
  dialog.addEventListener('close',()=>{if(!dialog.open) release()})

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
    box.querySelector('strong').textContent=meta.name
    const button=box.querySelector('button')
    const progress=box.querySelector('progress')
    const active=()=>dialog.open && box.isConnected && channel===current()
    async function run() {
      if(button.hidden) return
      button.hidden=true
      progress.hidden=false
      try {
        const data=await transfer(api,network(),channel,meta,file,active,progress)
        if(!active()) return
        if(upload) {
          await send(channel,prefix+JSON.stringify(meta))
          if(active()) dialog.close()
          return
        }
        const type=previewType(meta.name)
        url=URL.createObjectURL(new Blob(data,{type:type||'application/octet-stream'}))
        if(type) {
          const image=new Image()
          image.alt='Предпросмотр недоступен'
          image.src=url
          box.prepend(image)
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
      const meta=attachment(message.text)
      if(meta) return show(current(),meta)
    }
  }
}
