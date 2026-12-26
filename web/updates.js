import {readPayload} from './protocol.js'
const project='nookie14883/mortcord'
const releases='https://github.com/'+project+'/releases'
const latest='https://api.github.com/repos/'+project+'/releases/latest'
const interval=30*60_000
const maxExe=16*1024*1024
const deferredKey='mortcord.update.later'
const valid=v=>typeof v==='string' && /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(v)
export function newer(candidate,installed) {
  if(!valid(candidate)||!valid(installed)) return false
  const a=candidate.split('.').map(Number), b=installed.split('.').map(Number)
  for(let i=0;i<3;i++) if(a[i]!==b[i]) return a[i]>b[i]
  return false
}
export function releaseInfo(json) {
  const version=typeof json?.tag_name==='string' && json.tag_name.slice(1)
  if(!valid(version) || json.tag_name!=='v'+version || json.draft!==false || json.prerelease!==false ||
     !Array.isArray(json.assets)) throw new Error('Нет готового релиза')
  const name='Mortcord-'+version+'-win-x64.exe'
  const matches=json.assets.filter(a=>a?.name===name)
  const file=matches[0]
  if(matches.length!==1 || file.state!=='uploaded' ||
     file.browser_download_url!==releases+'/download/v'+version+'/'+name ||
     typeof file.digest!=='string' || !/^sha256:[0-9a-f]{64}$/.test(file.digest) ||
     !Number.isSafeInteger(file.size) || file.size<=0 || file.size>maxExe) throw new Error('Сборка ещё не опубликована')
  return {version,hash:file.digest.slice(7),size:file.size}
}

export function releaseCenter(dialog,modal,blocked=()=>'',call=null) {
  const bar=document.getElementById('updateBar')
  const bridge=window.chrome?.webview
  const get=id=>dialog.querySelector('#'+id)
  const text=(node,value)=>{if(node.textContent!==value) node.textContent=value}
  const visible=id=>document.getElementById(id)?.getClientRects().length
  let installed,available,offered,release,auto,checking=false,failed=false
  let next=0,retry=60_000,timer,poll
  let native='unavailable',notice='',received=0,build,approvedPanel
  let background=false, approvedSession=null, applying=false
  const verified=()=>available && release?.version===available && !failed
  const busy=()=>native==='downloading' || native==='installing'
  const matches=info=>info && build && build.version===info.version && build.hash===info.hash && build.size===info.size
  function announce(version) {
    if(!newer(version,available||installed)) return false
    available=version
    bar.hidden=false
    if(build && build.version!==version) cancel()
    return true
  }
  function later() {
    if(!available) return
    offered=available
    try {localStorage.setItem(deferredKey,available)} catch {}
  }
  function offer() {
    if(!auto || !verified() || checking || offered===available || document.hidden || dialog.open || busy() ||
       visible('loading') || (!call && visible('welcome')) || blocked()) return
    if(call && !call.session() && !document.querySelector('dialog[open]')) {
      if(native==='waiting') return send('status')
      if(native==='idle') return begin(true)
      if(native==='ready' && background) return install()
    }
    show()
  }
  function due() {
    if(document.hidden) return
    if(Date.now()>=next) check()
    else offer()
  }
  async function check() {
    if(checking) return
    checking=true
    clearTimeout(timer)
    draw()
    try {
      const response=await fetch(latest,{credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(8000)})
      if(!response.ok) throw new Error()
      const info=releaseInfo(JSON.parse(await readPayload(response,512*1024)))
      if(build && !matches(info)) cancel()
      release=info
      announce(info.version)
      failed=!!available && info.version!==available
    } catch {failed=true}
    checking=false
    if(auto) {
      const delay=failed?retry:interval
      retry=failed?Math.min(interval,retry*2):60_000
      next=Date.now()+delay
      timer=setTimeout(check,delay)
    }
    if(failed && build) cancel()
    if(native==='ready' && (approvedPanel || background)) install()
    draw()
    offer()
  }
  function send(command) {
    try {bridge.postMessage('update:'+command)}
    catch {transition('unavailable')}
  }
  function transition(state,message='') {
    native=state
    notice=message
    if(!busy() && state!=='ready') {
      build=approvedPanel=approvedSession=null
      applying=background=false
    }
    clearInterval(poll)
    if(busy()) poll=setInterval(()=>send('status'),300)
    draw()
  }
  function cancel() {
    if(!build || native==='installing') return
    transition('idle')
    send('cancel')
  }
  function receive({data}) {
    if(typeof data!=='string' || !data.startsWith('update:')) return
    if(data==='update:idle' || data==='update:unavailable') {
      const first=native==='waiting'
      transition(data.slice(7))
      if(first && call) offer()
      return
    }
    if(data.startsWith('update:error:')) {
      if(call) offered=available
      return transition('error',data.slice(13,300)||'Не удалось обновить Mortcord.')
    }
    const [,state,version,done,total,...extra]=data.split(':')
    // После перезагрузки страницы нет согласия на прежнюю загрузку.
    if(native==='waiting' && newer(version,installed) && (state==='ready' || state==='downloading')) {
      transition('idle')
      return send('cancel')
    }
    if(!build || version!==build.version) return
    if(state==='downloading') {
      if(native!=='downloading' || extra.length || !/^\d{1,8}$/.test(done) ||
         total!==String(build.size) || +done>build.size || +done<received) return
      received=+done
      draw()
    } else if(state==='ready' && done===undefined) {
      transition('ready')
      if(failed || version!==available || !matches(release)) return cancel()
      if((approvedPanel || background) && !checking) install()
    } else if(state==='installing' && done===undefined && native==='installing') draw()
  }
  function begin(silent=false) {
    if((!silent && !dialog.open) || !verified() || checking || !['idle','error'].includes(native)) return
    notice=blocked()
    if(notice) return draw()
    background=silent
    approvedPanel=silent?null:get('releasePanel')
    approvedSession=silent?null:call?.session()
    build=release
    received=0
    transition('downloading')
    send('download:'+build.version+':'+build.size+':'+build.hash)
  }
  async function install() {
    if(applying || native!=='ready' || !verified() || checking || !matches(release)) return
    const panel=approvedPanel
    if(!background && (!panel || !dialog.open || panel!==get('releasePanel'))) return cancel()
    if(background && (document.hidden || document.querySelector('dialog[open]') || call?.session())) {
      if(call?.session()) {background=false;offer()}
      return
    }
    notice=blocked()
    if(notice) {
      if(!background) approvedPanel=approvedSession=null
      return draw()
    }
    if(call?.session()) {
      if(call.session()!==approvedSession) return draw()
      applying=true
      try {await call.leave()} catch {notice='Завершите звонок и повторите установку.';return draw()}
      finally {applying=false}
      if(!dialog.open || panel!==get('releasePanel') || !matches(release) || native!=='ready' ||
         !verified() || call.session() || blocked()) return cancel()
    }
    background=false
    approvedPanel=approvedSession=null
    transition('installing')
    send('install:'+build.version)
  }

  function draw() {
    if(available) text(bar.querySelector('button'),'Mortcord '+available+'  ·  '+(busy()?'Обновляем…':'Обновить'))
    if(!dialog.open || !get('releasePanel')) return
    if(available) offered=available
    const loading=native==='downloading',installing=native==='installing'
    const ready=native==='ready' && matches(release)
    const update=verified() && !busy() && native!=='unavailable'
    const size=!verified()?'':release.size<1048576?'  ·  '+Math.ceil(release.size/1024)+' КБ':
      '  ·  '+(release.size/1048576).toFixed(1).replace('.',',')+' МБ'
    text(get('releaseTitle'),'Mortcord '+(available||installed))
    text(get('releaseCurrent'),available?'Сейчас '+installed+size:'Windows x64')
    const progress=get('releaseProgress')
    progress.hidden=!busy()
    if(busy()) {
      progress.max=build.size
      progress.value=installing?build.size:received
    }
    text(get('releaseStatus'),installing?'Перезапускаем Mortcord…':
      loading?(received===build.size?'Проверяем файл…':'Скачиваем обновление · '+Math.floor(progress.position*100)+'%'):
      checking?'Проверяем GitHub…':
      failed?'Не удалось получить обновление с GitHub. Повторите проверку позже.':
      !release?'Проверьте, есть ли новая версия на GitHub.':
      !available?'У вас последняя версия.':
      native==='unavailable'?'Встроенная установка недоступна в этой сборке.':
      call?.session()?'После загрузки вы выйдете из звонка. Можно обновиться позже.':
      ready?'Файл проверен. Mortcord перезапустится.':
      'Скачаем и проверим обновление. Mortcord перезапустится.')
    text(get('downloadRelease'),call?.session()?'Выйти и обновить':'Обновить')
    text(get('installRelease'),call?.session()?'Выйти и установить':'Установить')
    text(get('nativeStatus'),notice)
    get('downloadRelease').hidden=!update || ready
    get('downloadRelease').disabled=checking || native==='waiting'
    get('installRelease').hidden=!update || !ready
    get('installRelease').disabled=checking
    get('cancelRelease').hidden=!loading
    get('laterRelease').hidden=busy()
    text(get('laterRelease'),update?'Позже':'Закрыть')
    const check=get('checkRelease')
    check.hidden=busy()
    check.disabled=checking
    check.className=update?'release-link':'primary'
    text(check,update?'Проверить ещё раз':'Проверить')
  }
  function show() {
    modal('Обновления',`<section id="releasePanel">
      <div class="release-summary">
        <span aria-hidden="true"><img src="/mark.svg" alt=""></span>
        <div><strong id="releaseTitle"></strong><small id="releaseCurrent"></small></div>
      </div>
      <p role="status" id="releaseStatus"></p>
      <progress id="releaseProgress" aria-label="Загрузка обновления" value="0" hidden></progress>
      <p id="nativeStatus" role="alert"></p>
      <div class="release-actions">
        <button id="laterRelease" class="secondary">Позже</button>
        <button id="downloadRelease" class="primary" hidden>Обновить</button>
        <button id="installRelease" class="primary" hidden>Установить</button>
        <button id="cancelRelease" class="secondary" hidden>Отменить загрузку</button>
        <button id="checkRelease">Проверить</button>
      </div>
    </section>`)
    const panel=get('releasePanel')
    get('checkRelease').onclick=check
    get('downloadRelease').onclick=()=>begin()
    get('cancelRelease').onclick=cancel
    get('installRelease').onclick=()=>{approvedPanel=panel;approvedSession=call?.session();background=false;install()}
    get('laterRelease').onclick=()=>{later();dialog.close()}
    dialog.addEventListener('close',()=>{
      if(approvedPanel===panel) cancel()
    },{once:true})
    draw()
    if(auto && bridge?.addEventListener) send('status')
  }
  return {
    start(version,{auto:enabled=false}={}) {
      installed=version
      auto=enabled
      if(!auto) return
      if(!call) try {offered=localStorage.getItem(deferredKey)} catch {}
      if(bridge?.addEventListener) {
        native='waiting'
        bridge.addEventListener('message',receive)
      }
      window.addEventListener('online',due)
      window.addEventListener('focus',due)
      document.addEventListener('visibilitychange',due)
      check()
    },
    observe(version) {
      if(!valid(version)) throw new Error('Проверьте версию Mortcord')
      if(announce(version)) {
        draw()
        if(auto) check()
      }
    },
    dismiss(){later();bar.hidden=true},show,offer
  }
}
