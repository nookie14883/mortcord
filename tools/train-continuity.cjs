// Generate labelled examples only from local synthetic sources.
const {mixture,Processor}=require('./train-release.cjs')
const {disturbance}=require('../tests/quiet.cjs')

const kinds=['keys','click','rapid','desk','quiet','pad','cloth','paper','scrape','hum']
const rates=[48000,44100,48000,32000,48000,96000,44100,32000]
const bands=[220,480,1050,2200,4500,8400]
function features(index,seed,rate){
  globalThis.sampleRate=rate
  globalThis.currentTime=0
  const next=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)
  const db=(lo,hi)=>10**((lo+next()*(hi-lo))/20)
  const {voice,noise}=mixture(rate,seed,index%6)
  const width=voice.length, quiet=index%5<2
  const mix=next(), kind=kinds[Math.floor(next()*kinds.length)]
  const keys=disturbance(rate,kind,seed^197361,2.4)
  const tap=mix<.25?0:db(-15,quiet?18:6), room=mix>.75?0:db(-12,2)
  const level=quiet?0:db(-5,4), low=.72*next(), first=.5*next()
  const delay=Math.round(rate*(.002+.018*next()))
  const echo=next()*.38, breath=next()*.12
  let air=0,roomTone=0,body=0
  const x=new Float32Array(width)
  for(let i=0;i<width;i++){
    const sample=level*voice[i]
    air=.62*air+.38*(next()-.5)
    body=low*body+(1-low)*sample
    voice[i]=Math.max(-1,Math.min(1,body+breath*body*air+(i>=delay?echo*voice[i-delay]:0)))
    roomTone=first*roomTone+(1-first)*(tap*keys[i]+room*noise[i])
    x[i]=Math.max(-1,Math.min(1,voice[i]+roomTone))
  }
  const mic=new Processor({processorOptions:{enabled:true,reset:true,automatic:true,gain:1,gainDb:0,
    threshold:-48,noise:true,neural:true,tone:'natural',calibrate:index%3!==0}})
  const {filter,delay:ring}=mic, n=filter.neural,d=n.desk
  const size=filter.size,hop=size/2,win=filter.window
  const re=new Float64Array(size),im=new Float64Array(size)
  const frame=new Float32Array(128)
  const rows=new Float32Array(Math.floor(width/hop)*73)
  let start=0
  // Read exactly the online features before the new mask. Disable this
  // model's inference during data generation to avoid a feedback loop.
  d.continuity.observe=()=>{
    const row=(start/hop-1)*73
    if(row>=0){
      rows.set(d.continuity.features(n,d),row)
      // Align the clean voice with the oldest samples in the delay ring.
      for(let i=0;i<size;i++){
        const j=start-ring.length+i
        re[i]=(j>=0?voice[j]:0)*win[i]
      }
      im.fill(0)
      filter.fft(-1,re,im)
      let k=1, v=0, b=0, best=0
      for(let h=0;h<bands.length;h++){
        let clean=0,background=0
        for(;k*d.step<bands[h];k++){
          clean+=re[k]**2+im[k]**2
          background+=(filter.real[k]-re[k])**2+(filter.imag[k]-im[k])**2
        }
        clean*=d.scale
        background*=d.scale
        v+=clean;b+=background
        const ratio=clean/(clean+background+1e-8)
        rows[row+67+h]=ratio
        if(h<5)best=Math.max(best,ratio)
      }
      // A single clear band also counts when a loud click dominates the mix.
      rows[row+66]=v>2e-7 && (v>.045*b||best>.26)?1:0
    }
  }
  for(let i=0;i<x.length;i+=128){
    currentTime=i/rate
    start=i+128
    mic.process([[x.subarray(i,i+128)]],[[frame]])
  }
  return Buffer.from(rows.buffer)
}
for(let i=0;i<1760;i++)process.stdout.write(features(i,418317+Math.imul(i,178037),rates[i%rates.length]))
