import {icon} from './icons.js';
import {wheelVoices} from './audio.js';

// Only transform the existing playback surface. No new capture, decoder,
// canvas copy or network request when zooming or moving around the picture.
export function viewerControls(dialog, tile, voice, move, pin) {
  const {video,view,caption,root} = tile;
  const events = new AbortController();
  const listen = (target,name,fn) => target.addEventListener(name,fn,{signal:events.signal});
  const tools = document.createElement('div');
  tools.className = 'view-tools';
  tools.setAttribute('role','group');
  tools.setAttribute('aria-label','Просмотр и звук');
  dialog.append(tools);
  function button(id,label,action,parent=tools) {
    const b = document.createElement('button');
    b.className = 'view-'+id;
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label',label);
    b.innerHTML = icon(id,19);
    b.onclick = action;
    parent.append(b);
    return b;
  }
  const minus = button('minus','Уменьшить (−)',()=>zoom(-1));
  const reset = button('expand','Вписать в окно (0)',()=>zoom(-step));
  const plus = button('plus','Увеличить (+)',()=>zoom(1));
  const mic = button('mic','Микрофон',()=>voice.toggleMute());
  const audio = button('headphones','Звук',()=>voice.toggleDeafen());
  const compact = () => dialog.classList.contains('compact');
  const mini = pin && button('mini','Поверх окон',()=>pin(!compact()));
  const close = button('close','Свернуть (Esc)',()=>dialog.close(),dialog);
  const previous = button('right','Предыдущее видео (←)',()=>move(-1),dialog);
  previous.className = 'view-left';
  const next = button('right','Следующее видео (→)',()=>move(1),dialog);

  function state(button,off,glyph,label) {
    const key = !button.disabled && (button === mic ? 'M' : button === audio ? 'D' : '');
    const title = (key ? label+' · Ctrl+Shift+'+key : label) +
      (button===audio?' · Колесо мыши для громкости':'');
    if (button.title === title) return;
    button.title = title;
    if (key) button.setAttribute('aria-keyshortcuts','Control+Shift+'+key);
    else button.removeAttribute('aria-keyshortcuts');
    button.setAttribute('aria-label',label);
    button.classList.toggle('off',off);
    button.innerHTML = icon(glyph,19);
  }
  function sync() {
    if (mini) {
      const on = compact();
      mini.setAttribute('aria-pressed',String(on));
      state(mini,false,on?'expand':'mini',on?'Вернуть размер окна':'Поверх окон');
    }
    const blocked = voice.serverMuted || voice.mic.missing;
    const muted = blocked || voice.muted || voice.deafened;
    mic.disabled = blocked;
    state(mic,muted,muted?'muted':'mic',voice.serverMuted ? 'Микрофон отключён на сервере' :
      blocked ? 'Микрофон недоступен' : muted ? 'Включить микрофон' : 'Отключить микрофон');
    state(audio,voice.deafened,voice.deafened?'deaf':'headphones',
      voice.deafened?'Включить звук':'Отключить звук и микрофон');
  }

  const steps = [1,1.25,1.5,2,2.5,3,4];
  let step = 0, x = 0, y = 0, drag, timer, fittedWidth, fittedHeight;
  const remote = !root.classList.contains('video-self');
  let sample, statsTimer, fps;
  function measure() {
    statsTimer = null;
    if (dialog.classList.contains('idle') || document.hidden) {
      sample = fps = null;
    } else {
      const {totalVideoFrames,droppedVideoFrames} = video.getVideoPlaybackQuality();
      const frames = totalVideoFrames - droppedVideoFrames;
      const now = performance.now();
      fps = sample && Math.round(1000*(frames-sample.frames)/(now-sample.now));
      sample = {frames,now};
      statsTimer = setTimeout(measure,1200);
    }
    size();
  }
  function size() {
    if (remote && video.videoWidth) caption.dataset.size = video.videoWidth+'×'+video.videoHeight+
      (fps>0 ? ' · '+fps+' FPS' : '');
  }
  function wake() {
    dialog.classList.remove('idle');
    if (remote && !statsTimer && video.getVideoPlaybackQuality) measure();
    clearTimeout(timer);
    timer = setTimeout(()=>dialog.classList.add('idle'),2600);
  }
  function position() {
    const w = view.clientWidth, h = view.clientHeight;
    const vw = video.videoWidth || w, vh = video.videoHeight || h;
    if (!w || !h || !vw || !vh) return;
    // Keep the same point at the centre when pinning or resizing a zoomed stream.
    const fit = Math.min(w/vw,h/vh);
    if (fittedWidth && fittedHeight) {
      x *= vw*fit/fittedWidth;
      y *= vh*fit/fittedHeight;
    }
    fittedWidth = vw*fit;
    fittedHeight = vh*fit;
    // Clamp to the actual picture, excluding the letterbox bars.
    const clamp = (v,limit)=>Math.sign(v)*Math.max(0,Math.min(Math.abs(v),limit/2));
    x = clamp(x,fittedWidth*steps[step]-w);
    y = clamp(y,fittedHeight*steps[step]-h);
    video.style.translate = x+'px '+y+'px';
    video.style.scale = steps[step];
  }
  function resize() {
    size();
    position();
  }
  function zoom(delta,event) {
    const level = Math.max(0,Math.min(step+delta,steps.length-1));
    const ratio = steps[level]/steps[step];
    const px = event ? event.clientX-view.clientWidth/2 : 0;
    const py = event ? event.clientY-view.clientHeight/2 : 0;
    x = px-(px-x)*ratio;
    y = py-(py-y)*ratio;
    step = level;
    view.classList.toggle('zoomed',!!step);
    // Disabling the focused button would send subsequent keys to the chat.
    if ((!step && document.activeElement===minus) ||
        (step===steps.length-1 && document.activeElement===plus)) reset.focus({preventScroll:true});
    minus.disabled = !step;
    plus.disabled = step===steps.length-1;
    reset.textContent = Math.round(steps[step]*100)+'%';
    position();
    wake();
  }
  listen(view,'wheel',e=>{
    e.preventDefault();
    if (e.deltaY) zoom(-Math.sign(e.deltaY),e);
  });
  listen(audio,'wheel',e=>{
    wheelVoices(e,voice);
    if (e.defaultPrevented) wake();
  });
  listen(view,'pointerdown',e=>{
    if (!step || e.button || !e.isPrimary) return;
    drag = {id:e.pointerId,x:e.clientX-x,y:e.clientY-y};
    view.setPointerCapture(e.pointerId);
  });
  listen(view,'lostpointercapture',()=>{ drag = null; });
  listen(view,'pointermove',e=>{
    if (drag?.id !== e.pointerId) return;
    x = e.clientX-drag.x;
    y = e.clientY-drag.y;
    position();
  });
  listen(view,'click',()=>{ if (!step && !compact()) dialog.close(); });
  listen(dialog,'pointermove',wake);
  listen(dialog,'pointerdown',wake);
  listen(dialog,'keydown',e=>{
    e.stopPropagation();
    wake();
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key==='+' || e.key==='=') zoom(1);
    else if (e.key==='-') zoom(-1);
    else if (e.key==='0') zoom(-step);
    else if (!step && !next.hidden && (e.key==='ArrowLeft' || e.key==='ArrowRight'))
      move(e.key==='ArrowLeft' ? -1 : 1);
    else if (step && ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)) {
      x += e.key==='ArrowLeft'?64:e.key==='ArrowRight'?-64:0;
      y += e.key==='ArrowUp'?64:e.key==='ArrowDown'?-64:0;
      position();
    } else return;
    e.preventDefault();
  });
  listen(window,'resize',resize);
  listen(video,'resize',resize);
  resize();
  zoom(0);
  return {
    sync,
    navigation(count) { previous.hidden = next.hidden = count < 2; },
    destroy() {
      clearTimeout(timer);
      clearTimeout(statsTimer);
      events.abort();
      for (const control of [tools,close,previous,next]) control.remove();
      delete caption.dataset.size;
      video.style.translate = video.style.scale = '';
      view.classList.remove('zoomed');
    }
  };
}
