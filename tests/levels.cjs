// OfflineAudioContext with synthetic input only. No mic, network or audio output.
const {chromium}=require('playwright-core')
const fs=require('node:fs')
const path=require('node:path')
const assert=require('node:assert/strict')

async function exercise({rate,script}) {
  const url=URL.createObjectURL(new Blob([script],{type:'text/javascript'}))
  const {checkLevel}=await import(url)
  const length=rate*2
  const raw=Float32Array.from({length},(_,i)=>{
    const level=i>=rate*.5 && i<rate ? .92 : .06
    return level*Math.sin(2*Math.PI*320*i/rate)
  })
  async function render(testing,gain) {
    const ctx=new OfflineAudioContext(1,length,rate)
    await ctx.audioWorklet.addModule(url)
    const clip=testing?new Float32Array(length):null
    const node=new AudioWorkletNode(ctx,'mortcord-mic',{processorOptions:{
      reset:true,enabled:true,automatic:false,noise:false,calibrate:false,
      testing,clip,gain,gainDb:20*Math.log10(gain),threshold:-45
    }})
    const source=ctx.createBufferSource()
    source.buffer=ctx.createBuffer(1,length,rate)
    source.buffer.copyToChannel(raw,0)
    source.connect(node).connect(ctx.destination)
    let done
    const result=new Promise(resolve=>{done=resolve})
    node.port.onmessage=({data})=>{if(data.clip) done(data)}
    source.start()
    const output=(await ctx.startRendering()).getChannelData(0)
    if(!testing) return output
    if(output.some(x=>x!==0))throw Error('Проба попала в канал')
    return Promise.race([result,new Promise((_,reject)=>setTimeout(()=>reject(Error('Нет пробы')),3000))])
  }
  const live=await render(false,2), clean=await render(false,.5)
  const {clip,hot}=await render(true,2)
  // Error against the best linear gain on the same waveform. The previous
  // gain stage hard clipped the 2x input at full scale.
  function error(samples) {
    let xx=0,xy=0,yy=0
    for(let i=Math.round(rate*.6);i<rate*.95;i++){
      const x=raw[i], y=samples[i]
      xx+=x*x;xy+=x*y;yy+=y*y
    }
    return Math.sqrt(Math.max(0,1-xy*xy/(xx*yy)))
  }
  const old=error(raw.map(x=>Math.max(-1,Math.min(1,2*x))))
  const max=values=>values.reduce((p,x)=>Math.max(p,Math.abs(x)),0)
  const peak=max(live)
  const before=max(live.subarray(Math.round(rate*.3),Math.round(rate*.45)))
  const after=max(live.subarray(Math.round(rate*1.6)))
  const normal=max(clean.subarray(Math.round(rate*.6),Math.round(rate*.9)))
  const same=live.every((x,i)=>x===clip[i])
  const evaluate=(data,auto=false)=>checkLevel(data,rate,0,{gain:100,calibrate:auto})
  const quiet=new Float32Array(length)
  quiet.set(raw.subarray(0,Math.round(rate*.4)).map(x=>x*.5),rate)
  const tap=new Float32Array(length);tap[200]=1
  const reports=[evaluate(quiet),evaluate(quiet,true),evaluate(tap),evaluate(raw.map(x=>x*.1)),
    checkLevel(clip,rate,hot,{gain:200,calibrate:false})]
  URL.revokeObjectURL(url)
  return {old,now:error(live),peak,before,after,normal,same,hot,reports}
}

async function main(){
  const script=fs.readFileSync(path.resolve(__dirname,'../web/mic.js'),'utf8')
  const browser=await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM||undefined,
    chromiumSandbox:true,args:['--disable-background-networking','--disable-sync','--metrics-recording-only',
      '--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND','--mute-audio']})
  try {
    const page=await browser.newPage({serviceWorkers:'block'})
    const origin='http://127.0.0.1:45939/'
    await page.route('**/*',r=>r.request().url()===origin?
      r.fulfill({contentType:'text/html',body:'<!doctype html><title>Уровень</title>'}):r.abort())
    await page.goto(origin)
    for(const rate of [44100,48000,96000]) {
      const r=await page.evaluate(exercise,{rate,script})
      console.log(rate,'отклонение от синусоиды',r.old.toFixed(5),'→',r.now.toFixed(5),'пик',r.peak.toFixed(4))
      assert.ok(r.old>.19 && r.now<.002 && r.peak>=.89 && r.peak<.901)
      assert.ok(Math.abs(r.before-.12)<.001 && Math.abs(r.after-.12)<.001 && Math.abs(r.normal-.46)<.001)
      assert.ok(r.same && r.hot>rate*.1)
      const [quiet,auto,tap,normal,loud]=r.reports
      assert.equal(quiet.gain,200)
      assert.ok(!auto.gain && !tap.gain && !normal.gain && loud.gain>0 && loud.gain<100)
    }
  } finally {await browser.close()}
}
main().catch(e=>{console.error(e.stack);process.exitCode=1})
