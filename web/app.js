import {icon} from './icons.js'
import {createVoice} from './voice.js'
import {identity,randomHex,prepareAvatar} from './profile.js'
import {keyring,inviteLink,parseInvite} from './sealed.js'
import {checkState,readPayload} from './protocol.js'
import {audioControls} from './audio.js'
import {releaseCenter} from './updates.js'
import {attachment,fileCard,fileControls,thumbnail} from './files.js'
import {access,roleControls,roleName} from './roles.js'

const $ = s => document.querySelector(s)
const escape = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const themes = {polaris:'Полярис', white:'Белое'}
const defaultTheme = document.documentElement.dataset.theme
const params = new URLSearchParams(location.search)
const storage = 'mortcord.1.'
let profile,client,ring
const voice = createVoice(api, renderCall, notify, ()=>ring?
  {iceServers:[{urls:'stun:stun.l.google.com:19302'}],iceTransportPolicy:'all'}:{iceServers:[]},storage)
const dialog = $('#dialog')
const network=()=>Boolean(ring)
const audio=audioControls(voice,dialog,modal,notify,network)
const feed = $('#feed')
const draft = $('#composer textarea')
const search = $('#search input')
const drafts = new Map()
const previous = new Map()
let state, server, channel, rights, users, timer, busy, offline
let serverId = Number(localStorage.getItem(storage+'server'))
let channelId = Number(localStorage.getItem(storage+'channel'))
const updates=releaseCenter(dialog,modal,()=>{
  if(voice.channelId || voice.connecting) return 'Перед перезапуском выйдите из голосового канала.'
  if(voice.mic.testing) return 'Завершите проверку микрофона перед обновлением.'
  if(!$('#start').hidden && !$('#welcome').hidden && $('#nickname').value.trim()) return 'Сначала сохраните ник.'
  if(busy) return 'Дождитесь сохранения изменений.'
  if(draft.value.trim() || [...drafts].some(([id,text])=>id!==channelId && text.trim())) {
    return 'В чате есть черновик. Отправьте или очистите его перед перезапуском.'
  }
  return ''
})
const roles=roleControls({dialog,modal,avatar,escape,api,refresh,notify,
  context:()=>({server,users,me:rights?.member,
    inVoice:id=>state.voice.members.some(p=>p.id===id && server.channels.some(c=>c.id===p.channel))})
})
const files=fileControls({api,modal,dialog,notify,network,current:()=>channel?.id,
  async send(id,value) {
    const text=ring?await ring.seal(serverId,id,state.me,value):value
    await api('send',id,text)
    if(!$('#search').hidden) toggleSearch()
    await refresh()
    if(id===channelId) feed.scrollTop=feed.scrollHeight
  }
})
const listenerAvatar='#channels .listener .avatar'
voice.onSpeakingChange=(id,speaking)=>{
  for(const node of document.querySelectorAll(`${listenerAvatar}[data-user-id="${id}"]`))
    node.classList.toggle('speaking',speaking)
}
const savedTheme=localStorage.getItem('mortcord.theme')
let theme = [params.get('theme'),savedTheme==='mint'?'white':savedTheme].find(t => Object.hasOwn(themes,t)) || defaultTheme
function applyTheme() {
  document.documentElement.dataset.theme=theme
  window.chrome?.webview?.postMessage('theme:'+theme)
}
applyTheme()

// Serialize requests so a state snapshot cannot overtake the client's own mutation.
let pending = Promise.resolve()
let snapshot
async function sha256(value) {
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
}
function api(op,...args) {
  async function request() {
    if(args.some(v=>String(v).includes('\0'))) throw new Error('В поле есть недопустимый символ.')
    if(ring && op==='state' && snapshot) args.push('if-'+snapshot.hash)
    const response = await fetch(client.api, {
      redirect:'error', credentials:'omit', referrerPolicy:'no-referrer',
      method:'POST', headers:{'X-Mortcord':profile.token},
      body:[op,...args].join('\0'), keepalive:op==='voice_leave', signal:AbortSignal.timeout(7000)
    })
    if(ring) {
      const version=response.headers.get('X-Mortcord-Version')
      updates.observe(version)
    }
    const large=op==='state'||op==='start'
    const raw=ring?await readPayload(response,large?3*1024*1024:128*1024):await response.text()
    let data
    try {data=JSON.parse(raw)} catch {throw new Error('Ответ Mortcord повреждён.')}
    if (!response.ok) throw new Error(typeof data?.error==='string'?data.error.slice(0,256):'Запрос отклонён')
    if(ring && op==='state') {
      if(data?.same===true && snapshot && Object.keys(data).length===1) return snapshot.data
      checkState(data)
      for(const u of data.users??[]) if(u.avatar) u.avatar=thumbnail(u.avatar,96)
      for(const s of data.servers??[]) if(s.avatar) s.avatar=thumbnail(s.avatar,192)
      await ring.read(data)
      snapshot={data,hash:await sha256(raw)}
    } else if(ring && !op.startsWith('file_')) {
      if(op==='start') checkState(data)
      snapshot=null
    }
    return data
  }
  pending = pending.then(request,request)
  return pending
}
function notify(text) {
  clearTimeout(timer)
  $('#notice').textContent = text
  $('#notice').hidden = false
  timer = setTimeout(()=>$('#notice').hidden=true,4000)
}
function put(id,html) {
  const old=previous.get(id)
  if(old===html) return false
  previous.set(id,html)
  const root=$(id)
  if(id==='#messages' && old && html.startsWith(old)) {
    const tail=document.createElement('template')
    tail.innerHTML=html.slice(old.length)
    paintAvatars(tail.content)
    root.append(tail.content)
    return true
  }
  root.innerHTML=html
  paintAvatars(root)
  return true
}
function btn(action, glyph, label, id='', extra='') {
  return `<button class="icon ${extra}" data-action="${action}" data-id="${id}" title="${escape(label)}" aria-label="${escape(label)}">${icon(glyph)}</button>`
}
function avatar(id, dot=false) {
  const u = users.get(id)
  const face = u.avatar?'<img alt="" decoding="async">':`<b>${initial(u.name)}</b>`
  return `<span class="avatar" data-user-id="${id}">${face}${dot?`<i class="${u.online?'online':''}"></i>`:''}</span>`
}
// Держим миниатюру один раз на пользователя, не копируем base64 в HTML всей истории.
function paintAvatars(root) {
  for(const node of root.querySelectorAll('.avatar[data-user-id]')) {
    const id=Number(node.dataset.userId)
    if(node.matches(listenerAvatar)) node.classList.toggle('speaking',voice.speaking(id))
    const img=node.querySelector('img')
    if(img && users.get(id)?.avatar) img.src='data:image/jpeg;base64,'+users.get(id).avatar
  }
}
const initial=name=>escape(Array.from(name)[0].toUpperCase())
const serverImage=img=>img?`<img alt="" src="data:image/jpeg;base64,${escape(img)}">`:''
const title = (name, count) => `<h3>${name} <span>${count}</span></h3>`
const mobile = () => matchMedia('(max-width: 760px)').matches
const peoplePanel = () => matchMedia('(max-width: 1070px)').matches

function renderChannels(kind) {
  const text = kind==='text'
  const locked=!text && !rights.allowed('voice')
  const listenOnly=!text && !locked && rights.member.voiceMuted
  const group = server.channels.filter(c=>c.kind===kind)
  return `<section class="group"><div class="group-head"><h3>${text?'Текстовые':'Голосовые'}</h3>
    ${rights.allowed('channels')?btn('channel','plus',text?'Создать текстовый канал':'Создать голосовой канал',kind):''}</div>
    ${group.map(c=>{
      const selected=text ? c.id===channel.id : c.id===voice.channelId
      const symbol = !text?'volume':c.name==='анонсы'?'announcement':'hash'
      const inCall = state.voice.members.filter(p=>p.channel===c.id)
      const hint=locked?'Недоступно для вашей роли':listenOnly?'Только прослушивание':c.name
      return `<button class="row channel ${selected?'selected':''}" data-id="${c.id}" data-action="${text?'open':'voice'}" aria-current="${selected}" title="${escape(hint)}"
        ${locked?'aria-disabled="true"':''} ${listenOnly?'data-listen-only="true"':''}>
        ${icon(listenOnly?'muted':symbol)}<span class="cut">${escape(c.name)}</span>${c.private||locked?icon('lock',15):''}
        ${inCall.length?`<small>${inCall.length}</small>`:''}</button>
        ${inCall.map(p=>`<button class="listener" data-action="member" data-id="${p.id}">${avatar(p.id)}
          <span class="cut">${escape(users.get(p.id).name)}</span>${p.muted?icon('muted',15):''}</button>`).join('')}`
    }).join('')}</section>`
}
function renderCall() {
  if(!state?.me) return audio.sync()
  const room = state.servers.flatMap(s=>s.channels).find(c=>c.id===voice.channelId)
  const active = voice.connecting || room
  put('#call',active?`<div class="call-name">${icon('volume',18)}<strong class="cut">${voice.connecting?'Подключение…':escape(room.name)}</strong>
    ${btn('leave','phone','Отключиться','','end')}</div>
    ${room?`<div class="transmission" id="transmission"></div><div class="controls">
    ${voice.serverMuted?`<button class="icon off" disabled title="Микрофон отключён на сервере" aria-label="Микрофон отключён на сервере">${icon('muted')}</button>`:
      btn('mute',voice.muted||voice.deafened?'muted':'mic',voice.muted||voice.deafened?'Включить микрофон':'Отключить микрофон','',voice.muted||voice.deafened?'off':'')}
    ${btn('deafen','headphones',voice.deafened?'Включить звук':'Отключить звук','',voice.deafened?'off':'')}</div>`:''}`:'')
  audio.sync()
}
function renderPeople() {
  const list = server.members.slice().sort((a,b)=> (b.id===state.me)-(a.id===state.me))
  const parts = [true,false].map(online=>{
    const people = list.filter(m=>users.get(m.id).online===online)
    if(!people.length) return ''
    return `<section class="group ${online?'':'away'}">${title(online?'В сети':'Не в сети',people.length)}
      ${people.map(({id,role:r,voiceMuted,textMuted})=>`<button class="row member" data-action="member" data-id="${id}" title="${escape(users.get(id).name)} · ${escape(roleName(server,r))}">
        ${avatar(id,true)}<span class="member-name"><span class="cut">${escape(users.get(id).name)}</span>
          ${r.startsWith('r')?`<small class="cut">${escape(roleName(server,r))}</small>`:''}</span>
        ${voiceMuted?`<span class="restriction" title="Голос отключён">${icon('muted',15)}</span>`:''}
        ${textMuted?`<span class="restriction" title="Чат отключён">${icon('chatOff',15)}</span>`:''}
        ${r==='owner'?`<span class="crown" title="Владелец">${icon('crown',16)}</span>`:r==='member'||r.startsWith('r')?'':`<small class="badge cut ${escape(r)}">${escape(roleName(server,r))}</small>`}
      </button>`).join('')}</section>`
  }).join('')
  put('#people',`<div class="people-title"><strong>Участники</strong><span class="counter">${list.length}</span>
    ${peoplePanel()?btn('dismiss','close','Закрыть участников'):btn('roles','shield','Роли и права')}</div>
    ${parts}<div class="people-actions">${rights.allowed('invite')?`<button class="row" data-action="invite">${icon('invite')}Пригласить</button>`:''}
    ${peoplePanel()?`<button class="row" data-action="roles">${icon('shield')}Роли и права</button>`:''}</div>`)
}
function renderNav() {
  const brand = '<span class="brand"><img src="/mark.svg" alt="">mortcord</span>'
  put('#servers',`<img class="mark" src="/mark.svg" alt="Mortcord"><span class="divider"></span>
    <div class="server-list">${state.servers.map(s=>`<button class="server-tile ${s.id===server.id?'current':''}" data-action="server" data-id="${s.id}" title="${escape(s.name)}" aria-label="${escape(s.name)}">
      ${serverImage(s.avatar)||initial(s.name)}</button>`).join('')}</div>
    ${state.canCreateServer===false?'':btn('create','plus','Создать сервер')}${btn('join','compass','Войти на сервер')}${btn('theme','palette','Оформление')}`)
  put('#server',`<div class="brand-row">${brand}${btn('theme','palette','Выбрать дизайн')}</div>
    <button class="cover" data-action="settings" title="Настройки сервера">
      ${serverImage(server.avatar)}<span class="cut">${escape(server.name)}</span>${icon('down',18)}</button>`)
  put('#channels',renderChannels('text')+renderChannels('voice'))
  put('#profile',`<button class="row" data-action="profile" title="Настройки профиля">
    ${avatar(state.me,true)}<span class="bio"><strong class="cut">${escape(users.get(state.me).name)}</strong><small>${offline?'Нет связи':'В сети'}</small></span>${icon('settings',19)}</button>${btn('audio','audio','Микрофон и звук')}`)
  put('#top',`${btn('menu','menu','Каналы и серверы')}<strong class="topic">${icon(channel.private?'lock':'hash',24)}<span class="cut">${escape(channel.name)}</span></strong>
    <div class="tools">${voice.channelId?btn('leave','phone','Отключиться от голоса','','mobile-call'):''}
    <button class="find" data-action="search" aria-label="Поиск">${icon('search',17)}<span>Поиск</span><kbd>Ctrl K</kbd></button>
    ${btn('people','people','Участники','','people-toggle')}${btn('theme','palette','Сменить тему')}</div>`)
  renderPeople()
  renderCall()
}
// Invite secrets stay in the message model. The button refers only to the message.
const messageLinks=text=>text.split(network()
  ? /(\bmortcord:\/\/join\/#[\da-f]{32}\.[\da-f]{64}\b)/gi
  : /(\bmortcord:\/\/join\/#[\da-f]{32}\b(?!\.))/gi)
function chatText(message) {
  return messageLinks(message.text).map((part,i)=>i%2===0?escape(part):
    `<button type="button" class="chat-invite" data-action="openInvite" data-id="${message.id}" data-part="${i}">${icon('invite',17)}Войти на сервер${icon('right',16)}</button>`).join('')
}
function renderMessages(jump=false) {
  const nearEnd = feed.scrollHeight-feed.scrollTop-feed.clientHeight<70
  const filter = search.value.toLowerCase().trim()
  const messages = channel.messages.filter(m=>!filter || (attachment(m.text)?.name??m.text).toLowerCase().includes(filter))
  const today=new Date().toDateString()
  const lastId=$('#messages article:last-child')?.dataset.message
  let day = ''
  const html = messages.map(m=>{
    const date=new Date(m.time*1000)
    const label=date.toDateString()===today?'Сегодня':date.toLocaleDateString('ru-RU')
    const separator=day===label?'':`<div class="day">${label}</div>`
    day=label
    const time=clock.format(date)
    const meta=attachment(m.text)
    const reactions=(m.reactions||[]).map(r=>`<button data-action="react" data-id="${m.id}" data-emoji="${escape(r.emoji)}" class="reaction ${r.mine?'mine':''}" aria-pressed="${r.mine}" ${rights.write?'':'disabled'}>${escape(r.emoji)} <span>${r.count}</span></button>`).join('')
    const add=rights.write ? btn('addReaction','react','Добавить реакцию',m.id,'react-add'):''
    return `${separator}<article data-message="${m.id}" class="message ${state.me===m.author?'own':''}">
      ${avatar(m.author)}<div class="copy">
        <div class="meta"><button data-action="member" data-id="${m.author}">${escape(users.get(m.author).name)}</button><time>${time}</time></div>
        ${meta?fileCard(m,meta,escape):`<div class="text">${chatText(m)}</div>`}
        <div class="reactions">${reactions}${reactions?add:''}</div>
      </div>${reactions?'':add}</article>`
  }).join('')
  const invite=!filter && rights.allowed('invite') && !channel.private && server.members.length===1
  const changed=put('#messages',html || `<div class="empty">${icon(filter?'search':'hash',40)}<b>${filter?'Ничего не найдено':escape(channel.name)}</b>${filter?'Попробуйте другой запрос':'В этом канале пока нет сообщений'}
    ${invite?`<button class="primary" data-action="invite">${icon('invite')} Пригласить друзей</button>`:''}</div>`)
  if(jump || (changed && nearEnd && !filter)) feed.scrollTop=feed.scrollHeight
  if(jump) feed.classList.add('arrive')
  else if(changed && !filter && (!lastId || messages.at(-1)?.id>Number(lastId)))
    $('#messages article:last-child')?.classList.add('arrive')
  const readonly=!rights.write
  $('#composer').hidden=readonly
  $('#readonly').hidden=!readonly
  $('#readonly').textContent=rights.member.textMuted?'Отправка сообщений отключена на сервере':'Ваша роль может только читать чат'
  if(readonly) $('#emoji').hidden=true
  draft.placeholder='Написать в #'+channel.name
}
function archiveList() {
  if(!state.archived?.length) return ''
  return `<section class="archive"><h3>Архив серверов</h3>${state.archived.map(s=>
    `<button class="row" data-action="restore" data-id="${s.id}" title="Восстановить сервер">
      ${icon('restore')}<span class="cut">${escape(s.name)}</span> · Вернуть</button>`).join('')}</section>`
}
function startScreen(welcome) {
  const first=$('#welcome').hidden
  $('#welcome').hidden=!welcome
  $('#home').hidden=welcome
  document.title='Mortcord'
  put('#start-tools',btn('updates','download','Обновления')+btn('audio','audio','Микрофон и звук')+btn('theme','palette','Оформление')+
    (welcome?'':`<button class="row" data-action="profile" aria-label="Мой профиль">
      ${avatar(state.me)}<span class="cut">${escape(users.get(state.me).name)}</span>${icon('settings',18)}</button>`))
  if(welcome) {
    if(first) $('#nickname').focus()
    return
  }
  put('#home',`<h1>Привет, ${escape(users.get(state.me).name)}!</h1>
    <p>${state.canCreateServer===false?'Присоединитесь к друзьям по ссылке.':'Создайте свой сервер или присоединитесь к друзьям по ссылке.'}</p>
    <div class="start-actions">
      ${state.canCreateServer===false?'':`<button class="primary" data-action="create">${icon('plus')}Создать сервер</button>`}
      <button class="secondary" data-action="join">${icon('compass')}Войти на сервер</button>
    </div>${archiveList()}`)
}
function render() {
  if(!state) return
  const oldUsers=users
  users=new Map((state.users||[]).map(u=>[u.id,u]))
  if(oldUsers && [...users.values()].some(u=>u.avatar!==oldUsers.get(u.id)?.avatar)) paintAvatars(document)
  const onboarding=!state.me || state.needsName
  const start=onboarding || !state.servers.length
  $('#loading').hidden=true
  $('#app').hidden=start
  $('#start').hidden=!start
  if(server && !state.servers?.some(s=>s.id===server.id)) {
    for(const c of server.channels) drafts.delete(c.id)
    if(dialog.open) dialog.close()
    for(const id of ['#messages','#people','#channels','#call','#profile','#servers','#server','#top']) put(id,'')
    draft.value=''
    channel=server=rights=null
    $('#app').className=''
  }
  if(start) return startScreen(onboarding)
  const next=state.servers.find(s=>s.id===serverId)||state.servers[0]
  const current=access(next,state.me)
  const inviteChange=server?.id===next.id && dialog.open && $('.invites') &&
    JSON.stringify(server.invites)!==JSON.stringify(next.invites)
  if(server?.id===next.id && dialog.open) {
    const permissionChanged=rights.member.role!==current.member.role ||
      ['invite','avatar','channels','private','kick','mute'].some(k=>rights.allowed(k)!==current.allowed(k))
    if(permissionChanged && !dialog.querySelector('#micPanel, #releasePanel')) dialog.close()
    if(!current.write && dialog.querySelector('.choices,.file-view button.primary:not([hidden])')) dialog.close()
  }
  server=next
  rights=current
  if(inviteChange && dialog.open && !$('.invites button:disabled')) invitations()
  const old=channel?.id
  channel=server.channels.find(c=>c.id===channelId&&c.kind==='text')||server.channels.find(c=>c.kind==='text')
  serverId=server.id
  channelId=channel.id
  if(old!==channelId) {
    if(dialog.querySelector('.file-view')) dialog.close()
    if(old) drafts.set(old,draft.value)
    draft.value=drafts.get(channelId)||''
    search.value=''
    $('#search').hidden=true
    $('#emoji').hidden=true
    document.title='#'+channel.name+' · '+server.name+' · Mortcord'
    localStorage.setItem(storage+'server',serverId)
    localStorage.setItem(storage+'channel',channelId)
  }
  renderNav()
  renderMessages(old!==channelId)
  roles.sync()
}
async function refresh() {
  try {
    const next=await api('state', ...[voice.session].filter(Boolean))
    const changed=next!==state || offline
    state=next
    if(offline) notify('Снова в сети')
    offline=false
    if(state.me) voice.update(state.me,state.voice)
    else if(voice.session || voice.connecting) voice.leave(true)
    if(changed) render()
    updates.offer()
  } catch {
    if(!offline) notify('Нет связи с Mortcord. Повторяем подключение…')
    offline=true
    if(!state) {
      $('#loadStatus').textContent='Сервер недоступен. Переподключаемся…'
      $('#fallbackUpdates').hidden=false
    }
    else if(server) renderNav()
  }
}
async function poll() {
  await refresh()
  setTimeout(poll,offline||!state?.me?2500:900)
}

const input = (label, placeholder='', value='', max=48) => `<label>${label}
  <input name="name" required autocomplete="off" maxlength="${max}" placeholder="${placeholder}" value="${escape(value)}" autofocus></label>`
function modal(heading, content, form='', submit='Сохранить') {
  audio.release()
  dialog.className=''
  dialog.innerHTML=`<header><h2>${escape(heading)}</h2>${btn('close','close','Закрыть')}</header>
    ${form?`<form id="edit" data-type="${form}">${content}
    <p id="error" role="alert"></p><button class="primary" type="submit">${submit}</button></form>`:content}`
  paintAvatars(dialog)
  if(!dialog.open) dialog.showModal()
  dialog.querySelector('[autofocus]')?.focus()
}
const option = (action,glyph,text,id='') => `<button class="row option" data-action="${action}" data-id="${id}">${icon(glyph)}${text}${icon('right',16)}</button>`
function toggleSearch() {
  $('#search').hidden=!$('#search').hidden
  if($('#search').hidden) {
    search.value=''
    renderMessages(true)
    draft.focus()
  } else search.focus()
}
const inviteButtons=new WeakMap()
const joinInvites=new WeakMap()
function invitations(fresh) {
  const ttl=$('#inviteTTL')?.value??'604800'
  const single=$('#singleInvite')?.checked??network()
  const codes=server.invites.slice().sort((a,b)=>(b.code===fresh)-(a.code===fresh)||b.expires-a.expires)
  modal('Приглашения',`<div class="invites">
    <label for="inviteTTL">Срок действия ссылки</label>
    <select id="inviteTTL">
      <option value="3600">1 час</option>
      <option value="86400">24 часа</option>
      <option value="604800">7 дней</option>
      <option value="2592000">30 дней</option>
      <option value="0">Бессрочно</option>
    </select>
    <label class="privacy"><input type="checkbox" id="singleInvite" ${single?'checked':''}>Только для одного человека</label>
    <button class="primary" data-action="newInvite">${icon('plus')}Создать ссылку</button>
    <p role="alert" class="dialog-error"></p>
    <small>${ring?'В ссылке есть ключ переписки. Отправьте её лично. Отзыв закроет вход по ссылке, но уже полученный ключ останется у участника.':'Ссылки этой сборки работают только на этом компьютере.'}</small>
    ${codes.map(({code,expires,once})=>`<article>
      <div class="invite-code">
        <input aria-label="Ссылка на сервер" value="${escape(ring?'mortcord://join/#'+code.slice(0,4)+'…':inviteLink(code))}" autocomplete="off" readonly>
        <button data-action="copy" title="Скопировать ссылку" aria-label="Скопировать ссылку">${icon('copy',17)}Копировать</button>
      </div>
      <footer><span>${once?'На одного · ':''}${expires?'До '+new Date(expires*1000).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'}):'Бессрочно'}</span>
        <button data-action="revoke">Отозвать</button></footer>
    </article>`).join('')}
  </div>`)
  $('#inviteTTL').value=ttl
  dialog.querySelectorAll('.invites article').forEach((row,i)=>{
    for(const button of row.querySelectorAll('button')) inviteButtons.set(button,codes[i].code)
  })
}
function avatarDialog(personal=false) {
  const target=personal?users.get(state.me):server
  modal(personal?'Мой аватар':'Аватар сервера',`<div class="avatar-picker ${personal?'personal':''}">
    <span id="avatarPreview">${serverImage(target.avatar)||`<b>${initial(target.name)}</b>`}</span>
    <strong class="cut">${escape(target.name)}</strong>
    <button type="button" class="danger" data-action="clearAvatar">Убрать</button>
    </div><label>Изображение<input type="file" id="avatarFile" accept="image/jpeg,image/png,image/webp"></label>
    <p>PNG, JPEG или WebP до 8 МБ. Сохранится миниатюра без метаданных исходного файла.${personal?' Её увидят на всех ваших серверах.':''}</p>`,personal?'userAvatar':'avatar')
  const form=$('#edit')
  const save=form.querySelector('.primary')
  save.disabled=true
  const file=$('#avatarFile')
  file.onchange=async()=>{
    const selected=file.files[0]
    if(!selected) return
    save.disabled=true
    form.querySelector('#error').textContent=''
    try {
      const encoded=await prepareAvatar(selected,personal)
      if(file.files[0]!==selected || !form.isConnected) return
      form.thumbnail=encoded
      $('#avatarPreview').innerHTML=serverImage(encoded)
      save.disabled=false
    } catch(err) {
      if(file.files[0]===selected) form.querySelector('#error').textContent=err.message
    }
  }
}
function leaveDialog() {
  const others=server.members.filter(m=>m.id!==state.me)
  const owner=rights.member.role==='owner'
  let info='Чтобы вернуться, понадобится действующая ссылка-приглашение.'
  if(owner) info=others.length?'Передайте сервер другому участнику. Старые приглашения перестанут действовать.':
    'Вы здесь одни. Сервер попадёт в архив профиля. Его можно восстановить с перепиской. Приглашения перестанут действовать.'
  const successor=owner&&others.length?`<label>Новый владелец<select name="successor" required>
    <option value="">Выберите участника</option>
    ${others.map(({id})=>`<option value="${id}">${escape(users.get(id).name)} · №${id}</option>`).join('')}</select></label>`:''
  modal('Покинуть «'+server.name+'»?',`<p>${info}</p>`+successor,'leave','Покинуть сервер')
  $('#edit .primary').classList.add('danger')
}
async function action(button) {
  const {action:a,id,emoji}=button.dataset
  const n=Number(id)
  switch(a) {
    case 'menu': $('#app').classList.add('nav-open'); break
    case 'people': $('#app').classList.toggle(peoplePanel()?'members-open':'members-hidden'); break
    case 'dismiss': $('#app').classList.remove('members-open','nav-open'); break
    case 'search': toggleSearch(); break
    case 'server':
      serverId=n
      render()
      break
    case 'open':
      channelId=n
      $('#app').classList.remove('nav-open')
      render()
      if(!mobile()) draft.focus()
      break
    case 'theme':
      modal('Оформление',Object.entries(themes).map(([k,name])=>
        `<button class="row option" data-action="setTheme" data-id="${k}" aria-pressed="${theme===k}">
          <i class="swatch ${k}"></i>${name}${k===defaultTheme?'<small>Основная</small>':''}${theme===k?icon('check'):''}
        </button>`).join(''))
      break
    case 'setTheme':
      theme=id
      localStorage.setItem('mortcord.theme',theme)
      applyTheme()
      if(params.has('theme')) {
        params.delete('theme')
        history.replaceState(null,'','/'+(params.size?'?'+params:''))
      }
      $('#app').className=''
      dialog.close()
      render()
      break
    case 'close': dialog.close(); break
    case 'settings':
      modal(server.name,(rights.allowed('invite')?option('invite','invite','Приглашения'):'')+
        (rights.allowed('avatar')?option('avatar','image','Аватар сервера'):'')+
        (rights.allowed('channels')?option('channel','plus','Создать канал','text'):'')+option('roles','shield','Роли и права')+
        (state.canCreateServer===false?'':option('create','plus','Создать сервер'))+option('join','compass','Войти на сервер')+
        option('leaveServer','logout','Покинуть сервер'))
      break
    case 'leaveServer': leaveDialog(); break
    case 'restore':
      serverId=(await api('restore',n)).id
      dialog.close()
      await refresh()
      break
    case 'avatar': avatarDialog(); break
    case 'userAvatar': avatarDialog(true); break
    case 'clearAvatar':
      $('#avatarFile').value=''
      $('#edit').thumbnail=''
      $('#avatarPreview').innerHTML=`<b>${initial($('#edit').dataset.type==='userAvatar'?users.get(state.me).name:server.name)}</b>`
      $('#edit .primary').disabled=false
      $('#error').textContent=''
      break
    case 'create':
      modal('Новый сервер', input('Название сервера','Например, Смена')+'<p>Сразу появятся текстовый канал #общий и голосовое Лобби.</p>','create','Создать сервер')
      break
    case 'openInvite': {
      const message=channel.messages.find(m=>m.id===n)
      if(!message) return
      const link=messageLinks(message.text)[Number(button.dataset.part)]
      const invite=parseInvite(link,network())
      modal('Войти на сервер?',`<p>Приглашение от ${escape(users.get(message.author).name)}. После вступления участники сервера увидят ваш ник и аватар.</p>`,'join','Войти')
      joinInvites.set($('#edit'),invite)
      break
    }
    case 'join':
      modal('Войти на сервер',input('Ссылка-приглашение','Вставьте ссылку от друга','',180),'join','Войти')
      $('#edit input').type='password'
      break
    case 'channel':
      modal('Новый канал',`<div class="type">
        <label><input type="radio" name="kind" value="text" ${id==='text'?'checked':''}>${icon('hash')} Текстовый</label>
        <label><input type="radio" name="kind" value="voice" ${id==='voice'?'checked':''}>${icon('volume')} Голосовой</label>
        </div>`+input('Название канала',id==='text'?'идеи':'Комната')+`
        ${rights.allowed('private')?'<label class="privacy"><input type="checkbox" name="private"> Только ролям с доступом к закрытым каналам</label>':''}`,'channel','Создать канал')
      break
    case 'profile':
      modal('Мой профиль',`<button type="button" class="row option" data-action="userAvatar">${avatar(state.me)}Изменить аватар${icon('right',16)}</button>`+
        input('Ник','',users.get(state.me).name,32)+
        `<div class="profile-id">ID · ${profile.id.toUpperCase().match(/.{4}/g).join(' ')}
          <button type="button" class="icon" data-action="copyId" aria-label="Скопировать ID">${icon('copy',17)}</button></div>`,'profile')
      dialog.insertAdjacentHTML('beforeend',archiveList())
      dialog.insertAdjacentHTML('beforeend',`<p class="version">Mortcord ${escape(client.version)} · ${ring?'Бета':'Локально'}</p>
        ${option('audio','audio','Микрофон и звук')}${option('updates','download','Обновления')}`)
      break
    case 'audio': audio.show(); break
    case 'updates': updates.show(); break
    case 'dismissUpdate': updates.dismiss(); break
    case 'copyId':
      await navigator.clipboard.writeText(profile.id.toUpperCase())
      button.innerHTML=icon('check',17)
      break
    case 'member': roles.member(n); break
    case 'invite': invitations(); break
    case 'newInvite':
    case 'revoke': {
      const create=a==='newInvite'
      const code=create?randomHex(16):inviteButtons.get(button)
      if(!code) return
      const current=serverId
      button.disabled=true
      try {
        if(create && ring) ring.invite(current,code)
        const command=create?($('#singleInvite').checked?'invite_once':'invite'):'revoke'
        if(create) await api(command,current,code,$('#inviteTTL').value)
        else await api(command,current,code)
        await refresh()
        if(dialog.open && $('.invites') && current===serverId) invitations(code)
      } catch(err) {
        if($('.dialog-error')) $('.dialog-error').textContent=err.message
        button.disabled=false
      }
      break
    }
    case 'copy': {
      const code=inviteButtons.get(button)
      if(!code || !rights.allowed('invite') || !server.invites.some(t=>t.code===code)) return invitations()
      // Собираем полное приглашение только в момент копирования.
      const full=ring?ring.invite(server.id,code):inviteLink(code)
      try { await navigator.clipboard.writeText(full); button.innerHTML=icon('check',17)+'Скопировано' }
      catch {
        if(!button.isConnected || !dialog.open) return
        const field=button.parentElement.querySelector('input')
        field.value=full
        field.onblur=()=>{field.value=field.defaultValue}
        field.select()
      }
      break
    }
    case 'roles': roles.list(); break
    case 'newRole': roles.editor(); break
    case 'editRole': roles.editor(id); break
    case 'deleteRole': roles.confirm('roleDelete',id); break
    case 'kick': roles.confirm('kick',id); break
    case 'muteText':
    case 'muteVoice':
    case 'disconnect': await roles.moderate(button); break
    case 'attach': if(rights.write) $('#attachment').click(); break
    case 'file': {
      const m=channel.messages.find(item=>item.id===n)
      if(m) await files.open(m)
      break
    }
    case 'emoji': $('#emoji').hidden=!$('#emoji').hidden; break
    case 'insert':
      draft.setRangeText(emoji,draft.selectionStart,draft.selectionEnd,'end')
      draft.focus()
      break
    case 'addReaction':
      modal('Реакция','<div class="choices">'+['🔥','💜','👍','👀'].map(e=>
        `<button data-action="react" data-id="${n}" data-emoji="${e}">${e}</button>`).join('')+'</div>')
      break
    case 'react':
      if(!rights.write) return notify('Реакции недоступны')
      dialog.close()
      await api('react',channelId,n,emoji)
      await refresh()
      break
    case 'voice':
      if(!rights.allowed('voice')) return notify('Голосовые каналы недоступны для вашей роли')
      await voice.join(n)
      await refresh()
      break
    case 'mute': voice.toggleMute(); break
    case 'deafen': voice.toggleDeafen(); break
    case 'leave': await voice.leave(); await refresh(); break
  }
}

async function edit(form) {
  const data = new FormData(form)
  const name = data.get('name')?.trim()
  const type = form.dataset.type
  form.querySelector('#error').textContent=''
  if(data.has('name')&&!name) throw new Error('Заполните поле')
  let result
  switch(type) {
    case 'create':
      result=await api('create_server',name)
      serverId=result.id
      if(ring) {
        await ring.create(serverId)
        snapshot=null
      }
      break
    case 'join': {
      const invite=joinInvites.get(form)??parseInvite(name,network())
      result=await api('join_server',invite.code)
      serverId=result.id
      if(ring) {
        await ring.accept(serverId,invite.key)
        snapshot=null
      }
      break
    }
    case 'userAvatar':
      if(form.thumbnail===undefined) return
      await api('user_avatar',form.thumbnail)
      break
    case 'avatar':
      if(form.thumbnail===undefined) return
      await api('avatar',serverId,form.thumbnail)
      break
    case 'leave':
      await api('leave',serverId,data.get('successor')||'')
      if(server.channels.some(c=>c.id===voice.channelId)) await voice.leave()
      break
    case 'channel':
      result=await api('create_channel',serverId,data.get('kind'),name,data.has('private')?'1':'0')
      if(data.get('kind')==='text') channelId=result.id
      else notify('Голосовой канал создан')
      break
    case 'role':
    case 'roleSave':
    case 'roleDelete':
    case 'kick': return roles.submit(form,data)
    case 'profile': await api('rename',name); break
  }
  dialog.close()
  await refresh()
  if(type==='create'||type==='join') $('#app').classList.remove('nav-open')
}

document.addEventListener('submit',async e=>{
  e.preventDefault()
  if(busy) return
  const form=e.target
  busy=true
  try {
    if(form.closest('#welcome')) {
      const nick=$('#nickname').value.trim()
      if(!nick) throw new Error('Введите ник')
      $('#nameError').textContent=''
      if(ring && !state.me) {
        if(state.requiresInvite) throw new Error('Служба Mortcord ещё обновляется. Повторите вход чуть позже.')
        const account=await identity(storage,true)
        if(account.id!==profile.id || await sha256(account.token)!==profile.token)
          throw new Error('Профиль изменился. Откройте Mortcord заново.')
      }
      await api(state.me?'rename':'start',nick)
      $('#nickname').value=''
      await refresh()
    }
    else if(form.id==='edit') await edit(form)
    else if(form.id==='composer' && draft.value.trim() && rights?.write) {
      const current=channelId
      const value=draft.value
      const text=ring?await ring.seal(serverId,current,state.me,value.trim()):value.trim()
      await api('send',current,text)
      if(current===channelId && draft.value===value) draft.value=''
      else if(drafts.get(current)===value) drafts.delete(current)
      if(!$('#search').hidden) toggleSearch()
      await refresh()
      feed.scrollTop=feed.scrollHeight
      draft.focus()
    }
  } catch(e) {
    if(form.closest('#welcome')) $('#nameError').textContent=e.message
    else if(dialog.open && $('#error')) $('#error').textContent=e.message
    else notify(e.message)
  } finally {busy=false}
})
document.addEventListener('click',e=>{
  const button=e.target.closest('button[data-action]')
  if(button?.dataset.action!=='emoji') $('#emoji').hidden=true
  if(button && (state||['updates','dismissUpdate','close'].includes(button.dataset.action))) action(button).catch(err=>notify(err.message))
  if(e.target===dialog) {
    const r=dialog.getBoundingClientRect()
    if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) dialog.close()
  }
})
document.addEventListener('keydown',e=>{
  if(!server || dialog.open) return
  if((e.ctrlKey||e.metaKey)&&e.code==='KeyK') {e.preventDefault();toggleSearch()}
  if(e.key==='Escape') {
    $('#app').classList.remove('nav-open','members-open')
    if(!$('#search').hidden) toggleSearch()
    $('#emoji').hidden=true
  }
  if(e.target===draft && e.key==='Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    $('#composer').requestSubmit()
  }
  if(e.target.matches('.channel') && ['ArrowDown','ArrowUp'].includes(e.key)) {
    e.preventDefault()
    const rows=[...document.querySelectorAll('.channel')]
    rows[(rows.indexOf(e.target)+(e.key==='ArrowDown'?1:-1)+rows.length)%rows.length].focus()
  }
})
search.addEventListener('input',()=>renderMessages(false))
const clock=new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit'})
feed.addEventListener('animationend',e=>e.target.classList.remove('arrive'))
$('#attachment').onchange=e=>{
  if(rights?.write) files.upload(e.target.files[0])
  e.target.value=''
}
draft.addEventListener('paste',e=>{
  if(!e.clipboardData.files.length) return
  e.preventDefault()
  if(rights?.write) files.upload(e.clipboardData.files[0])
})
for(const name of ['dragover','drop']) document.addEventListener(name,e=>{
  if(!e.dataTransfer.types.includes('Files')) return
  if(e.target.matches('input[type=file]')) return
  e.preventDefault()
  if(name==='drop' && server && rights?.write && e.target.closest('main')) files.upload(e.dataTransfer.files[0])
})
window.addEventListener('resize',()=>{
  if(!mobile()) $('#app').classList.remove('nav-open')
  if(!peoplePanel()) $('#app').classList.remove('members-open')
  if(server) renderPeople()
})
$('#composer [data-action=emoji]').innerHTML=icon('smile',23)
$('#composer [data-action=attach]').innerHTML=icon('attach',21)
$('.send').innerHTML=icon('send',21)
$('#emoji').innerHTML=['🙂','😂','😍','🤔','👋','👀','👍','🔥','💜','🤝','🎉','🚀'].map(e=>
  `<button data-action="insert" data-emoji="${e}">${e}</button>`).join('')
dialog.addEventListener('close',()=>{if(!dialog.open) dialog.replaceChildren()})
async function launch() {
  client=await (await fetch('/client.json',{redirect:'error'})).json()
  updates.start(client.version,{auto:client.api!=='/api' && Boolean(window.chrome?.webview)})
  if(client.api!=='/api' && !window.chrome?.webview) throw new Error('Сетевой профиль доступен в приложении Mortcord.')
  profile=await identity(storage)
  if(client.api!=='/api') {
    ring=await keyring(profile.token,storage)
    profile.token=await sha256(profile.token)
  }
  poll()
}
launch().catch(error=>{
  $('#loadStatus').textContent=error.message
  if(client) $('#fallbackUpdates').hidden=false
})
