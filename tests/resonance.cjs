// A key switch clicks first, then the surface rings. Separate the voice,
// the low vibration and the bright strike by projection over each event.
const assert = require('node:assert/strict')
let Mic
globalThis.AudioWorkletProcessor=class {constructor(){this.port={postMessage(){}}}}
globalThis.registerProcessor=(id,ctor)=>{if(id==='mortcord-mic')Mic=ctor}
require('../web/mic.js')
const sine=t=>Math.sin(2*Math.PI*t)

function render(x,automatic=false) {
  globalThis.currentTime=0
  const m=new Mic({processorOptions:{reset:true,enabled:true,noise:true,neural:true,automatic,
    gain:1,gainDb:0,calibrate:false,threshold:-43,tone:'natural'}})
  const y=new Float32Array(x.length)
  for(let i=0;i<x.length;i+=128){
    currentTime=i/sampleRate
    m.process([[x.subarray(i,i+128)]],[[y.subarray(i,i+128)]])
  }
  assert.ok(y.every(Number.isFinite))
  assert.equal(m.delay.length, Math.round(sampleRate*.04))
  const net=m.filter.neural, mask=net.desk.resonance
  assert.ok(mask.bins.every(row=>row.every(Number.isFinite)))
  assert.ok(mask.bed.some(Boolean) && mask.bins.some(row=>row.some(Boolean)))
  // Reset the same instance when muted. Never keep phase or gain across calls.
  m.port.onmessage({data:{enabled:false,noise:true,neural:true}})
  for(const a of [mask.bed,mask.input,mask.gates,mask.scores,...mask.bins]){
    assert.ok(a.every(v=>v===0),'Состояние фильтра после отключения микрофона')
  }
  assert.ok(!mask.age && !mask.impact)
  return y.subarray(m.delay.length)
}

function scene(rate,pitch,base,lag) {
  globalThis.sampleRate=rate
  const n=128*Math.ceil(3.24*rate/128)
  const voice=new Float32Array(n), low=new Float32Array(n), bright=new Float32Array(n)
  let seed=203013+pitch, phase=0
  const rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  for(let i=0;i<n;i++){
    const t=i/rate
    const envelope=Math.max(0,Math.min(1,(t-.52)*42,(2.86-t)*37))*(.68+.29*sine(t*3.1))
    phase+=(pitch+7*sine(1.17*t)+3*sine(4.38*t))/rate
    const v=sine(phase)+.69*sine(2*phase)+.37*sine(4*phase)+.21*sine(7*phase)+.082*sine(13*phase)
    voice[i]=.039*envelope*v+.00045*rand()
  }
  const starts=[]
  for(let k=0;k<15;k++){
    const at=.68+.136*k+.02*rand(), j0=Math.round(rate*at), d=Math.round(rate*(lag+.003*rand()))
    starts.push(j0)
    const f=base+14*rand(), a=.070+.027*rand()
    for(let j=0;j<.091*rate;j++){
      const t=j/rate
      bright[j0+j]=a*(2.1*rand()*Math.exp(-750*t)+.79*sine((2160+23*k)*t)*Math.exp(-128*t))
      low[j0+d+j]=a*Math.min(1,380*t)*Math.exp(-60*t)*(sine(f*t)+.37*sine(2.36*f*t)+.18*sine(377*t))
    }
  }
  const dry=render(voice), out=render(voice.map((x,i)=>x+low[i]+bright[i]))
  let speech=0,kept=0,noise=0,residue=0,drops=0
  for(const at of starts) {
    let xx=0,xy=0,xz=0,zz=0,yz=0
    for(let i=at;i<at+Math.round(rate*.105);i++) {
      const x=dry[i],y=out[i],z=low[i]
      xx+=x*x;xy+=x*y;xz+=x*z;zz+=z*z;yz+=y*z
    }
    const v=xx-xz*xz/zz, h=zz-xz*xz/xx
    assert.ok(v>0 && h>0)
    const carried=xy-yz*xz/zz
    speech+=v;kept+=carried
    noise+=h;residue+=(yz-xy*xz/xx)**2/h
    if(carried<.5*v)drops++
  }
  return {voice:kept/speech,noise:10*Math.log10(residue/noise),drops}
}

// Press and release while a sentence trails off. A short pause must
// remain quiet, and the next word may start on a key release.
function ending(rate,pitch,gap){
  globalThis.sampleRate=rate
  const n=Math.ceil(2.42*rate/128)*128
  const x=new Float32Array(n),noise=new Float32Array(n)
  let seed=28463+pitch,phase=0
  const rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2147483648)-1
  for(let i=0;i<n;i++){
    const t=i/rate
    phase+=(pitch+8*sine(2.81*t)+2*sine(6.99*t))/rate
    const prior=Math.max(0,Math.min(1,(t-.21)*38,(1-t)*8))
    const next=Math.max(0,Math.min(1,(t-1.54)*41,(2.28-t)*24))
    x[i]=.051*(prior+next)*(sine(phase)+.55*sine(phase*2)+.39*sine(phase*5)+.2*sine(phase*9))+.00015*rand()
  }
  for(let index=0;index<8;index++){
    const start=1+gap+.076*index
    const n=Math.round(rate*start)
    for(let j=0;j<rate*.092;j++){
      const t=j/rate, d=Math.max(0,t-.014)
      noise[n+j]+=.23*Math.exp(-790*t)*rand()+.105*sine((815+43*index)*t)*Math.exp(-82*t)+
        .026*(sine(137*d)+.45*sine(325*d))*Math.exp(-67*d)
    }
  }
  const out=render(x.map((v,i)=>v+noise[i]))
  let power=0,top=0,dot=0,ref=0
  for(let i=Math.round(rate);i<1.54*rate;i++){
    power+=out[i]**2
    top+=noise[i]**2
  }
  for(let i=Math.round(rate*1.54);i<1.65*rate;i++){
    dot+=out[i]*x[i]
    ref+=x[i]**2
  }
  assert.ok(dot/ref>.79, 'Потеряно начало слова после стука')
  return 10*Math.log10(power/top+1e-15)
}

for(const rate of [32000,44100,48000,96000]){
  // Start after a partially filled analysis window. A stable pitch must
  // not be mistaken for a switch release and then learnt as background.
  globalThis.sampleRate=rate
  for(const hz of [234,518,940]){
    const x=Float32Array.from({length:128*Math.ceil(.8*rate/128)},
      (_,i)=>i<2048 ? 0 : .18*sine(hz*i/rate))
    const out=render(x,true)
    for(let at=Math.floor(rate*.2);at+.04*rate<out.length;at+=Math.floor(.04*rate)){
      const frame=out.subarray(at,at+.04*rate)
      assert.ok(frame.reduce((sum,v)=>sum+v*v,0)>.0064*frame.length,
        'Пропал устойчивый звук после паузы, '+rate+' / '+hz+' Гц')
    }
  }
  const table=[]
  for(const spec of [[93,153,.004],[115,245,.010],[151,171,.018],[187,116,.026],
    [95,105,.024],[121,176,.019],[159,227,.012],[221,191,.005]]) table.push(scene(rate,...spec))
  const mean=k=>table.reduce((a,r)=>a+r[k],0)/table.length
  const gaps=[ending(rate,107,.01),ending(rate,135,.065),ending(rate,196,.029),ending(rate,245,.04)]
  const pause=gaps.reduce((a,b)=>a+b,0)/gaps.length
  console.log(rate,'Гц, остаток вибрации',mean('noise').toFixed(2),'дБ, речь',mean('voice').toFixed(3),
    'пауза',pause.toFixed(1),'дБ')
  assert.ok(mean('noise') < -4.35, 'Поздняя вибрация клавиши осталась в речи')
  assert.ok(mean('voice') > .947 && table.every(r=>r.voice>.90 && !r.drops), 'Повреждён голос при ударе')
  assert.ok(pause < -23 && Math.max(...gaps)<-20, 'Удары продлили передачу после слова')
}
