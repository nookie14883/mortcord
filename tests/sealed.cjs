// Изолированный тест Web Crypto. Файлы профилей и сеть не используются.
const assert = require('node:assert/strict')
const {readFileSync} = require('node:fs')
const {join} = require('node:path')
const {randomBytes,webcrypto} = require('node:crypto')
const {resolveObjectURL} = require('node:buffer')

globalThis.crypto ??= webcrypto
const storage = new Map()
Object.defineProperty(globalThis,'localStorage',{value:{
  getItem:key=>storage.get(key) ?? null,
  setItem:(key,value)=>storage.set(key,value)
}})
globalThis.fetch = () => {throw new Error('В тесте сеть недоступна')}
const randomKey = () => randomBytes(32).toString('hex')
const moduleUrl = file => {
  const source=readFileSync(join(__dirname,'..','web',file),'utf8')
    .replace(/from '\.\/(profile|icons|base64)\.js'/g,(_,name)=>"from '"+moduleUrl(name+'.js')+"'")
  return 'data:text/javascript;base64,'+Buffer.from(source).toString('base64')
}
const webModule=file=>import(moduleUrl(file))

async function open(ring,text,id=2,channel=7,author=12) {
  const message = {id:123,author,text}
  await ring.read({servers:[{id,channels:[{id:channel,messages:[message]}]}]})
  return message.text
}

async function magic(keyring,ticket,owner,history,plain) {
  const master=randomKey()
  const guest=await keyring(master,'magic.')
  const request=await ticket(), other=await ticket()
  assert.match(request.pub,/^04[0-9a-f]{128}$/)
  assert.equal(request.privateKey.extractable,false)
  assert.notEqual(request.pub,other.pub)
  const grant=await owner.grant(2,17,request.pub)
  await assert.rejects(guest.receive(2,17,other,grant))
  await assert.rejects(guest.receive(2,18,request,grant))
  await assert.rejects(guest.receive(3,17,request,grant))
  assert.match(await open(guest,history),/Нет ключа/)
  assert.ok(!storage.has('magic.sealed.v1'))

  await guest.receive(2,17,request,grant)
  assert.equal(await open(guest,history),plain)
  const reopened=await keyring(master,'magic.')
  assert.equal(await open(reopened,history),plain)
  assert.equal(await open(owner,await reopened.seal(2,7,17,'Ответ'),2,7,17),'Ответ')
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

async function attachments() {
  const {attachment,fileControls,thumbnail}=await webModule('files.js')
  const jpeg=Buffer.from([255,216,255,192,0,11,8,0,96,0,96,1,1,17,0,255,217]).toString('base64')
  assert.equal(thumbnail(jpeg,96),jpeg)
  assert.equal(thumbnail(jpeg,192),null)
  assert.equal(thumbnail('/9j/2Q==',96),null)
  const meta={name:'тест.txt',size:1,id:'0'.repeat(32),key:'A'.repeat(43)}
  const parse=patch=>attachment('mc-file-1:'+JSON.stringify({...meta,...patch}))
  assert.deepEqual(parse({}),meta)
  for(const patch of [{size:0},{size:5242881},{name:'a'.repeat(161)},{key:'A'.repeat(42)+'B'},{id:'x'}]) {
    assert.equal(parse(patch),undefined)
  }
  for(const name of ['...  CON .pdf','CONOUT$.txt','ＬＰＴ².txt','Com₁.txt'])
    assert.ok(parse({name}).name.startsWith('_'))
  for(const name of ['. .\\a:b/с\u202e.exe','статья.pdf.cmd ','план\u2060.lnk','字'.repeat(110)+'.bat']) {
    const saved=parse({name}).name
    assert.doesNotMatch(saved,/[\\/:<>|\p{Cf}]|^[ .]/u)
    assert.match(saved,/\.download$/)
    assert.ok(saved.length<=120 && Buffer.byteLength(saved)<=240)
    assert.equal(parse({name:saved}).name,saved)
  }

  const dialog=new EventTarget()
  let elements,text,chunks,cancel,unavailable,failLast
  const reads=[]
  const element=()=>({
    removeAttribute(name){delete this[name]},
    setAttribute(name,value){this[name]=value},
    getAttribute(name){return this[name]},
    focus(){this.focused=true},
    append(image){elements.img=image}
  })
  globalThis.document={createElement:element}
  globalThis.Image=class {removeAttribute(name){delete this[name]}}
  dialog.close=()=>{dialog.open=false;dialog.dispatchEvent(new Event('close'))}
  dialog.querySelector=()=>({
    isConnected:true,querySelector:name=>elements[name],
    append:link=>{elements.a=link},prepend:button=>{elements.preview=button}
  })
  const files=fileControls({
    dialog,network:()=>false,current:()=>7,destination:()=>'общий · Сервер',
    modal:()=>{
      dialog.open=true
      elements={button:{},strong:{},progress:{},p:{},bdi:{},'[role=alert]':{scrollIntoView(){}}}
      elements['button.primary']=elements.button
      elements['.file-copy']={...element(),hidden:true}
      elements['.file-copy-note']={}
      for(const field of ['button.secondary','.file-status','.file-status span']) elements[field]={}
      elements['.file-body']=elements['.file-actions']=dialog.querySelector()
    },
    send:(_,message)=>{text=message},
    api:(op,channel,id,index,size,chunk)=>{
      if(op==='file_put') {
        chunks[index]=chunk
        if(cancel) dialog.close()
      }
      else if(cancel) dialog.close()
      else if(unavailable) throw Error('Нет связи')
      else {
        reads.push(index)
        if(index===1 && failLast) throw Object.assign(Error('Загрузка недоступна'),{status:failLast})
        return {chunk:chunks[index]}
      }
    }
  })
  async function check(name,bytes,preview) {
    chunks=[]
    await files.upload(Object.assign(new Blob([bytes]),{name}))
    assert.equal(chunks.length,0)
    assert.equal(Boolean(elements.img),preview)
    const local=elements.img?.src
    assert.equal(Boolean(elements.preview),preview)
    const copy=elements['.file-copy']
    const lateLoad=elements.img?.onload
    assert.ok(copy.hidden)
    assert.equal(typeof copy.onclick,'undefined')
    if(preview) {
      Object.assign(elements.img,{naturalWidth:8193,naturalHeight:64})
      elements.img.onload()
      assert.ok(copy.hidden)
      elements.img.naturalWidth=64
      elements.img.onload()
      assert.equal(copy.hidden,false)
      assert.equal(typeof copy.onclick,'function')
      elements.preview.onclick()
      assert.equal(elements.preview['aria-expanded'],'true')
      assert.equal(dialog.dispatchEvent(new Event('cancel',{cancelable:true})),false)
      assert.equal(elements.preview['aria-expanded'],'false')
      assert.equal(elements.preview.focused,true)
      assert.equal(elements.img.src,local)
      assert.equal(chunks.length,0)
    }
    await elements.button.onclick()
    assert.equal(copy.onclick,null)
    if(local) assert.equal(resolveObjectURL(local),undefined)
    assert.equal(chunks.length,Math.ceil(bytes.length/32768))
    await files.open({text})
    lateLoad?.()
    assert.equal(copy.onclick,null,'Отложенная загрузка старого превью устарела')
    assert.equal(elements.a.download,name)
    assert.equal(Boolean(elements.img),preview)
    const url=elements.a.href
    assert.ok(elements['.file-copy'].hidden)
    if(preview) {
      Object.assign(elements.img,{naturalWidth:64,naturalHeight:64})
      elements.img.onload()
      assert.equal(elements['.file-copy'].hidden,false)
      elements.preview.onclick()
      assert.equal(elements.img.src,url)
      elements.preview.onclick()
      assert.equal(elements.preview['aria-expanded'],'false')
    }
    assert.equal(dialog.dispatchEvent(new Event('cancel',{cancelable:true})),true)
    assert.ok(Buffer.from(await resolveObjectURL(url).arrayBuffer()).equals(bytes))
    dialog.close()
    assert.equal(resolveObjectURL(url),undefined)
  }
  // Синтетические заголовки для проверки до запуска декодера изображений.
  const png=Buffer.from('89504e470d0a1a0a0000000d4948445200000040000000400806000000000000000000000249444154','hex')
  await check('кадр.png',png,true)
  await check('кадр.webp',Buffer.from('5249464612000000574542505650384c050000002f00000000','hex'),true)
  await check('кадр.jpg',Buffer.from('ffd8ffc0000b080040004001011100','hex'),true)
  await check('кадр.jpg',png,false)
  png.writeUInt32BE(5000,16)
  png.writeUInt32BE(5000,20)
  await check('кадр.png',png,false)
  await check('архив.zip',randomBytes(32769),false)
  unavailable=true
  await files.open({text})
  assert.equal(elements.button.textContent,'Повторить')
  assert.equal(elements.a,undefined)
  unavailable=false
  await elements.button.onclick()
  assert.equal(elements.a.download,'архив.zip')
  assert.equal(elements.progress.value,32769)
  dialog.close()
    // Потеря прав после обрыва не должна оставлять кнопку докачки или ссылку на файл.
    reads.length=0
    failLast=503
    await files.open({text})
    assert.equal(elements.button.textContent,'Продолжить')
    failLast=403
    await elements.button.onclick()
    assert.equal(elements.button.hidden,true)
    assert.equal(elements.button.onclick,null)
    assert.equal(elements.a,undefined)
    dialog.close()
    failLast=0
    await files.open({text})
    assert.deepEqual(reads,[0,1,1,0,1])
    assert.equal(elements.a.download,'архив.zip')
    dialog.close()
  chunks[1]=chunks[0]
  await files.open({text})
  assert.match(elements['[role=alert]'].textContent,/Не удалось проверить файл/)
  assert.equal(elements.button.hidden,true)
  assert.equal(elements.a,undefined)
  dialog.close()
  cancel=true
  await files.open({text})
  assert.equal(dialog.open,false)
  assert.equal(elements.a,undefined)
  chunks=[]
  text=null
  await files.upload(Object.assign(new Blob([randomBytes(65536)]),{name:'документ.pdf'}))
  await elements.button.onclick()
  assert.equal(chunks.length,1)
  assert.equal(text,null,'После отмены нельзя публиковать сообщение с недогруженным файлом')
}

async function protocol() {
  const {checkState,readPayload}=await webModule('protocol.js')
  const valid={me:7,users:[{id:7,name:'Тест',avatar:null}],servers:[{
    id:2,name:'Клуб',members:[{id:7,role:'owner'}],invites:[],avatar:null,
    roles:[{id:'owner',name:'Владелец',permissions:['write']}],
    channels:[{id:8,kind:'text',name:'общий',messages:[{id:6,author:7,time:1,text:'тест',reactions:[]}]}]
  }],archived:[],voice:{members:[],signals:[]}}
  checkState(valid)
  checkState({me:null})
  checkState({me:null,requiresInvite:true})
  const link={code:'a'.repeat(32),expires:0,once:true}
  valid.servers[0].invites.push(link)
  valid.servers[0].channels.push({id:9,kind:'voice',name:'Лобби',messages:[]})
  valid.voice.relay=true
  valid.voice.members.push({id:7,channel:9,session:11,muted:false,key:'04'+'0'.repeat(128),relay:true})
  checkState(valid)
  for(const change of [
    v=>v.users.push(v.users[0]), v=>v.me=8,
    v=>v.servers[0].invites[0].expires=-1,
    v=>v.servers[0].invites[0].expires=8640000000001,
    v=>v.servers[0].invites[0].once='true',
    v=>v.servers[0].roles[0].id='invalid role',
    v=>v.servers[0].channels[0].messages[0].author=8,
    v=>v.servers[0].channels[0].messages[0].id='6',
    v=>v.servers[0].channels[0].messages[0].reactions=[{emoji:'🔥',count:'1'}],
    v=>v.voice.members[0].channel=8,
    v=>v.voice.relay='true',
    v=>v.voice.members[0].relay=1,
    v=>v.voice.members[0].key='04',
    v=>delete v.voice.members[0].key,
    v=>v.voice.signals.push({from:7,session:1,payload:'x'.repeat(16385)}),
  ]) {
    const data=structuredClone(valid)
    change(data)
    assert.throws(()=>checkState(data))
  }
  assert.equal(await readPayload(new Response('Тест'),8),'Тест')
  await assert.rejects(readPayload(new Response('Тест'),7))
  await assert.rejects(readPayload(new Response('x',{headers:{'Content-Length':'30'}}),10))
  await assert.rejects(readPayload(new Response(new Uint8Array([0xff])),8))
}

async function main() {
  await protocol()
  const {keyring,parseInvite,inviteLink,ticket} = await webModule('sealed.js')
  const {identity,prepareAvatar} = await webModule('profile.js')
  const master = randomKey()
  const code = randomBytes(16).toString('hex')
  const a = await keyring(master,'first.')
  const b = await keyring(randomKey(),'second.')
  await a.create(2)
  const invite = a.invite(2,code)
  const accepted = b.parse(invite)
  assert.ok(accepted.code === code && /^[0-9a-f]{64}$/.test(accepted.key))
  assert.ok(invite==='mortcord://join/#'+code+'.'+accepted.key)
  assert.deepEqual(b.parse(code+'.'+accepted.key),accepted)
  assert.deepEqual(b.parse(invite.toUpperCase()),accepted)
  const api='https://chat.example.invalid/mortcord/v1'
  const link=api+'#join/'+code+'.'+accepted.key
  assert.deepEqual(parseInvite(link,true,api),accepted)
  assert.deepEqual(parseInvite(invite,true,api),accepted)
  for(const wrong of [link.replace('chat.','other.'),link.replace('.invalid/','.invalid.example/'),
    link.replace('https:','http:'),link.replace('v1#','v2#')]) {
    assert.throws(()=>parseInvite(wrong,true,api),/приглашение/)
  }
  assert.throws(()=>parseInvite(link,false,api),/приглашение/)
  assert.equal(parseInvite(inviteLink(code),false).code,code)
  assert.equal(parseInvite(code,false).code,code)
  assert.throws(()=>parseInvite(invite,false))
  for(const malformed of [code,invite+' ',invite+'\n',invite.slice(1),invite.replace('.','/'),invite+'0','x'+invite.slice(1),null,
    inviteLink(code),invite.replace('join','other'),invite.replace('mortcord:','https:'),invite+'?x=1']) {
    assert.throws(()=>b.parse(malformed),/приглашение/)
  }
  const plain = 'Привет, 雪 🧊\n<img src=x onerror="test()"> & <script>тест</script>'
  const sealed = await a.seal(2,7,12,plain)
  await magic(keyring,ticket,a,sealed,plain)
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
  await attachments()
  console.log('OK: формат ответов, приглашения, Магия, ключи, профиль, миниатюры, вложения, Unicode, AAD и лимиты текста')
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
