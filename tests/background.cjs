// Real audio graph, synthetic tracks and a local substitute for the Windows bridge.
const assert = require('node:assert/strict')
const {chromium} = require('playwright-core')
const path = require('node:path')
const origin = 'http://127.0.0.1:4142/'

async function calls(count) {
  const host = new EventTarget()
  window.chrome ??= {}
  window.chrome.webview = host
  host.postMessage = () => {}
  const windowState = state => host.dispatchEvent(new MessageEvent('message',{data:'window:'+state}))
  const {createVoice} = await import('/voice.js')
  const {audioControls} = await import('/audio.js')
  // The worklet loader bypasses page routes. Use a local blob for the mixer.
  const module = URL.createObjectURL(await (await fetch('/playback.js')).blob())
  const mic = URL.createObjectURL(await (await fetch('/mic.js')).blob())
  const original = AudioWorklet.prototype.addModule
  AudioWorklet.prototype.addModule = function(url) { return original.call(this,url.endsWith('/mic.js') ? mic : module) }
  const intervals = new Map(), peers = new Set(), meters = new Set(), sources = new Set()
  let opens=0, closes=0, reads=0
  const Context = window.AudioContext
  const lab = new Context(), input = lab.createMediaStreamDestination()
  navigator.mediaDevices.getUserMedia = async () => input.stream.clone()
  window.retired = []
  window.AudioWorkletNode = class extends AudioWorkletNode {
    constructor(...args) { super(...args); retired.push(new WeakRef(this)) }
  }
  window.AudioContext = class extends Context {
    constructor(...args) { super(...args); opens++; retired.push(new WeakRef(this)) }
    close() { closes++; return super.close() }
    createMediaStreamSource(stream) {
      const node=super.createMediaStreamSource(stream)
      const add=node.connect.bind(node), drop=node.disconnect.bind(node)
      let meter
      node.connect = dest => {
        if (dest instanceof AnalyserNode) meters.add(meter=dest)
        else sources.add(node)
        return add(dest)
      }
      node.disconnect = (...args) => {
        if (!args.length || args[0]===meter) meters.delete(meter)
        if (!args.length) sources.delete(node)
        return drop(...args)
      }
      return node
    }
  }
  // Advance only the display timers. Network and media clocks are independent.
  window.setInterval = (fn,delay) => { intervals.set(fn,delay); return fn }
  window.clearInterval = id => intervals.delete(id)
  const second = () => {
    reads=0
    for (const [fn,delay] of intervals) for(let i=delay;i<=1000;i+=delay) fn()
    return reads
  }
  AnalyserNode.prototype.getFloatTimeDomainData = function(out) { reads++; out.fill(.1) }
  window.RTCPeerConnection = class {
    connectionState='connected'
    addTrack(track) {
      peers.add(this)
      this.track=track.clone()
      this.ontrack({track:this.track,receiver:{},transceiver:{mid:'0'}})
      return {}
    }
    async getStats() { return new Map() }
    close() { this.track.stop(); peers.delete(this) }
  }
  const failures=[]
  const voice=createVoice(async()=>({session:9,muted:false}),()=>{},e=>failures.push(e))
  voice.sounds.setVolume(0)
  const audio=audioControls(voice,document.querySelector('dialog'),()=>{},()=>{})
  const members=Array.from({length:8},(_,i)=>({id:i+1,session:i+1,muted:false,channel:1}))
  members[7].session=9
  const report={failures}
  for(let i=0;i<count;i++) {
    await voice.join(1,false,false,false,false,i%2===0)
    voice.update(8,{requested:9,members,signals:[]})
    report.active=second()
    windowState('background')
    windowState('background')
    report.hidden=second()
    report.background=[meters.size,sources.size,peers.size,voice.speaking(1)]
    if (meters.size || sources.size!==7+i%2 || peers.size!==7 || voice.speaking(1)) throw Error('Hidden audio graph')
    if(i===0) {
      // A burst in the tray must reuse the call's output and play just once.
      const start=AudioBufferSourceNode.prototype.start
      let starts=0
      AudioBufferSourceNode.prototype.start=function(...args) {starts++;return start.apply(this,args)}
      voice.sounds.setVolume(42)
      for(let i=0;i<100;i++) audio.mention()
      voice.sounds.setVolume(0)
      AudioBufferSourceNode.prototype.start=start
      if(starts!==1 || opens!==1) throw Error('Mention burst in background')
    }
    windowState('foreground')
    windowState('foreground')
    report.restored=second()
    voice.setVolume(2,0)
    report.muted=second()
    voice.setVolume(2,100)
    if (report.active!==140 || report.hidden!==0 || report.restored!==140 || report.muted!==120)
      throw Error('Meter lifecycle in call '+i)
    if(i===0) {
      // A failed connection remains listed while its contact is in the room.
      const drop=voice.video.drop
      let retired
      voice.video.drop=peer=>{retired=peer;drop(peer)}
      const [pc]=peers
      pc.connectionState='failed'
      pc.onconnectionstatechange()
      voice.video.drop=drop
      if (!retired?.failed || failures.length!==1 || peers.size!==6 || sources.size!==6 ||
          meters.size!==6 || second()!==120) throw Error('Failed peer not detached')
      failures.pop()
      for (const key of ['pc','audio','voiceSender','starting','track','source','output','meter','receiver','soundSlot'])
        if (retired[key]) throw Error('Retained '+key)
      const replacement=members.map(m=>m.id===retired.id ? {...m,session:8} : m)
      voice.update(8,{requested:9,members:replacement,signals:[]})
      if(peers.size!==7 || second()!==140) throw Error('No recovery after rejoin')
    }
    await voice.leave(true)
    // Microphone and tracks must stop synchronously. The audio thread
    // acknowledges its final processing block before context.close().
    if (meters.size || sources.size || peers.size || intervals.size)
      throw Error('Live routes after call '+i)
    for(let tick=0; tick<100 && opens!==closes; tick++) await new Promise(r=>setTimeout(r,8))
    if (meters.size || sources.size || peers.size || intervals.size || opens!==closes)
      throw Error('Resources after call '+i)
  }
  input.stream.getTracks().forEach(t=>t.stop())
  await lab.close()
  URL.revokeObjectURL(module)
  URL.revokeObjectURL(mic)
  return {...report,opens,closes}
}

async function main() {
  const browser=await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM,chromiumSandbox:true,
    args:['--disable-background-networking','--disable-sync','--disable-component-update','--metrics-recording-only',
      '--mute-audio','--autoplay-policy=no-user-gesture-required','--host-resolver-rules=MAP * ~NOTFOUND']})
  try {
    const page=await browser.newPage({serviceWorkers:'block'})
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    await page.route('**/*',route=>{
      const url=route.request().url()
      if(url===origin) return route.fulfill({contentType:'text/html',body:'<!doctype html><div id="videos"></div><dialog></dialog>'})
      const file=url.slice(origin.length)
      if(!url.startsWith(origin) || !/^[a-z0-9-]+\.js$/.test(file)) return route.abort()
      return route.fulfill({path:path.join(__dirname,'../web',file),contentType:'text/javascript'})
    })
    await page.goto(origin)
    const count=process.argv.includes('--stress') ? 512 : 32
    const r=await page.evaluate(calls,count)
    const cdp=await page.context().newCDPSession(page)
    await cdp.send('HeapProfiler.collectGarbage')
    await cdp.send('HeapProfiler.collectGarbage')
    const retained=await page.evaluate(()=>[retired.length,retired.filter(r=>r.deref()).length])
    console.log(count,'calls',r,'audio objects tracked / retained',retained)
    assert.deepEqual(retained,[count*2.5,0])
    assert.deepEqual(errors,[])
    assert.deepEqual(r,{failures:[],active:140,hidden:0,background:[0,8,7,false],restored:140,muted:120,opens:count,closes:count})
  } finally { await browser.close() }
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
