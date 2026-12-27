// Real Opus and Web Audio. Offline rendering only, no input or output devices.
const {chromium} = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const origin = 'http://127.0.0.1:45939/';

async function exercise() {
  const {streamEncoder,streamDecoder} = await import('/streamcodec.js');
  const check = (v,msg) => {if (!v) throw Error(msg);};
  const failures = [];
  const fail = err => failures.push(err.message);
  const delay = () => new Promise(resolve=>setTimeout(resolve,2));
  // Count completed callbacks so each synthetic poll sees a whole batch.
  const nativeEncoder = globalThis.AudioEncoder;
  let encoded = 0;
  globalThis.AudioEncoder = class extends nativeEncoder {
    constructor({output,error}) {
      super({error,output:chunk=>{output(chunk);encoded++;}});
    }
  };
  const encoder = streamEncoder(fail);
  const pcm = n => Int16Array.from({length:1920},(_,i)=>
    Math.round(10000*Math.sin(2*Math.PI*(i%2?913:437)*(960*n+(i>>1))/48000)));
  check(!encoder.push(new Int16Array(960)) && !encoder.take(),'invalid PCM');
  let serial = 0;
  async function encode(count) {
    for (let i=0;i<count;i++) check(encoder.push(pcm(serial++)),'PCM rejected');
    for (let step=0;step<500 && encoded<serial && !failures.length;step++) await delay();
    check(!failures.length,failures.join());
    check(encoded===serial,'encode timeout');
  }
  const packets = [];
  for (const n of [5,4,6,5,5,5]) {
    await encode(n);
    check(encoder.take(5)===null,'ignored byte limit');
    const bytes=encoder.take();
    check(bytes?.[4]===n && bytes.length<=2560 && !encoder.take(),'packet size');
    packets.push(bytes);
  }
  await encode(10);
  await encode(8);
  const latest = encoder.take(520);
  check(latest?.[4]===2 && latest.length<=520 && !encoder.take(),'backlog');
  check(new DataView(latest.buffer).getUint32(0)===serial-1,'stale frames after backlog');
  const long=[];
  for(let i=0;i<10;i++) {
    await encode(10);
    long.push(encoder.take());
  }
  encoder.close();
  globalThis.AudioEncoder = nativeEncoder;
  check(!encoder.push(pcm(0)) && encoder.take()===null,'late encoding');

  const context = new OfflineAudioContext(2,48000,48000);
  const sink = context.createGain();
  sink.connect(context.destination);
  let now=0;
  const starts = [];
  const clock = (context,starts)=>({
    get currentTime(){return now;},
    createBuffer:(...args)=>context.createBuffer(...args),
    createGain:()=>context.createGain(),
    createBufferSource:()=>{
      const src=context.createBufferSource();
      const start=src.start.bind(src);
      src.start=(t,...args)=>{starts.push(t);start(t,...args);};
      return src;
    }
  });
  const decoder = streamDecoder(clock(context,starts),sink,fail);
  const bytes = packets[0];
  for (const invalid of [bytes.slice(0,-1),new Uint8Array(2566),new Uint8Array(0),null,{},bytes.buffer])
    check(!decoder.push(invalid),'invalid envelope');
  for (const [pos,value] of [[4,11],[4,0],[5,1],[10,3]]) {
    const bad=bytes.slice();
    bad[pos]=value;
    check(!decoder.push(bad),'invalid frame');
  }
  for (let i=0;i<packets.length;i++) {
    now=[0,.123,.175,.332,.405,.495][i];
    check(decoder.push(packets[i]),'decoder rejected Opus');
    for (let step=0;step<500 && starts.length<=i && !failures.length;step++) await delay();
    check(!failures.length,failures.join());
    check(starts.length===i+1,'decode timeout');
    if (i) check(Math.abs(starts[i]-starts[i-1]-packets[i-1][4]*.02)<1e-6,'jitter caused a gap');
  }
  const audio = await context.startRendering();
  decoder.close();
  check(!decoder.push(bytes),'late playback');
  const power = (channel,hz,source=audio,first=7200,last=26400)=>{
    const data=source.getChannelData(channel);
    let x=0,y=0;
    for (let i=first;i<last;i++) {
      const angle=2*Math.PI*hz*i/48000;
      x+=data[i]*Math.cos(angle);
      y+=data[i]*Math.sin(angle);
    }
    return 2*Math.hypot(x,y)/(last-first);
  };
  const stereo = [power(0,437),power(1,913),power(0,913),power(1,437)];
  check(stereo[0]>.18 && stereo[1]>.18 && stereo[2]<.05 && stereo[3]<.05,'channel separation '+stereo);
  // Mixed rooms can deliver 200 ms per poll. A late second batch and a
  // timely third must not overflow the 400 ms limit or leave lasting lag.
  const rendered=new OfflineAudioContext(2,48000*2.4,48000);
  const at=[];
  const listener=streamDecoder(clock(rendered,at),rendered.destination,fail);
  for(let i=0;i<long.length;i++) {
    now=i===1 ? .3 : i===2 ? .39 : i*.2;
    const count=at.length;
    if(!listener.push(long[i])) continue;
    for(let step=0;step<500 && count===at.length && !failures.length;step++) await delay();
    check(at.length===count+1,'decode stalled '+failures.join());
  }
  const result=await rendered.startRendering();
  listener.close();
  const left=result.getChannelData(0), right=result.getChannelData(1);
  let gap=0,run=0;
  for(let i=9600;i<96000;i++) {
    run=Math.abs(left[i])+Math.abs(right[i])<1e-5 ? run+1 : 0;
    gap=Math.max(gap,run);
  }
  const stats={batches:at.length,gapMs:Math.round(gap/48),leadMs:Math.round((at.at(-1)-1.8)*1000)};
  check(stats.batches===10 && stats.gapMs<=34 && Math.abs(stats.leadMs-80)<=5,'burst '+JSON.stringify(stats));
  // Measure across every splice, including both independent channels.
  for(const time of at.slice(2)) {
    const first=Math.round((time+.05)*48000);
    const tone=(ch,hz)=>power(ch,hz,result,first,first+4800);
    check(tone(0,437)>.27 && tone(1,913)>.27 && tone(0,913)<.025 && tone(1,437)<.025,'recovery stereo');
    for(const samples of [left,right]) for(let i=first;i<first+4800;i++)
      check(Math.abs(samples[i]-samples[i-1])<.065,'recovery click');
  }
  // An actually lost batch must not be synthesized or repeated.
  const loss=new OfflineAudioContext(2,48000,48000), played=[];
  const missing=streamDecoder(clock(loss,played),loss.destination,fail);
  for(const i of [0,2,3]) {
    now=i*.2;
    const count=played.length;
    check(missing.push(long[i]),'loss rejection');
    for(let n=0;n<500 && count===played.length && !failures.length;n++) await delay();
    check(played.length===count+1,'loss decode');
  }
  const interrupted=await loss.startRendering();
  missing.close();
  check(played.length===3 && played[1]>=.4 && played[1]<.42,'loss recovery');
  for(const channel of [0,1])
    check(!interrupted.getChannelData(channel).subarray(14400,19200).some(Boolean),'replayed lost audio');
  const muted = new OfflineAudioContext(2,24000,48000);
  const stop = streamDecoder(muted,muted.destination,fail);
  check(stop.push(packets[0]),'first packet');
  check(stop.push(packets[1]),'second packet');
  check(stop.push(packets[2]) && stop.push(packets[3]) && !stop.push(packets[4]),'decode backlog');
  await delay();
  stop.close();
  stop.close();
  const silent = await muted.startRendering();
  check(!silent.getChannelData(0).some(Boolean) && !silent.getChannelData(1).some(Boolean),'leaked tail');
  return {stereo,stats,failures};
}

(async()=>{
  const browser = await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM || undefined,
    chromiumSandbox:true,args:['--disable-background-networking','--disable-component-update',
      '--disable-sync','--metrics-recording-only','--disable-breakpad','--no-default-browser-check']});
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror',e=>errors.push(String(e)));
    await page.route('**/*',route=>{
      const url = route.request().url();
      if (url===origin) return route.fulfill({contentType:'text/html',body:'<!doctype html>'});
      if (url===origin+'streamcodec.js') return route.fulfill({path:path.resolve(__dirname,'../web/streamcodec.js')});
      return route.abort();
    });
    await page.goto(origin);
    const {stereo,stats,failures} = await page.evaluate(exercise);
    assert.deepEqual(errors.concat(failures),[]);
    console.log('OK: Opus stereo, jitter, bounds, stop',stereo.map(x=>+x.toFixed(4)),stats);
  } finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
