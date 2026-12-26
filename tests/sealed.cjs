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

async function open(ring,text,id=2,channel=7,author=12) {
  const message = {id:123,author,text}
  await ring.read({servers:[{id,channels:[{id:channel,messages:[message]}]}]})
  return message.text
}

async function main() {
  const src = readFileSync(join(__dirname,'..','web','sealed.js'))
  const {keyring} = await import('data:text/javascript;base64,'+src.toString('base64'))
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
  console.log('OK: приглашения, защита ключей, перезагрузка, Unicode, AAD, целостность и лимиты текста')
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
