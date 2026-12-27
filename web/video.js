import {icon} from './icons.js';
import {viewerControls} from './viewer.js';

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

function choose(modal, key, count, start, mixed) {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(key)); } catch {}
  const current = profile(saved?.height, saved?.fps);
  const limit = meshLimit(count);
  const choice = (name, value, label, detail = '') => `<label>
    <input type="radio" name="${name}" value="${value}" ${value === current[name] ? 'checked' : ''}>
    <span>${label}${detail ? '<small>'+detail+'</small>' : ''}</span></label>`;
  modal('Показ экрана', `<section id="screenOptions">
    <fieldset><legend>Разрешение</legend><div class="screen-sizes">
      ${resolutions.map(s => choice('height',s.height,s.label,s.width+'×'+s.height)).join('')}
    </div></fieldset>
    <fieldset><legend>Кадров в секунду</legend><div class="screen-rates">
      ${rates.map(f => choice('fps',f,f+' FPS')).join('')}
    </div></fieldset>
    <p>${mixed ? 'При слабой связи зритель получит видео до 720p и 20 FPS.' :
      count > 1 ? 'Для этой группы до '+limit.label+' и '+limit.fps+' FPS.' : 'Качество подстраивается под скорость соединения.'}</p>
    <button type="button" class="primary" id="screenStart">${icon('screen',18)}Выбрать экран или окно</button>
    <small>Без системного звука</small>
  </section>`);
  const panel = document.getElementById('screenOptions');
  panel.querySelector('#screenStart').onclick = () => {
    const value = name => Number(panel.querySelector('input[name="'+name+'"]:checked')?.value);
    const settings = profile(value('height'), value('fps'));
    try { localStorage.setItem(key, JSON.stringify({height:settings.height,fps:settings.fps})); } catch {}
    panel.closest('dialog').close();
    start(settings);
  };
}

// Preserve aspect ratio and let a congested receiver step down independently.
function limits(intent, stage) {
  const {profile, targets, track} = intent, count = targets.length;
  const source = track.getSettings?.() || {};
  const camera = intent.kind === 'camera';
  const total = camera ? 2400000 : 10000000;
  const cap = Math.min(profile.bitrate, total / count);
  const rate = Math.min(source.frameRate || Infinity, profile.fps);
  const scale = Math.max(1, (source.height || 0) / profile.height, (source.width || 0) / profile.width);
  return {
    maxBitrate:Math.max(200000, Math.floor(cap * .62 ** stage)),
    maxFramerate:Math.min(rate, Math.max(12, Math.round(rate / (2 ** stage)))),
    scaleResolutionDownBy:scale * (stage > 1 ? 1.5 : 1),
  };
}

// A resized window or a changing source frame rate can alter the cap even
// without a congestion event. Only write when our requested limits change.
async function applyLimits(intent, sender, state, stage) {
  const next = limits(intent, stage);
  if (Object.keys(next).every(key => next[key] === state.applied?.[key])) return;
  const params = sender.getParameters();
  Object.assign(params.encodings[0], next);
  await sender.setParameters(params);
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
  const canContinue = () => viewers().some(p => available(p) ||
    (context().videoRelay?.ready && p.v6 && p.relay && !p.failed));
  let sharing, focused;
  const api = {
    name:() => 'Участник',
    modal:null,
    get active() { return sharing?.live ? sharing.kind : null; },
    get published() { return sharing?.paused ? null : api.active; },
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
    tile.dialog?.close();
    tile.video.srcObject = null;
    tile.root.remove();
    rail.hidden = !tiles.size;
  }

  function expand(tile) {
    if (tile.dialog) return;
    const dialog = tile.dialog = document.createElement('dialog');
    dialog.className = 'video-focus';
    dialog.setAttribute('aria-label', tile.caption.textContent);
    const controls = focused = viewerControls(dialog, tile, context().voice);
    dialog.addEventListener('close', () => {
      controls.destroy();
      if (focused === controls) focused = null;
      tile.dialog = null;
      if (tiles.get(tile.id) === tile) {
        rail.append(tile.root);
        tile.view.title = 'Развернуть';
        tile.view.focus({preventScroll:true});
      }
      dialog.remove();
    }, {once:true});
    tile.view.title = 'Масштаб колёсиком · Свернуть (Esc)';
    document.body.append(dialog);
    dialog.append(tile.root);
    dialog.showModal();
    controls.sync();
  }

  // Keep the system picker grant until Stop. Old viewers understand "off",
  // so pausing works without a new wire status or a second media track.
  function pause(tile, button) {
    const intent = sharing;
    if (!intent?.live || intent.track !== tile.track || intent.kind !== 'screen') return;
    if (intent.paused) {
      sync();
      if (sharing !== intent || intent.track.readyState !== 'live') return;
    }
    intent.paused = !intent.paused;
    intent.track.enabled = !intent.paused;
    tile.root.classList.toggle('paused',intent.paused);
    button.title = intent.paused ? 'Продолжить показ' : 'Пауза';
    button.setAttribute('aria-label', button.title);
    button.innerHTML = icon(intent.paused ? 'play' : 'pause',16);
    sync();
    changed();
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
        if (kind === 'screen') {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'video-pause';
          button.title = 'Пауза';
          button.setAttribute('aria-label',button.title);
          button.innerHTML = icon('pause',16);
          button.onclick = () => pause(tile,button);
          root.append(button);
        }
        const end = document.createElement('button');
        end.type = 'button';
        end.className = 'video-stop';
        end.textContent = 'Остановить';
        end.onclick = () => stop();
        root.classList.add('video-self');
        root.append(end);
      }
      tiles.set(id, tile);
      rail.append(root);
      rail.hidden = false;
      video.play().catch(() => {
        if (tiles.get(id) === tile) notify('Не удалось показать видео. Проверьте обновления WebView2.');
      });
    }
    const text = (local ? 'Вы' : api.name(id)) + ' · ' + kinds[kind].label;
    if (tile.caption.textContent !== text) tile.caption.textContent = text;
    if (tile.root.dataset.kind !== kind) tile.root.dataset.kind = kind;
  }

  function stop(silent = false) {
    document.getElementById('screenOptions')?.closest('dialog')?.close();
    const old = sharing;
    if (!old) return;
    sharing = null;
    context().videoRelay?.end();
    old.track?.stop();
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
    if (picker && (context().muted || ![...peers.values()].some(available))) picker.closest('dialog').close();
    if (sharing) {
      if (context().muted) cancel('Передача видео остановлена из-за ограничения на сервере.');
      else if ([...peers.values()].some(p => !sharing.room.has(p.session)))
        cancel('К звонку присоединился новый участник. Чтобы продолжить показ, включите его снова.');
      else if (!canContinue()) cancel('В звонке не осталось зрителей. Видео остановлено.');
      else if (sharing.live && !sharing.paused && sharing.kind === 'screen' && performance.now() >= sharing.nextCheck) {
        sharing.nextCheck = performance.now() + 3200;
        for (const [sender, state] of sharing.senders) monitor(sharing, sender, state);
        quality(sharing);
      }
    }
    // The relay discards video before voice_status. Keep the first keyframe
    // until the service has acknowledged this source, including after Resume.
    const {videoRelay, announced} = context();
    videoRelay?.sync(peers, announced && announced === api.published ? sharing : null, show, remove, cancel);
    for (const peer of peers.values()) {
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
    const suffix = !reports.length && backup ? 'Авто · до 720p / 20 FPS' :
      outputs.length === 1 && reports.length === 1 ? outputs[0] : source;
    const text = 'Вы · Экран' + (suffix ? ' · '+suffix : '');
    if (tile.caption.textContent !== text) tile.caption.textContent = text;
    tile.caption.title = ['Выбрано '+requested.width+'×'+requested.height+' · '+requested.fps+' к/с',
      source && 'Захват '+source, backup && 'Через сервер · до 720p и 20 FPS',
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
      if (sharing !== intent || intent.paused || !direct(state.peer) || intent.senders.get(sender) !== state) return;
      const row = report && [...report.values()].find(r => r.type === 'outbound-rtp' && r.kind === 'video' && !r.isRemote);
      let next = state.stage;
      if (row) {
        state.output = row.frameWidth && row.frameHeight ? row.frameWidth+'×'+row.frameHeight+
          (Number.isFinite(row.framesPerSecond) ? ' · '+Math.round(row.framesPerSecond)+' к/с' : '') : '';
        const audio = state.peer.quality, retry = retransmissions(state, row);
        const severe = retry >= .12 || audio?.lossPercent >= 12;
        const busy = row.qualityLimitationReason === 'cpu' || row.qualityLimitationReason === 'bandwidth' ||
          retry >= .05 || audio?.lossPercent >= 5 || audio?.jitterMs >= 45;
        state.runs = busy ? Math.max(0,state.runs)+1 : Math.min(0,state.runs)-1;
        next = severe || state.runs >= 2 ? Math.min(2,state.stage+1) :
          state.runs <= -4 ? Math.max(0,state.stage-1) : state.stage;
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
    if (sharing !== intent) return;
    await applyLimits(intent, sender, state, 0);
  }

  async function toggle(kind, selected) {
    if (kind !== 'screen' && kind !== 'camera') return;
    if (sharing?.kind === kind) return stop();
    const {selfId, enabled, muted} = context();
    if (!enabled || !selfId || !rail) return notify('Для видео нужны подключение к звонку, новая версия сервера и WebView2.');
    if (muted) return notify('Передача видео недоступна при отключении микрофона администратором.');
    const room = [...peers.values()];
    const targets = room.filter(direct);
    const backups = room.filter(relayed);
    if (!targets.length && !backups.length) return notify(!room.length ? 'Дождитесь собеседника в голосовом канале.'
      : room.some(p => !p.connected && !p.failed) ? 'Звонок подключается. Повторите через несколько секунд.'
      : 'Для показа обновите Mortcord у обоих участников до 0.14.0 и проверьте WebView2.');
    const devices = navigator.mediaDevices, screen = kind === 'screen';
    const capture = screen ? devices?.getDisplayMedia : devices?.getUserMedia;
    if (!capture) return notify('Нет доступа к источнику видео. Обновите WebView2.');
    if (screen && !targets.length) selected = {...profile(720,30),fps:20};
    if (screen && !selected) {
      if (!api.modal) return notify('Не удалось открыть настройки показа.');
      return choose(api.modal, storagePrefix+'screen', targets.length, settings => toggle('screen',settings), !!backups.length);
    }
    stop();
    const limit = meshLimit(targets.length);
    const applied = !targets.length ? (screen ? selected : {...kinds.camera,fps:20}) :
      screen ? profile(Math.min(selected.height,limit.height), Math.min(selected.fps,limit.fps)) : kinds[kind];
    const intent = sharing = {id:selfId, kind, requested:selected, profile:applied, targets, room:new Set(room.map(p => p.session)),
      senders:new Map(), nextCheck:performance.now()+3200};
    changed();
    try {
      // This call stays in the user activation. Never request another audio track.
      const stream = await capture.call(devices, {audio:false, video:{
        width:{ideal:applied.width, max:applied.width}, height:{ideal:applied.height, max:applied.height},
        frameRate:{ideal:applied.fps, max:applied.fps},
      }});
      const track = stream.getVideoTracks()[0];
      for (const extra of stream.getTracks()) if (extra !== track || sharing !== intent) extra.stop();
      if (sharing !== intent) return;
      if (!track || track.readyState !== 'live') return cancel('Не удалось получить видео с выбранного устройства.');
      intent.track = track;
      track.enabled = false;
      track.onended = () => { if (sharing === intent) stop(); };
      track.contentHint = screen && applied.fps <= 30 ? 'detail' : 'motion';
      await Promise.all(targets.filter(direct).map(peer => send(intent, peer)));
      if (sharing !== intent) return;
      if ((!targets.some(direct) || !intent.senders.size) && !viewers().some(relayed))
        return cancel('Собеседник отключился. Видео остановлено.');
      intent.live = track.enabled = true;
      show(selfId, track, kind, true);
      if (screen) quality(intent);
      changed();
      sync();
      if (sharing === intent && viewers().some(p => !available(p)))
        notify('Часть участников ещё не может смотреть видео. Проверьте обновления Mortcord.');
    } catch (error) {
      if (sharing !== intent) return;
      cancel(error.name === 'NotAllowedError' || error.name === 'AbortError'
        ? screen ? 'Показ экрана отменён или не разрешён.' : 'Нет разрешения на доступ к камере.'
        : screen ? 'Не удалось запустить показ экрана.' : 'Камера недоступна или занята другим приложением.');
    }
  }
  return api;
}
