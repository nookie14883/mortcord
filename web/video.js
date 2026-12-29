import {icon} from './icons.js';
import {streamControl} from './streamsound.js';
import {viewerControls} from './viewer.js';
import {SCREEN_FPS} from './screencodec.js';
import {desktopCapture,nativeScreen,cancelPicker,pauseCapture,resizeCapture,stopCapture} from './native-media.js';

// One negotiated video slot per direct connection. Relay viewers share an encoder.
export function videoCodecs() {
  try {
    if (!RTCPeerConnection.prototype.addTransceiver || !RTCRtpSender.prototype.replaceTrack ||
        !RTCRtpTransceiver.prototype.setCodecPreferences) return null;
    const vp8 = c => c.mimeType.toLowerCase() === 'video/vp8';
    const receive = RTCRtpReceiver.getCapabilities('video').codecs;
    if (!receive.some(vp8) || !RTCRtpSender.getCapabilities('video').codecs.some(vp8)) return null;
    // Keep the offer within the signalling limit even on hosts with many H.264 profiles.
    return receive.filter(c => vp8(c) || c.mimeType.toLowerCase() === 'video/rtx');
  } catch { return null; }
}

const kinds = {
  screen:{label:'Экран'},
  camera:{label:'Камера', width:960, height:540, fps:24, bitrate:750000},
};
const resolutions = [
  {width:854, height:480, label:'480p', bitrate:900000},
  {width:1280, height:720, label:'720p', bitrate:1800000},
  {width:1920, height:1080, label:'1080p', bitrate:3600000},
  {width:2560, height:1440, label:'2K', bitrate:6000000},
];
const rates = [30,60,120];
const relaySizes = [
  {width:854,height:480,label:'480p',bitrate:720000},
  {width:960,height:540,label:'540p',bitrate:860000},
  {width:1280,height:720,label:'720p',bitrate:1100000},
];
const relayRates = [12,20,SCREEN_FPS];
const qualityLabel = mode => mode.label+' · '+mode.fps+' FPS';
function relayProfile({height,fps}) {
  const size = relaySizes.find(item=>item.height===height) || relaySizes[2];
  if (!relayRates.includes(fps)) fps = SCREEN_FPS;
  const bitrate = Math.round(size.bitrate * Math.sqrt(fps / SCREEN_FPS));
  return {...size,fps,bitrate};
}
function profile(height, fps) {
  const size = resolutions.find(item => item.height === height) || resolutions[1];
  if (!rates.includes(fps)) fps = 30;
  return {...size, fps, bitrate:Math.round(size.bitrate * Math.sqrt(fps / 30))};
}

// A mesh encodes one stream per listener. Don't capture frames that all
// outgoing encoders would immediately discard.
function meshLimit(count) {
  if (count > 3) return profile(720,30);
  if (count > 1) return profile(1080,60);
  return profile(1440,120);
}

function constrained(selected,count) {
  const limit = meshLimit(count);
  return profile(Math.min(selected.height,limit.height), Math.min(selected.fps,limit.fps));
}
function constraints({width,height,fps}) {
  const target = value => ({ideal:value,max:value});
  return {width:target(width),height:target(height),frameRate:target(fps)};
}
function screenStream(settings) {
  if (desktopCapture) return nativeScreen(settings);
  return navigator.mediaDevices.getDisplayMedia({audio:false,video:constraints(settings)});
}
async function resizeScreen(track,settings) {
  if (!resizeCapture(track,settings)) await track.applyConstraints(constraints(settings));
}
function remember(key, {height,fps}) {
  try { localStorage.setItem(key,JSON.stringify({height,fps})); } catch {}
}
const preferenceKey = (prefix,relay) => prefix+(relay ? 'screenRelay' : 'screen');
function choose(modal, prefix, count, start, mixed, live, audio=false) {
  const relayOnly = !count && mixed;
  const key = preferenceKey(prefix,relayOnly);
  let saved;
  try { saved = JSON.parse(localStorage.getItem(key)); } catch {}
  const wanted = live || saved || {};
  const current = relayOnly ? relayProfile(wanted) : constrained(profile(wanted.height,wanted.fps),count);
  const limit = meshLimit(count);
  const sizes = relayOnly ? relaySizes : resolutions;
  const speeds = relayOnly ? relayRates : rates;
  const choice = (name, value, label, detail = '') => `<label>
    <input type="radio" name="${name}" value="${value}" ${value === current[name] ? 'checked' : ''}
      ${value > limit[name] ? 'disabled' : ''}>
    <span>${label}${detail ? '<small>'+detail+'</small>' : ''}</span></label>`;
  const solo = !count && !mixed;
  modal(live ? 'Качество трансляции' : 'Показ экрана', `<section id="screenOptions" class="${live ? 'quality-live' : ''}" ${solo ? 'data-solo' : ''}>
    <fieldset><legend>Разрешение</legend><div class="screen-sizes ${relayOnly?'':'four'}">
      ${sizes.map(s => choice('height',s.height,s.label,s.width+'×'+s.height)).join('')}
    </div></fieldset>
    <fieldset><legend>Частота кадров</legend><div class="screen-rates">
      ${speeds.map(f => choice('fps',f,f+' FPS')).join('')}
    </div></fieldset>
    <p aria-live="polite"></p>
    <button type="button" class="primary" id="screenStart">${live ? icon('check',18)+'Применить' : icon('screen',18)+'Выбрать экран или окно'}</button>
    ${live || audio ? '' : '<small>Показ без звука</small>'}
  </section>`);
  const panel = document.getElementById('screenOptions');
  const value = name => Number(panel.querySelector('input[name="'+name+'"]:checked')?.value);
  const selected = () => relayOnly ? relayProfile({height:value('height'),fps:value('fps')}) :
    profile(value('height'),value('fps'));
  const hint = panel.querySelector('p');
  function describe() {
    const mode = selected();
    hint.textContent = solo ? 'Первый вошедший увидит экран автоматически.' :
      relayOnly ? 'Через сервер · до '+qualityLabel(mode) :
      mixed ? 'Для зрителей через сервер · до '+qualityLabel(relayProfile(mode)) :
      count > 1 ? 'Для этой группы до '+qualityLabel(limit) :
      mode.fps > 30 ? 'Для игр и быстрого движения. Частота зависит от источника и сети.' :
      'Для текста и работы с окнами.';
  }
  panel.onchange = describe;
  describe();
  panel.querySelector('#screenStart').onclick = () => {
    const settings = selected();
    if (!live) remember(key,settings);
    panel.closest('dialog').close();
    start(settings);
  };
}

// Preserve aspect ratio and let a congested receiver step down independently.
function limits(intent, stage) {
  const {profile, senders, track} = intent, count = Math.max(1,senders.size);
  const camera = intent.kind === 'camera';
  // The Windows producer already applies both ceilings. Immediately after
  // a resize getSettings() may still describe the *previous* frame.
  const source = desktopCapture && !camera ? {} : track.getSettings?.() || {};
  const total = camera ? 2400000 : 10000000;
  const cap = Math.min(profile.bitrate, total / count);
  const rate = Math.min(source.frameRate || Infinity, profile.fps);
  const scale = Math.max(1, (source.height || 0) / profile.height, (source.width || 0) / profile.width);
  return {
    maxBitrate:Math.max(200000, Math.min(stage >= 3 ? 860000 : Infinity, Math.floor(cap * .62 ** stage))),
    maxFramerate:Math.min(rate, Math.max(12, Math.round(rate / (2 ** stage)))),
    scaleResolutionDownBy:scale * (stage >= 3 ? 2 : stage > 1 ? 1.5 : 1),
  };
}

// A resized window or a changing source frame rate can alter the cap even
// without a congestion event. Only write when our requested limits change.
async function applyLimits(intent, sender, state, stage) {
  const next = limits(intent, stage);
  if (Object.keys(next).every(key => next[key] === state.applied?.[key])) return;
  const params = sender.getParameters();
  Object.assign(params.encodings[0], next);
  state.applying = sender.setParameters(params);
  try { await state.applying; }
  finally { state.applying = null; }
  state.applied = next;
}

// Treat repeated retransmissions as pressure on this viewer's uplink.
// Ignore old counters, sparse updates on idle desktops and SSRC changes.
function retransmissions(state, row) {
  const {ssrc, packetsSent:sent, retransmittedPacketsSent:retried} = row;
  const previous = state.packets;
  state.packets = {ssrc, sent, retried};
  if (!previous || previous.ssrc !== ssrc) return 0;
  const packets = sent - previous.sent, retries = retried - previous.retried;
  return packets >= 25 && retries > 0 && retries <= packets ? retries / packets : 0;
}

// Remote microphone feedback measures the direction competing with our
// video upload. A repeated RTCP report is not a second congestion event.
export function videoStage(state, row, now) {
  const {uplink, quality} = state.peer;
  const recent = uplink && now >= uplink.at && now - uplink.at < 10000;
  const audio = recent ? uplink : quality;
  const voiceBusy = audio?.lossPercent >= 5 || audio?.jitterMs >= 45;
  const retry = retransmissions(state, row);
  const videoBusy = retry >= .05 || row.qualityLimitationReason === 'cpu' ||
    row.qualityLimitationReason === 'bandwidth';
  const fresh = recent && state.lastAudio !== uplink.at;
  if (recent) state.lastAudio = uplink.at;
  if (recent && !fresh && voiceBusy && !videoBusy) return state.stage;
  const severe = retry >= .12 || (fresh ? uplink.lossPercent >= 10 || uplink.jitterMs >= 80 :
    !recent && quality?.lossPercent >= 12);
  state.runs = videoBusy || voiceBusy ? Math.max(0,state.runs)+1 : Math.min(0,state.runs)-1;
  if (severe || state.runs >= 2) {
    // Reserve the last step for repeated trouble hearing this microphone.
    const ceiling = fresh && voiceBusy ? 3 : 2;
    return state.stage < ceiling ? state.stage+1 : state.stage;
  }
  return state.runs <= -4 ? Math.max(0,state.stage-1) : state.stage;
}

const direct = peer => peer.v5 && !peer.failed && !peer.relay &&
  peer.pc?.connectionState === 'connected' && peer.slot?.currentDirection === 'sendrecv';

function player(track) {
  const video = document.createElement('video');
  video.autoplay = video.muted = video.playsInline = video.disablePictureInPicture = true;
  video.srcObject = new MediaStream([track]);
  return video;
}

export function createVideo(peers, context, changed, notify, storagePrefix = 'mortcord.') {
  const rail = document.getElementById('videos');
  const tiles = new Map();
  const relayed = p => context().videoRelay?.ready && p.v6 && !p.failed && p.route?.videoKey;
  const available = p => direct(p) || relayed(p);
  const viewers = () => [...peers.values()].filter(p => sharing.room.has(p.session));
  const canContinue = () => (sharing.waiting && !sharing.room.size) ||
    viewers().some(p => !p.failed && (available(p) || (sharing.waiting && p.v5 && !p.relay) ||
      (context().videoRelay?.ready && p.v6 && p.relay)));
  const visibleTiles = () => [...tiles.values()].filter(tile => !tile.folded);
  let sharing, focused, stage, captureRevision = 0;
  const api = {
    name:() => 'Участник',
    room:() => '',
    watch(id) {
      const tile = id ? tiles.get(id) : [...tiles.values()].find(t=>!t.fold) || tiles.values().next().value;
      if (!tile) return false;
      if (tile.folded) foldPreview(tile);
      if (tile.folded) return false;
      if (stage?.open) stage.select(tile);
      else expand(tile,true);
      return true;
    },
    hideStage() { stage?.close(); },
    modal:null,
    get active() { return sharing?.live ? sharing.kind : null; },
    get captureRevision() { return captureRevision; },
    get sharingSound() { return api.active==='screen' && !!sharing.sound; },
    muteScreen() { setShareSound(false); },
    get paused() { return !!sharing?.paused; },
    get published() { return api.paused || sharing?.waiting ? null : api.active && sharing.sound ? 'screen_audio' : api.active; },
    syncControls() { focused?.sync(); },
    get pending() { return sharing && !sharing.live ? sharing.kind : null; },
    toggle:kind => toggle(kind), stop, sync, receive, drop,
    clear() {
      stop(true);
      for (const id of tiles.keys()) remove(id);
    },
  };

  function remove(id) {
    const tile = tiles.get(id);
    if (!tile) return;
    tiles.delete(id);
    focused?.navigation(visibleTiles().length);
    tile.dialog?.close();
    tile.video.srcObject = null;
    tile.releaseVolume?.();
    tile.root.remove();
    rail.hidden = !visibleTiles().length;
  }

  function expand(first,inChannel = false) {
    if (first.dialog || first.folded) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'video-focus';
    const channel = inChannel && matchMedia('(min-width: 860px)').matches;
    // Keep channel navigation interactive in the call view. The floating
    // thumbnail can also open a full-window viewer with the same renderer.
    if (channel) {
      dialog.classList.add('in-channel');
      dialog.setAttribute('closedby','closerequest');
      dialog.select = next => {
        if (next !== tile) present(next);
        tile.view.focus({preventScroll:true});
      };
      stage = dialog;
    }
    const marker = document.createComment('video');
    let tile, controls;
    // Keep one native window and the same decoder when switching streams.
    const host = window.chrome?.webview;
    let requested = 'normal';
    function request(next) {
      requested = next;
      const data = 'viewer:'+next;
      if (host) host.postMessage(data);
      else mode({data});
    }
    function mode({data}) {
      if (data !== 'viewer:mini' && data !== 'viewer:full' && data !== 'viewer:normal') return;
      requested = data.slice(7);
      dialog.classList.toggle('compact',requested === 'mini');
      dialog.classList.toggle('fill',requested === 'full');
      controls.modeChanged();
    }
    function unpin() {
      if (requested !== 'normal' && host) request('normal');
    }
    if (host) {
      host.addEventListener('message',mode);
      window.addEventListener('pagehide',unpin);
    }
    function restore() {
      controls.destroy();
      if (focused === controls) focused = null;
      tile.dialog = null;
      if (tiles.get(tile.id) !== tile) return marker.remove();
      marker.replaceWith(tile.root);
      tile.view.title = 'Развернуть';
    }
    function present(next) {
      if (tile) restore();
      tile = next;
      tile.dialog = dialog;
      tile.root.before(marker);
      dialog.setAttribute('aria-label',tile.caption.textContent);
      tile.view.removeAttribute('title');
      dialog.append(tile.root);
      controls = focused = viewerControls(dialog,tile,context().voice,move,
        {request,canPin:!!host,leave:api.leave},api.room(),api.name(tile.id));
      controls.sync();
      controls.navigation(visibleTiles().length);
      if (dialog.open) tile.view.focus({preventScroll:true});
    }
    function move(delta) {
      const all = visibleTiles();
      if (!dialog.open || all.length < 2) return;
      present(all[(all.indexOf(tile)+delta+all.length)%all.length]);
    }
    dialog.addEventListener('close', () => {
      if (stage === dialog) stage = null;
      host?.removeEventListener('message',mode);
      window.removeEventListener('pagehide',unpin);
      unpin();
      restore();
      if (tiles.get(tile.id) === tile && (!channel || document.activeElement===document.body))
        tile.view.focus({preventScroll:true});
      dialog.remove();
    }, {once:true});
    document.body.append(dialog);
    present(first);
    if (channel) dialog.show();
    else dialog.showModal();
  }
  // Keep the system picker grant until Stop. Old viewers understand "off",
  // so pausing works without a new wire status or a second media track.
  function pause(tile, button) {
    const intent = sharing;
    if (!intent?.live || intent.editing || intent.track !== tile.track || intent.kind !== 'screen') return;
    if (intent.paused) {
      sync();
      if (sharing !== intent || intent.track.readyState !== 'live') return;
    }
    intent.paused = !intent.paused;
    intent.track.enabled = !intent.paused;
    pauseCapture(intent.track,intent.paused);
    tile.root.classList.toggle('paused',intent.paused);
    updateFold(tile);
    button.title = intent.paused ? 'Продолжить показ' : 'Пауза';
    button.setAttribute('aria-label', button.title);
    button.innerHTML = icon(intent.paused ? 'play' : 'pause',16);
    sync();
    changed();
  }

  function updateShareSound(tile) {
    const button = tile?.shareSound;
    if (!button || tile.track !== sharing?.track) return;
    button.hidden = !tile.track.audioApproved;
    if (button.hidden) return;
    const on = sharing.sound;
    const label = on ? 'Отключить звук трансляции' : 'Включить звук трансляции';
    button.setAttribute('aria-label',label);
    button.setAttribute('aria-pressed',String(on));
    button.title = label + (tile.track.audioScope==='desktop' ? ' · Весь ПК без Mortcord' : ' · Только приложение');
    button.innerHTML = icon(on ? 'volume' : 'volumeOff',16);
  }

  // A local mute stops WASAPI and the Opus queue synchronously. The same
  // choice survives pause, changing windows and the first viewer joining.
  function setShareSound(on) {
    const intent = sharing;
    if (!intent?.live || intent.kind!=='screen' || !intent.track.audioApproved ||
        intent.sound===on || (on && intent.editing)) return;
    intent.soundMuted = !on;
    intent.sound = on;
    if (!on) context().voice?.streamAudio?.stop();
    updateShareSound(tiles.get(intent.id));
    changed();
    sync();
  }

  function updateFold(tile) {
    const {fold, folded} = tile;
    tile.root.toggleAttribute('data-waiting',sharing.waiting);
    const status = sharing.editing === 'source' ? 'Выбор окна…' : sharing.paused ? 'Показ на паузе' :
      sharing.waiting ? 'Ждём зрителя' : sharing.kind === 'screen' ? 'Идёт показ экрана' : 'Камера включена';
    fold.title = folded ? status+' · Показать превью' : 'Свернуть превью без остановки видео';
    fold.setAttribute('aria-label',fold.title);
    fold.setAttribute('aria-expanded',String(!folded));
    fold.innerHTML = folded ? icon('expand',16)+'<span class="cut">'+status+'</span>' : icon('minus',18);
  }

  // Detach only the local renderer. Senders and the relay own the live track.
  function foldPreview(tile) {
    if (tile.dialog || !sharing?.live || sharing.track !== tile.track || sharing.editing) return;
    tile.folded = !tile.folded;
    tile.root.classList.toggle('folded',tile.folded);
    tile.view.hidden = tile.folded;
    if (tile.folded) {
      tile.video.srcObject = null;
      rail.before(tile.root);
    } else {
      rail.prepend(tile.root);
      tile.video.srcObject = new MediaStream([tile.track]);
      rail.scrollLeft = 0;
    }
    rail.hidden = !visibleTiles().length;
    updateFold(tile);
    tile.fold.focus({preventScroll:true});
  }

  function show(id, track, kind, local = false) {
    if (!rail) return;
    let tile = tiles.get(id);
    if (tile && tile.track !== track) {
      remove(id);
      tile = null;
    }
    if (!tile) {
      const root = document.createElement('div');
      const view = document.createElement('button');
      const caption = document.createElement('span');
      const video = player(track);
      tile = {id, root, view, video, caption, track};
      root.className = 'video-tile';
      root.dataset.user = id;
      view.className = 'video-view';
      view.title = 'Развернуть';
      view.type = 'button';
      view.onclick = () => expand(tile);
      caption.className = 'video-caption';
      view.append(video, caption);
      root.append(view);
      if (local) {
        const actions = document.createElement('div');
        actions.className = 'video-actions';
        root.append(actions);
        if (kind === 'screen') {
          const add = (name,glyph,title,action) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'video-'+name;
            button.title = title;
            button.setAttribute('aria-label',title);
            button.innerHTML = icon(glyph,16);
            button.onclick = () => action(tile,button);
            actions.append(button);
            return button;
          };
          add('pause','pause','Пауза',pause);
          tile.shareSound = add('share-sound','volume','Звук трансляции',t=>{
            if (sharing?.track===t.track) setShareSound(!sharing.sound);
          });
          updateShareSound(tile);
          add('switch','switchWindow','Сменить окно или экран',t=>editScreen(t));
          add('settings','settings','Качество трансляции',selectQuality);
        }
        const end = document.createElement('button');
        end.type = 'button';
        end.className = 'video-stop';
        end.textContent = 'Остановить';
        end.setAttribute('aria-label','Остановить');
        end.title = 'Остановить · Ctrl+Shift+E';
        end.setAttribute('aria-keyshortcuts','Control+Shift+E');
        end.onclick = () => { if (sharing?.track === tile.track) stop(); };
        root.classList.add('video-self');
        tile.fold = document.createElement('button');
        tile.fold.type = 'button';
        tile.fold.className = 'video-fold';
        tile.fold.onclick = () => foldPreview(tile);
        updateFold(tile);
        root.insertBefore(tile.fold,actions);
        actions.append(end);
      }
      tiles.set(id, tile);
      focused?.navigation(visibleTiles().length);
      rail.append(root);
      rail.hidden = false;
      video.play().catch(() => {
        if (tiles.get(id) === tile && !tile.folded && tile.track === track)
          notify('Не удалось показать видео. Проверьте обновления WebView2.');
      });
    }
    const text = (local ? 'Вы' : api.name(id)) + ' · ' + kinds[kind].label;
    if (tile.caption.textContent !== text) {
      if (local) tile.caption.textContent = text;
      else {
        const name = document.createElement('span');
        name.textContent = text;
        tile.caption.replaceChildren(name);
        tile.caption.title = text;
        tile.dialog?.setAttribute('aria-label',text);
      }
    }
    if (tile.root.dataset.kind !== kind) tile.root.dataset.kind = kind;
    if (!local && kind==='screen') streamControl(tile,peers.get(id),context().voice?.streamAudio);
    else tile.releaseVolume?.();
  }

  function stop(silent = false) {
    document.getElementById('screenOptions')?.closest('dialog')?.close();
    const old = sharing;
    if (!old) return;
    sharing = null;
    context().voice?.streamAudio?.stop();
    context().videoRelay?.end();
    cancelPicker();
    if (desktopCapture && old.kind==='camera' && !old.track)
      window.chrome.webview.postMessage('access:cancel:camera');
    stopCapture(old.track);
    remove(old.id);
    for (const sender of old.senders.keys()) sender.replaceTrack(null).catch(() => {});
    if (!silent) changed();
  }

  function cancel(reason) {
    stop();
    notify(reason);
  }

  function sync() {
    const picker = document.getElementById('screenOptions');
    if (picker && (context().muted || (!picker.hasAttribute('data-solo') && ![...peers.values()].some(available))))
      picker.closest('dialog')?.close();
    if (sharing) {
      // Bind the first session before its transport is ready. A replacement
      // session or a second arrival must still trigger the audience guard.
      if (sharing.waiting && !sharing.room.size && peers.size === 1)
        sharing.room.add(peers.values().next().value.session);
      if (context().muted) cancel('Передача видео остановлена из-за ограничения на сервере.');
      else if ([...peers.values()].some(p => !sharing.room.has(p.session)))
        cancel('К звонку присоединился новый участник. Чтобы продолжить показ, включите его снова.');
      else if (!canContinue()) cancel('В звонке не осталось зрителей. Видео остановлено.');
      else if (sharing.waiting) {
        const peer = peers.values().next().value;
        if (sharing.live && !sharing.paused && !sharing.editing && peer && available(peer)) startViewing(sharing,peer);
      } else if (sharing.live && !sharing.paused && !sharing.editing && performance.now() >= sharing.nextCheck) {
        sharing.nextCheck = performance.now() + 3200;
        for (const [sender, state] of sharing.senders) monitor(sharing, sender, state);
        quality(sharing);
      }
    }
    // The relay discards video before voice_status. Keep the first keyframe
    // until the service has acknowledged this source, including after Resume.
    const {videoRelay, announced} = context();
    // The last direct viewer may leave or move to the relay mid-stream.
    // Stop reading 2K/120 frames that no remaining encoder can use.
    if (sharing?.live && sharing.kind === 'screen' && !sharing.editing && !sharing.waiting &&
        !sharing.senders.size && (sharing.profile.height > 720 || sharing.profile.fps > SCREEN_FPS) &&
        viewers().some(relayed)) {
      sharing.profile = relayProfile(sharing.profile);
      sharing.track.contentHint = 'detail';
      resizeScreen(sharing.track,sharing.profile).catch(()=>{});
      quality(sharing);
    }
    const sending = announced && announced === api.published && sharing.editing !== 'source';
    const source=sharing;
    context().voice?.streamAudio?.send(sending ? source : null,sending ? viewers() : [],()=>{
      if (!source || sharing!==source) return;
      source.sound=false;
      updateShareSound(tiles.get(source.id));
      notify('Аудиоисточник недоступен. Показ продолжается без звука.');
      changed();
    });
    videoRelay?.sync(peers, sending ? sharing : null, show, remove, cancel);
    for (const peer of peers.values()) {
      if (peer.route && tiles.has(peer.id)) streamControl(tiles.get(peer.id),peer,context().voice?.streamAudio);
      const track = peer.slot?.receiver.track;
      if (!track) continue;
      const kind = peer.videoKind;
      const visible = direct(peer) && !peer.serverMuted && (kind === 'camera' || kind === 'screen');
      if (track.enabled !== visible) track.enabled = visible;
      if (visible && !track.muted && track.readyState === 'live') show(peer.id, track, kind);
      else remove(peer.id);
    }
  }

  function receive(peer, slot) {
    peer.slot = slot;
    const track = slot.receiver.track;
    track.onmute = track.onunmute = track.onended = sync;
    sync();
  }

  function drop(peer) {
    context().videoRelay?.drop(peer);
    if (peer.slot) sharing?.senders.delete(peer.slot.sender);
    if (peer.slot) {
      const track = peer.slot.receiver.track;
      track.onmute = track.onunmute = track.onended = null;
      track.stop();
      peer.slot = null;
      remove(peer.id);
    }
    if (sharing && !canContinue()) cancel('В звонке не осталось зрителей. Видео остановлено.');
  }

  function quality(intent) {
    if (intent.kind !== 'screen') return;
    const tile = tiles.get(intent.id);
    if (!tile || sharing !== intent) return;
    const {width,height,frameRate} = intent.track.getSettings?.() || {};
    const requested = intent.requested;
    const source = width && height ? width+'×'+height+(frameRate?' · до '+Math.round(frameRate)+' к/с':'') : '';
    const reports = [...intent.senders.values()].filter(state => direct(state.peer));
    const outputs = reports.map(state => state.output).filter(Boolean);
    const limited = requested.height > intent.profile.height || requested.fps > intent.profile.fps ||
      reports.some(state => state.stage);
    const backup = viewers().some(relayed);
    const relay = relayProfile(intent.profile);
    const suffix = !reports.length && backup ? 'До '+qualityLabel(relay) :
      outputs.length === 1 && reports.length === 1 ? outputs[0] : source;
    const text = intent.waiting ? 'Экран · Ждём зрителя' : 'Вы · Экран' + (suffix ? ' · '+suffix : '');
    if (tile.caption.textContent !== text) tile.caption.textContent = text;
    tile.caption.title = ['Выбрано '+requested.width+'×'+requested.height+' · '+requested.fps+' к/с',
      source && 'Захват '+source, backup && 'Через сервер · до '+qualityLabel(relay),
      ...reports.map(state => state.output && api.name(state.peer.id)+' · '+state.output),
      limited && 'Качество снижено для сохранения связи'].filter(Boolean).join('\n');
    tile.caption.classList.toggle('limited', limited);
  }

  // Sample only on regular voice updates. Back off after one severe or
  // two moderate intervals. Four good intervals restore one step.
  async function monitor(intent, sender, state) {
    if (state.busy || !direct(state.peer)) return;
    state.busy = true;
    try {
      const report = await sender.getStats?.().catch(() => null);
      if (sharing !== intent || intent.paused || intent.editing || !direct(state.peer) || intent.senders.get(sender) !== state) return;
      const row = report && [...report.values()].find(r => r.type === 'outbound-rtp' && r.kind === 'video' && !r.isRemote);
      let next = state.stage;
      if (row) {
        state.output = row.frameWidth && row.frameHeight ? row.frameWidth+'×'+row.frameHeight+
          (Number.isFinite(row.framesPerSecond) ? ' · '+Math.round(row.framesPerSecond)+' к/с' : '') : '';
        next = videoStage(state,row,performance.now());
      }
      await applyLimits(intent, sender, state, next);
      if (next !== state.stage) {
        state.runs = 0;
        state.stage = next;
      }
      quality(intent);
    } catch { /* Optional sender statistics and live changes vary by WebView2 version. */ }
    finally { state.busy = false; }
  }

  async function send(intent, peer) {
    const sender = peer.slot.sender;
    const state = {peer, stage:0, runs:0};
    intent.senders.set(sender, state);
    // Configure the sender with the new track still disabled. A source must
    // never start uncapped just because several peers joined the room.
    await sender.replaceTrack(intent.track);
    if (sharing !== intent || !intent.senders.has(sender)) return;
    await applyLimits(intent, sender, state, 0);
  }

  async function startViewing(intent, peer) {
    const tile = tiles.get(intent.id);
    intent.editing = 'connect';
    try {
      if (direct(peer)) {
        intent.track.enabled = false;
        await send(intent,peer);
      } else {
        // A solo capture may be 2K/120. The relay never needs more than 720p/30.
        intent.profile = relayProfile(intent.requested);
        intent.track.contentHint = 'detail';
        if (intent.requested.height > intent.profile.height || intent.requested.fps > intent.profile.fps)
          await resizeScreen(intent.track,intent.profile).catch(() => {});
      }
      if (sharing !== intent) return;
      if (peers.get(peer.id) === peer && available(peer)) {
        intent.waiting = false;
        document.getElementById('screenOptions')?.closest('dialog')?.close();
        updateFold(tile);
        quality(intent);
        changed();
      }
    } catch {
      if (sharing === intent && peers.get(peer.id) === peer) cancel('Не удалось передать экран. Включите показ заново.');
    } finally {
      if (sharing === intent) {
        intent.editing = null;
        intent.track.enabled = !intent.paused;
        sync();
      }
    }
  }

  function attach(intent,track) {
    captureRevision++;
    // Only the current native selection can authorize audio. A failed or
    // closed source must not disable sound on a later successful switch.
    intent.sound = intent.kind==='screen' && !intent.soundMuted && track.audioApproved===true;
    if (track.audioUnavailable) notify('Не удалось отделить звук. Показ начат без звука.');
    intent.track = track;
    track.enabled = false;
    track.onended = () => { if (sharing === intent && intent.track === track) stop(); };
    track.contentHint = intent.kind === 'screen' && intent.profile.fps <= 30 ? 'detail' : 'motion';
  }

  function selectQuality(tile) {
    const intent = sharing;
    if (!api.modal || !intent?.live || intent.track !== tile.track || intent.editing) return;
    const count = intent.senders.size;
    choose(api.modal,storagePrefix,count,settings => {
      if (intent === sharing) editScreen(tile,settings);
    }, !intent.waiting && (!count || viewers().some(relayed)), intent.profile);
  }

  // Keep the negotiated slots, audience and pause state. A picker result
  // arriving after Stop (including a membership change) must never go live.
  async function editScreen(tile,settings) {
    const intent = sharing;
    if (!intent?.live || intent.track !== tile.track || intent.editing || intent.kind !== 'screen') return;
    const source = intent.track, switching = !settings;
    const relayOnly = !intent.waiting && !intent.senders.size;
    const next = switching ? intent.profile : relayOnly ? relayProfile(settings) :
      constrained(settings,intent.senders.size);
    if (!switching && next.height === intent.profile.height && next.fps === intent.profile.fps) return;
    const controls = tile.root.querySelectorAll('.video-actions button:not(.video-stop), .video-fold');
    intent.editing = switching ? 'source' : 'quality';
    for (const button of controls) button.disabled = true;
    let committed = false;
    try {
      if (switching) {
        source.enabled = false;
        pauseCapture(source,true);
        tile.root.classList.add('selecting');
        updateFold(tile);
        sync();
        if (sharing !== intent) return;
        const stream = await screenStream({...next,sound:canSendAudio(intent.waiting,viewers())});
        const track = stream.getVideoTracks()[0];
        for (const extra of stream.getTracks()) if (extra !== track || sharing !== intent) stopCapture(extra);
        if (sharing !== intent) return;
        if (track?.readyState !== 'live') return notify('Окно недоступно. Сохранён прежний выбор.');
        committed = true;
        source.onended = null;
        stopCapture(source);
        attach(intent,track);
        if (intent.paused) pauseCapture(track,true);
        tile.track = track;
        if (!tile.folded) tile.video.srcObject = new MediaStream([track]);
        changed();
      } else {
        await resizeScreen(source,next);
        if (sharing !== intent) return;
        committed = true;
        intent.requested = settings;
        intent.profile = next;
        source.contentHint = next.fps <= 30 ? 'detail' : 'motion';
        if (viewers().some(relayed)) context().videoRelay?.reconfigure(intent);
      }
      await Promise.all([...intent.senders].map(async ([sender,state]) => {
        if (state.applying) await state.applying.catch(()=>{});
        if (sharing !== intent || !intent.senders.has(sender)) return;
        if (switching) await sender.replaceTrack(intent.track);
        if (sharing !== intent || !intent.senders.has(sender)) return;
        state.output = state.packets = state.applied = null;
        await applyLimits(intent,sender,state,state.stage);
      }));
      if (settings && sharing === intent) remember(preferenceKey(storagePrefix,relayOnly),next);
    } catch (error) {
      if (sharing !== intent) return;
      if (committed) return cancel('Не удалось передать изменения. Запустите показ заново.');
      if (!switching) notify('Не удалось изменить качество. Прежние настройки сохранены.');
      else if (!['AbortError','NotAllowedError'].includes(error.name)) notify('Не удалось сменить окно. Сохранён прежний выбор.');
    } finally {
      if (sharing === intent) {
        tile.root.classList.remove('selecting');
        for (const button of controls) button.disabled = false;
        intent.editing = null;
        if (switching) {
          updateFold(tile);
          updateShareSound(tile);
        }
        intent.track.enabled = !intent.paused;
        if (switching) pauseCapture(intent.track,intent.paused);
        intent.nextCheck = performance.now()+1000;
        quality(intent);
        sync();
      }
    }
  }

  function canSendAudio(waiting, room) {
    return !!(desktopCapture && window.__mortcordLoopback===true && context().voice?.streamCapable &&
      (waiting || room.some(p=>p.v7)));
  }

  async function toggle(kind, selected, fromSolo = false) {
    if (kind !== 'screen' && kind !== 'camera') return;
    if (sharing?.kind === kind) return stop();
    const {selfId, enabled, muted} = context();
    if (!enabled || !selfId || !rail) return notify('Для видео нужны подключение к звонку, новая версия сервера и WebView2.');
    if (muted) return notify('Передача видео недоступна при отключении микрофона администратором.');
    const room = [...peers.values()];
    const screen = kind === 'screen';
    const waiting = screen && (!room.length || fromSolo);
    if (fromSolo && room.length > 1) return notify('Состав канала изменился. Выберите экран заново.');
    const targets = room.filter(direct);
    const backups = room.filter(relayed);
    if (!waiting && !targets.length && !backups.length) return notify(!room.length ? 'Дождитесь собеседника в голосовом канале.'
      : room.some(p => !p.connected && !p.failed) ? 'Звонок подключается. Повторите через несколько секунд.'
      : 'Для показа обновите Mortcord у обоих участников до 0.14.0 и проверьте WebView2.');
    const devices = navigator.mediaDevices;
    if (screen ? !desktopCapture && !devices?.getDisplayMedia : !devices?.getUserMedia)
      return notify('Нет доступа к источнику видео. Обновите WebView2.');
    const sound=screen && canSendAudio(waiting,room);
    if (screen && !selected) {
      if (!api.modal) return notify('Не удалось открыть настройки показа.');
      return choose(api.modal, storagePrefix, targets.length, settings => toggle('screen',settings,waiting), !!backups.length,null,sound);
    }
    stop();
    const applied = screen ? (!targets.length && !waiting ? relayProfile(selected) : constrained(selected,targets.length)) :
      targets.length ? kinds.camera : {...kinds.camera,fps:20};
    const intent = sharing = {id:selfId, kind, waiting, sound, requested:selected, profile:applied, room:new Set(room.map(p => p.session)),
      senders:new Map(), nextCheck:performance.now()+3200};
    changed();
    try {
      // This call stays in the user activation. Never request another audio track.
      const stream = await (screen ? screenStream({...applied,sound}) :
        devices.getUserMedia({audio:false,video:constraints(applied)}));
      const track = stream.getVideoTracks()[0];
      for (const extra of stream.getTracks()) if (extra !== track || sharing !== intent) stopCapture(extra);
      if (sharing !== intent) return;
      if (!track || track.readyState !== 'live') return cancel('Не удалось получить видео с выбранного устройства.');
      attach(intent,track);
      if (!waiting) await Promise.all(targets.filter(direct).map(peer => send(intent, peer)));
      if (sharing !== intent) return;
      if (!waiting && (!targets.some(direct) || !intent.senders.size) && !viewers().some(relayed))
        return cancel('Собеседник отключился. Видео остановлено.');
      intent.live = track.enabled = true;
      show(selfId, track, kind, true);
      if (screen) quality(intent);
      changed();
      sync();
      if (sharing === intent && !waiting && viewers().some(p => !available(p)))
        notify('Часть участников ещё не может смотреть видео. Проверьте обновления Mortcord.');
    } catch (error) {
      if (sharing !== intent) return;
      if (screen && error.name === 'AbortError') return stop();
      cancel(error.name === 'NotAllowedError' || error.name === 'AbortError'
        ? screen ? 'Показ экрана отменён или не разрешён.' : 'Нет разрешения на доступ к камере.'
        : screen ? 'Не удалось начать показ. Проверьте обновления Windows и повторите выбор окна.' : 'Камера недоступна или занята другим приложением.');
    }
  }
  return api;
}
