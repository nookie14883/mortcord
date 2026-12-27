// Real audio thread with deterministic inputs, no audio devices or external traffic.
const {chromium}=require('playwright-core')
const assert=require('node:assert/strict')
const path=require('node:path')
const host='http://127.0.0.1:45939/'

async function check(rate) {
  const url=URL.createObjectURL(await (await fetch('/playback.js')).blob())
  const {playback}=await import(url)
  const rms=(samples,from,to)=>{
    let power=0
    for(let i=from;i<to;i++)power+=samples[i]*samples[i]
    return Math.sqrt(power/(to-from))
  }
  async function render(inputs,enabled=true) {
    const ctx=new OfflineAudioContext(1,rate*2,rate)
    const mix=await playback(ctx,enabled)
    for(const [amplitude,volume=1,frequency=187,until=2,modulation=.21] of inputs) {
      const buffer=ctx.createBuffer(1,rate*2,rate)
      const data=buffer.getChannelData(0)
      for(let i=0;i<rate*until;i++) {
        const phase=2*Math.PI*frequency*i/rate
        data[i]=amplitude*(.79+modulation*Math.sin(2*Math.PI*3*i/rate))*Math.sin(phase)
      }
      const source=ctx.createBufferSource(), gain=ctx.createGain()
      source.buffer=buffer
      gain.gain.value=volume
      source.connect(gain)
      mix.connect(gain,volume)
      source.start()
    }
    const output=await ctx.startRendering()
    const data=output.getChannelData(0)
    let peak=0
    for(const value of data)peak=Math.max(peak,Math.abs(value))
    mix.close()
    return {peak,rms:rms(data,rate,2*rate),tail:rms(data,rate*1.5,rate*2)}
  }
  const quiet=await render([[.035]]), loud=await render([[.62]]), normal=await render([[.16]])
  const oldQuiet=await render([[.035]],false),oldLoud=await render([[.62]],false)
  const neutral=await render([[.16]],false), half=await render([[.035,.5]])
  const noise=await render([[.002]])
  const fan=await render([[.035,1,160,2,0]])
  const group=Array.from({length:7},(_,i)=>[.6,2,160+40*i,1.5])
  const chorus=await render(group), limit=await render(group,false)
  const mute=await render([[.6,0]])
  URL.revokeObjectURL(url)
  return {quiet:quiet.rms,loud:loud.rms,normal:normal.rms,oldQuiet:oldQuiet.rms,oldLoud:oldLoud.rms,
    manual:half.rms/quiet.rms, neutral:neutral.rms,noise:noise.rms,fan:fan.rms,mute:mute.peak,chorus,limit}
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
