// Fake desktop bridge. No user files, network or browser storage.
const assert=require('node:assert/strict')
const {readFileSync}=require('node:fs')
const {join}=require('node:path')
const source=readFileSync(join(__dirname,'../web/drafts.js'))
const moduleURL='data:text/javascript;base64,'+source.toString('base64')
const channel={id:3,kind:'text',messages:[{id:7}]}
const server={id:1,channels:[channel]}
const state={me:2,servers:[server]}
const row={channel:3,server:1,text:'@Анна 🥝',parent:7,mentions:[['@анна','4']]}
const data={v:1,user:2,profile:'p',scope:'host',rows:[row]}

async function setup(snapshot=data) {
  const {createDrafts}=await import(moduleURL)
  const host=new EventTarget()
  const emit=data=>host.dispatchEvent(new MessageEvent('message',{data}))
  const writes=[],errors=[],parents=new Map(),recipients=new Map()
  host.postMessage=message=>{
    if(message==='drafts:load') return emit(typeof snapshot==='string'?snapshot:'drafts:data:'+JSON.stringify(snapshot))
    assert.ok(message.startsWith('drafts:save:'))
    writes.push(JSON.parse(message.slice(12)))
  }
  global.window=Object.assign(new EventTarget(),{chrome:{webview:host}})
  global.document=new EventTarget()
  const context={server,channel}
  const draft={value:''}
  const store=createDrafts({draft,context:()=>context,notify:e=>errors.push(e),
    chat:{parent:id=>parents.get(id)||0,restore:(id,n)=>parents.set(id,n),forget:id=>parents.delete(id)},
    mentionInput:{bindings:id=>recipients.get(id)||[],restore:(id,entries)=>recipients.set(id,entries),forget:id=>recipients.delete(id)}
  })
  await store.load('p','host')
  return {store,writes,emit,errors,parents,recipients,draft,context}
}
async function main() {
  const a=await setup()
  a.store.reconcile({me:null,servers:[]})
  assert.ok(!a.store.has(3))
  a.store.reconcile(state)
  assert.equal(a.store.text(3),row.text)
  assert.deepEqual(a.recipients.get(3),row.mentions)
  assert.equal(a.parents.get(3),7)
  assert.equal(a.store.blockUpdate(),'')
  assert.equal(a.writes.length,0)
  // The user keeps typing during send. The answer changes while the request is in flight.
  a.draft.value='Новое сообщение'
  a.parents.set(3,8)
  a.store.edited()
  assert.ok(a.store.blockUpdate())
  a.store.sent(3,row.text)
  assert.equal(a.store.text(3),a.draft.value)
  assert.equal(a.writes.at(-1).rows[0].parent,8)
  a.emit('drafts:ok')
  a.store.reconcile(state)
  assert.equal(a.writes.at(-1).rows[0].parent,0)
  a.store.reconcile({me:2,servers:[]})
  assert.deepEqual(a.writes.at(-1).rows,[])
  assert.ok(!a.recipients.has(3))
  assert.ok(a.store.blockUpdate())
  a.emit('drafts:ok')
  a.emit('drafts:ok')
  assert.equal(a.store.blockUpdate(),'')
  for(const snapshot of ['drafts:error','drafts:data:{',{...data,scope:'elsewhere'},
    {...data,user:1},{...data,profile:'other'},{...data,rows:[{...row,channel:-5}]}]) {
    const b=await setup(snapshot)
    b.store.reconcile(state)
    assert.equal(b.store.has(3),false)
    b.draft.value='Не затереть файл'
    b.store.edited()
    b.store.flush()
    assert.equal(b.writes.length,0)
    assert.equal(b.errors.length,1)
    assert.ok(b.store.blockUpdate())
  }
  const c=await setup('drafts:empty')
  c.store.reconcile(state)
  c.draft.value='ю'.repeat(2000)
  for(let id=1;id<=40;id++) {
    c.context.channel={...channel,id}
    c.store.edited()
  }
  window.dispatchEvent(new Event('blur'))
  assert.equal(c.writes.length,0)
  assert.equal(c.errors.length,1)
  assert.ok(c.store.blockUpdate())
  c.store.reconcile(state)
  assert.equal(c.writes.at(-1).rows.length,1)
  assert.equal(c.writes.at(-1).rows[0].text,c.draft.value)
  assert.equal(c.errors.length,1)
  console.log('OK: границы профиля, сбой хранилища, отправка и параллельный ввод, права и лимит черновиков')
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
