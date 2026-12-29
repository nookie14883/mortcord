// Synthetic speech over mouse clicks and room sounds. Extract the same
// features as the live worklet. No input devices, recordings or network.
let Processor
globalThis.AudioWorkletProcessor=class {constructor(){this.port={postMessage(){}}}}
globalThis.registerProcessor=(name,ctor)=>{if(name==='mortcord-mic')Processor=ctor}
require('../web/mic.js')

const wave=t=>Math.sin(2*Math.PI*t)
function mixture(rate,seed,kind) {
  const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)
  const between=(a,b)=>a+(b-a)*rand(), white=()=>2*rand()-1
  const amp=(a,b)=>10**(between(a,b)/20)
  const n=128*Math.round(rate*2.4/128)
  const voice=new Float32Array(n), noise=new Float32Array(n)
  const low=between(.88,.994), pink=between(.35,.93), base=between(65,320), wobble=between(1,21)
  const floor=amp(-68,-24), motor=amp(-74,-34), air=amp(-79,-43), pitch=between(78,316)
  const rustle=amp(-62,-19), wind=amp(-52,-23)
  let bass=0,room=0,prev=0,fast=0,h=0
  for(let i=0;i<n;i++){
    const t=i/rate, s=white()
    bass+= (1-low)*(white()-bass)
    room+= (1-pink)*(s-room)
    const texture=Math.max(0,wave(1.83*t))*(.65+.28*wave(73*t)+.21*wave(17*t))
    const hum=t*base+.16*wave(t*wobble)
    noise[i]=bass*floor+room*floor*.16+motor*(wave(hum)+.21*wave(hum*2))+s*air
    if(kind===2||kind===4)noise[i]+=rustle*texture*(.55*room+.24*white()+.12*(s-prev))
    if(kind===3||kind===5)noise[i]+=wind*texture*(bass+.06*room)
    prev=s
  }
  if(kind===0 || kind===5) {
    // Distant narrowband fan behind the mouse. No external samples.
    let s=0,r=0
    const cut=between(.012,.064),level=amp(-52,-14)
    for(let i=0;i<n;i++){
      s+=cut*(white()-s)
      r+=cut*(s-r)
      noise[i]=.07*noise[i]+level*(r+.12*s+.008*white())
    }
  }
  const sharp=between(.4,1.15),roomGain=amp(-11,2)
  for(let t=between(.03,.22);t<2.34;t+=between(.074,.36)) {
    const desk=kind===3||rand()<.10
    const key=kind===1||rand()<.18
    const level=amp(-37,-4)
    for(const lag of [0,between(.026,.17)]) {
      if(lag&&desk)continue
      const at=Math.round((t+lag)*rate), gain=lag?level*between(.2,1.22):level
      const pitch=desk?between(70,215):key?between(350,1950):between(1520,10600)
      const mid=between(370,1550), snap=between(2700,12000)
      const decay=desk?between(22,74):key?between(60,227):between(116,830)
      const relax=between(230,1520), length=between(84,420)
      const ring=desk? .33:between(.012,.37),body=between(.03,.8)
      const dry=desk?between(.01,.16):between(.27,1.72)
      const pop=desk? .01:between(.07,.9),bounce=Math.round(between(.001,.012)*rate)
      prev=0
      for(let k=0;k<.073*rate&&at+k<n;k++) {
        const d=k/rate,s=white()
        const hit=body*wave(pitch*d)*Math.exp(-d*decay)+.25*pop*wave(snap*d)*Math.exp(-d*length)+
          ring*wave(mid*d)*Math.exp(-d*95)+dry*(s-sharp*prev)*Math.exp(-d*relax)
        noise[at+k]+=gain*hit
        if(at+k+bounce<n)noise[at+k+bounce]+=.31*gain*roomGain*hit
        prev=s
      }
    }
  }
  // Pitch drift, moving formants, fricatives before and after vowels.
  const harmonics=Array.from({length:19},(_,k)=>({
    k:k+1,phase:rand(),gain:between(.22,1.55)/(k+1),
  }))
  const level=amp(-40,-9), bright=between(.021,.24), drift=between(2,45)
  const fricative=between(.09,.68)
  let phase=0
  for(let start=between(.04,.35);start<2.3;){
    const end=start+between(.065,.49), strength=level*between(.44,1.33)
    const head=rand()<.47?between(.024,.133):0,tail=rand()<.35?between(.015,.146):0
    const form=between(247,967),mouth=between(935,2590), rush=between(.12,.83)
    const attack=between(.002,.043),release=between(.008,.052)
    const lone=rand()<.135
    for(let i=Math.floor(start*rate);i<Math.min(n,end*rate);i++){
      const t=i/rate, age=t-start, left=end-t
      const pitchNow=pitch+drift*wave(1.72*t)+7*wave(3.71*t)
      phase+=pitchNow/rate
      let tone=0
      for(const p of harmonics){
        const a=(pitchNow*p.k-form-107*wave(t*3.4))/180
        const b=(pitchNow*p.k-mouth)/370
        tone+=wave(p.k*phase+p.phase)*p.gain*(.31+3.2/(1+a*a)+1.21/(1+b*b))
      }
      const s=white()
      fast+=rush*(s-fast)
      h+=.17*(s-h)
      const air=fricative>.50?(s-prev)*.55:.82*(fast-h)+.12*(s-prev)
      prev=s
      const breath=lone?1:Math.min(1,Math.max(0,(head-age)/.017,(tail-left)/.02))
      const shape=Math.max(0,Math.min(1,age/attack,left/release))
      if(head>.094 && age<head*.8) tone=0
      voice[i]=strength*shape*((1-breath)*(tone+bright*air)+breath*fricative*air)
    }
    start=end+between(.034,.32)
  }
  let v=0,r=0
  const cutoff=between(.52,1)
  for(let i=0;i<n;i++){
    v+=cutoff*(voice[i]-v);r+=cutoff*(noise[i]-r)
    voice[i]=v;noise[i]=r
  }
  return {voice,noise}
}

function features(seed,rate,index) {
  globalThis.sampleRate=rate
  globalThis.currentTime=0
  const {voice,noise}=mixture(rate,seed,index%6)
  const source=voice.map((v,i)=>Math.min(1,Math.max(-1,v+noise[i])))
  const opts={enabled:true,reset:true,automatic:true,gain:1,gainDb:0,threshold:-52,
    noise:true,neural:true,calibrate:index%3!==0,tone:'natural'}
  const mic=new Processor({processorOptions:opts})
  const guard=mic.filter.neural.desk.guard, check=guard.qualifies.bind(guard)
  const out=new Float32Array(128)
  let start=0
  const rows=[]
  guard.qualifies=(net,score)=>{
    let a=0,b=0
    const next=Math.min(voice.length,start+net.size/2)
    if(start>0){
      for(let i=start;i<next;i++){
        a+=voice[i]**2
        b+=noise[i]**2
      }
      const voiced=a>=(next-start)*2e-8&&a>.025*b
      // Skip ambiguous, nearly inaudible targets and use the very
      // features just computed by the worklet, before it updates the gate.
      if(voiced||a<1e-10)rows.push(...guard.edge,+voiced)
    } else {
      // The zero-padded lead-in is not part of the labelled mixture.
      guard.edge.fill(0)
      guard.initialized=false
    }
    return check(net,score)
  }
  for(let j=0;j<source.length;j+=128){
    currentTime=j/rate
    start=j+128-mic.delay.length
    mic.process([[source.subarray(j,j+128)]],[[out]])
  }
  return Buffer.from(new Float32Array(rows).buffer)
}

module.exports={mixture,Processor}

if(require.main===module) {
  const rates=[48000,44100,48000,32000,48000,96000,44100]
  for(let i=0;i<1080;i++) {
    process.stdout.write(features(92158137+Math.imul(13170299,i),rates[i%rates.length],i))
  }
}
