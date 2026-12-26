import {readPayload} from './protocol.js'
const project='nookie14883/mortcord'
const releases='https://github.com/'+project+'/releases'
const latest='https://api.github.com/repos/'+project+'/releases/latest'
const interval=30*60_000
const maxExe=16*1024*1024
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
  function asset(ext) {
    const name='Mortcord-'+version+'-win-x64.'+ext
    const matches=json.assets.filter(a=>a?.name===name)
    const file=matches[0]
    if(matches.length!==1 || file.state!=='uploaded' ||
       file.browser_download_url!==releases+'/download/v'+version+'/'+name ||
       typeof file.digest!=='string' || !/^sha256:[0-9a-f]{64}$/.test(file.digest)) return
    return {name,hash:file.digest.slice(7),size:file.size}
  }
  const zip=asset('zip'), exe=asset('exe')
  if(!zip) throw new Error('Сборка ещё не опубликована')
  const info={version,name:zip.name,hash:zip.hash}
  if(exe && Number.isSafeInteger(exe.size) && exe.size>0 && exe.size<=maxExe) info.exe=exe
  return info
}
export async function verifyZip(file,hash) {
  if(file.size>64*1024*1024 || file.size===0) return false
  const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer())
  return Array.from(new Uint8Array(digest),c=>c.toString(16).padStart(2,'0')).join('')===hash
}
export function releaseCenter(dialog,modal,blocked=()=>'') {
  const bar=document.getElementById('updateBar')
  const bridge=window.chrome?.webview
  const get=id=>dialog.querySelector('#'+id)
  const text=(node,value)=>{if(node.textContent!==value) node.textContent=value}
  let installed,available,hidden,release,auto,checking=false,failed=false
  let next=0,retry=60_000,timer,poll
  let native='unavailable',target,notice='',received=0,expected=0
  const verified=()=>available && release?.version===available
  function announce(version) {
    if(!newer(version,available||installed)) return false
    available=version
    bar.hidden=hidden===version
    return true
  }
  function due() {
    if(auto && !document.hidden && Date.now()>=next) check()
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
      if(target && native!=='installing' && (info.version!==target ||
          info.exe?.hash!==release?.exe?.hash || info.exe?.size!==release?.exe?.size)) {
        transition('idle')
        send('cancel')
      }
      if(info.hash!==release?.hash || info.version!==release?.version) {
        const input=get('zipInput')
        if(input) {
          input.value=''
          get('zipResult').textContent=''
        }
      }
      release=info
      announce(info.version)
      failed=!!available && !verified()
    } catch {failed=true}
    checking=false
    if(auto) {
      const delay=failed?retry:interval
      retry=failed?Math.min(interval,retry*2):60_000
      next=Date.now()+delay
      timer=setTimeout(check,delay)
    }
    draw()
  }
  function send(command) {
    try {bridge.postMessage('update:'+command)}
    catch {transition('unavailable')}
  }
  function receive({data}) {
    if(typeof data!=='string' || !data.startsWith('update:')) return
    if(data==='update:idle' || data==='update:unavailable') return transition(data.slice(7))
    if(data.startsWith('update:error:')) {
      notice=data.slice(13,300)||'Не удалось обновить Mortcord.'
      return transition('error')
    }
    const [,state,version,done,total,...extra]=data.split(':')
    if(!newer(version,installed)) return
    if(state==='downloading') {
      if(extra.length || !/^\d{1,8}$/.test(done) || !/^\d{1,8}$/.test(total) ||
         +total===0 || +total>maxExe || +done>+total) return
      received=+done
      expected=+total
    } else if(!['ready','installing'].includes(state) || done!==undefined) return
    transition(state,version)
  }
  function transition(state,version) {
    if(version) announce(version)
    if(state!=='error') notice=''
    target=version
    native=state
    clearInterval(poll)
    if(state==='downloading' || state==='installing') poll=setInterval(()=>send('status'),300)
    draw()
  }
  function draw() {
    const loading=native==='downloading',installing=native==='installing'
    const ready=native==='ready' && target===available && verified() && !!release.exe
    if(available) text(bar.querySelector('button'),'Mortcord '+available+
      (ready?'  ·  Готов к установке':'  ·  Обновить'))
    if(!dialog.open || !get('releasePanel')) return
    text(get('releaseCurrent'),'Установлен Mortcord '+installed)
    text(get('releaseStatus'),checking?'Проверяем GitHub…':
      failed?'GitHub не ответил или сборка ещё не готова. Попробуйте позже.':
      available?'Новая версия '+available+' для Windows x64':
      release?'У вас актуальная версия.':'Проверить наличие новой версии на GitHub.')
    get('checkRelease').disabled=checking
    get('integrity').hidden=!release || !!available && !verified()
    text(get('openRelease'),verified()?'Скачать ZIP':'Открыть GitHub')
    const canDownload=verified() && release.exe && !ready && ['idle','error','ready'].includes(native)
    get('downloadRelease').hidden=!canDownload
    get('cancelRelease').hidden=!loading
    get('installRelease').hidden=!ready && !installing
    get('installRelease').disabled=installing
    const progress=get('releaseProgress')
    progress.hidden=!loading
    if(loading) {
      progress.max=expected
      progress.value=received
    }
    text(get('nativeStatus'),notice || (loading?'Загрузка '+target+' · '+Math.floor(progress.position*100)+'%':
      installing?'Устанавливаем Mortcord '+target+'…':ready?'Mortcord '+target+' готов к установке.':
      canDownload?'После загрузки вы сможете выбрать момент для перезапуска.':''))
    get('nativeStatus').classList.toggle('invalid',!!notice)
  }
  function show() {
    modal('Обновления',`<section id="releasePanel">
      <strong id="releaseCurrent"></strong>
      <p role="status" id="releaseStatus"></p>
      <progress id="releaseProgress" aria-label="Загрузка обновления" value="0" hidden></progress>
      <p role="status" id="nativeStatus"></p>
      <button id="downloadRelease" class="primary" hidden>Скачать обновление</button>
      <button id="cancelRelease" class="secondary" hidden>Отменить загрузку</button>
      <button id="installRelease" class="primary" hidden>Установить и перезапустить</button>
      <div class="release-actions">
        <button id="checkRelease" class="secondary">Проверить</button>
        <button id="openRelease" class="secondary">Открыть GitHub</button>
      </div>
      <details id="integrity" hidden>
        <summary>Установить вручную из ZIP</summary>
        <p>Проверьте архив, закройте Mortcord и распакуйте ZIP в ту же папку, сохранив папку <b>data</b>.</p>
        <label for="zipInput">Проверить скачанный ZIP</label>
        <input type="file" id="zipInput" accept=".zip">
        <p id="zipResult" role="status"></p>
      </details>
      <small>${auto?'Проверяем GitHub при запуске и каждые 30 минут. Установка только по вашему запросу.':'Проверка обращается к GitHub по нажатию.'}</small>
    </section>`)
    get('checkRelease').onclick=check
    get('downloadRelease').onclick=()=>{
      if(get('downloadRelease').hidden || !verified() || !release.exe) return
      const {size,hash}=release.exe
      received=0
      expected=size
      transition('downloading',available)
      send('download:'+available+':'+size+':'+hash)
    }
    get('cancelRelease').onclick=()=>{if(native==='downloading') send('cancel')}
    get('installRelease').onclick=()=>{
      if(native!=='ready' || target!==available || get('installRelease').hidden) return
      notice=blocked()
      if(notice) return draw()
      transition('installing',target)
      send('install:'+target)
    }
    get('openRelease').onclick=()=>{
      if(bridge) bridge.postMessage(verified()?'download:'+available:'releases')
      else window.open(verified()?releases+'/download/v'+available+'/'+release.name:releases+'/latest','_blank','noopener,noreferrer')
    }
    get('zipInput').onchange=async e=>{
      const file=e.target.files[0], current=release
      if(!file || !current) return
      const result=get('zipResult')
      result.textContent='Проверяем на этом компьютере…'
      try {
        const ok=await verifyZip(file,current.hash)
        if(current.hash!==release?.hash || current.version!==release?.version || e.target.files[0]!==file) return
        result.className=ok?'valid':'invalid'
        result.textContent=ok?'SHA-256 совпадает с релизом '+current.version+'.':'Файл отличается от релиза. Не устанавливайте его.'
      } catch {result.textContent='Не удалось прочитать файл.'}
    }
    draw()
    if(auto && bridge?.addEventListener) send('status')
  }
  return {
    start(version,{auto:enabled=false}={}) {
      installed=version
      auto=enabled
      if(!auto) return
      bridge?.addEventListener?.('message',receive)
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
    dismiss(){hidden=available;bar.hidden=true},show
  }
}
