import {icon} from './icons.js';
import {volumeStep, wheelVoices} from './audio.js';

// Only transform the existing playback surface. No new capture, decoder,
// canvas copy or network request when zooming or moving around the picture.
export function viewerControls(dialog, tile, voice, move, {request,canPin,leave}, room, name) {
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
  const full = () => dialog.classList.contains('fill');
  const mini = canPin && button('mini','Поверх окон',()=>request(compact()?'normal':'mini'));
  const fill = button('expand','Во весь экран',()=>request(full()?'normal':'full'));
  fill.className='view-fill';
  if (leave) button('phone','Отключиться от голосового канала',()=>{
    if (!full() || !dialog.open || !voice.channelId) return;
    dialog.close();
    leave();
  });
  const close = button('close','Свернуть (Esc)',()=>dialog.close(),dialog);
  const previous = button('right','Предыдущее видео (←)',()=>move(-1),dialog);
  previous.className = 'view-left';
  const next = button('right','Следующее видео (→)',()=>move(1),dialog);
  const remote = !root.classList.contains('video-self');
  const channel = dialog.classList.contains('in-channel');
  const heading = document.createElement('div');
  heading.className = 'view-channel';
  heading.innerHTML = (remote?'':icon('volume',19))+'<strong class="cut"></strong>'+icon('right',13)+
    '<b class="cut"></b><span>В эфире</span>';
  heading.querySelector('strong').textContent = room || 'Голосовой канал';
  heading.querySelector('b').textContent = name;
  dialog.append(heading);
  const speaker = remote && Number.isSafeInteger(tile.id) && tile.id > 0
    ? personalVolume(tile.id) : null;
  let feedback, feedbackTimer;
  function streamLevel(delta) {
    const level=tile.changeStreamSound?.(delta);
    if (!level) return false;
    if (!feedback) {
      feedback=document.createElement('output');
      feedback.className='view-feedback';
      dialog.append(feedback);
    }
    feedback.hidden=false;
    feedback.textContent='Звук трансляции · '+level;
    clearTimeout(feedbackTimer);
    feedbackTimer=setTimeout(()=>feedback.hidden=true,1050);
    return true;
  }

  // Keep the author's level separate from the headphones, which control the whole call.
  function personalVolume(id) {
    const group = document.createElement('div');
    group.className = 'view-person';
    dialog.append(group);
    const mute = button('volume','Громкость собеседника',()=>{
      set(voice.volume(id) ? 0 : voice.previousVolume(id),true);
    },group);
    mute.setAttribute('aria-keyshortcuts','Shift+F10');
    const panel = document.createElement('div');
    panel.className = 'view-level';
    panel.hidden = true;
    panel.innerHTML = '<input type="range" min="0" max="200" aria-label="Громкость собеседника">' +
      '<button type="button" title="Вернуть 100%" aria-label="Вернуть громкость собеседника на 100%"></button>';
    group.append(panel);
    const range = panel.firstElementChild, value = panel.lastElementChild;
    function sync() {
      const level = voice.volume(id);
      if (value.textContent === level+'%') return;
      if (mute.getAttribute('aria-pressed')!==String(!level)) {
        const label = level ? 'Заглушить собеседника у себя' : 'Вернуть голос собеседника · '+voice.previousVolume(id)+'%';
        mute.title = label+' · Колесо для громкости · ПКМ для настройки';
        mute.setAttribute('aria-label',label);
        mute.setAttribute('aria-pressed',String(!level));
        mute.innerHTML = icon(level?'personVoice':'volumeOff',18);
      }
      delete mute.dataset.wheelLevel;
      range.value = level;
      range.setAttribute('aria-valuetext',level+'%');
      value.textContent = level+'%';
    }
    function set(level,save) {
      if (!dialog.open || tile.dialog!==dialog || !voice.channelId) return;
      voice.setVolume(id,level,save);
      sync();
    }
    function hide() { panel.hidden = true; }
    function open(e) {
      e.preventDefault();
      e.stopPropagation();
      wake();
      panel.hidden = false;
      range.focus({preventScroll:true});
    }
    listen(mute,'contextmenu',open);
    listen(caption,'contextmenu',open);
    listen(mute,'keydown',e=>{
      if (e.key==='ContextMenu' || (e.shiftKey && e.key==='F10')) open(e);
    });
    listen(dialog,'pointerdown',e=>{ if (!group.contains(e.target)) hide(); });
    listen(dialog,'focusin',e=>{ if (!group.contains(e.target)) hide(); });
    listen(window,'blur',hide);
    listen(group,'keydown',e=>{
      if (panel.hidden || e.key!=='Escape') return;
      e.preventDefault();
      hide();
      mute.focus({preventScroll:true});
    });
    listen(range,'input',()=>set(range.valueAsNumber,false));
    listen(range,'change',()=>set(range.valueAsNumber,true));
    listen(value,'click',()=>set(100,true));
    listen(group,'wheel',e=>{
      const direction = volumeStep(e,group);
      if (!direction) return;
      wake();
      set(voice.volume(id)+direction,true);
      mute.dataset.wheelLevel = value.textContent;
      clearTimeout(mute.volumeTimer);
      mute.volumeTimer = setTimeout(()=>delete mute.dataset.wheelLevel,900);
    });
    return {sync,destroy() { clearTimeout(mute.volumeTimer); group.remove(); }};
  }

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
    speaker?.sync();
    const expanded=full();
    if (fill.getAttribute('aria-pressed')!==String(expanded)) {
      fill.setAttribute('aria-pressed',String(expanded));
      state(fill,false,expanded?'shrink':'expand',expanded?'Выйти из полноэкранного режима (Esc)':'Во весь экран (F)');
      fill.setAttribute('aria-keyshortcuts','F F11');
    }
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
  let step = 0, x = 0, y = 0, drag, frame, fittedWidth, fittedHeight;
  const idleMs = 2600;
  let timer, hideAt, sample, statsTimer, fps;
  function measure() {
    const {totalVideoFrames,droppedVideoFrames} = video.getVideoPlaybackQuality();
    const frames = totalVideoFrames - droppedVideoFrames;
    const now = performance.now();
    fps = sample && Math.round(1000*(frames-sample.frames)/(now-sample.now));
    sample = {frames,now};
    statsTimer = setTimeout(measure,1200);
    size();
  }
  function size() {
    if (!remote || !video.videoWidth) return;
    const label = video.videoWidth+'×'+video.videoHeight+(fps>0 ? ' · '+fps+' FPS' : '');
    if (caption.dataset.size !== label) caption.dataset.size = label;
  }
  function sleep() {
    clearTimeout(timer);
    clearTimeout(statsTimer);
    timer = statsTimer = sample = fps = null;
    dialog.classList.add('idle');
  }
  function checkIdle() {
    const wait = hideAt - performance.now();
    if (wait > 0) timer = setTimeout(checkIdle,Math.ceil(wait));
    else sleep();
  }
  function wake() {
    if (document.hidden) return;
    // Mouse movement extends a single deadline instead of creating a timer per event.
    hideAt = performance.now()+idleMs;
    if (timer) return;
    timer = setTimeout(checkIdle,idleMs);
    dialog.classList.remove('idle');
    if (remote && video.getVideoPlaybackQuality) measure();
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
    const bounds = event && view.getBoundingClientRect();
    const px = event ? event.clientX-bounds.left-view.clientWidth/2 : 0;
    const py = event ? event.clientY-bounds.top-view.clientHeight/2 : 0;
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
    // Match the headphones' trackpad threshold, using only the direction here.
    const direction = Math.sign(volumeStep(e,view));
    e.preventDefault();
    if (direction) zoom(direction,e);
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
  listen(view,'lostpointercapture',()=>{
    drag = null;
    if (frame) {
      cancelAnimationFrame(frame);
      frame = null;
      position();
    }
  });
  listen(view,'pointermove',e=>{
    if (drag?.id !== e.pointerId) return;
    x = e.clientX-drag.x;
    y = e.clientY-drag.y;
    if (!frame) frame = requestAnimationFrame(()=>{ frame = null; position(); });
  });
  // A single click wakes the controls. Keyboard activation zooms about the centre.
  listen(view,'click',e=>{
    if (!e.detail) zoom(step ? -step : steps.indexOf(2));
  });
  listen(view,'dblclick',e=>zoom(step ? -step : steps.indexOf(2),e));
  listen(document,'visibilitychange',()=>document.hidden ? sleep() : wake());
  listen(dialog,'pointermove',wake);
  listen(dialog,'pointerdown',wake);
  listen(dialog,'focusin',wake);
  listen(dialog,'cancel',e=>{
    if (full()) {
      e.preventDefault();
      request('normal');
    }
  });
  listen(dialog,'keydown',e=>{
    e.stopPropagation();
    wake();
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.target.matches('input')) return;
    if (e.key==='Escape' && (full() || channel)) {
      if (!e.repeat) {
        if (full()) request('normal');
        else dialog.close();
      }
    } else if (!e.shiftKey && (e.code==='KeyF' || e.key==='F11') && !compact()) {
      if (!e.repeat) fill.click();
    } else if (!e.shiftKey && e.code==='KeyM' && tile.changeStreamSound) {
      if (!e.repeat && !streamLevel(0)) return;
    } else if (!step && !e.shiftKey && (e.key==='ArrowUp' || e.key==='ArrowDown')) {
      if (!streamLevel(e.key==='ArrowUp' ? 5 : -5)) return;
    } else if (e.key==='+' || e.key==='=') zoom(1);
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
    modeChanged() {
      sync();
      resize();
      wake();
      if (dialog.open) view.focus({preventScroll:true});
    },
    navigation(count) { previous.hidden = next.hidden = count < 2; },
    destroy() {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      clearTimeout(statsTimer);
      clearTimeout(feedbackTimer);
      feedback?.remove();
      events.abort();
      speaker?.destroy();
      for (const control of [tools,close,previous,next,heading]) control.remove();
      delete caption.dataset.size;
      video.style.translate = video.style.scale = '';
      view.classList.remove('zoomed');
    }
  };
}
