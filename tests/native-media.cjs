// Exercise the desktop protocol with synthetic pixels. Never use real devices.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');
const root = path.resolve(__dirname,'..');
const origin = 'http://127.0.0.1:45939/';

(async()=>{
  const browser = await chromium.launch({executablePath:process.env.MORTCORD_CHROMIUM || undefined,
    chromiumSandbox:true,args:['--disable-background-networking','--disable-component-update',
      '--disable-sync','--metrics-recording-only','--disable-breakpad','--no-default-browser-check']});
  try {
    const page = await browser.newPage({viewport:{width:550,height:340}});
    const errors = [];
    page.on('pageerror',e=>errors.push(String(e)));
    await page.route('**/*',route=>{
      const url = route.request().url();
      if (url===origin) return route.fulfill({contentType:'text/html',
        body:'<!doctype html><meta charset=utf-8><link href="style.css" rel="stylesheet"><link href="video.css" rel="stylesheet"><body>'});
      const name = url.slice(origin.length);
      const assets = ['native-media.js','icons.js','style.css','video.css','video.js','viewer.js','audio.js','screencodec.js','streamsound.js','streamcodec.js'];
      if (!url.startsWith(origin) || !assets.includes(name)) return route.abort();
      return route.fulfill({path:path.join(root,'web',name)});
    });
    await page.goto(origin);
    await page.evaluate(async()=>{
      const bridge = new EventTarget();
      window.chrome ??= {};
      window.chrome.webview = bridge;
      window.messages = [];
      window.released = [];
      bridge.postMessage = data=>messages.push(data);
      bridge.releaseBuffer = b=>released.push(b.byteLength);
      window.signal = data=>bridge.dispatchEvent(new MessageEvent('message',{data}));
      window.buffer = (id,generation,size=16)=>{
        const pixels = new Uint8Array(size*size*4);
        for(let i=0;i<pixels.length;i+=4) pixels.set([40,90,200,255],i);
        bridge.dispatchEvent(Object.assign(new Event('sharedbufferreceived'),{
          additionalData:{kind:'mortcord-screen',id,generation},getBuffer:()=>pixels.buffer
        }));
      };
      window.media = await import('./native-media.js');
      if(messages.shift()!=='screen:capabilities') throw Error('capability probe');
      signal('access:ask:1:mic');
    });
    const dialog = page.locator('dialog[open]');
    assert.match(await dialog.innerText(),/Доступ к микрофону/);
    assert.doesNotMatch(await dialog.innerText(),/127\.|localhost|http:/);
    const preview = process.argv.includes('--preview') && fs.mkdtempSync(path.join(root,'target','media-preview-'));
    if (preview) {
      console.log(preview);
      await page.screenshot({path:path.join(preview,'mic.png'),animations:'disabled'});
    }
    await page.evaluate(()=>{
      signal('access:ask:2:camera');
      signal('access:close:2');
      document.querySelector('.device-access .primary').click();
    });
    assert.deepEqual(await page.evaluate(()=>messages),['access:reply:2:deny']);
    await page.getByRole('button',{name:'Разрешить'}).click();
    await page.setViewportSize({width:320,height:380});
    await page.evaluate(()=>{
      document.documentElement.dataset.theme='white';
      signal('access:ask:3:camera');
    });
    assert.match(await dialog.innerText(),/Доступ к камере/);
    assert.ok(await dialog.evaluate(el=>el.scrollWidth===el.clientWidth && el.scrollHeight===el.clientHeight));
    if (preview) await page.screenshot({path:path.join(preview,'camera.png'),animations:'disabled'});
    await page.keyboard.press('Escape');
    await page.evaluate(()=>{signal('access:ask:4:camera');signal('access:close:4');});
    assert.equal(await dialog.count(),0);
    assert.deepEqual(await page.evaluate(()=>messages.splice(0)),['access:reply:2:deny','access:reply:1:allow','access:reply:3:deny']);
    await page.evaluate(()=>{
      signal('access:ask:5:camera');
      signal('window:background');
      signal('access:ask:6:mic');
      signal('window:foreground');
    });
    assert.equal(await dialog.count(),0);
    assert.deepEqual(await page.evaluate(()=>messages.splice(0)),['access:reply:5:deny','access:reply:6:deny']);
    await page.evaluate(()=>signal('access:ask:7:mic'));
    await page.getByRole('button',{name:'Разрешить'}).click();
    assert.deepEqual(await page.evaluate(()=>messages.splice(0)),['access:reply:7:allow']);
    const result = await page.evaluate(async()=>{
      const settings = {width:1280,height:720,fps:30};
      const start = media.nativeScreen(settings);
      signal('screen:frame:1:1:1:16:16');
      buffer(1,1);
      const track = (await start).getVideoTracks()[0];
      const reader = new MediaStreamTrackProcessor({track}).readable.getReader();
      signal('screen:frame:1:1:2:16:16');
      const frame = (await reader.read()).value;
      const canvas = new OffscreenCanvas(16,16).getContext('2d');
      canvas.drawImage(frame,0,0);
      frame.close();
      await reader.cancel();
      const pixel = [...canvas.getImageData(7,7,1,1).data];
      media.pauseCapture(track,true);
      signal('screen:frame:1:1:3:16:16');
      media.pauseCapture(track,false);
      media.resizeCapture(track,{width:1920,height:1080,fps:60});
      const second = media.nativeScreen(settings).catch(e=>e.name);
      media.cancelPicker();
      const cancel = await second;
      buffer(2,1);
      buffer(1,2,32);
      let ended = 0;
      track.onended = ()=>ended++;
      signal('screen:end:1:ended');
      const third = media.nativeScreen(settings).catch(e=>e.name);
      buffer(3,1);
      signal('screen:frame:3:1:1:1280:720');
      const bad = await third;
      return {pixel,cancel,bad,ended,state:track.readyState,messages,released};
    });
    assert.equal(result.cancel,'AbortError');
    assert.equal(result.bad,'NotReadableError');
    assert.equal(result.ended,1);
    assert.equal(result.state,'ended');
    assert.ok(result.pixel.every((v,i)=>Math.abs(v-[200,90,40,255][i])<=3));
    for (const msg of ['screen:pick:1:1280:720:30','screen:ack:1:1:1','screen:ack:1:1:2','screen:ack:1:1:3',
      'screen:pause:1:1','screen:pause:1:0','screen:size:1:1920:1080:60','screen:stop:2','screen:stop:3'])
      assert.ok(result.messages.includes(msg),msg);
    assert.deepEqual(result.released,[1024,1024,4096,1024]);
    // Exercise the real call controls, including cancelling a source change.
    await page.evaluate(async()=>{
      const {createVideo} = await import('./video.js');
      window.fallback = false;
      navigator.mediaDevices.getDisplayMedia = ()=>{window.fallback = true; throw Error('browser picker');};
      document.body.innerHTML = '<div id="videos" hidden></div><dialog id="dialog"></dialog>';
      window.notifications = [];
      window.audience = new Map();
      const videoRelay={ready:true,sync(){},end(){},reconfigure(intent){window.relayFps=intent.profile.fps;}};
      window.video = createVideo(audience,()=>({selfId:'me',enabled:true,videoRelay}),()=>{},text=>notifications.push(text));
      video.modal = (title,html)=>{
        const dialog = document.querySelector('dialog');
        dialog.innerHTML = '<h2>'+title+'</h2>'+html;
        dialog.showModal();
      };
      await video.toggle('screen');
    });
    await page.locator('#screenStart').click();
    assert.equal(await page.evaluate(()=>messages.at(-1)),'screen:pick:4:1280:720:30');
    await page.evaluate(()=>{buffer(4,1);signal('screen:frame:4:1:1:16:16');});
    await page.waitForFunction(()=>window.video.active==='screen');
    assert.match(await page.locator('.video-caption').innerText(),/Ждём зрителя/);
    async function quality(height,fps,expected) {
      await page.locator('.video-settings').evaluate(b=>b.click());
      const panel=page.locator('#screenOptions');
      assert.deepEqual(await panel.locator('input:checked').evaluateAll(list=>list.map(i=>+i.value)),expected);
      await panel.locator('input[name=height][value="'+height+'"]').check();
      await panel.locator('input[name=fps][value="'+fps+'"]').check();
      await page.click('#screenStart');
    }
    await quality(480,120,[720,30]);
    assert.equal(await page.evaluate(()=>messages.at(-1)),'screen:size:4:854:480:120');
    // The first viewer uses the relay. Lower only the frame rate.
    await page.evaluate(()=>{
      audience.set('other',{id:'other',session:'first',v6:true,relay:true,route:{videoKey:true}});
      video.sync();
    });
    await page.waitForFunction(()=>messages.at(-1)==='screen:size:4:854:480:30');
    await quality(540,20,[480,30]);
    assert.deepEqual(await page.evaluate(()=>[messages.at(-1),relayFps]),['screen:size:4:960:540:20',20]);
    await page.locator('.video-switch').evaluate(b=>b.click());
    await page.waitForFunction(()=>messages.at(-1)==='screen:pick:5:960:540:20');
    await page.evaluate(()=>signal('screen:end:5:cancel'));
    await page.waitForFunction(()=>messages.at(-1)==='screen:pause:4:0');
    await page.locator('.video-pause').evaluate(b=>b.click());
    assert.equal(await page.evaluate(()=>messages.at(-1)),'screen:pause:4:1');
    await page.locator('.video-stop').evaluate(b=>b.click());
    assert.deepEqual(await page.evaluate(()=>[video.active,messages.at(-1),fallback,notifications]),[null,'screen:stop:4',false,[]]);
    const pcm=await page.evaluate(async()=>{
      const start=media.nativeScreen({width:1280,height:720,fps:30,sound:true});
      if(messages.at(-1)!=='screen:pick-sound:6:1280:720:30') throw Error('automatic sound selection');
      signal('screen:desktop-audio:6');
      signal('screen:app-audio:6');
      buffer(6,1);
      signal('screen:frame:6:1:1:16:16');
      const track=(await start).getVideoTracks()[0];
      if(!track.audioApproved || track.audioScope!=='desktop') throw Error('wrong monitor audio scope');
      const got=[];
      let first;
      const disconnect=media.connectSound(track,row=>{
        first ??= row;
        got.push([row===first,row.length,row[0],row[1]]);
      },()=>got.push('error'));
      const payload=btoa(String.fromCharCode(255,255,255,127).repeat(960)).replaceAll('/','_').replaceAll('+','-');
      const msg='screen:pcm:6:1:'+payload;
      signal('screen:pcm:6:2:'+payload);
      signal(msg);
      const ack=messages.at(-1);
      signal('screen:pcm:6:1:'+'!'.repeat(5120));
      // Legacy WebView2 uses atob. Exercise it on a second, different frame.
      const decode=Uint8Array.prototype.setFromBase64;
      try {
        Uint8Array.prototype.setFromBase64=undefined;
        signal('screen:pcm:6:1:'+'A'.repeat(5120));
      } finally { Uint8Array.prototype.setFromBase64=decode; }
      disconnect();
      signal(msg);
      const end=messages.at(-1);
      media.stopCapture(track);
      return {got,ack,end};
    });
    assert.deepEqual(pcm,{got:[[true,1920,-1,32767],[true,1920,0,0]],ack:'screen:heard:6:1',end:'screen:sound:6:0'});
    await page.evaluate(async()=>{
      for(const [id,sound] of [[7,true],[8,false],[9,true]]) {
        const start=media.nativeScreen({width:1280,height:720,fps:30,sound});
        signal('screen:app-audio:6');
        if(id===8) signal('screen:app-audio:8');
        if(id===9) {signal('screen:unavailable:9');signal('screen:desktop-audio:9');}
        buffer(id,1);
        signal('screen:frame:'+id+':1:1:16:16');
        const track=(await start).getVideoTracks()[0];
        signal('screen:app-audio:'+id);
        if(track.audioApproved || !!track.audioUnavailable!==(id===9) ||
          media.connectSound(track,()=>{},()=>{})!==null) throw Error('unbound audio');
        media.stopCapture(track);
      }
    });
    const reuse=await page.evaluate(async()=>{
      const startAt=released.length;
      const original=window.setTimeout;
      let timers=0;
      window.setTimeout=(fn,ms,...args)=>{
        if(ms===1000) timers++;
        return original(fn,ms,...args);
      };
      const start=media.nativeScreen({width:1280,height:720,fps:120});
      let serial=0;
      async function frame(generation) {
        const key='10:'+generation+':'+(++serial);
        signal('screen:frame:'+key+':16:16');
        for(let i=0;i<60;i++) {
          if(messages.at(-1)==='screen:ack:'+key) return;
          await new Promise(r=>original(r,0));
        }
        throw Error('Missing ACK '+key);
      }
      buffer(10,1);
      await frame(1);
      const track=(await start).getVideoTracks()[0];
      try {
        for(let i=0;i<32;i++) await frame(1);
        const initialTimers=timers;
        for(let gen=1;gen<=32;gen++) {
          media.pauseCapture(track,true);
          signal('screen:release:10:'+gen);
          if(released.length!==startAt+gen) throw Error('Retained buffer');
          media.pauseCapture(track,false);
          buffer(10,gen+1);
          signal('screen:release:10:'+gen);
          await frame(gen+1);
        }
        const reader=new MediaStreamTrackProcessor({track}).readable.getReader();
        const repeated=await Promise.race([reader.read(),new Promise((_,reject)=>original(()=>reject(Error('Missing static frame')),3000))]);
        repeated.value.close();
        await reader.cancel();
        return {initialTimers,live:released.length-startAt};
      } finally {
        window.setTimeout=original;
        media.stopCapture(track);
        if(released.length!==startAt+33) throw Error('Unbalanced release');
      }
    });
    assert.deepEqual(reuse,{initialTimers:1,live:32});
    await page.evaluate(async()=>{
      const start=media.nativeScreen({width:1280,height:720,fps:30,sound:true});
      signal('screen:app-audio:11');
      buffer(11,1);
      signal('screen:frame:11:1:1:16:16');
      const track=(await start).getVideoTracks()[0];
      signal('screen:desktop-audio:11');
      if(!track.audioApproved || track.audioScope!=='application') throw Error('wrong window audio scope');
      media.stopCapture(track);
    });
    assert.deepEqual(errors,[]);
    console.log('OK native media: device dialogs, pixels, ACK, pause, resize, cancel, close, solo, switch');
  } finally { await browser.close(); }
})().catch(err=>{console.error(err); process.exitCode=1;});
