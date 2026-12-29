// Emit synthetic training features and targets as little-endian float32.
// The clean target follows the same 40 ms delay and FFT as the mixed input.
const {once}=require('node:events')
const {Processor}=require('./train-release.cjs')
const {scene}=require('./train-syllables.cjs')
const speechBands=[220,480,1050,2200,4500,8400]
const rates=[48000,44100,48000,32000,48000,96000,44100,32000]
// The trainer derives six room contrasts from the first 18 log powers.
const inputs=104, width=inputs+10

function collect(index) {
  const rate=rates[index%rates.length]
  globalThis.sampleRate=rate
  globalThis.currentTime=0
  const {input,voice}=scene(rate,index)
  const mic=new Processor({processorOptions:{
    enabled:true,reset:true,automatic:index%5!==1,gain:1,gainDb:0,threshold:-48,
    noise:true,neural:true,tone:'natural',calibrate:index%3!==0
  }})
  const {filter,delay}=mic,net=filter.neural,desk=net.desk,c=desk.continuity
  const {size,window:win}=filter,hop=size/2
  const re=new Float64Array(size),im=new Float64Array(size)
  const frame=new Float32Array(128)
  const rows=new Float32Array(Math.floor(input.length/hop)*width)
  let samples=0
  // Use the live extractor without feeding network predictions back into it.
  c.observe=()=>{
    const at=(samples/hop-1)*width
    if(at<0)return
    rows.set(c.features(net,desk).subarray(0,inputs),at)
    const start=samples-delay.length, target=at+inputs
    let head=0,tail=0
    for(let i=0;i<size;i++){
      const t=i+start
      const x=t>=0 ? voice[t] : 0
      re[i]=x*win[i]
      if(i<hop) head+=x*x
      else tail+=x*x
    }
    im.fill(0)
    filter.fft(-1,re,im)
    let k=1,clean=0,noise=0,best=0,lo=0,loNoise=0
    for(let h=0;h<speechBands.length;h++){
      let v=0,n=0
      for(;k*desk.step<speechBands[h];k++){
        v+=re[k]**2+im[k]**2
        n+=(filter.real[k]-re[k])**2+(filter.imag[k]-im[k])**2
      }
      v*=desk.scale
      n*=desk.scale
      clean+=v
      noise+=n
      const ratio=v/(v+n+1e-8)
      rows[target+1+h]=ratio
      if(h<5)best=Math.max(best,ratio)
      if(h<3){lo+=v;loNoise+=n}
    }
    rows[target]=clean>3.2e-7 && (clean>.055*noise || best>.28) ? 1 : 0
    rows[target+7]=head/hop>2e-6 ? 1 : 0
    rows[target+8]=lo>3e-6 && lo>.65*loNoise ? 1 : 0
    rows[target+9]=tail/hop>2e-6 ? 1 : 0
  }
  for(let i=0;i<input.length;i+=128){
    currentTime=i/rate
    samples=i+128
    mic.process([[input.subarray(i,i+128)]],[[frame]])
  }
  if(!rows.every(Number.isFinite))throw Error('Invalid training data')
  return Buffer.from(rows.buffer)
}

async function emit(start,end) {
  if(!Number.isInteger(start)||!Number.isInteger(end)||start<0||end>7680||start>=end)
    throw Error('Invalid scene range')
  for(let i=start;i<end;i++){
    if(!process.stdout.write(collect(i)))await once(process.stdout,'drain')
  }
}
if(require.main===module){
  emit(Number(process.argv[2]),Number(process.argv[3])).catch(e=>{
    console.error(e.message)
    process.exitCode=1
  })
}
