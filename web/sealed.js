const utf8 = new TextEncoder()
const decoder = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true})
const noKey = 'Нет ключа сервера. Войдите по полному приглашению.'
const invalid = 'Не удалось проверить и расшифровать сообщение.'
const conflict = 'Ключ не совпадает с сохранённым. Проверьте приглашение.'
const vaultError = 'Не удалось прочитать или сохранить ключи серверов. Проверьте данные профиля Mortcord.'
const hex = data => Array.from(data, b=>b.toString(16).padStart(2,'0')).join('')
const validId = id => Number.isSafeInteger(id) && id > 0
const importKey = bytes => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt','decrypt'])

function bytesOfKey(value) {
  if(typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) throw new Error('Неверный формат ключа.')
  return Uint8Array.from(value.match(/../g), pair=>parseInt(pair,16))
}

const linkPrefix = 'mortcord://join/#'
export function inviteLink(code) {
  return linkPrefix+code
}

// Older clients shared the same payload without the URI prefix.
export function parseInvite(value, network, api='') {
  if(typeof value==='string') {
    const text=value.toLowerCase()
    const web=api.toLowerCase()+'#join/'
    const payload=network && api && text.startsWith(web)?text.slice(web.length):
      text.startsWith(linkPrefix)?text.slice(linkPrefix.length):text
    const pattern=network?/^[0-9a-f]{32}\.[0-9a-f]{64}$/:/^[0-9a-f]{32}$/
    if(pattern.test(payload)) {
      const [code,key]=payload.split('.')
      return {code,key}
    }
  }
  throw new Error('Проверьте приглашение. Вставьте ссылку целиком.')
}

// Одноразовая пара ключей для получения обычного приглашения через Магию.
const curve={name:'ECDH',namedCurve:'P-256'}
export async function ticket() {
  const pair=await crypto.subtle.generateKey(curve,false,['deriveKey'])
  const pub=hex(new Uint8Array(await crypto.subtle.exportKey('raw',pair.publicKey)))
  return {pub,privateKey:pair.privateKey}
}
async function exchange(privateKey, pub) {
  if(typeof pub!=='string' || !/^04[0-9a-f]{128}$/.test(pub)) throw new Error(invalid)
  const bytes=Uint8Array.from(pub.match(/../g),v=>parseInt(v,16))
  const publicKey=await crypto.subtle.importKey('raw',bytes,curve,false,[])
  return crypto.subtle.deriveKey({name:'ECDH',public:publicKey},privateKey,
    {name:'AES-GCM',length:256},false,['encrypt','decrypt'])
}
const magicContext=(id,user,pub)=>'mortcord-magic1:'+id+':'+user+':'+pub

// mc1. + Base64(12 байт IV, шифртекст, 16 байт тега GCM).
async function encrypt(key, context, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const params = {name:'AES-GCM', iv, additionalData:utf8.encode(context), tagLength:128}
  const sealed = new Uint8Array(await crypto.subtle.encrypt(params,key,bytes))
  return 'mc1.' + btoa(String.fromCharCode(...iv,...sealed))
}

async function decrypt(key, context, envelope) {
  if(typeof envelope !== 'string' || envelope.length > 8200 || !envelope.startsWith('mc1.')) throw new Error(invalid)
  const encoded = envelope.slice(4)
  const raw = atob(encoded)
  if(raw.length <= 28 || btoa(raw) !== encoded) throw new Error(invalid)
  const bytes = Uint8Array.from(raw, c=>c.charCodeAt(0))
  const params = {name:'AES-GCM', iv:bytes.subarray(0,12), additionalData:utf8.encode(context), tagLength:128}
  return new Uint8Array(await crypto.subtle.decrypt(params,key,bytes.subarray(12)))
}

function messageContext(server,channel,author) {
  if(![server,channel,author].every(validId)) return null
  return 'mc1:'+server+':'+channel+':'+author
}

// Only wrapped server keys cross this bridge. Ignore push-to-talk events.
function syncKeys(bridge,request) {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(null),10000)
    function finish(event) {
      const reply=event?.data
      if(event && (typeof reply!=='string' || !reply.startsWith('keys:'))) return
      clearTimeout(timer)
      bridge.removeEventListener('message',finish)
      if(reply==='keys:conflict') return reject(new Error(conflict))
      if(request==='keys:load' && reply?.startsWith('keys:data:')) return resolve(reply.slice(10))
      if(request.startsWith('keys:add:') && reply==='keys:ok:'+request.split(':')[2]) return resolve()
      reject(new Error(vaultError))
    }
    bridge.addEventListener('message',finish)
    try {bridge.postMessage(request)} catch {finish(null)}
  })
}

export async function keyring(masterHex,storagePrefix) {
  const master = await importKey(bytesOfKey(masterHex))
  const slot = storagePrefix+'sealed.v1'
  const bridge = globalThis.chrome?.webview
  const keys = new Map()
  let cache = new Map()

  function vault() {
    try {
      const saved = JSON.parse(localStorage.getItem(slot) ?? '{}')
      if(saved && typeof saved === 'object' && !Array.isArray(saved)) return saved
    } catch {}
    return null
  }

  async function restore(id,wrapped) {
    if(!validId(id) || typeof wrapped !== 'string' || wrapped.length !== 84) return
    const previous = keys.get(id)
    if(previous?.wrapped === wrapped) return previous
    try {
      const bytes = await decrypt(master,slot+':'+id,wrapped)
      if(bytes.length !== 32) return
      const secret = hex(bytes)
      if(previous && previous.secret !== secret) return
      const entry = {secret,wrapped,key:await importKey(bytes)}
      keys.set(id,entry)
      return entry
    } catch {
      // Повреждение одной записи не блокирует остальные серверы.
    }
  }
  async function loadKeys() {
    const local = vault()
    if(!bridge) {
      for(const [id,wrapped] of Object.entries(local ?? {})) await restore(Number(id),wrapped)
      return
    }
    if(!local) throw new Error(vaultError)
    const rows = await syncKeys(bridge,'keys:load')
    const backup = new Map()
    for(const row of rows ? rows.split(',') : []) {
      const [id,wrapped,...extra] = row.split(':')
      if(extra.length || backup.has(id) || String(Number(id))!==id || !await restore(Number(id),wrapped)) {
        throw new Error(vaultError)
      }
      backup.set(id,wrapped)
    }
    // Validate both sources and compare unwrapped keys before writing either.
    // The old storage prefix is authenticated, even after moving the app.
    for(const [id,wrapped] of Object.entries(local)) {
      if(String(Number(id))!==id || !await restore(Number(id),wrapped)) {
        throw new Error(backup.has(id) ? conflict : vaultError)
      }
    }
    for(const [id,wrapped] of Object.entries(local)) {
      if(!backup.has(id)) await syncKeys(bridge,'keys:add:'+id+':'+wrapped)
    }
    if([...backup.keys()].some(id=>!Object.hasOwn(local,id))) {
      localStorage.setItem(slot, JSON.stringify({...Object.fromEntries(backup),...local}))
    }
  }
  await loadKeys()

  function required(id) {
    const entry = keys.get(id)
    if(!entry || entry.wrapped !== vault()?.[id]) throw new Error(noKey)
    return entry
  }

  async function accept(id,secret) {
    if(!validId(id)) throw new Error('Неверный номер сервера.')
    const bytes = bytesOfKey(secret)
    const normalized = hex(bytes)
    const key = await importKey(bytes)
    const wrapped = await encrypt(master,slot+':'+id,bytes)
    async function save() {
      const saved = vault()
      if(!saved) throw new Error('Хранилище ключей недоступно.')
      if(Object.hasOwn(saved,id)) {
        const existing = await restore(id,saved[id])
        if(existing?.secret !== normalized) throw new Error(conflict)
        return
      }
      if(keys.has(id) && keys.get(id).secret !== normalized) throw new Error(conflict)
      if(bridge) await syncKeys(bridge,'keys:add:'+id+':'+wrapped)
      saved[id] = wrapped
      localStorage.setItem(slot, JSON.stringify(saved))
      keys.set(id,{secret:normalized,wrapped,key})
    }
    // В браузере приглашения могут открыть в нескольких вкладках.
    if(globalThis.navigator?.locks) await navigator.locks.request(slot,save)
    else await save()
  }

  async function openMessage(entry,server,channel,message,next) {
    if(!entry) return noKey
    const envelope = message.text
    const context = messageContext(server,channel,message.author)
    if(!context || typeof envelope !== 'string' || envelope.length > 8200) return invalid
    const index = context+':'+envelope
    let text = cache.get(index)
    try {
      text ??= decoder.decode(await decrypt(entry.key,context,envelope))
      if(!text.trim() || text.length > 2000) text = invalid
    } catch {text = invalid}
    if(next.size < 512) next.set(index,text)
    return text
  }

  return {
    create:id=>accept(id,hex(crypto.getRandomValues(new Uint8Array(32)))),
    async grant(id,user,pub) {
      const {privateKey,pub:sender}=await ticket()
      return sender+await encrypt(await exchange(privateKey,pub),magicContext(id,user,pub),bytesOfKey(required(id).secret))
    },
    async receive(id,user,{pub,privateKey},envelope) {
      if(typeof envelope!=='string' || envelope.length!==214) throw new Error(invalid)
      const key=await exchange(privateKey,envelope.slice(0,130))
      const bytes=await decrypt(key,magicContext(id,user,pub),envelope.slice(130))
      await accept(id,hex(bytes))
    },
    invite(id,code) {
      if(typeof code !== 'string' || !/^[0-9a-f]{32}$/i.test(code)) throw new Error('Неверный код приглашения.')
      return inviteLink(code.toLowerCase()+'.'+required(id).secret)
    },
    parse:value=>parseInvite(value,true), accept,
    async seal(server,channel,author,text) {
      // 2000 единиц UTF-16 из textarea занимают до 6000 байт UTF-8.
      if(typeof text !== 'string' || !text.trim() || text.length > 2000) {
        throw new Error('Сообщение должно содержать от 1 до 2000 символов.')
      }
      const context = messageContext(server,channel,author)
      if(!context) throw new Error('Не удалось определить канал или отправителя.')
      return encrypt(required(server).key,context,utf8.encode(text))
    },
    async read(state) {
      const saved = vault()
      // Переносим только показанные сообщения. Большой снимок не вытесняет
      // предыдущие записи до того, как дойдём до них в этом же проходе.
      const next = new Map()
      for(const server of state?.servers ?? []) {
        const entry = await restore(server.id,saved?.[server.id])
        for(const channel of server.channels ?? []) {
          await Promise.all((channel.messages ?? []).map(async message=>{
            message.text = await openMessage(entry,server.id,channel.id,message,next)
          }))
        }
      }
      cache = next
      return state
    }
  }
}
