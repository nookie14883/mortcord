import {icon} from './icons.js'
import {createVoice} from './voice.js'
import {identity,prepareAvatar,randomHex} from './profile.js'
import {profileCards,statusOf,statusLabel} from './cards.js'
import {memberPreview} from './peek.js'
import {keyring,parseInvite} from './sealed.js'
import {invitationsUI} from './invitations.js'
import {management,serverPreview} from './manage.js'
import {checkState,readPayload,normalizeRoles} from './protocol.js'
import {audioControls,callTray} from './audio.js'
import {releaseCenter} from './updates.js'
import {fileControls,thumbnail} from './files.js'
import {createTimeline,messageLinks} from './timeline.js'
import {chatControls,unpack} from './replies.js'
import {mentionControls,readReceipts} from './mentions.js'
import {createDrafts} from './drafts.js'
import {channelSwitcher} from './switcher.js'
import {createBookmarks} from './bookmarks.js'
import {messageSearch} from './search.js'
import {access,roleControls,roleName} from './roles.js'

const $ = s => document.querySelector(s)
const escape = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;')
$('#loadStatus').dataset.started='1'
const themes = {polaris:'Полярис', white:'Белое'}
const defaultTheme = document.documentElement.dataset.theme
const params = new URLSearchParams(location.search)
const storage = 'mortcord.1.'
let profile,client,ring
const voice = createVoice(api, renderCall, notify, ()=>ring?
  {iceServers:[{urls:'stun:stun.l.google.com:19302'}],iceTransportPolicy:'all'}:{iceServers:[]},storage,exchangeVoice,exchangeVideo)
voice.video.name=id=>users?.get(id)?.name??'Участник'
voice.video.room=()=>state?.servers.find(s=>s.channels.some(c=>c.id===voice.channelId))?.channels.find(c=>c.id===voice.channelId)?.name
voice.video.modal=modal
voice.video.leave=()=>leaveCall().catch(error=>notify(error.message))
const dialog = $('#dialog')
const network=()=>Boolean(ring)
const audio=audioControls(voice,dialog,modal,notify)
const syncTray=callTray(voice,window.chrome?.webview,()=>randomHex(8),leaveCall)
const feed = $('#feed')
const draft = $('#composer textarea')
const search = $('#search input')
const onResults=messageSearch(search,feed,showResult)
const timeline=createTimeline({feed,latest:$('#latest'),firstUnread:$('#firstUnread'),onResults,escape,avatar,btn,paintAvatars,network,endpoint:()=>client.api})
const emojiButton=$('#composer [data-action=emoji]')
const sendButton=$('#composer .send')
const remaining=$('#remaining')
const lastChats = new Map()
const sending=new Set()
const saving=new Set()
const previous = new Map()
let state, server, channel, rights, users, timer, offline
const context=()=>({state,server,channel,rights,users,voice,client,ring,profile})
const cards=profileCards({context,dialog,modal,escape,avatar,api,notify,resources:()=>resources(),archiveList})
const updatePreview=serverPreview({context,avatar,escape,paintAvatars})
const mentionInput=mentionControls({draft,context,avatar,paintAvatars,escape,notify})
const peek=memberPreview({context,cards,avatar,paintAvatars,escape,api,refresh,notify,action})
const chat=chatControls({context,draft,feed,escape,notify,api,refresh,syncDraft,onReply:()=>drafts.edited()})
const drafts=createDrafts({draft,context,chat,mentionInput,notify})
const mentions=readReceipts({feed,context,renderNav,storage,onMention:audio.mention})
const switcher=channelSwitcher({context,dialog,modal,escape,mentions,storage,notify,go:goToChat,hasDraft:drafts.has})
const bookmarks=createBookmarks({context,dialog,modal,escape,notify,storage,mentions,
  go(sid,cid,id,match){goToChat(sid,cid);chat.jump(id,match)},onChange:()=>renderMessages()})
const links=invitationsUI({context,dialog,modal,api,refresh,notify,escape})
const manage=management({context,dialog,modal,api,refresh,notify,escape,action,mentions,bookmarks,switcher,
  select(id){ serverId=id;render() }})
let serverId = Number(localStorage.getItem(storage+'server'))
let channelId = Number(localStorage.getItem(storage+'channel'))
const updates=releaseCenter(dialog,modal,()=>{
  if(voice.connecting || matching) return 'Подождите завершения подключения.'
  if(voice.mic.testing) return 'Завершите проверку микрофона перед обновлением.'
  if(!$('#start').hidden && !$('#welcome').hidden && $('#nickname').value.trim()) return 'Сначала сохраните ник.'
  if(saving.size || sending.size) return 'Дождитесь сохранения изменений.'
  return drafts.blockUpdate()
},{session:()=>voice.session,leave:()=>voice.leave()})
const roles=roleControls({dialog,modal,avatar,escape,api,refresh,notify,cards,
  context:()=>({server,users,me:rights?.member,
    inVoice:id=>state.voice.members.some(p=>p.id===id && server.channels.some(c=>c.id===p.channel))})
})
const files=fileControls({api,request:requestApi,modal,dialog,notify,network,current:()=>channel?.id,
  destination:()=>channel.name+' · '+server.name,
  send:postMessageToChat
})
const listenerAvatar='#channels .listener .avatar'
voice.onQualityChange=syncCallHealth
voice.onVolumeChange=id=>{
  if(!id) renderCall()
  else if(server) {
    renderChannels()
    syncCallHealth()
  }
}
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

// Audio batches have independent deadlines. They never invalidate the chat
// snapshot or wait behind an attachment upload. The destination is fixed.
function exchangeVoice(channel,session,seq,packets,signal) {
  return exchangeMedia(['voice_media',channel,session,seq,packets],signal,100*1024)
}
function exchangeVideo(channel,session,seq,targets,data,signal) {
  return exchangeMedia(['voice_video',channel,session,seq,targets,data],signal,480*1024)
}
async function exchangeMedia(args,signal,limit) {
  const response=await fetch(client.api,{
    redirect:'error', credentials:'omit', referrerPolicy:'no-referrer',
    method:'POST', headers:{'X-Mortcord':profile.token},
    body:args.join('\0'),
    signal:AbortSignal.any([signal,AbortSignal.timeout(1600)])
  })
  if(!response.ok) {
    await response.body?.cancel()
    throw Object.assign(new Error(),{status:response.status})
  }
  return JSON.parse(await readPayload(response,limit))
}

// Serialize requests so a state snapshot cannot overtake the client's own mutation.
let pending = Promise.resolve()
let snapshot
async function sha256(value) {
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
}
function api(op,...args) {
  return requestApi(op,args)
}
function requestApi(op,args,signal) {
  async function request() {
    signal?.throwIfAborted()
    if(args.some(v=>String(v).includes('\0'))) throw new Error('В поле есть недопустимый символ.')
    if(ring && op==='state' && snapshot) args.push('if-'+snapshot.hash)
    const deadline=AbortSignal.timeout(7000)
    const response = await fetch(client.api, {
      redirect:'error', credentials:'omit', referrerPolicy:'no-referrer',
      method:'POST', headers:{'X-Mortcord':profile.token},
      body:[op,...args].join('\0'), keepalive:op==='voice_leave',
      signal:signal && AbortSignal.any?AbortSignal.any([signal,deadline]):deadline
    })
    if(!response.ok) {
      let reason
      try {reason=JSON.parse(await readPayload(response,128*1024))?.error} catch {}
      throw Object.assign(new Error(typeof reason==='string'?reason.slice(0,256):'Запрос отклонён'),{status:response.status})
    }
    if(ring) {
      const version=response.headers.get('X-Mortcord-Version')
      updates.observe(version)
    }
    const large=op==='state'||op==='start'
    const raw=ring?await readPayload(response,large?3*1024*1024:128*1024):await response.text()
    let data
    try {data=JSON.parse(raw)} catch {throw new Error('Ответ Mortcord повреждён.')}
    if(!ring && large) for(const s of data.servers??[]) normalizeRoles(s)
    if(ring && op==='state') {
      if(data?.same===true && snapshot && Object.keys(data).length===1) return snapshot.data
      checkState(data)
      for(const u of data.users??[]) if(u.avatar) u.avatar=thumbnail(u.avatar,96)
      for(const s of data.servers??[]) if(s.avatar) s.avatar=thumbnail(s.avatar,192)
      await ring.read(data)
      snapshot={data,hash:await sha256(raw)}
    } else if(ring && !op.startsWith('file_') && op!=='banner_get') {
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
  const list=id==='#people'?'.people-list':id==='#servers'?'.server-list':null
  const listTop=list?root.querySelector(list)?.scrollTop:0
  const active=root.contains(document.activeElement)?document.activeElement.dataset:null
  root.innerHTML=html
  if(listTop && html) root.querySelector(list).scrollTop=listTop
  paintAvatars(root)
  if(active?.action) {
    const same=[...root.querySelectorAll('button')].find(b=>b.dataset.action===active.action && b.dataset.id===active.id)
    same?.focus({preventScroll:true})
  }
  return true
}
function btn(action, glyph, label, id='', extra='') {
  const key=voice.channelId && (action==='mute'?'M':action==='deafen'?'D':'')
  const shortcut=key?` aria-keyshortcuts="Control+Shift+${key}"`:''
  const title=key?label+' · Ctrl+Shift+'+key:label
  return `<button class="icon ${extra}" data-action="${action}" data-id="${id}" title="${escape(title)}" aria-label="${escape(label)}"${shortcut}>${icon(glyph)}</button>`
}
function avatar(id, dot=false) {
  const u = users.get(id)
  const face = u.avatar?'<img alt="" decoding="async">':`<b>${initial(u.name)}</b>`
  return `<span class="avatar tone-${id===state.me?0:1+id%5}" data-user-id="${id}">${face}${dot?`<i class="${statusOf(u)}" title="${statusLabel(u)}"></i>`:''}</span>`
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
// Keep the full image data out of the navigation markup and its diff.
const serverFaces=new WeakMap()
function paintServerFace(image,data) {
  if(!image || serverFaces.get(image)===data) return
  image.src='data:image/jpeg;base64,'+data
  serverFaces.set(image,data)
}
const title = (name, count) => `<h3>${name} <span>${count}</span></h3>`
const narrowWindow=matchMedia('(max-width: 760px)')
const overlayMembers=matchMedia('(max-width: 1070px)')
const mobile=()=>narrowWindow.matches
const peoplePanel=()=>overlayMembers.matches
$('#app').classList.toggle('members-hidden',localStorage.getItem(storage+'hideMembers')==='1')

function syncPanels() {
  const app=$('#app')
  const open=peoplePanel()?app.classList.contains('members-open'):!app.classList.contains('members-hidden')
  $('#top .people-toggle')?.setAttribute('aria-expanded',String(open))
  $('#top [data-action=menu]')?.setAttribute('aria-expanded',String(app.classList.contains('nav-open')))
}

// Keep keyboard focus in the visible pane while a narrow window shows a drawer.
function drawer(name='') {
  const app=$('#app')
  const wasNav=app.classList.contains('nav-open')
  const wasPeople=app.classList.contains('members-open')
  const nav=name==='menu', people=name==='people'
  if(!wasNav && !wasPeople && !name) return
  app.classList.toggle('nav-open',nav)
  app.classList.toggle('members-open',people)
  $('main').inert=nav||people
  $('#servers').inert=$('#sidebar').inert=people
  $('#people').inert=nav
  syncPanels()
  const focus=nav?'.channel.selected[data-action=open]':people?'#people [data-action=dismiss]':
    wasNav?'#top [data-action=menu]':'#top [data-action=people]'
  const target=$(focus) || (nav && $('#server .cover'))
  if(target) {
    target.focus({preventScroll:true})
    if(nav) target.scrollIntoView({block:'nearest'})
  }
  mentions.check()
}

function voiceStatus(p,blocked=false) {
  const local=p && p.id===state.me && p.session===voice.session
  const deaf=(local?voice.status:p?.status)==='deaf'
  const mic=blocked||p?.muted||(local?voice.status:p?.status)==='mic'
  const status=deaf?'deaf':mic?'mic':'on'
  const label=deaf?'Звук и микрофон выключены':mic?(blocked||p?.muted?'Микрофон отключён на сервере':'Микрофон выключен'):''
  return {status,html:label?`<span class="restriction" role="img" aria-label="${label}" title="${label}">${icon(deaf?'deaf':'muted',16)}</span>`:''}
}
function broadcastBadge(p) {
  const self=p.id===state.me && p.session===voice.session
  const kind=self?voice.video.active:p.video
  if(kind!=='screen' && kind!=='camera')return ''
  const paused=self && voice.video.paused
  const label=paused?'Показ на паузе':kind==='camera'?'Камера':'В эфире'
  const content=paused?icon('pause',14):kind==='camera'?icon('camera',15):label
  const badge=`class="broadcast-badge ${paused?'on-hold':kind}"`
  if(p.channel!==voice.channelId) return `<span ${badge} title="${label} · Войдите в канал для просмотра">${content}</span>`
  const title=escape(label+' · Смотреть видео '+users.get(p.id).name)
  return `<button ${badge} data-action="watch" data-id="${p.id}" title="${title}" aria-label="${title}">${content}</button>`
}
function grouped(items,key) {
  const groups=new Map()
  for(const item of items) {
    const id=key(item)
    if(!groups.has(id)) groups.set(id,[])
    groups.get(id).push(item)
  }
  return groups
}
function renderGroup(kind,section,group,listeners) {
  const title=section?.name||(kind==='text'?'Текстовые':'Голосовые')
  if(!group.length && !section && !rights.allowed('channels'))return ''
  const id=section?.id||kind
  const folded=section && collapsed.has(section.id)
  return `<section class="group"><div class="group-head" data-section="${section?.id||0}" data-kind="${kind}">
    ${section?`<button class="fold" data-action="fold" data-id="${section.id}" aria-expanded="${!folded}">${icon('down',14)}<span class="cut">${escape(title)}</span>${folded?mentions.badge(mentions.group(group)):''}</button>`:`<h3>${title}</h3>`}
    ${(section?section.canManage:rights.allowed('channels'))?btn('channel','plus','Создать канал',id):''}</div>
    ${folded?'':group.map(c=>{
      const text=c.kind==='text'
      const locked=!text && (!rights.allowed('voice') || c.canUse===false)
      const listenOnly=!text && !locked && rights.member.voiceMuted
      const selected=text ? c.id===channel.id : c.id===voice.channelId
      const favorite=text && switcher.favorite(c.id)
      const count=mentions.channel(c.id)
      const quiet=text && count.quiet===true
      const symbol=!text?'volume':quiet?'volumeOff':favorite?'star':c.name==='анонсы'?'announcement':'hash'
      const inCall=listeners.get(c.id)||[]
      const saved=text && !selected && drafts.has(c.id)
      const hint=locked?'Недоступно для вашей роли':listenOnly?'Только прослушивание':
        c.name+(quiet?' · Упоминания без звука':'')+(favorite?' · В избранном':'')+(saved?' · Черновик':'')
      return `<div class="channel-line"><button class="row channel ${selected?'selected':''}${count.unread?' has-unread':''}" data-id="${c.id}" data-action="${text?'open':'voice'}" aria-current="${selected}" title="${escape(hint)}"
        ${locked?'aria-disabled="true"':''} ${listenOnly?'data-listen-only="true"':''} ${favorite?'data-favorite':''} ${quiet?'data-quiet':''}>
        ${icon(listenOnly?'muted':symbol)}<span class="cut">${escape(c.name)}</span>
        ${saved?`<span class="draft" role="img" aria-label="Черновик">${icon('pencil',15)}</span>`:''}${c.private||locked?icon('lock',15):''}
        ${server.magic===c.id?`<span class="magic-flag" title="Открыт для Магии">${icon('magic',15)}</span>`:''}
        ${inCall.length?`<small>${inCall.length}</small>`:mentions.badge(count)}</button>
        ${c.canManage?btn('editChannel','settings','Настроить канал «'+c.name+'»',c.id):''}</div>
        ${inCall.map(p=>{
          const indicator=voiceStatus(p)
          const silent=p.id!==state.me && voice.volume(p.id)===0
          const badge=broadcastBadge(p)
          const member=`<button class="listener" data-action="member" data-id="${p.id}" data-voice-status="${indicator.status}">${avatar(p.id)}
            <span class="cut">${escape(users.get(p.id).name)}</span>${silent?`<span class="local-silent" role="img" aria-label="Выключен только у вас" title="Выключен только у вас">${icon('volumeOff',16)}</span>`:''}${indicator.html}</button>`
          return badge?`<div class="broadcast-row">${member}${badge}</div>`:member
        }).join('')}`
    }).join('')}</section>`
}
const collapsed=new Set()
let lastStatus,lastVideo,lastPaused
function renderChannels(){
  const channels=grouped(server.channels,c=>c.section||c.kind)
  const listeners=grouped(state.voice.members,p=>p.channel)
  const group=(kind,section)=>renderGroup(kind,section,channels.get(section?.id||kind)||[],listeners)
  put('#channels',group('text')+group('voice')+(server.sections||[]).map(s=>group('section',s)).join(''))
  lastStatus=voice.status
  lastVideo=voice.video.active
  lastPaused=voice.video.paused
}
async function leaveCall() {
  await voice.leave()
  await refresh()
}

const linkLabels={checking:'Проверяем звук…',waiting:'Ждём звук…',recovering:'Восстанавливаем…',failed:'Нет связи'}
const weakSend=p=>p.sendLoss>3 || p.sendJitter>60
const weakLink=p=>p.lossPercent>3 || p.jitterMs>60 || p.roundTripMs>250 || p.serverMs>250 || weakSend(p)
function connectionText(p) {
  const route=p.relay?'Через сервер':'Напрямую'
  if(p.state!=='ready') return {label:linkLabels[p.state],detail:route}
  const metrics=[]
  if(p.roundTripMs!=null) metrics.push('Пинг '+p.roundTripMs+' мс')
  if(p.serverMs!=null) metrics.push('Ответ сервера '+p.serverMs+' мс')
  if(p.jitterMs!=null) metrics.push('Джиттер '+p.jitterMs+' мс')
  if(p.lossPercent!=null) metrics.push('Потери '+(p.sendLoss>3?'к вам ':'')+String(p.lossPercent).replace('.',',')+' %')
  if(p.sendLoss>3) metrics.push('От вас '+(Math.round(p.sendLoss*10)/10).toString().replace('.',',')+' %')
  else if(p.sendJitter>60) metrics.push('Джиттер от вас '+p.sendJitter+' мс')
  const label=p.mutedHere?'Звук выключен у вас':p.mutedThere?'Микрофон выключен':
    weakSend(p)?'Сбои при отправке':weakLink(p)?'Нестабильно':route
  return {label,detail:metrics.join(' · ') || (label===route?'На связи':route)}
}
// Only change the indicator and the visible readings. Network samples must
// not recreate the microphone, screen share or hang-up buttons under the pointer.
function syncCallHealth() {
  const button=$('#call [data-action=callHealth]')
  const panel=dialog.open && dialog.querySelector('#callHealth')
  if(panel && (!button || panel.dataset.session!==String(voice.session))) dialog.close()
  if(!button) return
  const peers=voice.connections
  const ready=peers.filter(p=>p.state==='ready')
  button.classList.toggle('weak',peers.some(weakLink))
  const single=peers.length===1 && connectionText(peers[0])
  const hint=single ? single.label+' · '+single.detail : `На связи ${ready.length} из ${peers.length}`
  const title='Качество связи · '+hint
  if(button.title!==title) button.title=title
  if(!panel || !dialog.open) return
  const ids=peers.map(p=>p.id).join(',')
  if(panel.dataset.ids!==ids) {
    panel.dataset.ids=ids
    panel.innerHTML=peers.map(p=>`<div class="link-peer" role="listitem" data-id="${p.id}">
      <div class="link-face"></div><div class="link-info"><div><strong class="cut"></strong><span></span>
      <button data-action="restoreListener" data-id="${p.id}" hidden>Вернуть звук</button></div>
      <small></small></div></div>`).join('')
  }
  for(const [index,p] of peers.entries()) {
    const row=panel.children[index], user=users?.get(p.id), name=row.querySelector('strong')
    if(name.textContent!==(user?.name || 'Участник') || row.picture!==user?.avatar) {
      name.title=name.textContent=user?.name || 'Участник'
      row.picture=user?.avatar
      const face=row.firstElementChild
      face.innerHTML=user?avatar(p.id):icon('volume')
      paintAvatars(face)
    }
    const {label,detail}=connectionText(p)
    const status=row.querySelector('.link-info span'), metrics=row.querySelector('small')
    const restore=row.querySelector('button')
    const personal=!voice.deafened && voice.volume(0)>0 && voice.volume(p.id)===0
    status.hidden=personal
    restore.hidden=!personal
    if(personal) restore.title=`Вернуть звук · ${name.textContent} · ${voice.previousVolume(p.id)} %`
    if(status.textContent!==label) status.textContent=label
    if(metrics.textContent!==detail) metrics.textContent=detail
    row.classList.toggle('silenced',p.state==='ready' && !!(p.mutedHere || p.mutedThere))
    const tone=weakLink(p)?'weak':p.state
    if(row.dataset.state!==tone) row.dataset.state=tone
  }
}
function renderCall() {
  syncTray()
  manage.sync()
  const link=voice.link
  for(const root of [$('#call'),$('#channels')]) {
    if(root.dataset.link!==link) root.dataset.link=link
  }
  if(!state?.me) return audio.sync()
  const origin=voice.channelId && state.servers.find(s=>s.channels.some(c=>c.id===voice.channelId))
  const room=origin?.channels?.find(c=>c.id===voice.channelId)
  const active = voice.connecting || room
  const showHealth=room && !['idle','joining','waiting'].includes(link)
  const retry=voice.retry
  const notice=link==='waiting'?'Ждём собеседника':
    link==='joining' && room?'Подключение…':
    link==='checking'?(voice.route==='Через сервер'?'Ждём звук…':'Проверяем звук…'):
    link==='partial'?'Связь не со всеми':
    link==='failed' && retry?'Нет связи':voice.route
  const share=(kind,title,stop)=>{
    const on=voice.video.active===kind
    const waiting=voice.video.pending===kind
    const paused=on && voice.video.paused
    const label=waiting?'Отменить подключение':paused?'Показ на паузе · Остановить показ':on?stop:title
    const hint=on || waiting?' · Ctrl+Shift+E':''
    return `<button class="icon share" data-action="${kind}" data-paused="${paused}" aria-pressed="${on}" aria-busy="${waiting}" title="${label}${hint}" aria-label="${label}">${icon(paused?'pause':kind)}</button>`
  }
  if((lastStatus!==voice.status || lastVideo!==voice.video.active || lastPaused!==voice.video.paused) && server && channel) renderChannels()
  const back=room && !voice.connecting && origin.id!==server?.id
  const title=back?`Вернуться к звонку · ${escape(origin.name)}`:''
  const muted=voice.muted||voice.deafened
  const mic=voice.serverMuted?`<button class="icon off" disabled title="Микрофон отключён на сервере" aria-label="Микрофон отключён на сервере">${icon('muted')}</button>`:
    voice.mic.missing?btn('reconnectMic','muted',voice.mic.listener?'Подключить микрофон':'Переподключить микрофон','','off'):
    btn('mute',muted?'muted':'mic',muted?'Включить микрофон':'Отключить микрофон','',muted?'off':'')
  const phones=btn('deafen',voice.deafened?'deaf':'headphones',(voice.deafened?'Включить звук':'Отключить звук')+' · Громкость колёсиком или ПКМ','',voice.deafened?'off':'')
  if($('#quickCall')) put('#quickCall',mobile() && active?
    (room?mic+phones:'')+btn('leave','phone','Отключиться от голоса','','end'):'')
  put('#call',active?`<div class="call-name">${icon('volume',18)}${back?
    `<button data-action="returnCall" title="${title}" aria-label="${title}"><strong class="cut">${escape(room.name)}</strong>${icon('right',15)}</button>`:
    `<strong class="cut">${voice.connecting?'Подключение…':escape(room.name)}</strong>`}
    ${showHealth?`<button class="quality" data-action="callHealth" aria-label="Качество связи" aria-haspopup="dialog">${icon('bars',18)}</button>`:''}
    ${btn('leave','phone','Отключиться','','end')}</div>
    ${retry?`<button class="relay-status retry" data-action="retryVoice">${escape(notice)} · Повторить</button>`:
      notice?`<span class="relay-status" role="status">${escape(notice)}</span>`:''}
    ${room && !voice.deafened && !voice.volume(0)?`<button class="restore-voices" data-action="restoreVoices">${icon('volumeOff',15)}Включить голоса</button>`:''}
    ${room?`<div class="transmission" id="transmission"></div><div class="controls">
    ${mic}${phones}
    ${state.voice.video?share('screen','Показать экран','Остановить показ')+share('camera','Включить камеру','Выключить камеру'):''}</div>`:''}`:'')
  syncCallHealth()
  audio.sync()
}
const resources=()=>`<div class="resources">
  <button data-action="telegram" title="Новости в Telegram">${icon('send',15)}Новости</button>
  <button data-action="github" title="Mortcord на GitHub">${icon('link',15)}GitHub</button></div>`
function filterPeople(value) {
  const query=value.trim().replace(/^@/,'').toLocaleLowerCase('ru')
  let total=0
  for(const group of document.querySelectorAll('#people .group')) {
    let count=0
    for(const row of group.querySelectorAll('.member')) {
      row.hidden=!row.title.toLocaleLowerCase('ru').includes(query)
      if(!row.hidden) count++
    }
    group.hidden=!count
    group.querySelector('h3 span').textContent=count
    total+=count
  }
  $('#noMembers').hidden=!!total
}
function findMember(show) {
  const input=$('#memberQuery')
  if(!input) return
  input.hidden=!show
  input.parentElement.classList.toggle('filtering',show)
  if(show) input.focus()
  else {
    input.value=''
    filterPeople('')
    $('#people [data-action=findMember]')?.focus()
  }
}
function renderPeople() {
  const former=$('#memberQuery')
  const focused=former===document.activeElement
  const restore=former && !former.hidden && Number(former.dataset.server)===server.id
  const list=server.members.slice().sort((a,b)=>Number(users.get(b.id).online)-Number(users.get(a.id).online)||
    (b.id===state.me)-(a.id===state.me)||users.get(a.id).name.localeCompare(users.get(b.id).name,'ru'))
  const roleOrder=r=>({owner:0,admin:1,moderator:2,member:4,guest:5,none:6})[r.id]??3
  const byRole=grouped(list,m=>m.role)
  const parts=[...server.roles].sort((a,b)=>roleOrder(a)-roleOrder(b)).map(role=>{
    const people=byRole.get(role.id)
    if(!people)return ''
    return `<section class="group" data-role="${role.id}">${title(escape(role.name),people.length)}
      ${people.map(({id})=>{
        return `<button class="row member ${users.get(id).online?'':'away'}" data-action="member" data-id="${id}" title="${escape(users.get(id).name)} · ${escape(role.name)}">
        ${avatar(id,true)}<span class="member-name cut">${escape(users.get(id).name)}</span>
        ${role.id==='owner'?`<span class="crown" title="Владелец">${icon('crown',16)}</span>`:''}
      </button>`}).join('')}</section>`
  }).join('')
  const changed=put('#people',`<div class="people-title"><strong>Участники</strong><span class="counter">${list.length}</span>
    ${list.length>=3?`${btn('findMember','search','Найти участника')}<input hidden autocomplete="off" type="search" data-server="${server.id}" id="memberQuery" aria-label="Ник или роль" placeholder="Ник или роль">${btn('endFind','close','Закрыть поиск')}`:''}
    ${peoplePanel()?btn('dismiss','close','Закрыть участников'):btn('roles','shield','Роли и права')}</div>
    <div class="people-list">${parts}<p id="noMembers" hidden>Никого не нашли</p></div><div class="people-actions">${rights.allowed('invite')?`<button class="row" data-action="invite">${icon('invite')}Пригласить</button>`:''}
    ${peoplePanel()?`<button class="row" data-action="roles">${icon('shield')}Роли и права</button>`:''}${resources()}</div>`)
  const input=$('#memberQuery')
  if(changed && input) {
    input.oninput=()=>filterPeople(input.value)
    input.onkeydown=e=>{
      if(e.key==='Escape') {e.stopPropagation();e.preventDefault();findMember(false)}
      if(e.key==='Enter' && !e.isComposing) $('#people .member:not([hidden])')?.click()
    }
    if(restore) {
      input.value=former.value
      filterPeople(input.value)
      input.hidden=false
      input.parentElement.classList.add('filtering')
      if(focused) {
        input.focus({preventScroll:true})
        input.setSelectionRange(former.selectionStart,former.selectionEnd)
      }
    }
  }
}
function renderNav() {
  const brand = '<span class="brand"><img src="/mark.svg" alt="">mortcord</span>'
  const face='<img decoding="async" alt="">'
  put('#servers',`<button class="home-button" data-action="homeMenu" aria-label="Меню Mortcord" title="Открыть меню Mortcord"><img class="mark" src="/mark.svg" alt=""></button><span class="divider"></span>
    <div class="server-list">${state.servers.map(s=>`<button class="server-tile ${s.id===server.id?'current':''}" data-action="server" data-id="${s.id}" aria-label="${escape(s.name)}">
      ${s.avatar?face:initial(s.name)}${mentions.badge(mentions.server(s.id))}</button>`).join('')}</div>
    ${state.canCreateServer===false?'':btn('create','plus','Создать сервер')}${btn('join','compass','Войти на сервер')}${btn('theme','palette','Оформление')}`)
  put('#server',`<div class="brand-row">${brand}${btn('switchChat','switchChat','Перейти к чату (Ctrl+J)')}</div>
    <button class="cover" data-server="${server.id}" data-version="${Number(server.banner)||0}" data-action="settings" title="${escape(server.name)} · Настройки сервера">
      ${server.avatar?face:''}<span class="cut">${escape(server.name)}</span>${icon('down',18)}</button>`)
  const tiles=$('#servers .server-list').children
  state.servers.forEach((s,i)=>{if(s.avatar)paintServerFace(tiles[i].firstElementChild,s.avatar)})
  if(server.avatar)paintServerFace($('#server .cover img'),server.avatar)
  renderChannels()
  put('#profile',`<button class="row" data-action="profile" title="Настройки профиля">
    ${avatar(state.me,true)}<span class="bio"><strong class="cut">${escape(users.get(state.me).name)}</strong><small>${offline?'Нет связи':statusLabel(users.get(state.me))}</small></span>${icon('settings',19)}</button>${btn('audio','audio','Микрофон и звук')}`)
  if(put('#top',`${btn('menu','menu','Каналы и серверы')}<strong class="topic" title="${escape(channel.name)} · Назад Alt+← · Вперёд Alt+→">${icon(channel.private?'lock':'hash',24)}<span class="cut">${escape(channel.name)}</span></strong>
    <div class="tools"><div id="quickCall" role="group" aria-label="Управление звонком"></div>
    <button class="find" data-action="search" aria-label="Поиск" title="Поиск в этом канале">${icon('search',17)}<span>Поиск</span></button>
    ${btn('people','people','Участники','','people-toggle')}${btn('theme','palette','Сменить тему')}</div>`)) previous.delete('#quickCall')
  syncPanels()
  renderPeople()
  renderCall()
  cards.decorate()
}
function renderMessages(jump=false) {
  const readonly=!rights.write
  $('#composer').hidden=readonly
  $('#readonly').hidden=!readonly
  $('#readonly').textContent=rights.member.textMuted?'Отправка сообщений отключена на сервере':'Ваша роль может только читать чат'
  if(readonly || jump) {showEmoji(false);mentionInput.close()}
  draft.placeholder='Написать в #'+channel.name
  chat.sync()
  timeline.render({channel,users,me:state.me,rights,server,query:search.value.trim(),jump,
    receipt:mentions.channel(channel.id),visible:mentions.visible(),bookmarked:bookmarks.has})
  cards.decorate()
  mentions.check()
}
function syncDraft() {
  const left=draft.maxLength-draft.value.length
  const pending=sending.has(channelId)
  sendButton.disabled=pending || chat.waiting() || left<0 || !draft.value.trim()
  sendButton.setAttribute('aria-busy',String(pending))
  sendButton.title=pending?'Отправка…':'Отправить (Enter) · Новая строка (Shift+Enter)'
  $('#composer [data-action=attach]').disabled=pending || chat.waiting()
  remaining.hidden=left>100
  if(left<=100) remaining.textContent=left
}
function showEmoji(open) {
  $('#emoji').hidden=!open
  emojiButton.setAttribute('aria-expanded',String(open))
  if(open && emojiButton.matches(':focus-visible')) $('#emoji button').focus()
}
function archiveList() {
  if(!state.archived?.length) return ''
  return `<section class="archive"><h3>Архив серверов</h3>${state.archived.map(s=>
    `<button class="row" data-action="restore" data-id="${s.id}" title="Восстановить сервер">
      ${icon('restore')}<span class="cut">${escape(s.name)}</span> · Вернуть</button>`).join('')}</section>`
}
function startScreen(welcome) {
  const wasWelcome=!$('#welcome').hidden
  $('#welcome').hidden=!welcome
  $('#home').hidden=welcome
  document.title='Mortcord'
  put('#start-tools',btn('updates','download','Обновления')+btn('audio','audio','Микрофон и звук')+btn('theme','palette','Оформление')+
    (welcome?'':`<button class="row" data-action="profile" aria-label="Мой профиль" title="Мой профиль">
      ${avatar(state.me)}<span class="cut">${escape(users.get(state.me).name)}</span>${icon('settings',18)}</button>`))
  if(welcome) {
    if(!wasWelcome && !dialog.open) $('#nickname').focus()
    return
  }
  const canCreate=state.canCreateServer!==false
  put('#home',`<h1>Привет, <bdi>${escape(users.get(state.me).name)}</bdi>!</h1>
    <p>Создайте свой сервер или присоединитесь к друзьям.</p>
    <div class="start-actions">
      ${canCreate?`<button class="primary" data-action="create">${icon('plus')}Создать сервер</button>`:''}
      <button class="${canCreate?'secondary':'primary'}" data-action="join">${icon('compass')}Войти на сервер</button>
    </div>${magicButton()}${archiveList()}${resources()}`)
  if(wasWelcome && !dialog.open) $('#home .start-actions button').focus({preventScroll:true})
}
function goToChat(sid,cid) {
  const target=state.servers.find(s=>s.id===sid)?.channels.find(c=>c.id===cid && c.kind==='text')
  if(!target) return
  voice.video.hideStage()
  serverId=sid
  channelId=cid
  collapsed.delete(target.section)
  drawer()
  showEmoji(false)
  search.value=''
  $('#search').hidden=true
  render()
  if(!mobile()) (rights.write?draft:feed).focus({preventScroll:true})
}
function rememberChats() {
  let changed=false
  for(const [sid,cid] of lastChats) {
    if(!state.servers.some(s=>s.id===sid && s.channels.some(c=>c.id===cid && c.kind==='text'))) {
      lastChats.delete(sid)
      changed=true
    }
  }
  if(channel && lastChats.get(server.id)!==channel.id) {
    lastChats.set(server.id,channel.id)
    changed=true
  }
  if(changed) localStorage.setItem(storage+'rooms.'+profile.id,JSON.stringify([...lastChats]))
}
function render() {
  if(!state) return
  const oldUsers=users
  users=new Map((state.users||[]).map(u=>[u.id,u]))
  if(oldUsers && [...users.values()].some(u=>u.avatar!==oldUsers.get(u.id)?.avatar)) paintAvatars(document)
  const onboarding=!state.me || state.needsName
  const start=onboarding || !state.servers.length
  drafts.reconcile(state)
  if(!onboarding) {
    mentions.observe(state,profile.id)
    bookmarks.sync()
  }
  $('#loading').hidden=true
  $('#app').hidden=start
  $('#start').hidden=!start
  if(server && !state.servers?.some(s=>s.id===server.id)) {
    if(dialog.open) dialog.close()
    timeline.clear()
    for(const id of ['#people','#channels','#call','#profile','#servers','#server','#top']) put(id,'')
    draft.value=''
    channel=server=rights=null
    chat.sync()
    drawer()
    $('#app').classList.remove('members-open','nav-open')
  }
  if(start) {
    manage.close()
    switcher.sync()
    if(!onboarding) rememberChats()
    return startScreen(onboarding)
  }
  const next=state.servers.find(s=>s.id===serverId)||state.servers[0]
  const current=access(next,state.me)
  const inviteChange=server?.id===next.id && dialog.open && $('.invites') &&
    JSON.stringify(server.invites)!==JSON.stringify(next.invites)
  if(server?.id===next.id && dialog.open) {
    const permissionChanged=rights.member.role!==current.member.role ||
      ['invite','avatar','channels','private','kick','mute'].some(k=>rights.allowed(k)!==current.allowed(k))
    if(permissionChanged && !dialog.querySelector('#micPanel, #releasePanel')) dialog.close()
  }
  server=next
  rights=current
  if(inviteChange && dialog.open && !$('.invites button:disabled')) links.show()
  const old=channel?.id
  channel=server.channels.find(c=>c.id===channelId && c.kind==='text') ||
    server.channels.find(c=>c.id===lastChats.get(server.id) && c.kind==='text') ||
    server.channels.find(c=>c.kind==='text')
  rights.write=rights.write && channel.canUse!==false
  if(!rights.write && dialog.open && dialog.querySelector('.file-view.upload')) dialog.close()
  serverId=server.id
  channelId=channel.id
  rememberChats()
  if(old!==channelId) {
    if(dialog.querySelector('.file-view')) dialog.close()
    drafts.flush()
    mentionInput.close()
    drafts.switchTo(old,channelId)
    collapsed.delete(channel.section)
    search.value=''
    $('#search').hidden=true
    showEmoji(false)
    localStorage.setItem(storage+'server',serverId)
    localStorage.setItem(storage+'channel',channelId)
  }
  document.title='#'+channel.name+' · '+server.name+' · Mortcord'
  switcher.sync()
  renderNav()
  renderMessages(old!==channelId)
  if(old!==channelId) {
    mentions.resume(old)
    $('.server-tile.current')?.scrollIntoView({block:'nearest'})
    $('#channels [data-action=open].selected')?.scrollIntoView({block:'nearest'})
  }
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
    else if(voice.session && voice.relayActive) syncCallHealth()
    if(changed) peek.sync()
    if(changed) updatePreview()
    cards.presence()
    links.grant()
    links.pending()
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
  // Only while exchanging offers/answers. Keep a single serialized poll.
  setTimeout(poll,offline||!state?.me?2500:voice.negotiating?260:900)
}

const input = (label, placeholder='', value='', max=48) => `<label>${label}
  <input name="name" required autocomplete="off" maxlength="${max}" placeholder="${placeholder}" value="${escape(value)}" autofocus></label>`
function modal(heading, content, form='', submit='Сохранить') {
  peek.close()
  manage.close()
  audio.release()
  const previousTitle=dialog.querySelector('h2')?.textContent
  dialog.className=dialog.open && previousTitle!==heading?'changing':''
  dialog.innerHTML=`<header><h2>${escape(heading)}</h2>${btn('close','close','Закрыть')}</header>
    ${form?`<form id="edit" data-type="${form}">${content}
    <p id="error" role="alert"></p><button class="primary" type="submit">${submit}</button></form>`:content}`
  paintAvatars(dialog)
  if(!dialog.open) dialog.showModal()
  dialog.scrollTop=0
  if(!dialog.contains(document.activeElement)) dialog.querySelector('[autofocus],button')?.focus({preventScroll:true})
  dialog.querySelector('[autofocus]')?.focus()
}
const option = (action,glyph,text,id='') => `<button class="row option" data-action="${action}" data-id="${id}">${icon(glyph)}${text}${icon('right',16)}</button>`
function magicButton(){
  return !state.voice?.magic?'':`<button data-action="magic" class="magic-join" ${matching?'disabled':''}>
    ${icon('magic',22)}<span><strong>Магия</strong><small>Вступить на случайный сервер и сразу поговорить</small></span>${icon('right',16)}</button>`
}
let matching=false
async function findConversation(button) {
  if(matching || saving.size || voice.connecting)return
  if(voice.channelId) {
    if(dialog.open) dialog.close()
    return notify('Завершите текущий разговор перед поиском.')
  }
  matching=true
  button.disabled=true
  const label=button.querySelector('strong')
  if(label) label.textContent='Ищем собеседников…'
  try {
    const result=await links.find()
    snapshot=null
    serverId=result.id
    dialog.close()
    drawer()
    await refresh()
    if(server?.id!==result.id || !server.channels.some(c=>c.id===result.channel && c.kind==='voice' && c.canUse))
      throw new Error('Вступление завершено. Проверьте доступ к голосовому каналу.')
    await joinVoice(result.channel)
    await refresh()
  } catch(error) {
    if(dialog.open) dialog.close()
    notify(error.message)
  } finally {
    matching=false
    for(const item of document.querySelectorAll('[data-action=magic]')) item.disabled=false
    if(label) label.textContent='Магия'
  }
}
function toggleSearch() {
  $('#search').hidden=!$('#search').hidden
  if($('#search').hidden) {
    search.value=''
    renderMessages()
    const target=rights.write?draft:feed
    target.focus({preventScroll:true})
  } else {
    showEmoji(false)
    mentionInput.close()
    search.focus()
  }
}
function searchAll() {
  drawer()
  bookmarks.search($('#search').hidden?'':search.value)
}
function showResult(id) {
  let match
  if(!$('#search').hidden) {
    match=feed.querySelector(`[data-message="${id}"] .text mark`)?.textContent
    toggleSearch()
  }
  chat.jump(id,match)
}
// Настройки пользователя и сервера.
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
async function joinVoice(id,listener=false) {
  const target=server?.channels.find(c=>c.id===id && c.kind==='voice')
  if(!target || !rights.allowed('voice') || target.canUse===false)
    return notify('Канал недоступен для вашей роли')
  const {relay,magic,video,videoRelay}=state.voice
  await voice.join(id,relay===true,magic===true,video===true,videoRelay===true,listener || !!rights.member.voiceMuted,state.voice.streamAudio===true)
}
async function action(button) {
  const {action:a,id,emoji}=button.dataset
  if(matching && ['voice','listenVoice','homeMenu','create','join','restore','settings','server'].includes(a)) return
  const n=Number(id)
  switch(a) {
    case 'homeMenu':
      modal('Mortcord',state.me?
        magicButton()+(state.canCreateServer===false?'':option('create','plus','Создать сервер'))+
        option('join','compass','Войти на сервер')+option('inbox','mention','Для вас')+
        option('bookmarks','bookmark','Закладки')+
        option('profile','settings','Мой профиль')+resources():
        option('theme','palette','Оформление')+option('updates','download','Обновления')+resources())
      break
    case 'magic': await findConversation(button);break
    case 'magicSettings': manage.magic(n); break
    case 'telegram':
    case 'github': {
      if(window.chrome?.webview) window.chrome.webview.postMessage('open:'+a)
      else window.open(a==='telegram'?'https://t.me/VKUP_AUTO':'https://github.com/nookie14883/mortcord','_blank','noopener,noreferrer')
      break
    }
    case 'fold':
      if(collapsed.has(n)) collapsed.delete(n)
      else collapsed.add(n)
      renderChannels()
      break
    case 'section':
    case 'deleteSection': manage.section(n,a==='deleteSection');break
    case 'editChannel':
    case 'accessChannel': manage.channel(n,'text',a==='accessChannel');break
    case 'deleteChannel': manage.removeChannel(n);break
    case 'menu': drawer('menu'); break
    case 'people':
      if(peoplePanel()) drawer('people')
      else {
        const hidden=$('#app').classList.toggle('members-hidden')
        syncPanels()
        localStorage.setItem(storage+'hideMembers',hidden?'1':'0')
      }
      break
    case 'dismiss': drawer(); break
    case 'search': toggleSearch(); break
    case 'searchAll': searchAll();break
    case 'searchUser':
      if(n===state.me || server?.members.some(m=>m.id===n)) {
        drawer()
        bookmarks.byUser(n,$('#search').hidden?'':search.value)
      }
      break
    case 'switchChat': drawer();switcher.show();break
    case 'quietChannel':
    case 'unquietChannel':
      if(!server?.channels.some(c=>c.id===n && c.kind==='text')) return
      if(!mentions.setQuiet(n,a==='quietChannel')) notify('Настройка звука действует только до перезапуска.')
      renderChannels()
      break
    case 'favoriteChannel':
      switcher.toggleFavorite(n)
      renderChannels()
      break
    case 'bookmarks': drawer();bookmarks.show();break
    case 'inbox': drawer();bookmarks.inbox();break
    case 'bookmark': bookmarks.toggle(n);break
    case 'findMember': findMember(true); break
    case 'endFind': findMember(false); break
    case 'unreadFrom':
      if(!mentions.markUnread(n)) return notify('Сообщение уже недоступно')
      if(!$('#search').hidden) toggleSearch()
      else renderMessages()
      timeline.toUnread()
      break
    case 'readServer':
    case 'readChannel': mentions.markRead(n,a==='readServer'); renderMessages();break
    case 'server':
      voice.video.hideStage()
      serverId=n
      render()
      break
    case 'returnCall': {
      const origin=state.servers.find(s=>s.channels.some(c=>c.id===voice.channelId))
      if(!origin || !voice.session || voice.connecting) break
      serverId=origin.id
      collapsed.delete(origin.channels.find(c=>c.id===voice.channelId).section)
      render()
      const row=$('#channels [data-action=voice][aria-current=true]')
      row?.scrollIntoView({block:'nearest'})
      row?.focus({preventScroll:true})
      break
    }
    case 'open':
      goToChat(server.id,n)
      break
    case 'theme':
      modal('Оформление','<div class="themes">'+Object.entries(themes).map(([k,name])=>
        `<button data-action="setTheme" data-id="${k}" aria-pressed="${theme===k}">
          <span class="swatch ${k}" aria-hidden="true"><i></i><i></i></span>
          <b>${name}</b>${theme===k?icon('check',18):''}
        </button>`).join('')+'</div>')
      break
    case 'setTheme':
      theme=id
      localStorage.setItem('mortcord.theme',theme)
      applyTheme()
      if(params.has('theme')) {
        params.delete('theme')
        history.replaceState(null,'','/'+(params.size?'?'+params:''))
      }
      drawer()
      dialog.close()
      render()
      break
    case 'close': dialog.close(); break
    case 'settings':
      modal(server.name,(rights.allowed('invite')?option('invite','invite','Приглашения'):'')+
        (rights.allowed('avatar')?option('avatar','image','Аватар сервера')+option('serverBanner','cover','Шапка сервера'):'')+
        (rights.allowed('channels')?option('channel','plus','Создать канал','text'):'')+option('roles','shield','Роли и права')+
        (state.voice.magic && ['owner','admin'].includes(rights.member.role)?option('magicSettings','magic','Магия'):'')+
        option('leaveServer','logout','Покинуть сервер'))
      break
    case 'leaveServer': leaveDialog(); break
    case 'restore':
      serverId=(await api('restore',n)).id
      dialog.close()
      await refresh()
      break
    case 'avatar': avatarDialog(); break
    case 'serverBanner': cards.serverBanner();break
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
      const link=messageLinks(unpack(message).text,network(),client.api)[Number(button.dataset.part)]
      const invite=parseInvite(link,network(),client.api)
      modal('Войти на сервер?',`<p>Приглашение от ${escape(users.get(message.author).name)}. После вступления участники сервера увидят ваш ник и аватар.</p>`,'join','Войти')
      $('#edit').invitation=invite
      break
    }
    case 'join':
      modal('Войти на сервер',input('Ссылка-приглашение','Вставьте ссылку от друга','',180),'join','Войти')
      $('#edit input').spellcheck=false
      break
    case 'channel': manage.channel(0,id==='voice'?'voice':'text',false,n||0); break
    case 'profile': cards.edit(); break
    case 'callHealth':
      if(!voice.session || !voice.connections.length) break
      modal('Качество связи',`<div id="callHealth" data-session="${voice.session}" role="list"></div>`+
        option('audio','headphones','Микрофон и звук'))
      syncCallHealth()
      break
    case 'audio': audio.show(); break
    case 'updates': updates.show(); break
    case 'dismissUpdate': updates.dismiss(); break
    case 'copyId':
      await navigator.clipboard.writeText(profile.id.toUpperCase())
      button.innerHTML=icon('check',17)
      break
    case 'mention':
      if(!rights?.write) return notify('В этом чате вы не можете писать.')
      drawer()
      mentionInput.person(n)
      break
    case 'quickRole': peek.open(n,button.origin,'assign'); break
    case 'roleMembers': peek.open(id,button,'group');break
    case 'member':
      if(button.closest('.message')) peek.open(n,button)
      else if(n===state.me) cards.edit()
      else roles.member(n,undefined,button.matches('.listener'))
      break
    case 'invite': links.show(); break
    case 'newInvite':
    case 'revoke':
    case 'copy': await links.change(button); break
    case 'roles': roles.list(); break
    case 'newRole': roles.editor(); break
    case 'editRole': roles.editor(id); break
    case 'deleteRole': roles.confirm('roleDelete',id); break
    case 'restoreRole': roles.confirm('roleRestore',id); break
    case 'kick': roles.confirm('kick',id); break
    case 'muteText':
    case 'muteVoice':
    case 'disconnect': await roles.moderate(button); break
    case 'attach':
      if(rights.write && !chat.waiting()) {
        attachmentChannel=channelId
        $('#attachment').click()
      }
      break
    case 'file': {
      const m=channel.messages.find(item=>item.id===n)
      if(m) await files.open(unpack(m))
      break
    }
    case 'emoji': showEmoji($('#emoji').hidden); break
    case 'insert':
      if(draft.value.length-(draft.selectionEnd-draft.selectionStart)+emoji.length>draft.maxLength)
        return notify('В сообщении может быть до 2000 символов')
      draft.setRangeText(emoji,draft.selectionStart,draft.selectionEnd,'end')
      drafts.edited()
      syncDraft()
      draft.focus()
      break
    case 'reply': chat.select(n); break
    case 'cancelReply': chat.select(null); break
    case 'showResult':
    case 'jumpReply': showResult(n); break
    case 'addReaction': chat.openReactions(button,n); break
    case 'react':
      if(!rights.write) return notify('Реакции недоступны')
      dialog.close()
      await api('react',channelId,n,emoji)
      await refresh()
      break
    case 'watch':
      drawer()
      if(!voice.video.watch(n)) notify('Ждём видео от участника…')
      break
    case 'voice':
    case 'listenVoice':
      if(a==='voice' && n===voice.channelId && !voice.retry && voice.video.watch()) {
        drawer()
        break
      }
      await joinVoice(n,a==='listenVoice')
      await refresh()
      break
    case 'retryVoice':
      await voice.retryFailed()
      await refresh()
      break
    case 'reconnectMic': audio.show();break
    case 'restoreVoices': voice.setVolume(0,voice.previousVolume(0),true);break
    case 'restoreListener':
      if(button.closest('#callHealth')?.dataset.session===String(voice.session) &&
          !voice.deafened && voice.volume(0) && voice.volume(n)===0 && voice.connections.some(p=>p.id===n)) {
        voice.setVolume(n,voice.previousVolume(n),true)
        dialog.querySelector('[data-action=close]')?.focus({preventScroll:true})
      }
      break
    case 'mute': voice.toggleMute(); break
    case 'camera':
    case 'screen':
      if(voice.video.pending===a) voice.video.stop()
      else await voice.video.toggle(a)
      break
    case 'deafen': voice.toggleDeafen(); break
    case 'leave': await leaveCall(); break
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
      const invite=form.invitation??parseInvite(name,network(),client.api)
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
    case 'sectionSave':
    case 'sectionDelete':
    case 'magicSettings':
    case 'channelDelete':
    case 'channel':
      result=await manage.submit(form,data)
      if(type==='channel' && !form.dataset.target && data.get('kind')==='text') channelId=result.id
      if(type==='magicSettings') notify(data.has('enabled')?'Магия включена':'Магия выключена')
      if(type==='sectionSave') collapsed.delete(result.id)
      break
    case 'role':
    case 'roleColor':
    case 'roleSave':
    case 'roleDelete':
    case 'roleRestore':
    case 'kick': return roles.submit(form,data)
    case 'profile': await cards.save(form,data,name); break
    case 'serverBanner': await cards.saveCover(form);break
  }
  if(form.isConnected) dialog.close()
  await refresh()
  if(type==='create'||type==='join') drawer()
}

async function postMessageToChat(id,body,original) {
  if(sending.has(id)) throw Error('Предыдущее сообщение ещё отправляется.')
  const previousSearch=$('#search').hidden?null:search.value
  sending.add(id)
  syncDraft()
  try {
    await chat.send(id,body)
    drafts.sent(id,original)
  } finally {
    sending.delete(id)
    if(channelId===id) syncDraft()
  }
  // A slow response must not dismiss a new search or steal focus from
  // the next draft. The user can also change chats before it arrives.
  if(channelId===id) {
    if(!draft.value) mentionInput.close()
    if(previousSearch===search.value && !$('#search').hidden && document.activeElement!==search &&
      (!dialog.open || dialog.querySelector('.file-view.upload')))
      toggleSearch()
  }
  await refresh()
  if(channelId!==id || !$('#search').hidden || !rights?.write) return
  if(document.activeElement===draft || document.activeElement===document.body || dialog.querySelector('.file-view.upload')) {
    feed.scrollTop=feed.scrollHeight
    if(!dialog.open && document.activeElement===document.body) draft.focus({preventScroll:true})
  }
}

document.addEventListener('submit',async e=>{
  e.preventDefault()
  const form=e.target
  // The dialog can be reused before the previous refresh finishes. Serialize
  // requests in api(), but only suppress repeated submits of the same form.
  if(matching || saving.has(form)) return
  if(form.id==='composer') {
    if(!draft.value.trim() || !rights?.write) return
    try {await postMessageToChat(channelId,mentionInput.encode(draft.value),draft.value)}
    catch(error) {notify(error.message)}
    return
  }
  saving.add(form)
  form.setAttribute('aria-busy','true')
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
  } catch(e) {
    if(form.closest('#welcome')) $('#nameError').textContent=e.message
    else if(form.isConnected && dialog.open && form.querySelector('#error')) form.querySelector('#error').textContent=e.message
    else notify(e.message)
  } finally {
    saving.delete(form)
    form.removeAttribute('aria-busy')
  }
})
document.addEventListener('click',e=>{
  const button=e.target.closest('button[data-action]')
  if(button?.dataset.action!=='emoji' && !$('#emoji').hidden) showEmoji(false)
  if(button && (state||['updates','dismissUpdate','close'].includes(button.dataset.action))) action(button).catch(err=>notify(err.message))
  if(e.target===dialog) {
    const r=dialog.getBoundingClientRect()
    if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) dialog.close()
  }
})
document.addEventListener('keydown',e=>{
  if(!e.defaultPrevented && !e.isComposing && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey &&
      (e.key==='ArrowLeft'||e.key==='ArrowRight')) {
    e.preventDefault()
    if(server && !document.querySelector('dialog[open]') && !e.repeat)
      switcher.move(e.key==='ArrowLeft'?-1:1)
    return
  }
  if((e.ctrlKey||e.metaKey) && !e.altKey && e.shiftKey && e.code==='KeyF' && !e.isComposing && !e.defaultPrevented) {
    e.preventDefault()
    if(server && !document.querySelector('dialog[open]') && !e.repeat)searchAll()
    return
  }
  if((e.ctrlKey||e.metaKey) && !e.altKey && !e.shiftKey && (e.code==='KeyB'||e.code==='KeyI') && !e.isComposing && !e.defaultPrevented) {
    e.preventDefault()
    if(server && !document.querySelector('dialog[open]') && !e.repeat) {
      drawer()
      if(e.code==='KeyI')bookmarks.inbox()
      else bookmarks.show()
    }
    return
  }
  if((e.ctrlKey||e.metaKey) && !e.altKey && e.code==='KeyJ') {
    e.preventDefault()
    if(server && !dialog.open && !e.repeat) {drawer();switcher.show()}
    return
  }
  if(!server || dialog.open) return
  if((e.ctrlKey||e.metaKey) && !e.altKey && !e.shiftKey && ['KeyK','KeyF'].includes(e.code)) {
    e.preventDefault()
    if(e.repeat) return
    drawer()
    if(e.code==='KeyF' && !$('#search').hidden) {search.focus();search.select()}
    else toggleSearch()
    return
  }
  if(e.key==='Escape') {
    if(!$('#emoji').hidden) {showEmoji(false);draft.focus();return}
    if($('main').inert) {drawer();return}
    if(!$('#search').hidden) toggleSearch()
    else if(chat.selected(channelId)) chat.select(null)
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
draft.addEventListener('input',()=>{syncDraft();drafts.edited()})
$('#latest').insertAdjacentHTML('beforeend',icon('down',17))
$('#search [data-action=searchAll]').insertAdjacentHTML('afterbegin',icon('allChats',18))
$('#search [data-action=search]').innerHTML=icon('close',18)
feed.addEventListener('animationend',e=>e.target.classList.remove('arrive'))
let attachmentChannel
function attach(list) {
  if(!list?.length || dialog.open || !server) return
  if(!rights?.write) return notify('В этом чате нельзя отправлять файлы.')
  if(sending.has(channelId)) return notify('Предыдущее сообщение ещё отправляется.')
  if(chat.waiting()) return notify($('#chatPace').textContent)
  if(list.length>1) return notify('Прикрепляйте файлы по одному. Ничего не отправлено.')
  files.upload(list[0])
}
$('#attachment').oncancel=()=>{attachmentChannel=null}
$('#attachment').onchange=e=>{
  if(attachmentChannel && attachmentChannel!==channelId) notify('Чат изменился. Выберите файл заново.')
  else attach(e.target.files)
  attachmentChannel=null
  e.target.value=''
}
draft.addEventListener('paste',e=>{
  if(!e.clipboardData.files.length) return
  e.preventDefault()
  attach(e.clipboardData.files)
})
const dropHint=$('#dropHint')
const hideDrop=()=>{dropHint.hidden=true}
for(const name of ['dragover','drop']) document.addEventListener(name,e=>{
  if(!e.dataTransfer.types.includes('Files')) return
  if(e.target.matches('input[type=file]')) return hideDrop()
  e.preventDefault()
  const inside=server && !document.querySelector('dialog[open]') && e.target.closest('main:not([inert])')
  if(name==='drop') {
    hideDrop()
    if(inside) attach(e.dataTransfer.files)
    return
  }
  if(!inside || !rights.write || sending.has(channelId) || chat.waiting()) {
    e.dataTransfer.dropEffect='none'
    return hideDrop()
  }
  e.dataTransfer.dropEffect='copy'
  if(dropHint.hidden) dropHint.innerHTML=icon('attach',31)+'<strong>Прикрепить файл</strong><span></span>'
  const label='#'+channel.name+' · до 5 МБ'
  if(dropHint.lastChild.textContent!==label) dropHint.lastChild.textContent=label
  dropHint.hidden=false
})
document.addEventListener('dragleave',e=>{if(!e.relatedTarget) hideDrop()})
document.addEventListener('dragend',hideDrop)
window.addEventListener('blur',hideDrop)
function layoutChanged() {
  if(!server) return
  if(!mobile() && $('.nav-open') || !peoplePanel() && $('.members-open')) drawer()
  renderPeople()
  renderCall()
  syncPanels()
}
for(const media of [narrowWindow,overlayMembers]) media.addEventListener('change',layoutChanged)
emojiButton.innerHTML=icon('smile',23)
$('#composer [data-action=attach]').innerHTML=icon('attach',21)
sendButton.innerHTML=icon('send',21)
$('#emoji').innerHTML=['🙂','😂','😍','🤔','👋','👀','👍','🔥','💜','🤝','🎉','🚀'].map(e=>
  `<button data-action="insert" data-emoji="${e}">${e}</button>`).join('')
dialog.addEventListener('close',()=>{if(!dialog.open) dialog.replaceChildren()})
// Retry only the local, read-only bootstrap. A second launch must never
// start another update check, profile or polling loop.
async function loadClient() {
  for(let attempt=0;attempt<2;attempt++) {
    try {
      const response=await fetch('/client.json',{redirect:'error',signal:AbortSignal.timeout(5000)})
      if(!response.ok) break
      return await response.json()
    } catch(error) {
      if(attempt || error instanceof SyntaxError) break
      await new Promise(resolve=>setTimeout(resolve,300))
    }
  }
  throw new Error('Не удалось загрузить настройки Mortcord.')
}
async function launch() {
  client=await loadClient()
  updates.start(client.version,{auto:client.api!=='/api' && Boolean(window.chrome?.webview)})
  if(client.api!=='/api' && !window.chrome?.webview) throw new Error('Сетевой профиль доступен в приложении Mortcord.')
  profile=await identity(storage)
  try {
    const entries=JSON.parse(localStorage.getItem(storage+'rooms.'+profile.id))
    if(Array.isArray(entries)) for(const pair of entries)
      if(Array.isArray(pair) && pair.length===2 && pair.every(Number.isSafeInteger)) lastChats.set(...pair)
  } catch {}
  if(client.api!=='/api') {
    ring=await keyring(profile.token,storage)
    profile.token=await sha256(profile.token)
    await drafts.load(profile.id,await sha256(client.api))
    links.ready()
  }
  poll()
}
async function startClient() {
  const retry=$('#retryStart')
  retry.hidden=true
  retry.onclick=null
  $('#loadStatus').textContent='Открываем Mortcord…'
  try { await launch() }
  catch(error) {
    $('#loadStatus').textContent=error.message
    if(client) $('#fallbackUpdates').hidden=false
    else {
      retry.hidden=false
      retry.onclick=startClient
    }
  }
}
startClient()
