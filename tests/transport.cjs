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
      return {push:(data,seq)=>ctx.played.push(seq),close(){},reset(){}}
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
const packet=new Uint8Array(506)
packet[0]=1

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
    for(let i=0;i<200 && !posts[index];i++) await delay(2)
    assert.ok(posts[index],'Нет запроса '+(index+1))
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
  assert.equal(timers.size,0)
  console.log('OK: порядок ответов, пропуски, RTT 360 мс, предел запросов, мут и смена сессии')
}
main().catch(error=>{console.error(error);process.exitCode=1})
