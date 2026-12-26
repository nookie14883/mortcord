// One negotiated video slot per direct connection. No video enters the audio relay.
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
  screen:{label:'Экран', width:1280, height:720, fps:15, bitrate:1200000},
  camera:{label:'Камера', width:960, height:540, fps:24, bitrate:750000},
};
const direct = peer => peer.v5 && !peer.failed && !peer.relay &&
  peer.pc?.connectionState === 'connected' && peer.slot?.currentDirection === 'sendrecv';

function player(track) {
  const video = document.createElement('video');
  video.autoplay = video.muted = video.playsInline = video.disablePictureInPicture = true;
  video.srcObject = new MediaStream([track]);
  return video;
}

export function createVideo(peers, context, changed, notify) {
  const rail = document.getElementById('videos');
  const tiles = new Map();
  let sharing;
  const api = {
    name:() => 'Участник',
    get active() { return sharing?.live ? sharing.kind : null; },
    get pending() { return sharing && !sharing.live ? sharing.kind : null; },
    toggle, stop, sync, receive, drop,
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
    if (tile.dialog) return tile.dialog.close();
    const dialog = tile.dialog = document.createElement('dialog');
    dialog.className = 'video-focus';
    dialog.setAttribute('aria-label', tile.caption.textContent);
    dialog.addEventListener('keydown', e => e.stopPropagation());
    dialog.addEventListener('close', () => {
      tile.dialog = null;
      if (tiles.get(tile.id) === tile) {
        rail.append(tile.root);
        tile.view.title = 'Развернуть';
        tile.view.focus({preventScroll:true});
      }
      dialog.remove();
    }, {once:true});
    tile.view.title = 'Свернуть (Esc)';
    document.body.append(dialog);
    dialog.append(tile.root);
    dialog.showModal();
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
    const old = sharing;
    if (!old) return;
    sharing = null;
    old.track?.stop();
    remove(old.id);
    for (const sender of old.senders) sender.replaceTrack(null).catch(() => {});
    if (!silent) changed();
  }

  function cancel(reason) {
    stop();
    notify(reason);
  }

  function sync() {
    if (sharing) {
      if (context().muted) cancel('Передача видео остановлена из-за ограничения на сервере.');
      else if ([...peers.values()].some(p => !sharing.room.has(p.session)))
        cancel('К звонку присоединился новый участник. Чтобы продолжить показ, включите его снова.');
      else if (!sharing.targets.some(direct)) cancel('Прямое соединение прервано. Видео остановлено.');
    }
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
    if (peer.slot) {
      const track = peer.slot.receiver.track;
      track.onmute = track.onunmute = track.onended = null;
      track.stop();
      peer.slot = null;
      remove(peer.id);
    }
    if (sharing?.targets.includes(peer) && !sharing.targets.some(direct))
      cancel('Нет собеседников с прямым соединением. Видео остановлено.');
  }

  async function send(intent, peer, profile) {
    const sender = peer.slot.sender;
    intent.senders.add(sender);
    // Configure the sender with the new track still disabled. A source must
    // never start uncapped just because several peers joined the room.
    await sender.replaceTrack(intent.track);
    if (sharing !== intent) return;
    const params = sender.getParameters();
    params.encodings[0].maxBitrate = Math.min(profile.bitrate, Math.floor(2400000 / intent.targets.length));
    params.encodings[0].maxFramerate = profile.fps;
    await sender.setParameters(params);
  }

  async function toggle(kind) {
    if (kind !== 'screen' && kind !== 'camera') return;
    if (sharing?.kind === kind) return stop();
    const {selfId, enabled, muted} = context();
    if (!enabled || !selfId || !rail) return notify('Для видео нужны подключение к звонку, новая версия сервера и WebView2.');
    if (muted) return notify('Передача видео недоступна при отключении микрофона администратором.');
    const room = [...peers.values()];
    const targets = room.filter(direct);
    if (!targets.length) return notify(!room.length ? 'Дождитесь собеседника в голосовом канале.'
      : room.every(p => p.relay) ? 'Через сервер передаётся только звук. Для видео нужно прямое соединение.'
      : 'Для видео нужно прямое соединение. Дождитесь подключения и проверьте версии Mortcord.');
    const devices = navigator.mediaDevices, screen = kind === 'screen';
    const capture = screen ? devices?.getDisplayMedia : devices?.getUserMedia;
    if (!capture) return notify('Нет доступа к источнику видео. Обновите WebView2.');
    stop();
    const profile = kinds[kind];
    const intent = sharing = {id:selfId, kind, targets, room:new Set(room.map(p => p.session)), senders:new Set()};
    changed();
    try {
      // This call stays in the user activation. Never request another audio track.
      const stream = await capture.call(devices, {audio:false, video:{
        width:{ideal:profile.width, max:profile.width}, height:{ideal:profile.height, max:profile.height},
        frameRate:{ideal:profile.fps, max:profile.fps},
      }});
      const track = stream.getVideoTracks()[0];
      for (const extra of stream.getTracks()) if (extra !== track || sharing !== intent) extra.stop();
      if (sharing !== intent) return;
      if (!track || track.readyState !== 'live') return cancel('Не удалось получить видео с выбранного устройства.');
      intent.track = track;
      track.enabled = false;
      track.onended = () => { if (sharing === intent) stop(); };
      track.contentHint = screen ? 'detail' : 'motion';
      await Promise.all(targets.filter(direct).map(peer => send(intent, peer, profile)));
      if (sharing !== intent) return;
      if (!targets.some(direct) || !intent.senders.size) return cancel('Собеседник отключился. Видео остановлено.');
      intent.live = track.enabled = true;
      show(selfId, track, kind, true);
      changed();
      if (intent.senders.size < peers.size) notify('Видео доступно только участникам с прямым соединением и новой версией Mortcord.');
    } catch (error) {
      if (sharing !== intent) return;
      cancel(error.name === 'NotAllowedError' || error.name === 'AbortError'
        ? screen ? 'Показ экрана отменён или не разрешён.' : 'Нет разрешения на доступ к камере.'
        : screen ? 'Не удалось запустить показ экрана.' : 'Камера недоступна или занята другим приложением.');
    }
  }
  return api;
}
