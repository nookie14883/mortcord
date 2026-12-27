// The microphone never enters this graph. The native source excludes Mortcord
// and exists only while a consenting presenter has a compatible viewer.
import {connectSound} from './native-media.js';
import {streamEncoder,streamDecoder} from './streamcodec.js';
import {icon} from './icons.js';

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
  }
  function sync(peer) {
    peer.streamUI?.();
    const track=peer.soundSlot?.receiver.track;
    const active=allowed(peer) && !deaf() && volume(peer.id)>0;
    if (track) track.enabled=active;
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
    }
    const level=volume(peer.id);
    if (out.level!==level) {
      if (out.level==null) out.gain.gain.value=level/100;
      else out.gain.gain.setTargetAtTime(level/100,context.currentTime,.008);
      out.level=level;
    }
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
  function stop() {
    const s=active;
    if (!s) return;
    active=null;
    s.disconnect?.();
    s.encoder?.close();
    s.destination?.stream.getTracks().forEach(t=>t.stop());
    for (const sender of s.senders) sender.replaceTrack(null).catch(()=>{});
  }
  function send(intent,viewers,fail) {
    const direct = new Set(), relay=[];
    for (const peer of viewers) {
      if (!peer.v7 || peer.failed || peer.retryAt) continue;
      if (peer.route?.videoKey) relay.push(peer);
      else if (peer.soundSlot?.currentDirection==='sendrecv' && peer.pc?.connectionState==='connected')
        direct.add(peer.soundSlot.sender);
    }
    if (!intent?.sound || (!direct.size && !relay.length)) return stop();
    if (active?.track!==intent.track) stop();
    const s=active ??= {track:intent.track,senders:new Set(),end:0};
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
      if (!s.disconnect) {
        s.disconnect=connectSound(s.track,pcm=>{
          if (active!==s) return;
          s.encoder?.push(pcm);
          if (!s.senders.size || active!==s) return;
          // Small playout cushion for the native/UI thread boundary. Never
          // buffer behind a stalled audio clock or mix into the local output.
          const now=context.currentTime;
          if (s.end>now+.12) return;
          const frame=context.createBuffer(2,960,48000);
          const left=frame.getChannelData(0), right=frame.getChannelData(1);
          for(let i=0;i<960;i++) {
            left[i]=pcm[2*i]/32768;
            right[i]=pcm[2*i+1]/32768;
          }
          const node=context.createBufferSource();
          node.buffer=frame;
          node.connect(s.destination);
          if (s.end<now+.002) s.end=now+.034;
          node.start(s.end);
          s.end+=.02;
        },error);
        if (!s.disconnect) error();
      }
    } catch {error();}
  }
  return {volume,setVolume,previous:id=>entry(id).previous,sync,release,send,stop,packet,
    take:limit=>active?.encoder?.take(Math.min(limit,2560))};
}

export function streamControl(tile,peer,sound) {
  if (!peer || !sound || tile.streamPeer===peer) return;
  tile.releaseVolume?.();
  tile.streamPeer=peer;
  const box=document.createElement('div');
  box.className='stream-volume';
  box.innerHTML=`<button type="button" class="stream-toggle"></button>
    <div class="stream-panel" hidden><label>Звук трансляции
    <input type="range" min="0" max="200" step="1" aria-label="Громкость трансляции"></label>
    <button type="button" title="Вернуть 100%" aria-label="Вернуть громкость трансляции на 100%"></button></div>`;
  const button=box.firstElementChild, panel=box.lastElementChild;
  const range=panel.querySelector('input'), percent=panel.lastElementChild;
  function sync() {
    box.hidden=!(peer.v7 && peer.streamAudio && peer.videoKind==='screen' && !peer.serverMuted);
    if (box.hidden) {panel.hidden=true;return;}
    const value=sound.volume(peer.id);
    if (range.dataset.level===String(value)) return;
    range.dataset.level=range.value=value;
    range.setAttribute('aria-valuetext',value+'%');
    percent.textContent=value+'%';
    button.innerHTML=icon(value?'volume':'volumeOff',17);
    button.title='Звук трансляции · '+value+'%';
    button.setAttribute('aria-label',value?'Заглушить трансляцию':'Вернуть звук трансляции');
    button.setAttribute('aria-pressed',String(!value));
  }
  const set=(v,save=true)=>sound.setVolume(peer.id,v,save);
  button.onclick=()=>set(sound.volume(peer.id)?0:sound.previous(peer.id));
  percent.onclick=()=>set(100);
  range.oninput=()=>set(+range.value,false);
  range.onchange=()=>set(+range.value);
  box.onwheel=e=>{e.preventDefault();e.stopPropagation();set(sound.volume(peer.id)-Math.sign(e.deltaY)*5);};
  box.onpointerenter=box.onfocusin=()=>{panel.hidden=false;};
  box.onpointerleave=()=>{if (!box.contains(document.activeElement)) panel.hidden=true;};
  box.onfocusout=e=>{if (!box.contains(e.relatedTarget)) panel.hidden=true;};
  box.onkeydown=e=>{
    e.stopPropagation();
    if(e.key==='Escape'){e.preventDefault();button.focus();panel.hidden=true;}
  };
  box.oncontextmenu=e=>{e.preventDefault();e.stopPropagation();panel.hidden=false;range.focus();};
  peer.streamUI=sync;
  tile.root.append(box);
  tile.releaseVolume=()=>{
    if(peer.streamUI===sync) peer.streamUI=null;
    box.remove();
    tile.streamPeer=null;
  };
  sync();
}
