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
  encoder.close();
  globalThis.AudioEncoder = nativeEncoder;
  check(!encoder.push(pcm(0)) && encoder.take()===null,'late encoding');

  const context = new OfflineAudioContext(2,48000,48000);
  const sink = context.createGain();
  sink.connect(context.destination);
  let now=0;
  const starts = [];
  const clock = {
    get currentTime(){return now;},
    createBuffer:(...args)=>context.createBuffer(...args),
    createGain:()=>context.createGain(),
    createBufferSource:()=>{
      const src=context.createBufferSource();
      const start=src.start.bind(src);
      src.start=t=>{starts.push(t);start(t);};
      return src;
    }
  };
  const decoder = streamDecoder(clock,sink,fail);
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
  const power = (channel,hz)=>{
    const data=audio.getChannelData(channel);
    let x=0,y=0;
    for (let i=7200;i<26400;i++) {
      const angle=2*Math.PI*hz*i/48000;
      x+=data[i]*Math.cos(angle);
      y+=data[i]*Math.sin(angle);
    }
    return 2*Math.hypot(x,y)/19200;
  };
  const stereo = [power(0,437),power(1,913),power(0,913),power(1,437)];
  check(stereo[0]>.18 && stereo[1]>.18 && stereo[2]<.05 && stereo[3]<.05,'channel separation '+stereo);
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
  return {stereo,failures};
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
    const {stereo,failures} = await page.evaluate(exercise);
    assert.deepEqual(errors.concat(failures),[]);
    console.log('OK: Opus stereo, jitter, bounds, stop',stereo.map(x=>+x.toFixed(4)));
  } finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
