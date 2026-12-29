import {icon} from './icons.js';

// The desktop host is installed before the page loads. The local browser
// preview has no host and keeps its browser-managed device permissions.
const host = window.chrome?.webview;
export const desktopCapture = !!host;
let prompt, background = false;

function ask(id,device) {
  const mic = device === 'mic';
  const dialog = document.createElement('dialog');
  dialog.className = 'device-access';
  dialog.setAttribute('aria-labelledby','accessHeading');
  dialog.setAttribute('aria-describedby','accessText');
  dialog.innerHTML = `<div class="access-head">
    <span class="access-device">${icon(device,26)}</span>
    <div><small>Mortcord</small><h2 id="accessHeading">${mic?'Доступ к микрофону':'Доступ к камере'}</h2></div>
    <button class="icon" aria-label="Закрыть" autofocus>${icon('close',18)}</button>
  </div>
  <p id="accessText">${mic?'Разрешить использовать микрофон для звонков и проверки звука?':'Включить камеру и показать видео участникам голосового канала?'}</p>
  <div class="access-scope">${icon('shield',17)}Разрешение действует до выхода из Mortcord</div>
  <div class="access-actions"><button class="secondary">Отмена</button>
  <button class="primary">${mic?'Разрешить':'Включить камеру'}</button></div>`;
  const finish = answer => {
    if (prompt?.id !== id) return;
    prompt = null;
    dialog.close();
    dialog.remove();
    if (answer) host.postMessage('access:reply:'+id+':'+answer);
  };
  prompt = {id,finish};
  dialog.addEventListener('keydown',e=>e.stopPropagation());
  dialog.addEventListener('cancel',e=>{ e.preventDefault(); finish('deny'); });
  dialog.addEventListener('close',()=>finish('deny'));
  dialog.querySelector('.icon').onclick = dialog.querySelector('.secondary').onclick = ()=>finish('deny');
  dialog.querySelector('.primary').onclick = e=>{
    if (e.isTrusted && !document.hidden && !background && dialog.open) finish('allow');
  };
  document.body.append(dialog);
  try { dialog.showModal(); } catch { finish('deny'); }
}

const pending = new Map(), tracks = new WeakMap();
let sequence = 0;
let soundSequence = 0;
const send = (...parts) => host.postMessage(['screen',...parts].join(':'));
const release = buffer => { if (buffer) host.releaseBuffer(buffer); };

// A frame consists of an opaque stream ID, buffer generation and a sequence
// number. The native producer waits for the matching acknowledgement, so no
// second frame can overwrite the mapped pixels while VideoFrame copies them.
function shared(event) {
  const data = event.additionalData;
  if (data?.kind !== 'mortcord-screen') return;
  const buffer = event.getBuffer();
  const session = pending.get(data.id);
  if (!session || data.generation !== session.generation+1) return release(buffer);
  release(session.buffer);
  session.buffer = buffer;
  session.generation = data.generation;
  if (session.notice) receive(session,session.notice);
}

function finish(s,reason) {
  if (!pending.delete(s.id)) return;
  clearTimeout(s.timer);
  clearTimeout(s.repeat);
  s.last?.close();
  s.last = null;
  release(s.buffer);
  s.buffer = s.audio = s.notice = null;
  tracks.delete(s.track);
  s.track.stop();
  s.writer.abort().catch(()=>{}).finally(()=>s.writer.releaseLock());
  if (reason !== 'ended') send('stop',s.id);
  if (!s.started) {
    s.reject(new DOMException('Показ экрана',reason==='cancel'?'AbortError':'NotReadableError'));
  } else if (reason !== 'stop') {
    // Calling stop() ourselves does not dispatch the track's ended event.
    s.track.dispatchEvent(new Event('ended'));
  }
}

function timestamp(s) {
  s.timestamp = Math.max(s.timestamp+1,Math.round(performance.now()*1000));
  return s.timestamp;
}

async function publish(s,frame) {
  s.writing = true;
  try {
    await s.writer.write(frame);
  } finally {
    frame.close();
    s.writing = false;
  }
}

function repeat(s) {
  // One watchdog per stream. Recheck the timestamp instead of creating
  // and cancelling a timer on every frame of a moving source.
  function tick() {
    if (!s.last || s.paused) return;
    const remaining = s.timestamp/1000 + 1000 - performance.now();
    // Static sources may emit no new frames when a first viewer arrives.
    if (remaining <= 0 && !s.writing && s.track.enabled) {
      publish(s,new VideoFrame(s.last,{timestamp:timestamp(s)})).catch(()=>finish(s,'error'));
    }
    s.repeat = setTimeout(tick,remaining > 0 ? Math.ceil(remaining) : 1000);
  }
  s.repeat = setTimeout(tick,1000);
}

async function receive(s,notice) {
  const [generation,serial,width,height] = notice;
  if (generation === s.generation+1) { s.notice = notice; return; }
  s.notice = null;
  if (!s.buffer || generation !== s.generation || !serial || !width || !height ||
      width>2560 || height>1440 || width*height*4>s.buffer.byteLength) return finish(s,'error');
  try {
    if (!s.paused && !s.writing) {
      const pixels = new Uint8Array(s.buffer,0,width*height*4);
      const frame = new VideoFrame(pixels,{format:'BGRA',codedWidth:width,codedHeight:height,timestamp:timestamp(s)});
      s.last?.close();
      s.last = frame;
      await publish(s,frame.clone());
      if (!pending.has(s.id)) return;
      if (!s.started) {
        s.started = true;
        clearTimeout(s.timer);
        s.resolve(new MediaStream([s.track]));
      }
      if (s.repeat == null && s.last && !s.paused) repeat(s);
    }
    send('ack',s.id,generation,serial);
  } catch { finish(s,'error'); }
}

function message({data}) {
  if (typeof data !== 'string') return;
  if (data==='window:background' || data==='window:foreground') {
    background = data==='window:background';
    if (background) prompt?.finish('deny');
    return;
  }
  if (data==='screen:loopback') {window.__mortcordLoopback=true;return;}
  const access = /^access:ask:([1-9]\d{0,9}):(mic|camera)$/.exec(data);
  if (access) {
    if (document.hidden || background || prompt) return host.postMessage('access:reply:'+access[1]+':deny');
    return ask(access[1],access[2]);
  }
  if (prompt && data === 'access:close:'+prompt.id) return prompt.finish();
  if (!data.startsWith('screen:')) return;
  const [_,op,id,...fields] = data.split(':');
  const s = pending.get(Number(id));
  if (!s) return;
  if (op==='release') {
    // A replacement mapping can arrive before the old release notification.
    if (fields.length===1 && Number(fields[0])===s.generation) {
      release(s.buffer);
      s.buffer = null;
    }
    return;
  }
  // Only a single decision from the native picker, before the first frame.
  if (!s.started && s.wantSound && !fields.length && !s.track.audioApproved && !s.track.audioUnavailable) {
    if (op==='app-audio' || op==='desktop-audio') {
      s.track.audioApproved=true;
      s.track.audioScope=op==='desktop-audio'?'desktop':'application';
    }
    if (op==='unavailable') s.track.audioUnavailable=true;
    return;
  }
  if (op==='pcm' || op==='audio-error') {
    if (!s.audio || s.audio.epoch!==Number(fields[0])) return;
    if (op==='audio-error') return s.audio.fail();
    try {
      if (fields[1]?.length!==5120 || s.paused) return;
      // Both the encoder and the stereo graph copy synchronously. Reuse
      // this session's 20 ms frame only after both consumers return.
      const {bytes,pcm,push} = s.audio;
      try {
        if (bytes.setFromBase64) {
          if (bytes.setFromBase64(fields[1],{alphabet:'base64url'}).written!==bytes.length) return;
        } else {
          const binary = atob(fields[1].replaceAll('-','+').replaceAll('_','/'));
          if (binary.length!==bytes.length) return;
          for (let i=0;i<bytes.length;i++) bytes[i] = binary.charCodeAt(i);
        }
      } catch { return; }
      push(pcm);
    } finally {send('heard',id,fields[0]);}
    return;
  }
  if (op==='end') finish(s,fields[0]);
  else if (op==='frame' && fields.length===4 && fields.every(v=>/^\d{1,10}$/.test(v))) receive(s,fields.map(Number));
}

if (host) {
  host.addEventListener('message',message);
  host.addEventListener('sharedbufferreceived',shared);
  host.postMessage('screen:capabilities');
  window.addEventListener('pagehide',()=>{
    prompt?.finish('deny');
    for (const s of pending.values()) finish(s,'stop');
  });
}

export function nativeScreen({width,height,fps,sound}) {
  if (!host?.releaseBuffer || typeof MediaStreamTrackGenerator!=='function' || typeof VideoFrame!=='function')
    return Promise.reject(new DOMException('Обновите WebView2','NotSupportedError'));
  return new Promise((resolve,reject)=>{
    const track = new MediaStreamTrackGenerator({kind:'video'});
    const s = {id:++sequence,track,writer:track.writable.getWriter(),resolve,reject,generation:0,timestamp:0,wantSound:!!sound};
    tracks.set(track,s);
    pending.set(s.id,s);
    s.timer = setTimeout(()=>finish(s,'cancel'),120000);
    try { send(sound?'pick-sound':'pick',s.id,width,height,fps); } catch { finish(s,'error'); }
  });
}

export function connectSound(track,push,fail) {
  const s = tracks.get(track);
  if (!s?.started || !s.wantSound || !track.audioApproved || s.paused) return null;
  const epoch=++soundSequence;
  const bytes = new Uint8Array(3840);
  s.audio={epoch,push,fail,bytes,pcm:new Int16Array(bytes.buffer)};
  send('sound',s.id,epoch);
  return ()=>{
    if (s.audio?.epoch!==epoch) return;
    s.audio=null;
    if (pending.has(s.id)) send('sound',s.id,0);
  };
}

export function cancelPicker() {
  for (const s of pending.values()) if (!s.started) finish(s,'cancel');
}

export function stopCapture(track) {
  const s = tracks.get(track);
  if (s) finish(s,'stop');
  else track?.stop();
}

export function pauseCapture(track,paused) {
  const s = tracks.get(track);
  if (!s || s.paused===paused) return;
  s.paused = paused;
  if (paused) {
    clearTimeout(s.repeat);
    s.repeat = null;
    s.last?.close();
    s.last = null;
  }
  send('pause',s.id,paused?1:0);
}

export function resizeCapture(track,{width,height,fps}) {
  const s = tracks.get(track);
  if (!s) return false;
  send('size',s.id,width,height,fps);
  return true;
}
