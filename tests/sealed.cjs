// Изолированный тест Web Crypto. Файлы профилей и сеть не используются.
const assert = require('node:assert/strict')
const {readFileSync} = require('node:fs')
const {join} = require('node:path')
const {randomBytes,webcrypto} = require('node:crypto')

globalThis.crypto ??= webcrypto
const storage = new Map()
Object.defineProperty(globalThis,'localStorage',{value:{
  getItem:key=>storage.get(key) ?? null,
  setItem:(key,value)=>storage.set(key,value)
}})
globalThis.fetch = () => {throw new Error('В тесте сеть недоступна')}
const randomKey = () => randomBytes(32).toString('hex')
const webModule = file => import('data:text/javascript;base64,'+
  readFileSync(join(__dirname,'..','web',file)).toString('base64'))

async function open(ring,text,id=2,channel=7,author=12) {
  const message = {id:123,author,text}
  await ring.read({servers:[{id,channels:[{id:channel,messages:[message]}]}]})
  return message.text
}

async function desktopKeys(keyring,identity) {
  const prefix='mortcord.1.', slot=prefix+'sealed.v1', master=randomKey()
  const legacy=await keyring(master,prefix)
  await legacy.create(2)
  const original=storage.get(slot)
  const oldMessage=await legacy.seal(2,7,12,'До обновления')
  storage.delete(slot)
  const different=await keyring(master,prefix)
  await different.create(2)
  const conflicting=storage.get(slot)
  storage.set(slot,original)

  const backup=new Map(), bridge=new EventTarget()
  const requests=[]
  let blocked=false
  bridge.postMessage=request=>{
    requests.push(request)
    let data='keys:error'
    if(request==='identity:') data=master+':'+randomBytes(8).toString('hex')
    if(request==='keys:load') data='keys:data:' + Array.from(backup,([id,wrapped])=>id+':'+wrapped).join(',')
    if(request.startsWith('keys:add:') && !blocked) {
      const [,,id,wrapped]=request.split(':')
      if(backup.has(id)) data='keys:conflict'
      else {backup.set(id,wrapped); data='keys:ok:'+id}
    }
    queueMicrotask(()=>{
      bridge.dispatchEvent(new MessageEvent('message',{data:'ptt:up'}))
      bridge.dispatchEvent(new MessageEvent('message',{data}))
    })
  }
  globalThis.window=globalThis
  globalThis.chrome={webview:bridge}
  assert.ok((await identity(prefix)).token===master)
  await assert.rejects(identity('mortcord.2.'),/профиль/)
  const migrated=await keyring(master,prefix)
  assert.ok(backup.get('2')===JSON.parse(original)[2])
  await migrated.create(3)
  const code=randomBytes(16).toString('hex')
  const invite=migrated.invite(3,code)
  const copy=storage.get(slot)
  for(const secret of [master,code,migrated.parse(invite).key]) {
    assert.ok(!requests.some(request=>request.includes(secret)))
  }

  storage.delete(slot) // Новая распаковка без локального кеша WebView2.
  const restored=await keyring(master,prefix)
  assert.equal(await open(restored,oldMessage),'До обновления')
  assert.ok(restored.invite(3,code)===invite)
  assert.ok(storage.get(slot)===copy)
  blocked=true
  await assert.rejects(restored.create(4),/ключи серверов/)
  assert.ok(storage.get(slot)===copy)
  storage.set(slot,conflicting)
  await assert.rejects(keyring(master,prefix),/не совпадает/)
  assert.ok(storage.get(slot)===conflicting)
  storage.set(slot,copy)
  backup.set('2','invalid')
  await assert.rejects(keyring(master,prefix),/ключи серверов/)
  assert.ok(storage.get(slot)===copy)
}

async function avatars(prepareAvatar) {
  const file={type:'image/png',size:1024}
  const canvas={
    getContext:()=>({fillRect(){},drawImage(){}}),
    toDataURL:(type,q)=>'data:'+type+';base64,'+'A'.repeat(q>.6?9000:8192),
  }
  globalThis.document={createElement:()=>canvas}
  globalThis.createImageBitmap=async()=>({width:320,height:180,close(){}})
  assert.equal((await prepareAvatar(file)).length,9000)
  assert.deepEqual([canvas.width,canvas.height],[192,192])
  assert.equal(await prepareAvatar(file,true),'A'.repeat(8192))
  assert.deepEqual([canvas.width,canvas.height],[96,96])
  await assert.rejects(prepareAvatar({...file,type:'image/svg+xml'},true))
}

async function main() {
  const {keyring} = await webModule('sealed.js')
  const {identity,prepareAvatar} = await webModule('profile.js')
  const master = randomKey()
  const code = randomBytes(16).toString('hex')
  const a = await keyring(master,'first.')
  const b = await keyring(randomKey(),'second.')
  await a.create(2)
  const invite = a.invite(2,code)
  const accepted = b.parse(invite)
  assert.ok(accepted.code === code && /^[0-9a-f]{64}$/.test(accepted.key))
  for(const malformed of [code,invite+' ',invite+'\n',invite.slice(1),invite.replace('.','/'),invite+'0','x'+invite.slice(1),null]) {
    assert.throws(()=>b.parse(malformed),/приглашение/)
  }
  const plain = 'Привет, 雪 🧊\n<img src=x onerror="test()"> & <script>тест</script>'
  const sealed = await a.seal(2,7,12,plain)
  assert.ok(/^mc1\.[A-Za-z0-9+/]+=*$/.test(sealed) && !sealed.includes(plain))
  assert.ok(sealed !== await a.seal(2,7,12,plain))
  await b.read({me:null})
  assert.match(await open(b,sealed),/Нет ключа/)
  assert.throws(()=>b.invite(2,code),/Нет ключа/)
  await assert.rejects(b.seal(2,7,12,plain),/Нет ключа/)
  await b.accept(2,accepted.key)
  assert.equal(await open(b,sealed),plain)
  assert.equal(await open(a,await b.seal(2,7,12,plain)),plain)
  const stored = JSON.stringify([...storage])
  for(const secret of [plain,master,code,accepted.key,invite]) assert.ok(!stored.includes(secret))
  await b.accept(2,accepted.key)
  await assert.rejects(b.accept(2,randomKey()),/не совпадает/)
  await assert.rejects(a.create(2),/не совпадает/)
  assert.ok(JSON.stringify([...storage]) === stored)
  const reload = await keyring(master,'first.')
  assert.ok(reload.invite(2,code) === invite)
  assert.equal(await open(reload,sealed),plain)

  // Проверка привязки к контексту после попадания исходного сообщения в кеш.
  await b.accept(3,accepted.key)
  for(const ids of [[3,7,12],[2,8,12],[2,7,13],[2,null,12],[2,7,'12']]) {
    assert.equal(await open(b,sealed),plain)
    assert.match(await open(b,sealed,...ids),/Не удалось/)
  }
  const changed = Buffer.from(sealed.slice(4),'base64')
  changed[changed.length-1] ^= 1
  for(const bad of ['mc1.'+changed.toString('base64'),plain,sealed+' ',null,'mc1.'+'a'.repeat(8200)]) {
    assert.match(await open(b,bad),/Не удалось/)
  }
  for(const text of ['界'.repeat(2000),'😀'.repeat(1000)]) {
    const body = await a.seal(2,7,12,text)
    assert.ok(body.length <= 8200)
    assert.equal(await open(b,body),text)
  }
  for(const bad of ['','   ','x'.repeat(2001)]) await assert.rejects(a.seal(2,7,12,bad))

  const secondWindow = await keyring(master,'first.')
  const competing = await Promise.allSettled([a.accept(4,randomKey()),secondWindow.accept(4,randomKey())])
  assert.equal(competing.filter(x=>x.status==='fulfilled').length,1)
  const messages = await Promise.all(Array.from({length:520}, async (_,i)=>({
    author:12,text:await a.seal(2,7,12,'Сообщение '+i)
  })))
  for(let poll=0;poll<2;poll++) {
    const snapshot = messages.map(m=>({...m}))
    await b.read({servers:[{id:2,channels:[{id:7,messages:snapshot},{id:8}]}]})
    assert.ok(snapshot.every((m,i)=>m.text==='Сообщение '+i))
  }

  const locked = await keyring(randomKey(),'first.')
  assert.match(await open(locked,sealed),/Нет ключа/)
  await assert.rejects(locked.accept(2,randomKey()),/не совпадает/)
  assert.equal(await open(a,sealed),plain)
  const slot = [...storage.keys()].find(key=>key.startsWith('first.'))
  const saved = JSON.parse(storage.get(slot))
  storage.set(slot,JSON.stringify({3:saved[2]}))
  const moved = await keyring(master,'first.')
  assert.throws(()=>moved.invite(3,code),/Нет ключа/)
  await assert.rejects(moved.accept(3,randomKey()),/не совпадает/)
  storage.set(slot,'{')
  assert.match(await open(a,sealed),/Нет ключа/)
  await assert.rejects(a.create(4),/Хранилище/)
  assert.equal(storage.get(slot),'{')
  await desktopKeys(keyring,identity)
  await avatars(prepareAvatar)
  console.log('OK: ключи, восстановление профиля, конфликт, миниатюры, Unicode, AAD и лимиты текста')
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
