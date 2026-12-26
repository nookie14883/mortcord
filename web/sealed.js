const utf8 = new TextEncoder()
const decoder = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true})
const noKey = 'Нет ключа сервера. Войдите по полному приглашению.'
const invalid = 'Не удалось проверить и расшифровать сообщение.'
const conflict = 'Ключ не совпадает с сохранённым. Проверьте приглашение.'
const hex = data => Array.from(data, b=>b.toString(16).padStart(2,'0')).join('')
const validId = id => Number.isSafeInteger(id) && id > 0
const importKey = bytes => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt','decrypt'])

function bytesOfKey(value) {
  if(typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) throw new Error('Неверный формат ключа.')
  return Uint8Array.from(value.match(/../g), pair=>parseInt(pair,16))
}

function parse(invite) {
  if(typeof invite !== 'string' || !/^[0-9a-f]{32}\.[0-9a-f]{64}$/i.test(invite)) {
    throw new Error('Введите полное приглашение вместе с ключом сервера.')
  }
  const [code,key] = invite.toLowerCase().split('.')
  return {code,key}
}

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

export async function keyring(masterHex,storagePrefix) {
  const master = await importKey(bytesOfKey(masterHex))
  const slot = storagePrefix+'sealed.v1'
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
  for(const [id,wrapped] of Object.entries(vault() ?? {})) await restore(Number(id),wrapped)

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
      saved[id] = wrapped
      localStorage.setItem(slot, JSON.stringify(saved))
      keys.set(id,{secret:normalized,wrapped,key})
    }
    // Два окна одного профиля могут одновременно принять приглашения.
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
    invite(id,code) {
      if(typeof code !== 'string' || !/^[0-9a-f]{32}$/i.test(code)) throw new Error('Неверный код приглашения.')
      return code.toLowerCase()+'.'+required(id).secret
    },
    parse, accept,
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
