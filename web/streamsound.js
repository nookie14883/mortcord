// The microphone never enters this graph. Capture only the selected app
// while a consenting presenter has a compatible viewer.
import {connectSound} from './native-media.js';
import {streamEncoder,streamDecoder} from './streamcodec.js';
import {icon} from './icons.js';
import {volumeStep} from './audio.js';

export function streamSound(peers, getContext, deaf, prefix, notify) {
  const levels = new Map();
  function entry(id) {
    if (!levels.has(id)) {
      const key = prefix+'streamVolume.'+id;
      let level = 100;
      try {level = Number(localStorage.getItem(key) ?? 100);} catch {}
      if (!Number.isInteger(level) || level<0 || level>200) level=100;
      levels.set(id,{key,level,previous:level || 100});
    }
    return levels.get(id);
  }
  const volume = id=>entry(id).level;
  const duckKey = prefix+'streamDuck';
  let mixer, duck=false, talking=false, watching=false;
  try {duck = localStorage.getItem(duckKey)==='1';} catch {}
  function applyVolume(peer, automatic=false) {
    const out=peer.streamOut;
    if (!out) return;
    const level=volume(peer.id)*(talking ? .4 : 1);
    if (out.level===level) return;
    const param=out.gain.gain;
    if (out.level==null) param.value=level/100;
    else param.setTargetAtTime(level/100,out.gain.context.currentTime,automatic ? (talking ? .025 : .16) : .008);
    out.level=level;
  }
  function speech(value) {
    if (value===null) {monitor(null);return;}
    talking=value;
    for (const peer of peers.values()) applyVolume(peer,true);
  }
  function watch() {
    const enable=!!mixer && duck && [...peers.values()].some(p=>p.streamOut);
    if (enable===watching) return;
    watching=enable;
    if (!enable && talking) speech(false);
    mixer?.observe(enable ? speech : null);
  }
  function monitor(output) {
    if (mixer===output) return;
    if (watching) {
      mixer.observe(null);
      watching=false;
      if (talking) speech(false);
    }
    mixer=output;
    watch();
    for (const peer of peers.values()) peer.streamUI?.();
  }
  function setDuck(on) {
    duck=on;
    try {
      if (duck) localStorage.setItem(duckKey,'1');
      else localStorage.removeItem(duckKey);
    } catch { notify('Не удалось сохранить настройку приглушения.'); }
    watch();
    for (const peer of peers.values()) peer.streamUI?.();
  }
  const allowed = peer=>peer.v7 && peer.streamAudio && peer.videoKind==='screen' &&
    !peer.serverMuted && !peer.failed && !peer.retryAt && peers.get(peer.id)===peer;
  function setVolume(id,value,save=false) {
    if (!Number.isSafeInteger(id) || id<1 || !Number.isFinite(value)) return;
    const item = entry(id);
    item.level = Math.max(0,Math.min(200,Math.round(value)));
    if (item.level && save) item.previous=item.level;
    if (save) {
      try {
        if (item.level===100) localStorage.removeItem(item.key);
        else localStorage.setItem(item.key,String(item.level));
      } catch { notify('Не удалось сохранить громкость трансляции.'); }
    }
    const peer=peers.get(id);
    if (peer) sync(peer);
  }
  function release(peer) {
    const out=peer.streamOut;
    if (!out) return;
    out.source?.disconnect();
    out.player?.pause();
    if (out.player) out.player.srcObject=null;
    out.decoder?.close();
    out.gain.disconnect();
    peer.streamOut=null;
    watch();
  }
  function sync(peer) {
    peer.streamUI?.();
    const track=peer.soundSlot?.receiver.track;
    const active=allowed(peer) && !deaf() && volume(peer.id)>0;
    if (track && track.enabled!==active) track.enabled=active;
    if (!active || (!track && !peer.route)) return release(peer);
    const context=getContext();
    if (!context) return;
    let out=peer.streamOut;
    if (out && out.track!==track) {release(peer);out=null;}
    if (!out) {
      const gain=context.createGain();
      gain.connect(context.destination);
      out=peer.streamOut={gain,track};
      if (track) {
        const media=new MediaStream([track]);
        out.source=context.createMediaStreamSource(media);
        out.source.connect(gain);
        out.player=new Audio();
        out.player.muted=true;
        out.player.srcObject=media;
        out.player.play().catch(()=>{});
      }
      watch();
    }
    applyVolume(peer);
  }
  function packet(peer,bytes) {
    if (!peer.route || !allowed(peer) || deaf() || !volume(peer.id)) return;
    if (!peer.streamOut) sync(peer);
    const out=peer.streamOut;
    if (!out || out.failed) return;
    out.decoder ??= streamDecoder(out.gain.context,out.gain,()=>{
      out.failed=true;
      notify('Не удалось воспроизвести звук трансляции.');
    });
    out.decoder.push(bytes);
  }

  let active;
  function releaseDirect(s) {
    for (const node of s.playing) {
      node.onended=null;
      node.stop();
      node.disconnect();
    }
    s.playing.clear();
    s.buffers.length=0;
    s.destination?.stream.getTracks().forEach(t=>t.stop());
    s.destination=null;
    s.end=0;
  }
  function stop() {
    const s=active;
    if (!s) return;
    active=null;
    s.disconnect?.();
    s.encoder?.close();
    releaseDirect(s);
    for (const sender of s.senders) sender.replaceTrack(null).catch(()=>{});
    s.senders.clear();
  }
  function send(intent,viewers,fail) {
    if (!intent?.sound) return stop();
    const direct = new Set(), relay=[];
    for (const peer of viewers) {
      if (!peer.v7 || peer.failed || peer.retryAt) continue;
      if (peer.route?.videoKey) relay.push(peer);
      else if (peer.soundSlot?.currentDirection==='sendrecv' && peer.pc?.connectionState==='connected')
        direct.add(peer.soundSlot.sender);
    }
    if (!direct.size && !relay.length) return stop();
    if (active?.track!==intent.track) stop();
    const s=active ??= {track:intent.track,senders:new Set(),playing:new Set(),buffers:[],end:0};
    function error() {
      if (active!==s) return;
      stop();
      fail();
    }
    try {
      const context=getContext();
      if (relay.length && !s.encoder) s.encoder=streamEncoder(error);
      if (!relay.length) {s.encoder?.close();s.encoder=null;}
      if (direct.size && !s.destination) {
        s.destination=context.createMediaStreamDestination();
        s.destination.stream.getAudioTracks()[0].contentHint='music';
      }
      for (const sender of s.senders) if (!direct.has(sender)) sender.replaceTrack(null).catch(()=>{});
      for (const sender of direct) if (!s.senders.has(sender))
        sender.replaceTrack(s.destination.stream.getAudioTracks()[0]).catch(()=>{
          if (s.senders.has(sender)) error();
        });
      s.senders=direct;
      if (!direct.size && s.destination) releaseDirect(s);
      if (!s.disconnect) {
        s.disconnect=connectSound(s.track,pcm=>{
          if (active!==s) return;
          s.encoder?.push(pcm);
          if (!s.senders.size || active!==s) return;
          // Small playout cushion for the native/UI thread boundary. Never
          // buffer behind a stalled audio clock or mix into the local output.
          const now=context.currentTime;
          if (s.end>now+.12 || s.playing.size>=8) return;
          // A source is single-use. Refill its stereo buffer only after
          // playback has ended, never while another frame is queued.
          const frame=s.buffers.pop() ?? context.createBuffer(2,960,48000);
          const left=frame.getChannelData(0), right=frame.getChannelData(1);
          for(let i=0;i<960;i++) {
            left[i]=pcm[2*i]/32768;
            right[i]=pcm[2*i+1]/32768;
          }
          const node=context.createBufferSource();
          node.buffer=frame;
          node.connect(s.destination);
          node.onended=()=>{
            node.disconnect();
            if (s.playing.delete(node)) s.buffers.push(frame);
          };
          if (s.end<now+.002) s.end=now+.034;
          node.start(s.end);
          s.playing.add(node);
          s.end+=.02;
        },error);
        if (!s.disconnect) error();
      }
    } catch {error();}
  }
  return {volume,setVolume,previous:id=>entry(id).previous,sync,release,send,stop,packet,
    monitor,setDuck,get duck(){return mixer ? duck : null;},
    take:limit=>active?.encoder?.take(Math.min(limit,2560))};
}

export function streamControl(tile,peer,sound) {
  if (!peer || !sound || tile.streamPeer===peer) return;
  tile.releaseVolume?.();
  tile.streamPeer=peer;
  const box=document.createElement('div');
  box.className='stream-volume';
  box.innerHTML=`<button type="button" class="stream-toggle" aria-expanded="false"></button>
    <div class="stream-panel" hidden><label>Звук трансляции
    <input type="range" min="0" max="200" step="1" aria-label="Громкость трансляции"></label>
    <button type="button" title="Вернуть 100%" aria-label="Вернуть громкость трансляции на 100%"></button>
    <label class="stream-duck" title="Приглушать звук всех трансляций, пока говорят собеседники">
      Тише при разговоре<input type="checkbox" role="switch" autocomplete="off"></label></div>`;
  const button=box.firstElementChild, panel=box.lastElementChild;
  const range=panel.querySelector('input'), percent=panel.querySelector('button');
  const duck=panel.querySelector('input[type=checkbox]');
  duck.onchange=()=>sound.setDuck(duck.checked);
  function expand(open) {
    if (panel.hidden===!open) return;
    panel.hidden=!open;
    button.setAttribute('aria-expanded',String(open));
  }
  function sync() {
    const hidden=!(peer.v7 && peer.streamAudio && peer.videoKind==='screen' && !peer.serverMuted);
    if (hidden && box.contains(document.activeElement)) tile.view.focus({preventScroll:true});
    if (box.hidden!==hidden) box.hidden=hidden;
    if (hidden) return expand(false);
    const disabled=sound.duck===null;
    if (duck.parentElement.hidden!==disabled) duck.parentElement.hidden=disabled;
    if (duck.checked!==!!sound.duck) duck.checked=!!sound.duck;
    const value=sound.volume(peer.id);
    if (range.dataset.level===String(value)) return;
    range.dataset.level=range.value=value;
    range.setAttribute('aria-valuetext',value+'%');
    percent.textContent=value+'%';
    button.innerHTML=icon(value?'volume':'volumeOff',17);
    button.title='Звук трансляции · '+value+'% · Колесо для громкости · M при просмотре';
    button.setAttribute('aria-label',value?'Заглушить трансляцию':'Вернуть звук трансляции');
    button.setAttribute('aria-pressed',String(!value));
  }
  const set=(v,save=true)=>sound.setVolume(peer.id,v,save);
  button.onclick=()=>set(sound.volume(peer.id)?0:sound.previous(peer.id));
  percent.onclick=()=>set(100);
  range.oninput=()=>set(+range.value,false);
  range.onchange=()=>set(+range.value);
  box.onwheel=e=>{
    const step=volumeStep(e,box);
    e.stopPropagation();
    if (step) set(sound.volume(peer.id)+step);
  };
  box.onpointerenter=box.onfocusin=()=>expand(true);
  box.onpointerleave=()=>{if (!box.contains(document.activeElement)) expand(false);};
  box.onfocusout=e=>{if (!box.contains(e.relatedTarget)) expand(false);};
  box.onkeydown=e=>{
    if(e.key==='Escape' && !panel.hidden){
      e.preventDefault();
      e.stopPropagation();
      button.focus();
      expand(false);
    }
  };
  box.oncontextmenu=e=>{e.preventDefault();e.stopPropagation();expand(true);range.focus();};
  peer.streamUI=sync;
  tile.changeStreamSound=step=>{
    if (box.hidden) return;
    if (step) set(sound.volume(peer.id)+step);
    else button.click();
    return sound.volume(peer.id)+'%';
  };
  tile.root.append(box);
  tile.releaseVolume=()=>{
    if(peer.streamUI===sync) peer.streamUI=null;
    box.remove();
    tile.changeStreamSound=null;
    tile.streamPeer=null;
    tile.releaseVolume=null;
  };
  sync();
}
