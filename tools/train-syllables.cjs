// Synthetic vocal tract, room, keyboard and mouse. No microphones or files.
const {mixture}=require('./train-release.cjs')
const {disturbance}=require('../tests/quiet.cjs')
const tau=2*Math.PI
const sin=t=>Math.sin(t*tau)
const clamp=x=>Math.max(-1,Math.min(1,x))

function scene(rate,index) {
  let seed=13751+Math.imul(index,17204377)
  const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)
  const between=(a,b)=>a+(b-a)*rand(), white=()=>2*rand()-1
  const db=(a,b)=>10**(between(a,b)/20)
  const n=128*Math.round(rate*2.4/128)
  const voice=new Float32Array(n), noise=new Float32Array(n)
  function resonator(hz,width) {
    const r=Math.exp(-Math.PI*width/rate), a=2*r*Math.cos(tau*hz/rate), b=r*r
    let y=0,z=0
    return x=>{const t=(1-r)*x+a*y-b*z;z=y;y=t;return t}
  }
  function normalize(data,target) {
    let sum=0
    for(const x of data) sum+=x*x
    const gain=target/Math.sqrt(sum/n+1e-12)
    for(let i=0;i<n;i++)data[i]*=gain
  }
  function room(data) {
    const d=Math.floor(between(.001,.022)*rate), a=between(-.45,.63)
    const e=Math.floor(between(.021,.077)*rate), b=between(-.16,.27)
    const cut=between(.23,.99), hi=between(-.19,.69)
    let slow=0,bass=0
    for(let i=0;i<n;i++){
      const y=data[i]+(i>=d ? a*data[i-d] : 0)+(i>=e ? b*data[i-e] : 0)
      slow+=cut*(y-slow)
      bass+=.049*(slow-bass)
      data[i]=slow-hi*bass
    }
  }
  // The second family uses breathier speech, two room responses and
  // fans that overlap the fundamental and first formant.
  const diffuse=index>=4608
  const quiet=rand()<(diffuse ? .195 : .28)
  const alt=rand()<.27 ? mixture(rate,seed+3093,index%6) : null
  if(!quiet) {
    if(alt && !diffuse && rand()<.88)voice.set(alt.voice)
    else {
      const base=rand()<(diffuse ? .80 : .56) ? between(82,158) : between(155,296)
      const pitch=between(1,5), wobble=between(.015,.17), opening=between(.32,.72)
      const breath=between(.001,.049), jitter=between(0,.078)
      let phase=0, drift=0, prev=0
      const softness=diffuse ? between(.22,.91) : 0
      for(let t=between(.04,diffuse ? 1.25 : .72);t<2.36;){
        const length=between(.091,.38), level=db(-11,4)
        const f0=between(.82,1.15)*base, bend=between(-.14,.19)
        const f1=resonator(between(235,862),between(55,198))
        const f2=resonator(between(890,2480),between(75,211))
        const f3=resonator(between(2450,3870),between(114,342))
        const hiss=resonator(between(2000,7160),between(420,2120))
        const body=between(.16,1.28), mouth=between(.18,1.43), edge=between(.06,.51)
        const head=rand()<.59 ? between(.018,.115) : 0, tail=rand()<.37 ? between(.019,.083) : 0
        const attack=between(.002,.039), release=between(.009,.089), fricative=db(-26,-11)
        const root=diffuse ? resonator(between(128,330),between(83,192)) : null
        const low=diffuse ? resonator(between(300,610),between(80,244)) : null
        const airGain=diffuse ? db(-23,-6) : 0
        const wet=diffuse ? between(.18,.68) : 0
        for(let i=Math.floor(t*rate);i<Math.min(n,(t+length)*rate);i++){
          const u=i/rate-t,l=length-u, s=white()
          const hz=f0*(1+wobble*sin(pitch*i/rate)+bend*u/length+drift)
          phase+=hz/rate
          if(phase>=1){phase--;drift=white()*jitter}
          const cycle=phase/opening
          const pulse=cycle<1 ? Math.sin(Math.PI*cycle)*sin(cycle) : 0
          const signal=pulse+breath*s
          let vowel=body*signal+2.9*f1(signal)+mouth*f2(signal-prev*.91)+edge*f3(signal-prev)
          if(diffuse){
            const src=wet*pulse+(s-.2*prev)
            const throat=2.3*root(src)+1.9*low(src)+airGain*hiss(src)
            vowel=(1-softness)*.55*vowel+softness*throat
          }
          prev=signal
          const air=fricative*(hiss(s)+.13*s)
          const h=Math.min(1,Math.max(0,(head-u)/.012,(tail-l)/.012))
          voice[i]=level*Math.max(0,Math.min(1,u/attack,l/release))*((1-h)*vowel+h*air)
        }
        t+=length+between(.001,rand()<.31 ? .35 : .068)
      }
    }
    room(voice)
    if(diffuse)room(voice)
    normalize(voice,diffuse ? db(-39,-23) : db(-43,-18))
  }
  const kinds=['keys','click','rapid','quiet','desk','cloth','pad','paper','scrape','hum']
  if(alt && rand()<.72) noise.set(alt.noise)
  if(rand()<.32) {
    const s=disturbance(rate,kinds[(rand()*kinds.length)|0],seed,2.4)
    const mix=db(-16,4)
    for(let i=0;i<n;i++)noise[i]+=mix*s[i]
  }
  // Motor, broadband fan and fabric.
  const hum=between(62,384), tone=db(-75,-36), air=db(-78,-55)
  const vent=resonator(between(103,345),between(56,240)), floor=db(-51,-17)
  const flutter=between(.12,2.3), rough=rand()<.28 ? db(-56,-23) : 0
  const cloth=resonator(between(270,5421),between(510,1400))
  let last=0,smooth=0
  for(let i=0;i<n;i++){
    const t=i/rate,s=white()
    smooth+=.12*(s-smooth)
    const p=t*hum+.35*sin(t*flutter)
    const amp=rough*Math.max(0,sin(t*2.44)+.3*sin(t*19.7))
    noise[i]+=tone*(sin(p)+.29*sin(2*p))+floor*(vent(s)+.043*smooth)+air*s+amp*(cloth(s)+.21*(s-last))
    last=s
  }
  // Paired switch strikes with independent attack and ringing.
  if(rand()<.86) {
    const desk=rand()<.13,key=rand()<.61, speed=between(.05,.22)
    const level=db(-33,-4),centre=desk ? between(65,230) : key ? between(430,2610) : between(1905,6459)
    const dry=desk ? .045 : between(.07,.88)
    const mid=desk ? between(115,572) : between(645,3636)
    const resonance=desk ? between(20,70) : key ? between(52,181) : between(144,708)
    const bass=desk ? between(55,132) : between(167,540)
    const low=desk ? .56 : db(-32,-12)
    const shift=between(.11,.88)
    for(let t=between(.014,.18);t<2.4;t+=between(.68,1.35)*(desk ? .3 : speed)){
      for(const dt of [0,between(.023,.154)]){
        if(dt&&desk)continue
        const k0=Math.round((t+dt)*rate)
        const hz=centre*between(.73,1.34), snap=between(2900,12500)
        const r=between(.12,.8), body=db(-22,-5), tilt=between(.24,1.02)
        const a=level*between(.52,1.36)*(dt ? between(.23,1.1) : 1)
        const decay=between(370,1450)
        last=0
        for(let j=0;j<.136*rate&&j+k0<n;j++){
          const u=j/rate,s=white()
          const hit=dry*((s-last*tilt)*Math.exp(-u*decay)+body*sin(snap*u)*Math.exp(-u*315))
          const ring=.53*sin(hz*u)*Math.exp(-u*resonance)+r*sin(mid*u)*Math.exp(-u*resonance*.82)
          const tap=low*sin(bass*u)*Math.exp(-u*64)
          noise[k0+j]+=a*(hit+ring+tap+shift*.22*s*Math.exp(-u*107))
          last=s
        }
      }
    }
  }
  if(diffuse) {
    // Steady narrow fans, mechanical resonance and close broadband floor.
    const hz=between(85,392), width=between(17,220)
    const hum=resonator(hz,width),low=resonator(between(165,585),between(39,161))
    const drive=db(-30,-3),vent=db(-30,-3)
    const stationary=db(-61,-42)
    for(let i=0;i<n;i++){
      const s=white()
      noise[i]+=drive*hum(s)+vent*.42*low(s)+stationary*s
    }
  }
  room(noise)
  normalize(noise,diffuse ? db(-49,quiet ? -21 : -29) : db(-54,quiet ? -13 : -22))
  const input=new Float32Array(n)
  for(let i=0;i<n;i++){
    voice[i]=clamp(voice[i])
    input[i]=clamp(voice[i]+noise[i])
  }
  return {voice,input}
}
module.exports={scene}
