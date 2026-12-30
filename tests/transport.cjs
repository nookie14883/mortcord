// Локальные часы и POST. Настоящие маршруты и шифрование, без устройств и сети.
const assert = require('node:assert/strict')
const {registerHooks} = require('node:module')
const {pathToFileURL} = require('node:url')
const {setTimeout:delay} = require('node:timers/promises')
const codec = pathToFileURL(require.resolve('../web/codec.js')).href
const hook = registerHooks({load(url,options,next) {
  if (url !== codec) return next(url,options)
  return {format:'module',shortCircuit:true,source:`
    export const codecAvailable=()=>true
    export function encodeVoice(ctx,stream,tick) {ctx.tick=tick;return {close(){}}}
    export function decodeVoice(ctx) {
      return {retryMs(){return ctx.retry?.() || 0},
        push(data,seq){
          if(this.retryMs()) {ctx.refused=true;return false}
          ctx.played.push(seq);ctx.blocks?.push(data[7]);return true
        },close(){},reset(){}}
    }`}
}})
const {createRelay,voiceKeys} = require('../web/relay.js')
hook.deregister()

let now=1000
const timers=new Map()
performance.now=()=>now
globalThis.setTimeout=(fn,ms)=>{timers.set(fn,now+ms);return fn}
globalThis.clearTimeout=fn=>timers.delete(fn)
function advance(ms) {
  now+=ms
  for (const [fn,time] of timers) if(time<=now) {timers.delete(fn);fn()}
}
function block(id,size=100) {
  const bytes=new Uint8Array(6+5*size)
  bytes[0]=1
  bytes.fill(size,1,6)
  for(let i=6;i<bytes.length;i+=size) bytes[i]=0x98
  bytes[7]=id
  return bytes
}
const packet=block(1)

async function waitForPost(posts,index) {
  for(let i=0;i<200 && !posts[index];i++) await delay(2)
  assert.ok(posts[index],'Нет запроса '+(index+1))
}

// Два пика с RTT 420 мс. Различаем фактические блоки речи, а не номера POST.
async function congested(a,b,v4,change) {
  const sender={}, receiver={played:[],blocks:[]}, posts=[], pulses=[]
  let epoch=0
  const stream={getAudioTracks:()=>[{enabled:true,readyState:'live'}]}
  const tx=createRelay({session:1,channel:1,privateKey:a.privateKey,context:sender,stream,
    epoch:()=>epoch,
    onPulse:(...args)=>{
      pulses.push([posts.length,...args])
      if(pulses.length===1) throw new Error('Видеоканал занят')
    },
    exchange:(ch,session,seq,body)=>{
      const request=Promise.withResolvers()
      const packets=Object.fromEntries(body.split(',').map(p=>p.split(':')))
      posts.push({seq,from:session,data:packets[2],packets,time:now,...request})
      return request.promise
    },onStatus(){}})
  await tx.add(2,b.publicKey,false,()=>true,assert.fail,v4)
  await tx.add(3,b.publicKey,false,()=>true,assert.fail,false)
  let index=0, earlier
  const delayed=Promise.withResolvers()
  const reorder=v4 && !change
  const rx=createRelay({session:2,channel:1,privateKey:b.privateKey,context:receiver,stream,
    exchange:async()=>{
      const frame=posts[index++]
      if(reorder && frame.seq===3) await delayed.promise
      return {frames:[frame]}
    },onStatus(){}})
  await rx.add(1,a.publicKey,false,()=>true,assert.fail,v4)
  const pending=[]
  function speak(id,ms) {
    advance(ms)
    pending.push(sender.tick(block(id,change==='size' && id===4 ? 200 : 100)))
  }
  async function complete(i,ms) {
    await waitForPost(posts,i)
    advance(ms)
    posts[i].resolve({frames:[]})
    await waitForPost(posts,i+3)
    assert.equal(posts[i+3].time-posts[i].time,420)
  }
  for(let i=1;i<=3;i++) {
    speak(i,100)
    await waitForPost(posts,i-1)
  }
  speak(4,change==='stale' ? 40 : 100)
  if(change==='epoch') epoch++
  await tx.add(4,b.publicKey,false,()=>true,assert.fail,true)
  speak(5,change==='stale' ? 160 : 100)
  await complete(0,20)
  speak(6,80);await complete(1,20)
  speak(7,80);await complete(2,20)
  speak(8,80);speak(9,100);await complete(3,40)
  assert.equal(posts.length,7)
  // Голос отправляется до видео. Отложенная отправка не будит видео второй раз.
  assert.deepEqual(pulses.slice(0,3),[1,2,3].map(n=>[n,undefined,n-1,undefined]))
  assert.deepEqual(pulses.slice(3).map(p=>p[2]),[3,3,3,3,3,3])
  assert.deepEqual(pulses.at(-1),[6,420,3,180])
  // Старому клиенту — только текущий блок. Новичку — только после входа.
  const normal=posts[0].data.length
  assert.ok(posts.every(p=>p.packets[3].length===normal))
  assert.equal(posts[3].packets[4].length,normal)
  assert.ok(posts[6].packets[4].length>normal)
  for(const post of posts) {
    assert.ok(post.data.length<=2048)
    post.resolve({frames:[]})
    advance(100)
    if(reorder && post.seq===3) {
      earlier=receiver.tick()
      await Promise.resolve()
      continue
    }
    await receiver.tick()
    if(reorder && post.seq===5) {
      assert.deepEqual(receiver.blocks,[1,2])
      advance(20)
      delayed.resolve()
      await earlier
    }
  }
  await Promise.all(pending)
  tx.close()
  rx.close()
  const expected=[1,2,3,4,5,6,7,8,9].filter(n=>(n!==4 || v4&&!change) && (n!==8 || v4))
  assert.deepEqual(receiver.blocks,expected)
  assert.deepEqual(receiver.played,posts.flatMap(p=>p.data.length===normal ? [p.seq] : [p.seq-1,p.seq]))
}

// Потеря запроса и потеря ответа выглядят одинаково для отправителя.
// Уже доставленную часть пары нельзя проигрывать второй раз.
async function lostPost(a,b,accepted,pressure) {
  const sender={}, receiver={played:[],blocks:[]}, frames=[]
  const stream={getAudioTracks:()=>[{enabled:true,readyState:'live'}]}
  const tx=createRelay({session:1,channel:1,privateKey:a.privateKey,context:sender,stream,
    exchange:async(ch,session,seq,body)=>{
      if(seq!==2 || accepted) frames.push({from:session,seq,data:body.split(':')[1]})
      if(seq===2) throw new TypeError('Потерян ответ')
      return {frames:[]}
    },onStatus(){}})
  const rx=createRelay({session:2,channel:1,privateKey:b.privateKey,context:receiver,stream,
    exchange:async()=>({frames:frames.splice(0)}),onStatus(){}})
  await tx.add(2,b.publicKey,false,()=>true,assert.fail,true)
  const route=await rx.add(1,a.publicKey,false,()=>true,assert.fail,true)
  // The repair block fits, but its neighbour needs the same 55 ms
  // resequencing window to clear the playout queue.
  if(pressure) receiver.retry=()=>receiver.played.length===2 ? 28 : 0
  for(let i=1;i<=3;i++) {
    advance(100)
    await sender.tick(block(i))
    await receiver.tick()
  }
  if(pressure) {
    assert.deepEqual(receiver.played,[1,2])
    advance(27)
    if(pressure==='mute') route.mute(true)
    if(pressure==='drain') receiver.retry=null
    advance(1)
    if(pressure==='full') {
      assert.deepEqual(receiver.played,[1,2])
      advance(27)
      assert.equal(receiver.refused,true,'Ожидание не должно продлеваться за 55 мс')
    }
    advance(100)
  }
  if(pressure!=='full') assert.ok(!receiver.refused)
  const expected=pressure==='mute'||pressure==='full' ? [1,2] : [1,2,3]
  assert.deepEqual(receiver.blocks,expected)
  assert.deepEqual(receiver.played,expected)
  tx.close()
  rx.close()
}

// Три перекрывающихся таймаута по 1600 мс. Свободный слот успевает
// отправить свежий блок до того, как придут ещё два старых таймаута.
async function timeouts(a,b,frames,change) {
  const context={played:[]}, posts=[], failed=[]
  const stream={getAudioTracks:()=>[{enabled:true,readyState:'live'}]}
  const relay=createRelay({session:1,channel:1,privateKey:a.privateKey,context,stream,
    exchange:(ch,session,seq,body,signal)=>{
      const request=Promise.withResolvers()
      posts.push({time:now,signal,seq,body,...request})
      return request.promise
    },onStatus(){}})
  const add=to=>relay.add(to,b.publicKey,false,()=>true,v=>failed.push(v),true)
  let route=await add(2)
  const busy=[]
  for(let i=0;i<4;i++) {
    if(change==='idle' && i===1) advance(450)
    advance(100)
    const sent=context.tick(block(i))
    await waitForPost(posts,i)
    if(i===0) {
      posts[0].resolve({frames:[frames[0]]})
      await sent
    } else busy.push(sent)
  }
  assert.ok(relay.healthy && route.confirmed)
  while(now-posts[1].time<1600) {
    advance(100)
    context.tick(block(5))
  }
  assert.equal(posts.length,4)
  for(let i=1;i<=3;i++) {
    assert.equal(now-posts[i].time,1600)
    assert.ok(!posts[i].signal.aborted)
    posts[i].reject(new DOMException('Таймаут','TimeoutError'))
    await busy[i-1]
    if(i===1) {
      await waitForPost(posts,4)
      if(change==='mute') {route.mute(true);route.mute(false)}
      if(change==='route') {
        await add(3)
        route.close()
        route=await add(2)
      }
    }
    if(i<3) {
      advance(100)
      if(change==='idle') relay.confirm()
      else context.tick(block(6))
    }
  }
  assert.equal(posts.length,5)
  advance(20)
  if(change==='denied') {
    posts[4].reject({status:403})
    await Promise.resolve()
    assert.deepEqual(failed,[false])
    assert.equal(relay.healthy,false)
    relay.close()
    return
  }
  posts[4].resolve({frames:[frames[1]]})
  for(let i=0;i<100 && !relay.healthy;i++) await delay(2)
  assert.ok(relay.healthy,'Свежий ответ отброшен после трёх таймаутов')
  assert.equal(relay.responseMs,220)
  const reset=change==='mute'||change==='route'
  if(!reset) for(let i=0;i<100 && context.played.length<2;i++) await delay(2)
  assert.deepEqual(context.played,reset ? [1] : [1,2])
  assert.equal(route.confirmed,!reset)
  const next=context.tick(block(7))
  await waitForPost(posts,5)
  posts[5].resolve({frames:[frames[2]]})
  await next
  assert.equal(route.confirmed,true)
  assert.deepEqual(context.played,reset ? [1,3] : [1,2,3])
  assert.deepEqual(failed,[])
  relay.close()
}

// Долгий первый запрос уже не может содержать звук, пришедший после
// второго. Пятый всё ещё может обогнать четвёртый на обратном пути.
async function stalled(a,b,frames) {
  const context={played:[]}, first=Promise.withResolvers(), fourth=Promise.withResolvers()
  const stream={getAudioTracks:()=>[{enabled:false,readyState:'live'}]}
  const responses=[first.promise,{frames:[frames[0]]},{frames:frames.slice(2,4)},
    fourth.promise,{frames:[frames[5]]}]
  const relay=createRelay({session:1,channel:1,privateKey:a.privateKey,context,stream,
    exchange:(ch,session,seq)=>responses[seq-1],onStatus(){}})
  await relay.add(2,b.publicKey,false,()=>true,assert.fail,true)
  function tick() {
    advance(100)
    return context.tick()
  }
  const hung=tick()
  await tick()
  assert.deepEqual(context.played,[1])
  await tick()
  assert.deepEqual(context.played,[1,3,4],'Старый POST задержал начало следующей фразы')
  const delayed=tick()
  await tick()
  assert.deepEqual(context.played,[1,3,4])
  advance(20)
  fourth.resolve({frames:[frames[4]]})
  await delayed
  assert.deepEqual(context.played,[1,3,4,5,6])
  first.resolve({frames:[]})
  await hung
  relay.close()
}

async function main() {
  const [a,b]=await Promise.all([voiceKeys(),voiceKeys()])
  const frames=[], sender={}
  const track={enabled:true,readyState:'live'}, stream={getAudioTracks:()=>[track]}
  const tx=createRelay({session:2,channel:1,privateKey:b.privateKey,context:sender,stream,
    exchange:async (ch,session,seq,body)=>{
      frames.push({seq,from:session,data:body.split(':')[1]})
      return {frames:[]}
    },onStatus(){}})
  await tx.add(1,a.publicKey,false,()=>true,assert.fail,true)
  for(let i=0;i<10;i++) {advance(100);await sender.tick(packet)}
  assert.equal(frames.length,10)
  assert.ok(frames.every(frame=>frame.data?.length>500))
  tx.close()

  const context={played:[]}, posts=[], failed=[]
  let epoch=0
  const relay=createRelay({session:1,channel:1,privateKey:a.privateKey,context,stream,epoch:()=>epoch,
    exchange:(ch,session,seq,body)=>{
      const request=Promise.withResolvers()
      posts.push({seq,body,time:now,...request})
      return request.promise
    },onStatus(){}})
  const add=()=>relay.add(2,b.publicKey,false,()=>true,v=>failed.push(v),true)
  const route=await add()
  function tick(ms=100,data=null) {
    advance(ms)
    return context.tick(data)
  }
  async function reply(index,...ids) {
    await waitForPost(posts,index)
    posts[index].resolve({frames:ids.map(id=>frames[id-1])})
  }
  const hear=(...expected)=>assert.deepEqual(context.played,expected)
  // Пропуски после паузы не задерживают звук, если предыдущий запрос уже завершён.
  const first=tick()
  await reply(0,1);await first
  assert.ok(relay.healthy)
  const second=tick()
  await reply(1,3);await second
  hear(1,3)
  // Старый ответ всё ещё в пути. Не перепутать порядок и не ждать таймера после его получения.
  const older=tick(), newer=tick()
  await reply(3,5);await newer
  hear(1,3)
  advance(20)
  await reply(2,4);await older
  hear(1,3,4,5)
  const empty=tick(), following=tick()
  await reply(5,7);await following
  hear(1,3,4,5)
  await reply(4);await empty
  hear(1,3,4,5,7)
  const late=tick(), latest=tick()
  await reply(7,9);await latest
  advance(55)
  await reply(6,8);await late
  hear(1,3,4,5,7,9)

  // RTT первого запроса 360 мс. Четвёртый блок ждёт 60 мс, пятый соблюдает интервал.
  const inFlight=[tick(),tick(),tick()]
  await tick(100,packet)
  assert.equal(posts.length,11)
  advance(60)
  await reply(8);await inFlight[0]
  await reply(11)
  assert.ok(posts[11].body)
  await reply(9);await reply(10);await Promise.all(inFlight)
  await tick(40,packet)
  assert.equal(posts.length,12)
  advance(25)
  await reply(12)
  assert.ok(posts[12].body && posts[12].time-posts[11].time>=65)

  // Новый собеседник не должен получить речь, захваченную до его входа.
  const before=posts.length, overlap=[tick(),tick(),tick()]
  await tick(100,packet)
  const peer=await relay.add(3,b.publicKey,false,()=>true,v=>failed.push(v),true)
  for(let i=before;i<before+3;i++) await reply(i)
  await Promise.all(overlap)
  await reply(before+3)
  assert.deepEqual(posts[before+3].body.split(',').map(p=>p.split(':')[0]),['2'])
  peer.close()

  for (const change of ['mute','epoch','expired','route']) {
    const n=posts.length, busy=[tick(),tick(),tick()]
    await tick(100,packet)
    await tick(100,packet)
    if(change==='mute') track.enabled=false
    if(change==='epoch') epoch++
    if(change==='expired') advance(100)
    if(change==='route') {
      await relay.add(3,b.publicKey,false,()=>true,v=>failed.push(v),true)
      route.close()
      await add()
    }
    for(let i=n;i<n+3;i++) await reply(i)
    await Promise.all(busy)
    await delay(5)
    assert.equal(posts.length,n+3,'Отложенная речь после '+change)
    track.enabled=true
  }
  relay.close()
  assert.deepEqual(failed,[])
  await congested(a,b,false)
  await congested(a,b,true)
  for(const change of ['epoch','size','stale']) await congested(a,b,true,change)
  for(const accepted of [true,false]) await lostPost(a,b,accepted)
  for(const pressure of ['drain','mute','full']) await lostPost(a,b,false,pressure)
  for(const change of [null,'mute','route','idle','denied']) await timeouts(a,b,frames,change)
  await stalled(a,b,frames)
  assert.equal(timers.size,0)
  console.log('OK: порядок ответов, RTT 360/420 мс, 9 блоков за 7 POST, 3 таймаута, приоритет голоса, мут и отказ в доступе')
}
main().catch(error=>{console.error(error);process.exitCode=1})
