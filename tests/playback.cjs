// Real audio thread with deterministic inputs, no audio devices or external traffic.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const path=require('node:path')
const host='http://127.0.0.1:45939/'

async function check(rate) {
  const url=URL.createObjectURL(await (await fetch('/playback.js')).blob())
  const {playback}=await import(url)
  async function start(ctx) {
    // Let the worklet consume all channel and watch settings before frame 0.
    // Otherwise offline rendering can finish before the second port message.
    const initial=ctx.suspend(0)
    const output=ctx.startRendering()
    await initial
    await ctx.resume()
    return output
  }
  const rms=(samples,from,to)=>{
    let power=0
    for(let i=from;i<to;i++)power+=samples[i]*samples[i]
    return Math.sqrt(power/(to-from))
  }
  async function render(inputs,enabled=true,muteAt=0) {
    const ctx=new OfflineAudioContext(1,rate*2,rate)
    const mix=await playback(ctx,enabled)
    let reference,input
    for(const [amplitude,volume=1,frequency=187,until=2,modulation=.21,offset=0] of inputs) {
      const buffer=ctx.createBuffer(1,rate*2,rate)
      const data=buffer.getChannelData(0)
      reference=data
      for(let i=0;i<rate*until;i++) {
        const phase=2*Math.PI*frequency*i/rate+offset
        const level=typeof amplitude==='function' ? amplitude(i/rate) : amplitude
        data[i]=level*(.79+modulation*Math.sin(2*Math.PI*3*i/rate))*Math.sin(phase)
      }
      const source=ctx.createBufferSource(), gain=ctx.createGain()
      input=gain
      source.buffer=buffer
      gain.gain.value=volume
      source.connect(gain)
      mix.connect(gain,volume)
      source.start()
    }
    const stop=muteAt && ctx.suspend(muteAt)
    const rendering=start(ctx)
    if(stop) {
      await stop
      mix.volume(input,0)
      await ctx.resume()
    }
    const output=await rendering
    const data=output.getChannelData(0)
    let peak=0,attack=0,slope=0,floor=1,error=0
    for(let i=0;i<data.length;i++) {
      peak=Math.max(peak,Math.abs(data[i]))
      if(i>=rate && i<rate*1.05)attack=Math.max(attack,Math.abs(data[i]))
      slope=Math.max(slope,Math.abs(data[i]-(data[i-1]??0)))
      if(inputs.length===1)error=Math.max(error,Math.abs(data[i]-reference[i]))
    }
    for(let i=rate;i<2*rate;i+=rate/50)floor=Math.min(floor,rms(data,i,i+rate/50))
    mix.close()
    return {peak,attack,slope,floor,error,rms:rms(data,rate,2*rate),tail:rms(data,rate*1.5,rate*2)}
  }
  const quiet=await render([[.035]]), loud=await render([[.62]]), normal=await render([[.16]])
  const oldQuiet=await render([[.035]],false),oldLoud=await render([[.62]],false)
  const neutral=await render([[.16]],false), half=await render([[.035,.5]])
  const noise=await render([[.002]])
  const fan=await render([[.035,1,160,2,0]])
  const group=Array.from({length:7},(_,i)=>[.6,2,160+40*i,1.5])
  const chorus=await render(group), limit=await render(group,false)
  const mute=await render([[.6,0]])
  const phrase=t=>t<1 ? .035 : .98
  const shout=await render([[phrase]]), join=await render([[.98,1,187,2,.21,Math.PI/2]])
  const halfShout=await render([[phrase,.5]]), twiceShout=await render([[phrase,2]])
  const sudden=await render([[phrase,1,187,2,.21,Math.PI/2]])
  const late=await render([[t=>t<115/rate ? 0 : .98,1,187,2,.21,Math.PI/2-2*Math.PI*187*115/rate]])
  const silenced=await render([[phrase]],true,1.1)
  // One short click, two syllables separated by a breath, then silence.
  // The detector must release even after every input has disconnected.
  const ctx=new OfflineAudioContext(1,rate*2,rate)
  const mix=await playback(ctx,false), transitions=[]
  const source=ctx.createBufferSource(), gain=ctx.createGain()
  source.buffer=ctx.createBuffer(1,rate,rate)
  const wave=source.buffer.getChannelData(0)
  wave[Math.round(.1*rate)]=.8
  for(let i=0;i<rate;i++){
    const t=i/rate
    wave[i]+=(t>.42 && t<.55 || t>.73 ? .08 : .001)*Math.sin(2*Math.PI*180*t)
  }
  source.connect(gain)
  mix.connect(gain,1)
  let done, timeout
  const released=new Promise(resolve=>{done=resolve})
  mix.observe(value=>{
    transitions.push(value)
    if(value===false) done()
  })
  source.start()
  await start(ctx)
  // Rendering and MessagePort delivery use different task queues. Wait for
  // the actual release event even if other audio tests occupy the UI thread.
  await Promise.race([released,new Promise(resolve=>{timeout=setTimeout(resolve,2000)})])
  clearTimeout(timeout)
  mix.close()
  URL.revokeObjectURL(url)
  return {transitions,quiet:quiet.rms,loud:loud.rms,normal:normal.rms,oldQuiet:oldQuiet.rms,oldLoud:oldLoud.rms,
    manual:half.rms/quiet.rms, neutral:neutral.rms,noise:noise.rms,fan:fan.rms,mute:mute.peak,chorus,limit,
    shout,join,halfShout,twiceShout,sudden,late,silenced,clean:normal.error,manualError:neutral.error}
}

async function main(){
  const browser=await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM||undefined,
    chromiumSandbox:true,args:['--disable-background-networking','--disable-sync','--metrics-recording-only',
      '--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND']})
  try {
    const page=await browser.newPage({serviceWorkers:'block'})
    const errors=[]
    page.on('pageerror',e=>errors.push(e.name))
    await page.route('**/*',route=>{
      const url=route.request().url()
      if(url===host)return route.fulfill({contentType:'text/html',body:'<!doctype html><title>Громкость</title>'})
      if(url===host+'playback.js')return route.fulfill({contentType:'text/javascript',
        path:path.resolve(__dirname,'../web/playback.js')})
      errors.push('Внешний запрос')
      return route.abort()
    })
    await page.goto(host)
    for(const rate of [44100,48000,96000]) {
      const r=await page.evaluate(check,rate)
      const db=x=>(20*Math.log10(x)).toFixed(1)
      console.log(rate,'разница',db(r.oldLoud/r.oldQuiet),'→',db(r.loud/r.quiet),'дБ, пик группы',r.chorus.peak.toFixed(3))
      console.log('Крик: пик',r.shout.attack.toFixed(3),'шаг',r.shout.slope.toFixed(3),'мин. RMS',r.shout.floor.toFixed(3),
        'подключение: пик',r.join.peak.toFixed(3),'шаг',r.join.slope.toFixed(3))
      console.log('Шаг при резком переходе', r.sudden.slope.toFixed(3), 'поздний вход',r.late.slope.toFixed(3),'чистый',r.clean)
      assert.equal(r.clean,0)
      assert.equal(r.manualError,0)
      assert.deepEqual(r.transitions,[true,false])
      assert.equal(r.silenced.tail,0)
      for(const row of [r.shout,r.join,r.sudden,r.late]){
        assert.ok(row.peak<=.301 && row.floor>.08 && row.slope<.05)
      }
      assert.ok(Math.abs(r.halfShout.attack/r.shout.attack-.5)<.01)
      assert.ok(Math.abs(r.twiceShout.attack/r.shout.attack-2)<.01)
      assert.ok(r.quiet>r.oldQuiet*1.65 && r.loud<r.oldLoud*.55)
      assert.ok(Math.abs(r.manual-.5)<.01)
      assert.ok(r.normal>.08 && Math.abs(r.normal-r.neutral)<.001)
      assert.ok(r.noise<.0013 && r.mute===0 && Math.abs(r.fan-.035*.79/Math.SQRT2)<.0001)
      for(const row of [r.chorus,r.limit]) {
        assert.ok(row.peak>.85 && row.peak<=.901)
        assert.equal(row.tail,0)
      }
    }
    assert.deepEqual(errors,[])
  } finally {await browser.close()}
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
