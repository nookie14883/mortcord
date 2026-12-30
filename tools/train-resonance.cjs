// Low-frequency resonance masks. Generate only synthetic, aligned mixtures.
const {once}=require('node:events')
const {Processor}=require('./train-release.cjs')
const {scene}=require('./train-syllables.cjs')
const sine=t=>Math.sin(2*Math.PI*t)
const rates=[48000,44100,48000,32000,48000,96000,44100,48000]
const frames=192,bins=12,width=50
function signals(rate,index){
  let seed=7093+Math.imul(index,189913)
  const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)
  const uniform=(a,b)=>a+(b-a)*rand(),white=()=>2*rand()-1
  const db=(a,b)=>10**(uniform(a,b)/20)
  const {voice,input}=scene(rate,index%2===0 ? (index*797%4537) : 6481+index)
  const n=voice.length
  const keep=rand()<.32 ? 1 : db(-36,-9)
  for(let i=0;i<n;i++)input[i]=keep*(input[i]-voice[i])
  // Clean low voices, moving harmonics, unvoiced attacks and fully clean vowels.
  if(rand()<.48){
    const start=uniform(.02,.56),end=uniform(1.56,2.34),f=uniform(76,268),bend=uniform(1,30)
    const power=db(-42,-21),shift=uniform(1,6),b=uniform(.18,1),c=uniform(.05,.88)
    const upper=uniform(.02,.64),air=uniform(.003,.059), consonants=rand()<.55
    let phase=0,last=0
    for(let i=0;i<n;i++){
      const t=i/rate
      phase+=(f+bend*sine(shift*t)+.013*f*sine(8*t))/rate
      const env=Math.max(0,Math.min(1,40*(t-start),48*(end-t)))*(.68+.32*sine(2.7*t))
      const v=sine(phase)+b*sine(phase*2)+c*sine(phase*3)+upper*sine(phase*5)+.14*sine(phase*10)
      const s=white(),h=consonants ? Math.max(0,Math.min(1,6*sine(3.4*t)-4.8)) : 0
      voice[i]=power*env*((1-h)*v+(air+.31*h)*(s-last*.87))
      last=s
    }
  }
  // Each impact can excite a different low resonance long after the switch.
  if(rand()<.84){
    const desk=rand()<.37,low=uniform(56,desk ? 195 : 327)
    const body=uniform(155,728),click=uniform(810,4240)
    const speed=uniform(.064,.216),level=db(-33,desk ? -5 : -4)
    const tone=desk ? uniform(.45,1.18) : db(-21,-1)
    const bright=desk ? db(-59,-14) : db(-10,4), slope=uniform(17,117)
    const third=uniform(57,239),resonance=uniform(.14,.76),box=uniform(1.5,4.2)
    const delayed=uniform(.001,.028),wide=rand()<.83
    for(let time=uniform(.03,.25);time<2.38;time+=uniform(.69,1.41)*speed*(desk?2:1)){
      for(const lag of [0,uniform(.016,.081)]){
        if(lag && (desk||rand()<.18))continue
        const a=level*uniform(.47,1.35)*(lag ? .61 : 1)
        const first=low*uniform(.89,1.13),second=body*uniform(.81,1.14)
        const decay=slope*uniform(.68,1.72),mid=db(-24,-2)
        const attack=uniform(250,1450),release=uniform(43,310)
        const start=Math.floor(rate*(time+lag))
        const travel=wide ? delayed*uniform(.45,1.57) : 0
        const rise=wide ? uniform(.0006,desk ? .012 : .007) : .0002
        const spread=uniform(.7,1.8), angle=uniform(0,1), boom=uniform(.2,1.3)
        const bump=uniform(-.008,.007)
        const ripple=uniform(.015,.18)
        let last=0
        for(let i=0;i<rate*.18&&start+i<n;i++){
          const t=i/rate,s=white()
          const strike=bright*((s-.7*last)*Math.exp(-attack*t)+.64*sine(click*t)*Math.exp(-release*t))
          // The click and the surface vibration can start at different times.
          const d=Math.max(0,t-travel), e=Math.max(0,t-travel-bump)
          const body=sine(first*d)*Math.exp(-decay*d)+mid*sine(second*d)*Math.exp(-1.57*decay*d)
          const side=resonance*sine(third*e+angle)+.16*sine(box*first*e)
          const ring=tone*boom*(body*Math.min(1,d/rise)+
            Math.min(1,e/rise)*(side+ripple*s)*Math.exp(-decay*spread*e))
          input[start+i]+=a*(strike+ring)
          last=s
        }
      }
    }
  }
  // Independent low notes and sparse harmonics, including strong vowels
  // without clicks, discourage attenuation of voiced onsets.
  if(index%7<2){
    const fundamental=uniform(79,229),mod=uniform(1,6),vibrato=uniform(.55,11)
    const gain=db(-38,-16),onset=uniform(.08,.64),fifth=uniform(.02,.31)
    const h2=uniform(.14,.7),h3=uniform(.1,.96)
    let phase=0
    for(let i=0;i<n;i++){
      const t=i/rate
      phase+=(fundamental+vibrato*sine(mod*t))/rate
      voice[i]=gain*Math.min(1,Math.max(0,80*(t-onset)))*(.74+.26*sine(.72*t))*
        (sine(phase)+h2*sine(phase*2)+h3*sine(phase*3)+fifth*sine(phase*7))
    }
  }
  for(let i=0;i<n;i++)input[i]=Math.min(1,Math.max(-1,input[i]+voice[i]))
  return {voice,input}
}

function collect(index) {
  const rate=rates[index%rates.length]
  globalThis.sampleRate=rate
  globalThis.currentTime=0
  const {voice,input}=signals(rate,index)
  const mic=new Processor({processorOptions:{enabled:true,reset:true,automatic:index%5!==1,
    gain:1,gainDb:0,threshold:-43,noise:true,neural:true,tone:'natural',calibrate:index%3!==0}})
  const {filter,delay}=mic,net=filter.neural,desk=net.desk
  const {size,window:win}=filter,hop=size/2
  const re=new Float64Array(size),im=new Float64Array(size)
  const block=new Float32Array(128),data=new Float32Array(frames*bins*width)
  let samples=0
  const mask=desk.resonance
  mask.apply=()=>{
    const frame=samples/hop-1
    const start=samples-delay.length
    for(let j=0;j<size;j++)re[j]=start+j<0 ? 0 : voice[start+j]*win[j]
    im.fill(0)
    filter.fft(-1,re,im)
    for(let k=0;k<bins;k++){
      const i=(k+Math.floor(index/8))%mask.bins.length
      const at=(k*frames+frame)*width
      data.set(mask.features(net,desk,i),at)
      const v=desk.scale*(re[i]**2+im[i]**2)
      const n=desk.scale*((net.prevRe[i]-re[i])**2+(net.prevIm[i]-im[i])**2)
      data[at+48]=v/(v+n+1e-10)
      data[at+49]=Math.min(5,Math.sqrt((v+n)*1e5))
    }
  }
  for(let i=0;i<frames*hop;i+=128){
    currentTime=i/rate
    samples=i+128
    mic.process([[input.subarray(i,i+128)]],[[block]])
  }
  if(!data.every(Number.isFinite))throw Error('Invalid training data')
  return Buffer.from(data.buffer)
}

async function emit(){
  const [start,stop]=process.argv.slice(2).map(Number)
  if(!Number.isInteger(start)||!Number.isInteger(stop)||start<0||stop<=start||stop>5376)throw Error("Expected a range within 0..5376")
  for(let i=start;i<stop;i++){
    if(!process.stdout.write(collect(i)))await once(process.stdout,'drain')
  }
}
emit().catch(e=>{console.error(e.message);process.exitCode=1})
