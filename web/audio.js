import {icon} from './icons.js'

const backgroundKey = /^(F(?:[1-9]|1[0-2])|Mouse[45])$/
const supportedKey = /^(F(?:[1-9]|1[0-2])|Mouse[45]|Key[A-Z]|Digit[0-9]|Space|Backquote|CapsLock)$/
function keyLabel(code) {
  return ({Space:'Пробел',Backquote:'Ё',Mouse4:'Мышь 4',Mouse5:'Мышь 5'})[code] ||
    code.replace(/^Key|^Digit/,'')
}
const toggle=(id,text)=>`<label class="mic-toggle"><span>${text}</span><input id="mic${id}" type="checkbox" role="switch"></label>`
const range=(id,label,min,max,initial=100)=>{
  const reset=`${label} · вернуть ${initial} ${id==='Threshold'?'дБ':'%'}`
  return `<div class="mic-range"><label for="mic${id}">${label}</label>
    <button type="button" class="mic-value" id="read${id}" data-initial="${initial}" title="${reset}" aria-label="${reset}"></button>
    <input id="mic${id}" type="range" min="${min}" max="${max}" step="1"></div>`
}

const wheelState=new WeakMap()
export function volumeStep(e,control) {
  if(e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
    Math.abs(e.deltaY)<=Math.abs(e.deltaX)) return 0
  e.preventDefault()
  // Collect small trackpad events without multiplying a single wheel notch.
  const now=performance.now(), direction=Math.sign(e.deltaY)
  let state=wheelState.get(control)
  if(!state || now-state.time>180 || state.direction!==direction) {
    state={direction,pixels:0,last:-Infinity}
    wheelState.set(control,state)
  }
  state.time=now
  state.pixels+=Math.abs(e.deltaY)
  if(!e.deltaMode && (state.pixels<40 || (Math.abs(e.deltaY)<80 && now-state.last<70))) return 0
  state.pixels=0
  state.last=now
  return -5*direction
}

export function wheelVoices(e,voice) {
  const button=e.target.closest('button[data-action=deafen],.view-headphones')
  if(!button || button.disabled || !voice.channelId || voice.connecting) return
  const step=volumeStep(e,button)
  if(!step) return
  const current=voice.volume(0), level=Math.min(200,Math.max(0,current+step))
  const slider=document.querySelector('#actions #listenVolume[data-id="0"]')
  if(slider) {
    slider.value=level
    slider.dispatchEvent(new Event('change',{bubbles:true}))
  } else if(level!==current) voice.setVolume(0,level,true)
  // Crossing zero can rebuild the call bar to show the restore button.
  const shown=button.isConnected?button:e.currentTarget.querySelector('[data-action=deafen]')
  if(!shown) return
  shown.dataset.wheelLevel=level+'%'
  clearTimeout(shown.volumeTimer)
  shown.volumeTimer=setTimeout(()=>delete shown.dataset.wheelLevel,900)
}

// A menu can stay open across a reconnect or a moderator action. Each command
// targets a particular state, never a blind toggle in the next call.
export function callTray(voice,host,revision,leave) {
  if(!host)return ()=>{}
  let live,session,status='',key='',video,capture,screenAudio,speaking=false
  // Only local speech changes the badge. Keep the menu revision stable
  // across syllables and route the event even when the window is hidden.
  function speech() {
    if(!key || status!=='on:on' || voice.session!==session)return
    const active=!!(voice.mic.speaking && voice.mic.transmitting && !voice.muted &&
      !voice.deafened && !voice.serverMuted && !voice.mic.testing && !voice.mic.switching)
    if(speaking===active)return
    speaking=active
    host.postMessage('tray:speech:'+key+':'+(active?'1':'0'))
  }
  voice.onLocalSpeech=speech
  function sync() {
    const active=!!(voice.connecting||voice.channelId)
    if(active!==live) {
      live=active
      host.postMessage(active?'call:active':'call:idle')
    }
    const ready=!!voice.session && !!voice.channelId && !voice.connecting
    const blocked=voice.deafened||voice.serverMuted||voice.mic.missing||voice.mic.testing||voice.mic.switching
    const mic=blocked?'blocked':voice.muted?'off':'on'
    const state=ready?mic+(voice.deafened?':off':':on'):''
    const source=ready && voice.video?.active
    const withSound=source==='screen' && voice.video.sharingSound
    const generation=source && voice.video.captureRevision
    if(session===voice.session && status===state && video===source && capture===generation && screenAudio===withSound)return
    session=voice.session
    status=state
    video=source
    screenAudio=withSound
    capture=generation
    key=state?revision():''
    speaking=false
    const suffix=screenAudio?':screen-audio':video?':'+video:''
    if(active)host.postMessage(state?'tray:'+key+':'+state+suffix:'tray:idle')
    speech()
  }
  host.addEventListener('message',({data})=>{
    if(typeof data!=='string' || !data.startsWith('tray:'))return
    sync()
    const prefix='tray:'+key+':'
    if(!key || !data.startsWith(prefix))return
    const command=data.slice(prefix.length)
    if(command==='leave')return leave()
    if(screenAudio && command==='mute-screen')return voice.video.muteScreen()
    if(video && command==='stop-'+video)return voice.video.stop()
    if((command==='mic-off' && status==='on:on') || (command==='mic-on' && status==='off:on'))
      return voice.toggleMute()
    if(command==='sound-off' && status.endsWith(':on'))return voice.toggleDeafen()
    if(command==='sound-on' && status==='blocked:off')voice.toggleDeafen(true)
  })
  return sync
}

export function audioControls(voice,dialog,modal,notify) {
  const mic=voice.mic
  const native=window.chrome?.webview
  let capturing=false, localDown=false, nativeDown=false, registered='', timeout, display
  let pendingOutput, displayInterval=0, deviceRevision=0
  const byId=id=>document.getElementById(id)
  for(const id of ['call','top']) byId(id)?.addEventListener('wheel',e=>wheelVoices(e,voice))
  const panel=()=>byId('micPanel')
  const zeroGain=()=>!mic.settings.calibrate && mic.settings.gain===0
  const testBlocked=()=>!mic.testing && (voice.connecting || !!mic.switching || !!mic.routing ||
    (mic.listener && voice.serverMuted) ||
    (!mic.missing && (zeroGain() || Boolean(voice.channelId && voice.deafened))))
  let cue, lastMention=-Infinity
  const cueBlocked=kind=>voice.connecting || mic.testing || mic.routing || !voice.sounds.volume ||
    (kind==='mention' && (voice.doNotDisturb || voice.deafened))
  function mention() {
    const now=performance.now()
    if(cue || cueBlocked('mention') || now-lastMention<1800) return
    lastMention=now
    if(voice.channelId) voice.playMention()
    else if(!voice.sounds.notifyBeforeInteraction(mic.outputId)) listen('mention')
  }
  function stopCue() {
    if(!cue) return
    clearTimeout(cue.timer)
    cue.context.close().catch(()=>{})
    cue=null
  }
  // Outside a call, open only the selected output. A blocked resume must
  // never queue old notifications for the next click or keep a device open.
  async function listen(kind='join') {
    if(voice.channelId || cueBlocked(kind)) return
    stopCue()
    const isPreview=kind==='join'
    if(isPreview) error('')
    let context
    try {
      context=new AudioContext()
      cue={context,isPreview,timer:setTimeout(stopCue,2000)}
      await context.resume()
      if(context!==cue?.context) return
      await mic.route(context)
      if(context!==cue?.context) return
      if(voice.channelId || cueBlocked(kind)) return stopCue()
      const source=voice.sounds.play(context,kind)
      if(!source) throw new Error()
      source.addEventListener('ended',()=>{if(context===cue?.context) stopCue()},{once:true})
    } catch (e) {
      if(context && context!==cue?.context) return
      stopCue()
      if(isPreview) error(e.message || 'Не удалось воспроизвести звук входа.')
    }
  }
  const active=()=>voice.channelId && mic.settings.mode==='ptt' && !voice.muted && !voice.deafened
    && !voice.serverMuted && !mic.testing && !dialog.open
  function register(next) {
    if(next===registered) return
    registered=next
    native?.postMessage('ptt:'+next)
  }
  function release() {
    clearTimeout(timeout)
    localDown=nativeDown=false
    mic.press(false)
    register('')
  }
  function sync() {
    const {key,global}=mic.settings
    if(!active()) release()
    else register(global && backgroundKey.test(key) && !document.hasFocus()?key:'')
    updateDisplay()
  }
  function schedule(interval) {
    if(interval===displayInterval) return
    clearInterval(display)
    displayInterval=interval
    if(interval) display=setInterval(updateDisplay,interval)
  }
  function updateDisplay() {
    if(document.hidden || voice.windowHidden) return schedule(0)
    const el=dialog.open && panel()
    if(!el && mic.testing) mic.test(false)
    if(!el && mic.canReplay) mic.dismissReport()
    const live=voice.channelId && !mic.missing && !mic.testing && !voice.muted && !voice.deafened && !voice.serverMuted &&
      (mic.settings.calibrate || mic.settings.gain) && (mic.settings.mode!=='ptt' || localDown || nativeDown)
    // renderCall обновляет состояние по событию. Не опрашиваем соединения на каждом отсчёте шкалы.
    const link=byId('call')?.dataset.link ?? voice.link ?? 'ready'
    const ready=link==='ready'
    const sending=live && mic.transmitting && (mic.speaking || mic.settings.mode==='ptt')
    if(voice.channelId) status(ready,sending)
    if(el) meter(el,link,sending)
    // AudioWorklet выдаёт уровень до 30 раз/с независимо от частоты экрана.
    // Вне настроек нужен лишь статус звонка, а при простое достаточно событий.
    schedule(el && (live || mic.testing) ? 34 : live && ready ? 100 : 0)
  }
  function status(ready,sending) {
    const row=byId('transmission')
    if(!row) return
    const s=mic.settings
    const muted=voice.muted||voice.deafened||voice.serverMuted
    const label=voice.serverMuted?'Микрофон отключён на сервере':mic.listener?'Слушатель':mic.missing?'Нет микрофона':mic.testing?'Проверка · звук только у вас':
      muted?'Микрофон выключен':zeroGain()?'Усиление 0 %':!ready?'':sending?'Передача голоса':
      s.mode==='ptt'?'Удерживайте '+keyLabel(s.key):'Связь готова'
    if(row.textContent!==label) row.textContent=label
    const speaking=!!(ready && sending && mic.speaking)
    if(row.classList.contains('speaking')!==speaking) row.classList.toggle('speaking',speaking)
  }
  // In background only Windows reports the state of the selected non-text key.
  // Expire a stale press if the host stops reporting while the window is hidden.
  native?.addEventListener('message',e=>{
    if(e.data==='window:background' || e.data==='window:foreground') {
      voice.windowHidden=e.data==='window:background'
      updateDisplay()
      if(!voice.windowHidden) draw()
      return
    }
    if(e.data==='ptt:up') {
      nativeDown=false
      if(!localDown) mic.press(false)
    } else if(e.data==='ptt:down' && registered && active() && !document.hasFocus()) {
      nativeDown=true
      mic.press(true)
      if(!displayInterval) updateDisplay()
      clearTimeout(timeout)
      timeout=setTimeout(()=>{nativeDown=false;if(!localDown) mic.press(false)},650)
    }
  })
  window.addEventListener('blur',()=>{cancelCapture();release();setTimeout(sync,0)})
  window.addEventListener('focus',()=>{release();sync()})
  window.addEventListener('pagehide',()=>{stopCue();release();schedule(0)})
  document.addEventListener('visibilitychange',()=>{release();sync();draw()})
  function handleButton(e,code,down) {
    if(!code) return
    if(!down && localDown && code===mic.settings.key) {
      localDown=false
      if(!nativeDown) mic.press(false)
      return
    }
    if(!down) return
    if(code==='KeyE' && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey &&
        !e.isComposing && !e.defaultPrevented && !document.hidden && document.hasFocus() &&
        voice.channelId && (voice.video?.active || voice.video?.pending)) {
      e.preventDefault()
      if(!e.repeat)voice.video.stop()
      return
    }
    // Shift+F10 opens the channel or user menu, even with F10 bound to PTT.
    if(code==='F10' && e.shiftKey) return cancelCapture()
    if(capturing && dialog.open && panel()) {
      if(code==='Tab' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) {
        cancelCapture()
        return
      }
      if(code==='ShiftLeft' || code==='ShiftRight') return
      e.preventDefault()
      e.stopImmediatePropagation()
      if(e.repeat) return
      if(code==='Escape') return cancelCapture()
      if(!supportedKey.test(code)) {
        byId('pttHint').textContent='Выберите букву, цифру, F1–F12, пробел или боковую кнопку мыши. Esc отменяет выбор.'
        return
      }
      capturing=false
      apply({key:code,global:backgroundKey.test(code) && mic.settings.global})
      return
    }
    // Handle physical keys before the video viewer stops propagation. Let its
    // controls wake up, but never treat these combinations as a PTT press.
    if((code==='KeyM' || code==='KeyD') && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
      if(!voice.channelId || voice.connecting || document.hidden || !document.hasFocus() ||
          e.defaultPrevented || e.isComposing) return
      e.preventDefault()
      if(e.repeat || dialog.open || mic.testing) return
      if(code==='KeyD') voice.toggleDeafen()
      else if(!voice.serverMuted && !mic.missing) voice.toggleMute()
      return
    }
    if(!active() || code!==mic.settings.key || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
    if(!backgroundKey.test(code) && e.target.closest?.('input,textarea,select,[contenteditable=true]')) return
    e.preventDefault()
    if(!e.repeat && !localDown) {localDown=true;mic.press(true);updateDisplay()}
  }
  for(const down of [true,false]) {
    window.addEventListener(down?'keydown':'keyup',e=>handleButton(e,e.code,down),true)
    window.addEventListener(down?'mousedown':'mouseup',e=>{
      if(e.button===3 || e.button===4) handleButton(e,'Mouse'+(e.button+1),down)
    },true)
  }
  function error(message) {
    const text=byId('micError')
    if(text) {
      text.textContent=message
      if(message) text.scrollIntoView({block:'nearest'})
    } else if(message) notify(message)
  }
  function choose(select,id,missing) {
    if(id && !Array.from(select.options).some(o=>o.value===id)) select.add(new Option(missing,id))
    select.value=id || ''
    select.title=select.selectedOptions[0]?.text || ''
  }
  async function devices(event) {
    const input=byId('micDevice'), output=byId('micOutput')
    if(!input) return
    if(event?.type==='devicechange' && (mic.canReplay || mic.testPhase==='playing')) {
      if(mic.testing) mic.test(false)
      mic.dismissReport()
      draw()
    }
    const request=++deviceRevision
    try {
      const list=await mic.devices()
      if(!input.isConnected || request!==deviceRevision) return
      input.replaceChildren(new Option('Системный микрофон',''))
      output.replaceChildren(new Option('Системный звук',''))
      for(const {kind,deviceId,label} of list) {
        const recording=kind==='audioinput', select=recording?input:output
        select.add(new Option(label || (recording?'Микрофон ':'Устройство ')+select.length,deviceId))
      }
      choose(input,mic.settings.deviceId,'Микрофон недоступен')
      choose(output,pendingOutput ?? mic.outputId,'Вывод недоступен')
      drawFilters()
    } catch {if(input.isConnected && request===deviceRevision) error('Не удалось получить список устройств.')}
  }
  async function outputDevice(id) {
    stopCue()
    error('')
    // The device request can outlive the panel and its original select.
    pendingOutput=id
    try {
      const change=mic.setOutput(id)
      draw()
      await change
    } catch(e) {error(e.message)}
    finally {pendingOutput=undefined;draw()}
  }
  function cancelCapture() {
    if(!capturing) return
    capturing=false
    if(panel()) drawKey()
  }
  function drawKey() {
    const s=mic.settings, button=byId('micKey')
    button.textContent=capturing?'Нажмите клавишу…':keyLabel(s.key)
    button.setAttribute('aria-pressed',String(capturing))
    byId('micGlobal').closest('label').hidden=!native || !backgroundKey.test(s.key)
    byId('pttHint').textContent=capturing?'Нажмите одну клавишу. Esc отменяет выбор.':
      s.global && native?'Работает и в других окнах.':
      native && !backgroundKey.test(s.key)?'Для работы в фоне выберите F1–F12 или боковую кнопку мыши.':
      'Удерживайте кнопку в окне Mortcord.'
  }
  function drawFilters() {
    const external=!!mic.krisp
    byId('micKrisp').hidden=!external
    byId('micSuppression').hidden=external
    byId('micAgc').closest('label').hidden=external
    const info=byId('noiseInfo'), access=byId('noiseAccess')
    const granted=!!mic.settings.mouseAccess
    info.hidden=!native || external || (!mic.settings.noise && !granted)
    if(info.hidden) noiseDetails(false)
    byId('noiseHint').textContent=granted && native && mic.settings.noise ?
      'Эхо, фон и щелчки во всех окнах' : 'Эхо, фон, клавиатура и щелчки мыши'
    access.textContent=granted?'Отозвать':'Разрешить'
    access.setAttribute('aria-label',access.textContent+' доступ к нажатиям мыши во всех окнах')
  }
  function noiseDetails(open) {
    byId('noiseInfo').setAttribute('aria-expanded',String(open))
    byId('noiseDetails').hidden=!open
  }
  function draw() {
    const el=panel()
    if(!el || !dialog.open || document.hidden || voice.windowHidden) return
    const s=mic.settings
    for(const button of el.querySelectorAll('[data-mode]')) button.setAttribute('aria-pressed',String(s.mode===button.dataset.mode))
    byId('micManual').hidden=!!s.calibrate
    byId('voiceGate').hidden=s.mode!=='voice' || !!s.calibrate
    byId('pttOptions').hidden=s.mode!=='ptt'
    drawKey()
    for(const id of ['Noise','Agc','Global','Calibrate']) byId('mic'+id).checked=!!s[id.toLowerCase()]
    drawFilters()
    const tone=byId('micTone')
    tone.value=s.tone
    tone.title=tone.selectedOptions[0]?.title || ''
    byId('micBalance').checked=voice.balance!==false
    for(const id of ['Threshold','Gain']) {
      const val=s[id.toLowerCase()]
      byId('mic'+id).value=val
      byId('read'+id).textContent=val+(id==='Gain'?' %':' дБ')
    }
    choose(byId('micDevice'),s.deviceId,'Микрофон недоступен')
    choose(byId('micOutput'),pendingOutput ?? mic.outputId,'Вывод недоступен')
    byId('micCues').value=voice.sounds.volume
    byId('readCues').textContent=voice.sounds.volume+' %'
    byId('micVoices').value=voice.volume?.(0)??100
    byId('readVoices').textContent=byId('micVoices').value+' %'
    preview(el)
    updateDisplay()
  }
  function preview(el) {
    const test=byId('micTest')
    const phase=mic.testPhase
    el.dataset.phase=phase
    el.dataset.missing=String(!!mic.missing)
    el.dataset.replay=String(!!mic.canReplay)
    test.disabled=testBlocked()
    test.setAttribute('aria-pressed',String(mic.testing))
    test.textContent=mic.missing?(mic.switching?'Подключение…':'Подключить'):mic.testing?'Остановить':'Проверить'
    const replay=byId('micReplay')
    replay.hidden=!mic.canReplay || mic.testing || mic.missing
    replay.disabled=test.disabled
    if(!replay.hidden) {
      const title=mic.canCompare?'Прослушать ту же фразу · '+byId('micTone').selectedOptions[0].textContent:
        'Прослушать пробу ещё раз'
      replay.title=title
      replay.setAttribute('aria-label',title)
    }
    byId('micDevice').disabled=mic.testing || (mic.listener && mic.switching)
    byId('micDevice').setAttribute('aria-busy',String(!!mic.switching && !mic.testing))
    byId('micOutput').disabled=mic.testing || voice.connecting || !!mic.routing
    byId('micOutput').setAttribute('aria-busy',String(!!mic.routing))
    byId('micOptions').disabled=mic.testing
    byId('micReset').disabled=mic.testing || !!mic.routing || voice.connecting
    byId('cuePreview').hidden=Boolean(voice.channelId || voice.connecting)
    byId('cuePreview').disabled=!voice.sounds.volume || !!mic.routing
    byId('micProgress').hidden=phase!=='playing'
    byId('micMeter').hidden=phase==='playing'
    const hint=byId('micHint')
    const report=!mic.testing && !mic.missing && mic.testReport
    const fix=byId('micFix')
    fix.hidden=!report?.gain && !report?.threshold
    if(report?.gain) fix.textContent=(report.gain>mic.settings.gain?'Усилить до ':'Убавить до ')+report.gain+' %'
    else if(report?.threshold) fix.textContent='Снизить порог до '+report.threshold+' дБ'
    const pending=mic.routing?'Переключение звука…':mic.switching && !mic.testing?'Подключение микрофона…':''
    hint.classList.toggle('invalid',!pending && !mic.testing && (!!mic.testWarning || (!mic.missing && zeroGain())))
    hint.textContent=pending || (mic.listener && voice.serverMuted?'Включить микрофон можно после снятия ограничения.':
      mic.listener?'Микрофон не используется. После подключения включите его в звонке.':
      mic.missing?'Выберите устройство или подключите прежнее. После подключения микрофон останется выключенным.':
      zeroGain()?'Увеличьте усиление выше 0 % или включите автокалибровку.':
      phase==='playing'?'Звук только у вас. Запись не сохраняется на диск.':
      mic.testWarning || (mic.canCompare && report?.normal?'Громкость в норме. Сравните звучание фразы.':report?.text) ||
      (voice.channelId && voice.deafened?'Для проверки включите звук в звонке.':
      phase==='recording'?'Скажите пару слов. Запись услышите только вы.':
      voice.channelId?'На время проверки передача в канал остановится.':'Проба на 3 секунды. Запись не сохраняется на диск.'))
  }
  async function apply(patch) {
    error('')
    // The mic discards obsolete hardware requests itself. A gain or threshold
    // edit must not hide a failed device switch or its rollback.
    try {
      const change=mic.configure(patch)
      if(mic.switching && panel()) preview(panel())
      await change
    } catch(e) {error(e.message)}
    draw()
    sync()
  }
  function meter(el,link,sending) {
    if(el.dataset.phase!==mic.testPhase || byId('micTest').disabled!==testBlocked() ||
      el.dataset.missing!==String(!!mic.missing) || el.dataset.replay!==String(!!mic.canReplay)) preview(el)
    const hint=byId('autoHint'), ptt=mic.settings.mode==='ptt'
    const auto=mic.settings.calibrate && mic.calibration
    // Both the readout and marker use the post-gain scale. The DSP gates before gain.
    const gate=mic.settings.calibrate ? (auto?auto.threshold+auto.gain:null) : mic.settings.threshold
    const summary=auto?
      (ptt?'':'Порог '+gate+' дБ · ')+'Усиление '+(auto.gain>0?'+':'')+auto.gain+' дБ':
      ptt?'Подстраивает усиление под голос':'Подстраивает порог и усиление под голос'
    if(hint.textContent!==summary) hint.textContent=summary
    const phase=mic.testPhase
    const progress=phase?mic.testProgress:0
    const mark=byId('micGate')
    const hide=ptt || phase==='playing' || !Number.isFinite(gate)
    if(mark.hidden!==hide) mark.hidden=hide
    if(!hide && mark.style.left!==(gate+100)+'%') {
      mark.style.left=(gate+100)+'%'
      mark.title='Порог активации после усиления · '+gate+' дБ'
    }
    const left=Math.ceil((1-progress)*3)
    let readout
    if(phase==='playing') {
      const bar=byId('micProgress')
      if(bar.value!==progress) bar.value=progress
      readout=left+' с'
    } else {
      const meter=byId('micMeter'), value=mic.level
      meter.classList.toggle('sending',!!sending && (link==='ready' || link==='partial'))
      const level=Number.isFinite(value)?Math.max(-100,Math.min(value,0)):-100
      if(meter.value!==level) meter.value=level
      readout=level<=-99?'−∞ дБ':Math.round(level)+' дБ'
    }
    const label=phase==='starting'?'Подключение…':phase==='recording'?'Запись · '+left+' с':
      phase==='playing'?'Прослушивание':!voice.channelId?'Микрофон не активен':
      voice.serverMuted?'Микрофон отключён на сервере':mic.listener?'Слушатель':mic.missing?'Устройство отключено':
      voice.deafened||voice.muted?'Микрофон выключен':zeroGain()?'Усиление 0 %':
      sending?(link==='ready'?'Передача голоса':link==='partial'?'Связь не со всеми':
        link==='waiting'?'Вы одни в канале':'Сигнал на входе'):
      mic.settings.mode==='ptt'?'Рация на паузе':'Ожидание голоса'
    const status=byId('micStatus'), level=byId('micLevel')
    if(status.textContent!==label) status.textContent=label
    if(level.textContent!==readout) level.textContent=readout
  }
  function show() {
    capturing=false
    modal('Микрофон и звук',`<section id="micPanel">
      <div class="audio-devices">
        <div class="mic-device">${icon('mic',18)}
          <select id="micDevice" aria-label="Устройство ввода"><option value="">Системный микрофон</option></select>
        </div>
        <div class="mic-device" ${mic.canRoute?'':'hidden'}>${icon('headphones',18)}
          <select id="micOutput" aria-label="Устройство вывода"><option value="">Системный звук</option></select>
        </div>
      </div>
      <div class="mic-monitor"><div class="mic-readout">
          <div><span id="micStatus"></span><span id="micLevel"></span></div>
          <span class="mic-scale">
            <meter id="micMeter" aria-label="Уровень входа после усиления" title="Вход после усиления. Зелёный цвет означает передачу голоса." min="-100" max="0" value="-100"></meter>
            <span id="micGate" hidden></span>
          </span>
          <progress id="micProgress" aria-label="Прослушивание" max="1" value="0" hidden></progress>
        </div><button id="micTest" class="secondary" type="button" aria-describedby="micHint">Проверить</button>
      </div>
      <div class="mic-result">
        <small id="micHint" aria-live="polite"></small>
        <button id="micFix" type="button" title="Применить настройку" hidden></button>
        <button id="micReplay" type="button" aria-label="Прослушать пробу ещё раз" title="Прослушать пробу без новой записи" hidden>${icon('volume',14)}Ещё раз</button>
      </div>
      <div id="micError" role="alert"></div>
      <fieldset id="micOptions" aria-label="Настройки передачи">
      <div class="mic-modes" role="group" aria-label="Активация микрофона">
        <button data-mode="voice">${icon('audio',17)}По голосу</button>
        <button data-mode="ptt">${icon('mic',17)}Рация</button>
      </div>
      <section id="pttOptions">
        <div class="mic-key"><strong id="micKeyLabel">Кнопка рации</strong><button id="micKey" type="button" class="secondary" aria-labelledby="micKeyLabel micKey" aria-describedby="pttHint"></button></div>
        ${toggle('Global','Рация в фоне')}
        <small id="pttHint" aria-live="polite"></small>
      </section>
      <label class="mic-toggle mic-calibration">
        <span>Автокалибровка<small id="autoHint"></small></span>
        <input id="micCalibrate" type="checkbox" role="switch" aria-label="Автокалибровка" aria-describedby="autoHint">
      </label>
      <div id="micManual">
        <div class="mic-levels">
          <div id="voiceGate">${range('Threshold','Порог активации',-70,-15,-45)}</div>
          ${range('Gain','Усиление',0,200)}
        </div>
        ${toggle('Agc','Автогромкость устройства')}
      </div>
      <div class="mic-filters">
        <div id="micSuppression">
          <div class="mic-toggle mic-noise">
            <label for="micNoise">Шумоподавление<small id="noiseHint"></small></label>
            <button id="noiseInfo" type="button" aria-controls="noiseDetails" aria-expanded="false"
              aria-label="Параметры шумоподавления" title="Распознавание щелчков в других окнах" hidden>${icon('down',17)}</button>
            <input id="micNoise" type="checkbox" role="switch" aria-label="Шумоподавление" aria-describedby="noiseHint">
          </div>
          <div id="noiseDetails" hidden>
            <small id="accessHint">Учёт нажатий мыши во всех окнах во время звонка. Только с активным микрофоном, без координат и истории.</small>
            <button type="button" id="noiseAccess" aria-describedby="accessHint"></button>
          </div>
        </div>
        <div id="micKrisp" hidden>Krisp Microphone<small>Настройте шумоподавление в приложении Krisp</small></div>
        <label class="mic-tone">Звучание
          <select id="micTone">
            <option value="natural" title="Сохраняет высоту и тембр голоса">Естественный</option>
            <option value="lower" title="На четыре полутона ниже, с более плотным басом">Глубокий</option>
            <option value="higher" title="На четыре полутона выше, с ярким звучанием">Высокий</option>
          </select>
        </label>
      </div>
      ${toggle('Balance','Выровнять голоса<small>Меньше перепадов громкости</small>')}
      <div class="output-levels">
        ${range('Voices','Голоса',0,200)}
        <div class="cue-volume">${range('Cues','Сигналы',0,100,75)}
          <button type="button" class="secondary" id="cuePreview" title="Послушать звук входа" aria-label="Послушать звук входа">${icon('volume',18)}</button>
        </div>
      </div>
      </fieldset>
      <footer><button id="micReset">Сбросить</button><button class="primary" data-action="close">Готово</button></footer>
    </section>`)
    const el=panel()
    byId('micKey').addEventListener('blur',cancelCapture)
    el.addEventListener('click',async e=>{
      const button=e.target.closest('button')
      if(!button) return
      if(button.id==='micKey') {capturing=!capturing;drawKey();return}
      cancelCapture()
      if(button.dataset.initial) {
        const slider=button.closest('.mic-range').querySelector('input')
        if(slider.matches(':disabled') || slider.value===button.dataset.initial) return
        slider.value=button.dataset.initial
        slider.dispatchEvent(new Event('input',{bubbles:true}))
        slider.dispatchEvent(new Event('change',{bubbles:true}))
        return
      }
      if(button.dataset.mode) await apply({mode:button.dataset.mode})
      if(button.id==='noiseInfo') noiseDetails(byId('noiseDetails').hidden)
      if(button.id==='noiseAccess' && native && !mic.krisp && !byId('noiseDetails').hidden) {
        await apply({mouseAccess:!mic.settings.mouseAccess})
        if(el.isConnected && dialog.open) {
          noiseDetails(false)
          byId(byId('noiseInfo').hidden?'micNoise':'noiseInfo').focus({preventScroll:true})
        }
      }
      if(button.id==='cuePreview') await listen()
      if(button.id==='micFix') {
        const fix=mic.testReport
        if(fix?.gain) await apply({gain:fix.gain})
        else if(fix?.threshold) await apply({threshold:fix.threshold})
      }
      if(button.id==='micReset') {
        stopCue()
        noiseDetails(false)
        voice.setBalance?.(true)
        voice.setVolume(0,100,true)
        voice.sounds.setVolume()
        if(mic.outputId) await outputDevice('')
        await apply({mode:'voice',gain:100,threshold:-45,key:'F8',noise:true,mouseAccess:false,tone:'natural',
          agc:false,calibrate:false,deviceId:'',global:false})
      }
      if(button.id==='micTest' || button.id==='micReplay') {
        if(testBlocked()) return
        stopCue()
        error('')
        try {
          const replay=button.id==='micReplay'
          const change=replay?mic.replay():mic.missing?mic.reconnect():mic.test(!mic.testing,true)
          draw()
          if(replay) byId('micTest').focus({preventScroll:true})
          await change
          if(replay || !el.isConnected || !dialog.open) return
          await devices()
        } catch(e) {if(el.isConnected && dialog.open) error(e.message)}
        finally {if(el.isConnected && dialog.open) draw()}
      }
    })
    el.addEventListener('change',e=>{
      if(e.target.id==='micVoices') voice.setVolume(0,e.target.valueAsNumber,true)
    })
    el.addEventListener('input',e=>{
      const t=e.target
      if(!t.matches('input,select')) return
      if(t.id==='micOutput') return outputDevice(t.value)
      if(t.id==='micVoices') {
        voice.setVolume(0,t.valueAsNumber)
        byId('readVoices').textContent=t.value+' %'
        return
      }
      if(t.id==='micBalance') {
        voice.setBalance?.(t.checked)
        return
      }
      if(t.id==='micCues') {
        stopCue()
        voice.sounds.setVolume(t.valueAsNumber)
        draw()
        return
      }
      if(t.id==='micNoise') noiseDetails(false)
      const name=t.id.slice(3).toLowerCase()
      const key=name==='device'?'deviceId':name
      apply({[key]:t.type==='checkbox'?t.checked:t.type==='range'?Number(t.value):t.value})
    })
    draw()
    devices()
    navigator.mediaDevices?.addEventListener('devicechange',devices)
  }
  dialog.addEventListener('close',()=>{
    if(cue?.isPreview) stopCue()
    capturing=false
    navigator.mediaDevices?.removeEventListener('devicechange',devices)
    if(mic.testing) mic.test(false).catch(e=>notify(e.message))
    mic.dismissReport?.()
    sync()
  })
  return {show,release,sync,mention}
}
