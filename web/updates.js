const project='nookie14883/mortcord'
const releases='https://github.com/'+project+'/releases'
const latest='https://api.github.com/repos/'+project+'/releases/latest'
const valid=v=>typeof v==='string' && /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(v)
export function newer(candidate,installed) {
  if(!valid(candidate)||!valid(installed)) return false
  const a=candidate.split('.').map(Number), b=installed.split('.').map(Number)
  for(let i=0;i<3;i++) if(a[i]!==b[i]) return a[i]>b[i]
  return false
}
export function releaseInfo(json) {
  const version=json?.tag_name?.slice(1)
  if(!valid(version) || json.tag_name!=='v'+version || json.draft || json.prerelease) throw new Error('Нет готового релиза')
  const name='Mortcord-'+version+'-win-x64.zip'
  const asset=json.assets?.find(a=>a.name===name)
  if(!asset || asset.state!=='uploaded' || asset.browser_download_url!==releases+'/download/v'+version+'/'+name ||
     !/^sha256:[0-9a-f]{64}$/.test(asset.digest)) throw new Error('Сборка ещё не опубликована')
  return {version,name,hash:asset.digest.slice(7)}
}
export async function verifyZip(file,hash) {
  if(file.size>64*1024*1024 || file.size===0) return false
  const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer())
  return Array.from(new Uint8Array(digest),c=>c.toString(16).padStart(2,'0')).join('')===hash
}
export function releaseCenter(dialog,modal) {
  const bar=document.getElementById('updateBar')
  let installed,available,hidden,release
  function announce(version) {
    if(!newer(version,installed) || available && !newer(version,available)) return
    available=version
    bar.hidden=hidden===version
    bar.querySelector('button').textContent='Доступен Mortcord '+version+'  ·  Обновить'
  }
  function show() {
    modal('Обновления',`<section id="releasePanel">
      <strong id="releaseCurrent"></strong>
      <p role="status" id="releaseStatus"></p>
      <div class="release-actions">
        <button id="checkRelease" class="secondary">Проверить</button>
        <button id="openRelease" class="primary">Открыть GitHub</button>
      </div>
      <div id="integrity" hidden>
        <label for="zipInput">Проверить скачанный ZIP</label>
        <input type="file" id="zipInput" accept=".zip">
        <p id="zipResult" role="status"></p>
      </div>
      <p>Распакуйте ZIP, закройте Mortcord и замените файлы в той же папке. Сохраните папку <b>data</b> с профилем и ключами.</p>
      <small>Проверка обращается к GitHub только по нажатию. Установка вручную.</small>
    </section>`)
    const panel=document.getElementById('releasePanel')
    const get=id=>panel.querySelector('#'+id)
    const text=message=>{get('releaseStatus').textContent=message}
    function draw() {
      get('releaseCurrent').textContent='Установлен Mortcord '+installed
      if(available) text('Новая версия '+available+' для Windows x64')
      else text(release?'У вас актуальная версия.':'Проверить наличие новой версии на GitHub.')
      get('integrity').hidden=!release
      get('openRelease').textContent=available && release?.version===available?'Скачать ZIP':'Открыть GitHub'
    }
    get('checkRelease').onclick=async()=>{
      get('checkRelease').disabled=true
      text('Проверяем GitHub…')
      try {
        const response=await fetch(latest,{credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(8000)})
        if(!response.ok) throw new Error()
        const info=releaseInfo(await response.json())
        if(!panel.isConnected) return
        release=info
        announce(info.version)
        draw()
        get('zipInput').value=''
        get('zipResult').textContent=''
      } catch {
        if(panel.isConnected) text('GitHub не ответил или сборка ещё не готова. Попробуйте позже.')
      } finally {get('checkRelease').disabled=false}
    }
    get('openRelease').onclick=()=>{
      const verified=available && release?.version===available
      const bridge=window.chrome?.webview
      if(bridge) bridge.postMessage(verified?'download:'+available:'releases')
      else window.open(verified?releases+'/download/v'+available+'/'+release.name:releases+'/latest','_blank','noopener,noreferrer')
    }
    get('zipInput').onchange=async e=>{
      const file=e.target.files[0], current=release
      if(!file || !current) return
      const result=get('zipResult')
      result.textContent='Проверяем на этом компьютере…'
      try {
        const ok=await verifyZip(file,current.hash)
        if(current!==release || e.target.files[0]!==file) return
        result.className=ok?'valid':'invalid'
        result.textContent=ok?'SHA-256 совпадает с релизом '+current.version+'.':'Файл отличается от релиза. Не устанавливайте его.'
      } catch {result.textContent='Не удалось прочитать файл.'}
    }
    draw()
  }
  return {
    start(version){installed=version},
    observe(version) {
      if(!valid(version)) throw new Error('Проверьте версию Mortcord')
      announce(version)
    },
    dismiss(){hidden=available;bar.hidden=true},show
  }
}
