// Профиль, статус и оформление.
import {icon} from './icons.js'
import {prepareAvatar} from './profile.js'

// Failed imports stay in the document's module map. Retry once with a
// distinct local URL, and never retry decoding a user-selected file.
let bannerTools
function loadBannerTools() {
  return bannerTools??=import('./banner.js').catch(error=>{
    if(!(error instanceof TypeError)) throw error
    return import('./banner.js?retry=1')
  }).catch(()=>{
    throw new Error('Не удалось загрузить редактор обложки. Перезапустите Mortcord и попробуйте снова.')
  })
}

const labels={online:'В сети',away:'Нет на месте',dnd:'Не беспокоить',offline:'Не в сети'}
export const statusOf=u=>!u.online?'offline':u.status==='away'||u.status==='dnd'?u.status:'online'
export const statusLabel=u=>labels[statusOf(u)]
const statuses=['online','away','dnd']
// Only the service can award this. Older snapshots have no pioneer field.
function badge(user) {
  if(user?.pioneer!==true) return ''
  const title='В числе первых 1 000 участников Mortcord'
  return `<span class="pioneer" role="img" aria-label="Первая тысяча. ${title}" title="${title}">
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#9777f6" d="M12 0 22 6v12l-10 6-10-6V6z"/>
      <path fill="#d4c4ff" d="M12 0 22 6 12 12 2 6z"/>
      <path fill="#6943c7" d="M12 12 22 6v12l-10 6z"/>
      <path fill="#352265" d="m12 3 7.5 4.5v9L12 21l-7.5-4.5v-9z"/>
      <path fill="#ffd484" d="m12 2 2.1 7.7L21 12l-6.9 2.3L12 22l-2.1-7.7L3 12l6.9-2.3z"/>
      <path fill="#fff7da" d="M12 2v10l-9 0 6.9-2.3zm0 20V12h9l-6.9 2.3z"/>
    </svg>Первая тысяча</span>`
}
const safeData=/^data:image\/(?:jpeg|gif);base64,[A-Za-z0-9+/]+={0,2}$/
const picker=`<div class="art-picker">
  <button type="button" class="erase" title="Сбросить обложку" hidden>${icon('restore',16)}</button>
  <button type="button" class="choose">${icon('image',16)}Обложка</button>
  <input type="file" accept="image/gif,image/jpeg,image/png,image/webp" hidden></div>`

export function profileCards({context,dialog,modal,escape,avatar,api,notify,resources,archiveList}) {
  const cache=new Map()
  const bridge=window.chrome?.webview
  let active=Date.now(),idle=false,lastCheck=0,lastSent=0,inFlight=false,auto=false
  const key=()=>'mortcord.presence.'+context().profile.id
  function preferred() {
    try {const s=localStorage.getItem(key()); if(statuses.includes(s)) return s} catch {}
    return 'online'
  }
  function presence() {
    const {state,users,voice}=context()
    const me=state?.me&&users.get(state.me)
    if(!me?.status) return
    const now=Date.now()
    if(bridge && now-lastCheck>12000) {
      lastCheck=now
      bridge.postMessage('presence:check')
    }
    const manual=preferred()
    voice.doNotDisturb=manual==='dnd'
    auto=manual==='online' && !voice.session && (bridge?idle:now-active>=300000)
    const status=auto?'away':manual
    if(inFlight || now-lastSent<3000 || me.status===status) return
    lastSent=now
    inFlight=true
    api('presence',status).catch(()=>{}).finally(()=>{inFlight=false})
  }
  bridge?.addEventListener('message',e=>{
    if(e.data==='presence:idle'||e.data==='presence:active') {
      idle=e.data==='presence:idle'
      presence()
    }
  })
  for(const name of ['keydown','pointerdown','pointermove']) addEventListener(name,()=>{
    active=Date.now()
    idle=false
    if(auto) presence()
  },{passive:true})

  function paint(node,value) {
    if(value) node.style.setProperty('--art','url("'+value+'")')
    else node.style.removeProperty('--art')
  }
  async function mount(node,kind,target) {
    if(!node || !target?.banner) return ''
    const tag=[kind,target.id,target.banner].join('/')
    if(!cache.has(tag)) {
      if(cache.size>=16) cache.delete(cache.keys().next().value)
      cache.set(tag,api('banner_get',kind,target.id).then(result=>{
        if(result.version!==target.banner || typeof result.banner!=='string' || result.banner.length>63000 || !safeData.test(result.banner))
          throw new Error('Обложка изменилась. Откройте ещё раз.')
        return result.banner
      }).catch(e=>{cache.delete(tag);throw e}))
    }
    const data=await cache.get(tag)
    if(node.isConnected) paint(node,data)
    return data
  }
  function bind(kind,target) {
    const form=dialog.querySelector('form'),area=form.querySelector('.art-picker')
    const remove=area.querySelector('.erase'),choose=area.querySelector('.choose'),input=area.querySelector('input')
    const error=form.querySelector('#error')
    function loading(value) {
      choose.disabled=remove.disabled=value
      form.querySelector('.primary').disabled=value || !!form.avatarBusy
      form.artBusy=value
    }
    function set(data) {
      form.art=data
      remove.hidden=!data
      paint(area,data)
    }
    loading(true)
    mount(area,kind,target).then(data=>{
      form.original=data
      set(data)
    }).catch(e=>{error.textContent=e.message;remove.hidden=false}).finally(()=>loading(false))
    remove.onclick=()=>{set('');error.textContent=''}
    choose.onclick=()=>input.click()
    input.onchange=async()=>{
      const file=input.files[0]
      if(!file) return
      input.value=''
      loading(true)
      error.textContent=''
      try {
        const {bannerFile}=await loadBannerTools()
        if(!form.isConnected) return
        const data=await bannerFile(file,kind==='server')
        const img=new Image()
        img.src=data
        await img.decode()
        set(data)
      } catch(e) {error.textContent=e instanceof DOMException?'Не удалось открыть изображение.':e.message}
      finally {loading(false)}
    }
  }
  // Keep the entire profile draft in this form while choosing a new avatar.
  function bindAvatar(form,u) {
    const toggle=form.querySelector('[data-action=userAvatar]')
    const panel=form.querySelector('#profileAvatar')
    const input=panel.querySelector('input'), clear=panel.querySelector('button')
    const face=toggle.querySelector('.avatar'), error=form.querySelector('#error')
    function show(open) {
      panel.hidden=!open
      toggle.setAttribute('aria-expanded',String(open))
      if(open) input.focus()
      else toggle.focus()
    }
    toggle.onclick=e=>{e.stopPropagation();show(panel.hidden)}
    panel.onkeydown=e=>{
      if(e.key==='Escape') { e.preventDefault();e.stopPropagation();show(false) }
    }
    function preview(data) {
      form.thumbnail=data
      // Snapshot refreshes must not overwrite this unsaved preview.
      delete face.dataset.userId
      const picture=document.createElement(data?'img':'b')
      if(data) {picture.alt='';picture.src='data:image/jpeg;base64,'+data}
      else picture.textContent=Array.from(form.elements.name.value.trim()||u.name)[0].toLocaleUpperCase()
      face.querySelector('b,img').replaceWith(picture)
      input.value=''
      error.textContent=''
      show(false)
    }
    clear.onclick=e=>{e.stopPropagation();preview('')}
    input.onchange=async()=>{
      const file=input.files[0]
      if(!file) return
      const save=form.querySelector('.primary')
      form.avatarBusy=input.disabled=clear.disabled=save.disabled=true
      try {
        const data=await prepareAvatar(file,true)
        if(form.isConnected) preview(data)
      } catch(e) {input.value='';error.textContent=e.message}
      finally {
        form.avatarBusy=input.disabled=clear.disabled=false
        save.disabled=!!form.artBusy
      }
    }
  }
  function edit() {
    const {state,users,profile,client}=context()
    const u=users.get(state.me)
    const status=preferred()
    modal('Мой профиль',picker+`<div class="portrait-row">
      <button type="button" data-action="userAvatar" aria-label="Изменить аватар" aria-expanded="false" aria-controls="profileAvatar" title="Изменить аватар">${avatar(u.id,true)}${icon('pencil',14)}</button>
      <button type="button" data-action="copyId" title="Скопировать ID" class="copy-id">ID · ${profile.id.toUpperCase().match(/.{1,4}/g).join(' ')}${icon('copy',14)}</button></div>
      <div id="profileAvatar" hidden>
        <input type="file" id="avatarFile" aria-label="Выбрать аватар" accept="image/jpeg,image/png,image/webp">
        <button type="button" class="danger" data-action="clearAvatar">Убрать</button>
        <small>PNG, JPEG или WebP до 8 МБ. Аватар виден на всех серверах.</small>
      </div>
      <div class="name-status"><label>Ник<input required maxlength="32" name="name" autocomplete="off" value="${escape(u.name)}"></label>
      <label>Статус<select name="status">${statuses.map(s=>`<option value="${s}" ${s===status?'selected':''}>${labels[s]}</option>`).join('')}</select></label></div>
      <label>О себе<textarea rows="2" name="bio" maxlength="180" placeholder="Чем увлекаетесь?">${escape(u.bio||'')}</textarea></label>`,'profile')
    bind('user',u)
    dialog.querySelector('.art-picker').insertAdjacentHTML('beforeend',badge(u))
    const form=dialog.querySelector('form')
    bindAvatar(form,u)
    form.elements.status.onchange=()=>{
      const dot=form.querySelector('.avatar i')
      dot.className=form.elements.status.value
      dot.title=labels[dot.className]
    }
    form.elements.name.oninput=()=>{
      const initial=form.querySelector('.avatar b')
      if(initial) initial.textContent=Array.from(form.elements.name.value.trim()||u.name)[0].toLocaleUpperCase()
    }
    dialog.insertAdjacentHTML('beforeend',archiveList()+`<div class="profile-tools">
      <button data-action="audio">${icon('audio',17)}Звук</button>
      <button data-action="updates">${icon('download',16)}Обновления · ${escape(client.version)}</button>
      </div>${resources()}`)
  }
  function serverBanner() {
    const {server}=context()
    modal('Обложка сервера',picker,'serverBanner')
    dialog.querySelector('form').dataset.server=server.id
    bind('server',server)
  }
  function checked(form) {
    if(form.artBusy || form.art===undefined) throw new Error('Дождитесь загрузки обложки или выберите другую.')
    return form.art
  }
  async function saveCover(form) {
    if(+form.dataset.server!==context().server?.id) throw new Error('Сервер изменился.')
    const data=checked(form)
    if(data!==form.original) await api('server_banner',form.dataset.server,data)
  }
  async function save(form,data,name) {
    const {users,state,voice}=context()
    const u=users.get(state.me)
    const bio=data.get('bio').trim(),status=data.get('status')
    if(form.avatarBusy) throw new Error('Дождитесь загрузки аватара.')
    if(bio!==(u.bio||'') || form.art!==form.original) await api('profile_save',bio,checked(form))
    if(name!==u.name) await api('rename',name)
    if(form.thumbnail!==undefined && form.thumbnail!==(u.avatar||'')) await api('user_avatar',form.thumbnail)
    if(status!==preferred() || status!==u.status) {
      await api('presence',status)
      lastSent=Date.now()
      voice.doNotDisturb=status==='dnd'
      try {localStorage.setItem(key(),status)} catch {notify('Статус сохранён только до перезапуска.')}
    }
  }
  let queued=false
  function decorate() {
    if(queued) return
    queued=true
    queueMicrotask(()=>{
      queued=false
      const {server,state}=context()
      if(!server) return
      const cover=document.querySelector('#server .cover')
      if(cover && server.banner && !cover.dataset.loaded) {
        cover.dataset.loaded='1'
        mount(cover,'server',server).catch(()=>{delete cover.dataset.loaded})
      }
      const colors=new Map(server.roles.map(r=>[r.id,/^#[a-f0-9]{6}$/i.test(r.color)?r.color:'']))
      const people=new Map(server.members.map(m=>[m.id,colors.get(m.role)]))
      for(const node of document.querySelectorAll('.member-name,.listener .cut,.meta [data-action=member],.member-card strong,.bio strong,.group[data-role] h3,.role-row .cut,.mention')) {
        const role=node.closest('[data-role]')?.dataset.role || node.closest('.role-row')?.dataset.id
        const id=node.dataset.person||node.closest('[data-id]')?.dataset.id||node.closest('.member-card')?.dataset.user||state.me
        const color=node.matches('.mention.mine')?'':(role?colors.get(role):people.get(+id))||''
        if(node.roleColor!==color) {node.roleColor=color;node.style.color=color}
      }
    })
  }
  return {edit,serverBanner,mount,save,saveCover,presence,decorate,statusLabel,badge}
}
