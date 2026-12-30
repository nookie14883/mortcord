// Local Chromium loopback. No microphone, external ICE, server or recorded data.
// Delays pause delivery of encoded Opus frames. Catch-up produces a burst.
const {chromium}=require('playwright-core')
const path=require('node:path')
const assert=require('node:assert/strict')
const profiles={
  stable:[],
  quick:[[2,95],[4,92],[6.4,98],[8.1,120],[10,76]],
  weak:[[2,62],[8.7,67],[15.8,65],[22.1,66],[29.1,64],[34.1,62],[36.1,72],[41.9,63]],
  sparse:[[2,93],[9.35,84],[16.5,94],[24.1,111],[31.8,119],[33,94],[34,117],[43.9,93]],
  slow:[[2,107],[8.6,116],[16,115],[22.1,101],[29.1,107],[34.1,122],[36.1,118],[41.9,124]]
}

async function measure({bursts,rounds}){
  const {audioWindow}=await import('/voice.js')
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const ctx=new AudioContext({sampleRate:48000,latencyHint:'interactive'})
  const out=ctx.createMediaStreamDestination(), signal=ctx.createGain()
  signal.gain.value=.19
  signal.connect(out)
  for(const hz of [213,423]){
    const osc=ctx.createOscillator()
    osc.frequency.value=hz
    osc.connect(signal)
    osc.start()
  }
  await ctx.resume()
  const send=new RTCPeerConnection({iceServers:[],encodedInsertableStreams:true})
  const recv=new RTCPeerConnection({iceServers:[]})
  const audio=new Audio()
  audio.muted=true
  let closed=false,failure,start,index=0
  const failed=e=>{if(!closed)failure=e}
  try{
    recv.ontrack=({track})=>{
      audio.srcObject=new MediaStream([track])
      audio.play().catch(failed)
      ctx.createMediaStreamSource(audio.srcObject).connect(ctx.destination)
    }
    const sender=send.addTrack(out.stream.getAudioTracks()[0],out.stream)
    const {readable,writable}=sender.createEncodedStreams()
    readable.pipeThrough(new TransformStream({async transform(frame,controller){
      if(start && index<bursts.length && performance.now()-start>=1000*bursts[index][0]){
        await wait(bursts[index++][1])
      }
      controller.enqueue(frame)
    }})).pipeTo(writable).catch(failed)
    for(const [a,b] of [[send,recv],[recv,send]]){
      await a.setLocalDescription()
      for(let i=0;i<80 && a.iceGatheringState!=='complete';i++)await wait(50)
      const {type,sdp}=a.localDescription
      await b.setRemoteDescription({type,sdp:sdp.replace('useinbandfec=1',
        'useinbandfec=1;maxaveragebitrate=48000;stereo=0')})
    }
    for(let i=0;i<100 && recv.connectionState!=='connected';i++)await wait(50)
    if(recv.connectionState!=='connected')throw Error('Local ICE failed')
    const peer={receiver:recv.getReceivers()[0],stable:0}
    const target=()=>peer.receiver.jitterBufferTarget||0
    await wait(850)
    let first,previous,reserve=0,delaySum=0
    start=performance.now()
    for(let t=0;t<rounds;t++){
      await wait(Math.max(0,start+1500*t-performance.now()))
      if(failure)throw failure
      const stats=await recv.getStats()
      const row=[...stats.values()].find(r=>r.type==='inbound-rtp' && r.kind==='audio')
      if(!row || row.packetsReceived<=previous?.packetsReceived)throw Error('No incoming audio')
      audioWindow(peer,row)
      reserve=Math.max(reserve,target())
      if(previous)delaySum+=1000*(row.jitterBufferDelay-previous.jitterBufferDelay)/
        (row.jitterBufferEmittedCount-previous.jitterBufferEmittedCount)
      first??=row
      previous=row
    }
    const delta=k=>previous[k]-first[k]
    return {count:index,reserve,delay:delaySum/(rounds-1),
      conceal:(delta('concealedSamples')-delta('silentConcealedSamples'))/48}
  }finally{
    closed=true
    send.close()
    recv.close()
    audio.srcObject=null
    out.stream.getTracks().forEach(t=>t.stop())
    await ctx.close()
  }
}

async function main(){
  const browser=await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM||undefined,
    chromiumSandbox:true,args:['--disable-background-networking','--disable-sync','--disable-component-update',
      '--metrics-recording-only','--no-default-browser-check','--mute-audio','--use-fake-device-for-media-stream']})
  try{
    const host='http://127.0.0.1:45939/'
    const page=await browser.newPage({serviceWorkers:'block'})
    await page.route('**/*',route=>{
      const url=route.request().url()
      if(url===host)return route.fulfill({contentType:'text/html',body:'<title>Mortcord</title>'})
      const file=new URL(url).pathname.slice(1)
      if(url===host+file && /^[a-z][a-z0-9-]*\.js$/.test(file)){
        return route.fulfill({contentType:'text/javascript',path:path.join(__dirname,'../web',file)})
      }
      return route.abort()
    })
    await page.goto(host)
    const names=process.argv.includes('--full') ? Object.keys(profiles) : ['quick']
    for(const name of names){
      const bursts=profiles[name],rounds=name==='quick'?12:name==='stable'?10:38
      const row=await page.evaluate(measure,{bursts,rounds})
      assert.equal(row.count,bursts.length)
      assert.ok(row.reserve>=0 && row.reserve<=140 && row.delay>0 && row.conceal>=0)
      console.log(name,'подмена',row.conceal.toFixed(1),'мс, буфер',row.delay.toFixed(1),
        'мс, максимальная цель',row.reserve,'мс')
    }
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
