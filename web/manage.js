import {icon} from './icons.js'
import {volumeStep} from './audio.js'
import {access} from './roles.js'

// Use only the channels in this viewer's snapshot, never a global presence list.
export function serverPreview({context,avatar,escape,paintAvatars}) {
  const rail=document.querySelector('#servers')
  const box=document.createElement('div')
  box.id='server-preview'
  box.setAttribute('role','tooltip')
  box.hidden=true
  document.body.append(box)
  let tile,timer,previous
  function hide() {
    clearTimeout(timer)
    tile?.removeAttribute('aria-describedby')
    tile=previous=null
    box.hidden=true
    box.replaceChildren()
  }
  function update() {
    if(!tile) return
    const {state,users}=context()
    const server=state?.servers?.find(s=>s.id===Number(tile.dataset.id))
    if(!server || !tile.isConnected || !tile.getClientRects().length || document.querySelector('dialog[open]')) return hide()
    const rooms=[]
    for(const c of server.channels) {
      if(c.kind!=='voice') continue
      const members=state.voice.members.filter(p=>p.channel===c.id && users.has(p.id))
      if(members.length)rooms.push({name:c.name,members})
    }
    const limit=Math.max(1,Math.min(4,Math.floor((innerHeight-88)/67)))
    const html=`<strong class="cut">${escape(server.name)}</strong>`+rooms.slice(0,limit).map(({name,members})=>{
      const shown=members.slice(0,4)
      const names=members.map(p=>users.get(p.id).name).join(', ')
      return `<div class="preview-room">${icon('volume',15)}<span class="cut">${escape(name)}</span> · ${members.length}</div>
        <div class="preview-row"><div class="preview-faces" aria-hidden="true">${shown.map(p=>avatar(p.id)).join('')}</div>
        <small class="cut">${escape(names)}</small></div>`
    }).join('')+(rooms.length>limit?`<small>Ещё каналов · ${rooms.length-limit}</small>`:'')
    if(html!==previous) {
      previous=html
      box.innerHTML=html
      paintAvatars(box)
    }
    const rect=tile.getBoundingClientRect()
    box.hidden=false
    box.style.left=Math.min(rect.right+14,innerWidth-box.offsetWidth-6)+'px'
    box.style.top=Math.max(6,Math.min(rect.top+rect.height/2-box.offsetHeight/2,innerHeight-box.offsetHeight-6))+'px'
  }
  function show(e) {
    const next=e.target.closest('.server-tile')
    if(!next || next===tile || e.pointerType==='touch')return
    hide()
    tile=next
    tile.setAttribute('aria-describedby',box.id)
    timer=setTimeout(()=>{timer=null;update()},180)
  }
  rail.addEventListener('pointerover',show)
  rail.addEventListener('focusin',e=>{if(e.target.matches(':focus-visible'))show(e)})
  rail.addEventListener('pointerout',e=>{if(!tile?.contains(e.relatedTarget))hide()})
  for(const name of ['focusout','pointerdown','scroll','contextmenu'])rail.addEventListener(name,hide)
  window.addEventListener('blur',hide)
  window.addEventListener('resize',hide)
  document.addEventListener('keydown',e=>{if(e.key==='Escape')hide()})
  return ()=>{if(tile && !timer)update()}
}

export function management({context,dialog,modal,api,refresh,notify,escape,action,select,mentions,bookmarks,switcher}) {
  const menu=document.querySelector('#actions')
  const edit=()=>dialog.querySelector('#edit')
  const target=(id,server)=>{
    edit().dataset.target=id||''
    edit().dataset.server=server.id
  }
  const item=(action,glyph,text,id='',danger=false,pressed=false)=>
    `<button type="button" class="row ${danger?'danger':''}" role="menuitem" data-action="${action}" data-id="${id}" aria-pressed="${pressed}">${icon(glyph,17)}${escape(text)}</button>`
  const admin=s=>['owner','admin'].includes(s.member.role)
  const muteLabel=(id,level)=>level ? (id?'Выключить у себя':'Выключить голоса') : 'Вернуть звук'
  function volumeMenu(voice,id) {
    const level=voice.volume(id)
    return `<div class="listen">
      <button type="button" class="listen-mute" aria-pressed="${!level}">${icon(level?'volume':'volumeOff',16)}${muteLabel(id,level)}</button>
      <output for="listenVolume">${level}%</output>
      <button type="button" class="listen-reset" aria-label="Вернуть 100%" title="Вернуть 100%">${icon('restore',14)}</button>
      <input type="range" id="listenVolume" data-id="${id}" min="0" max="200" value="${level}" title="Колесо мыши · шаг 5%"
        aria-label="${id?'Громкость участника':'Громкость голосов'}" aria-valuetext="${level}%">
    </div>`
  }
  let origin,trigger,signature
  // An automatic read receipt can arrive while the pointer is on its
  // way to another action. Keep the layout stable until the next open.
  // Permission, channel and session changes still invalidate the menu.
  function showRead(action,unread) {
    if(menu.hidden) return unread
    const button=menu.querySelector('[data-action="'+action+'"]')
    if(button && button.disabled===!!unread) {
      const focused=document.activeElement===button
      button.disabled=!unread
      if(focused) menu.querySelector('button:enabled')?.focus({preventScroll:true})
    }
    return !!button
  }
  function close(focus=false) {
    if(menu.hidden) return
    menu.hidden=true
    menu.replaceChildren()
    menu.removeAttribute('aria-label')
    delete menu.dataset.server
    if(focus && origin?.isConnected) origin.focus({preventScroll:true})
    origin=trigger=signature=null
  }
  function describe(node) {
    const {state,server,channel,rights,users,voice}=context()
    if(!server || dialog.open) return
    const id=Number(node.dataset.id||node.dataset.userId)
    let rows='',heading='',sid=server.id,volume,session
    if(node.matches('[data-action=deafen]')) {
      if(!voice.channelId) return
      heading='Громкость голосов'
      volume=0
      session=voice.session
      rows=item('audio','audio','Микрофон и звук')
    } else if(node.matches('.server-tile,.cover')) {
      const current=node.matches('.cover')?server:state.servers.find(s=>s.id===id)
      if(!current) return
      sid=current.id
      const r=access(current,state.me)
      heading=current.name
      if(showRead('readServer',mentions.server(sid).unread)) rows+=item('readServer','check','Всё прочитано',sid)
      if(r.allowed('invite')) rows+=item('invite','invite','Пригласить друзей')
      if(r.allowed('avatar')) rows+=item('avatar','image','Изменить аватар')+item('serverBanner','cover','Изменить шапку')
      if(r.allowed('channels')) rows+=item('channel','hash','Создать канал','text')+item('section','folder','Создать раздел')
      if(admin(r)) rows+=item('magicSettings','magic','Магия')
      rows+=item('roles','shield','Роли и права')+item('leaveServer','logout','Покинуть сервер','',true)
    } else if(node.matches('.listener,[data-action=member],.message .avatar,#profile')) {
      const who=node.id==='profile'?state.me:id
      const person=server.members.find(m=>m.id===who)
      if(!users.has(who)) return
      heading=users.get(who).name
      const inVoice=node.matches('.listener')
      if(inVoice) {
        const peer=state.voice.members.find(p=>p.id===who)
        if(!person || !peer || !server.channels.some(c=>c.id===peer.channel)) return
        session=peer.session
      }
      if(who===state.me) {
        rows=item('profile','settings','Мой профиль')+item('userAvatar','image','Изменить аватар')+item('audio','audio','Микрофон и звук')
        rows+=item('searchUser','search','Мои сообщения',who)
        if(inVoice && voice.channelId && !voice.serverMuted)
          rows+=voice.mic.missing?item('reconnectMic','mic','Подключить микрофон'):
            item('mute','muted',voice.muted||voice.deafened?'Включить микрофон':'Отключить микрофон')
      } else {
        if(inVoice) volume=who
        if(person && rights.write) rows+=item('mention','mention','Упомянуть',who)
        if(person) rows+=item('member','people','Профиль',who)
        if(person) rows+=item('searchUser','search','Найти сообщения',who)
        if(person?.canAssign) rows+=item('quickRole','shield','Назначить роль',who)
        if(person?.canMute) {
          if(inVoice) rows+=item('muteVoice','muted',person.voiceMuted?'Вернуть голос':'Отключить микрофон',who,false,person.voiceMuted)
          rows+=item('muteText','chatOff',person.textMuted?'Вернуть чат':'Запретить писать',who,false,person.textMuted)
        }
        if(person?.canKick) {
          if(inVoice)
            rows+=item('disconnect','phone','Отключить от голоса',who,true)
          rows+=item('kick','removeUser','Исключить с сервера',who,true)
        }
      }
    } else if(node.matches('.message')) {
      const mid=Number(node.dataset.message)
      const message=channel?.messages.find(m=>m.id===mid)
      if(!message) return
      heading='Сообщение'
      rows=(rights.write?item('reply','reply','Ответить',mid):'')+
        item('copyMessage','copy',node.querySelector('.file-card')?'Копировать имя файла':'Копировать текст',mid)+
        item('bookmark','bookmark',bookmarks.has(mid)?'Убрать из закладок':'В закладки',mid)
      if(message.author!==state.me) rows+=item('unreadFrom','clock','Отметить непрочитанным',mid)
    } else if(node.matches('.channel')) {
      const c=server.channels.find(c=>c.id===id)
      if(!c) return
      if(c.kind==='voice') session=voice.session
      heading=c.name
      if(c.kind==='text') rows=item('open','hash','Открыть чат',id)
      else if(c.id===voice.channelId) rows=item('leave','phone','Отключиться',id)
      else if(c.canUse && rights.allowed('voice') && !voice.connecting) {
        if(!rights.member.voiceMuted && !voice.mic.listener) rows=item('voice','volume','Подключиться',id)
        rows+=item('listenVoice','headphones','Войти слушателем',id)
      }
      if(showRead('readChannel',mentions.channel(id).unread)) rows+=item('readChannel','check','Отметить прочитанным',id)
      if(c.canManage) {
        rows+=item('editChannel','settings','Настроить канал',id)+item('accessChannel','shield','Доступ по ролям',id)
        if(c.kind==='voice' && admin(rights)) rows+=item('magicSettings','magic','Настроить Магию',id)
      }
      if(c.kind==='text') {
        rows+=item('favoriteChannel','star',switcher.favorite(id)?'Убрать из избранного':'В избранное',id)
        rows+=mentions.channel(id).quiet ? item('unquietChannel','volume','Включить звук упоминаний',id) :
          item('quietChannel','volumeOff','Упоминания без звука',id)
      }
      if(c.canManage) rows+=item('deleteChannel','trash','Удалить канал',id,true)
    } else if(node.id==='servers') rows=item('homeMenu','compass','Меню Mortcord')
    else if(rights.allowed('channels')) {
      const section=server.sections?.find(s=>s.id===Number(node.dataset.section))
      heading=section?.name||'Каналы'
      rows=item('channel','plus','Создать канал',section?.id||node.dataset.kind||'text')
      if(section?.canManage) rows+=item('section','pencil','Переименовать раздел',section.id)+item('deleteSection','trash','Удалить раздел',section.id,true)
      else rows+=item('section','folder','Создать раздел')
    }
    if(!rows) return
    // Keep an open volume slider stable while its value changes. Bind actions
    // to the current chat, command labels, permissions and voice session.
    const key=JSON.stringify([server.id,channel.id,sid,heading,rows,session])
    return {heading,sid,rows,volume,key}
  }
  function sync() {
    if(menu.hidden) return false
    if(describe(trigger)?.key===signature) return true
    close()
    return false
  }
  function open(e) {
    // Windows may fire a second contextmenu on the focused row at keyup.
    if(menu.contains(e.target)) return e.preventDefault()
    close()
    if(e.target.closest('input,textarea,select')) return
    const node=e.target.closest(':is(#call,#quickCall) [data-action=deafen]')||e.target.closest('.channel-line')?.querySelector('.channel')||
      e.target.closest('.server-tile,.cover,.channel,.group-head,.listener,[data-action=member],.message .avatar,#channels,#servers,#profile,.message[data-message]')
    if(!node) return
    const selection=getSelection()
    if(node.matches('.message') && !selection.isCollapsed && selection.containsNode(node,true)) return
    const result=describe(node)
    if(!result) return
    const {heading,sid,rows,volume,key}=result
    trigger=node
    signature=key
    e.preventDefault()
    // The trigger can be a nested gear or fold button, not the row itself.
    origin=e.target.closest('button')||node
    menu.dataset.server=sid
    menu.setAttribute('aria-label',heading||'Mortcord')
    const slider=volume==null?'':volumeMenu(context().voice,volume)
    menu.innerHTML=(heading?`<strong class="cut">${escape(heading)}</strong>`:'')+slider+rows
    menu.hidden=false
    menu.scrollTop=0
    const box=node.getBoundingClientRect()
    const [x,y]=e.clientX||e.clientY?[e.clientX,e.clientY]:[box.x,box.bottom]
    menu.style.left=Math.max(6,Math.min(x,innerWidth-menu.offsetWidth-8))+'px'
    menu.style.top=Math.max(6,Math.min(y,innerHeight-menu.offsetHeight-8))+'px'
    menu.querySelector('input,button[data-action]')?.focus({preventScroll:true})
  }
  document.addEventListener('contextmenu',open)
  document.addEventListener('keydown',e=>{
    if(e.defaultPrevented || e.repeat || e.altKey || e.ctrlKey || e.metaKey || !menu.hidden) return
    if(e.key==='ContextMenu' || (e.shiftKey && e.key==='F10')) open(e)
  })
  document.addEventListener('pointerdown',e=>{if(!menu.contains(e.target))close()},true)
  document.addEventListener('focusin',e=>{if(!menu.hidden && !menu.contains(e.target))close()})
  window.addEventListener('resize',()=>close(true))
  window.addEventListener('blur',()=>close())
  function changeVolume(input,save) {
    const level=input.valueAsNumber, id=Number(input.dataset.id)
    input.setAttribute('aria-valuetext',level+'%')
    menu.querySelector('output').value=level+'%'
    const mute=menu.querySelector('.listen-mute')
    if(mute.getAttribute('aria-pressed')!==String(!level)) {
      mute.setAttribute('aria-pressed',String(!level))
      mute.innerHTML=icon(level?'volume':'volumeOff',16)+muteLabel(id,level)
    }
    context().voice.setVolume(id,level,save)
  }
  menu.addEventListener('input',e=>{if(e.target.id==='listenVolume')changeVolume(e.target,false)})
  menu.addEventListener('change',e=>{if(e.target.id==='listenVolume')changeVolume(e.target,true)})
  menu.addEventListener('wheel',e=>{
    const slider=e.target
    if(slider.id!=='listenVolume') return
    const step=volumeStep(e,slider)
    if(!step) return
    const old=slider.valueAsNumber
    slider.valueAsNumber=old+step
    if(slider.valueAsNumber!==old) changeVolume(slider,true)
  })
  menu.addEventListener('keydown',e=>{
    if(e.target.id==='listenVolume' && !['Escape','Tab'].includes(e.key)) return
    if(['Escape','Tab','ArrowDown','ArrowUp','Home','End'].includes(e.key)) {
      e.preventDefault();e.stopPropagation()
      if(e.key==='Escape') return close(true)
      const buttons=[...menu.querySelectorAll('button:enabled,input:enabled')]
      const i=buttons.indexOf(document.activeElement)
      if(e.key==='Tab') {
        const next=buttons[i+(e.shiftKey?-1:1)]
        return next?next.focus():close(true)
      }
      buttons[e.key==='Home'?0:e.key==='End'?buttons.length-1:
        (i+buttons.length+(e.key==='ArrowDown'?1:-1))%buttons.length].focus()
    }
  })
  menu.addEventListener('click',async e=>{
    e.stopPropagation()
    if(!sync()) return
    const button=e.target.closest('button')
    if(e.target.closest('.listen')) {
      if(button?.matches('.listen-reset,.listen-mute')) {
        const slider=menu.querySelector('input')
        const id=Number(slider.dataset.id)
        const reset=button.matches('.listen-reset')
        slider.value=reset?100:slider.valueAsNumber?0:context().voice.previousVolume(id)
        changeVolume(slider,true)
        if(reset) slider.focus()
      }
      return
    }
    const sid=Number(menu.dataset.server)
    if(button?.dataset.action==='quickRole') button.origin=origin
    // A native dialog remembers the element focused on open.
    close(true)
    if(!button || !context().state.servers.some(s=>s.id===sid))return
    if(button.dataset.action==='copyMessage') {
      const row=document.querySelector(`#messages .message[data-message="${Number(button.dataset.id)}"] .copy`)
      const file=row?.querySelector('.file-card strong')
      const body=file||row?.querySelector('.text')
      if(sid!==context().server?.id || !body?.getClientRects().length) return notify('Сообщение уже недоступно')
      // Copy only rendered content. The original payload can contain keys and reply metadata.
      const read=element=>Array.from(element.childNodes,part=>{
        if(part.nodeType===Node.TEXT_NODE) return part.data
        if(part.nodeType!==Node.ELEMENT_NODE || part.ariaHidden==='true' || !part.checkVisibility({visibilityProperty:true})) return ''
        if(part.matches('.chat-invite')) return '[Приглашение на сервер]'
        return part.matches('mark,.mention')?read(part):''
      }).join('')
      const text=read(body)
      if(!text.trim()) return notify('Нет текста для копирования')
      try {
        await navigator.clipboard.writeText(text)
        notify(file?'Имя файла скопировано':'Текст скопирован')
      } catch {notify('Нет доступа к буферу обмена')}
      return
    }
    if(sid!==context().server?.id && button.dataset.action!=='readServer') select(sid)
    action(button).catch(err=>notify(err.message))
  })

  function section(id,remove) {
    const {server}=context()
    const old=server.sections?.find(s=>s.id===id)
    if(remove && !old)return
    modal(remove?'Удалить раздел?':old?'Переименовать раздел':'Новый раздел',
      remove?`<p>Каналы из «${escape(old.name)}» вернутся в основные разделы. Переписка сохранится.</p>`:
      `<label class="section-title">${icon('folder',18)}<input name="name" aria-label="Название раздела" value="${escape(old?.name||'')}" autocomplete="off" placeholder="Например, Игры" required maxlength="48" autofocus></label>`,
      remove?'sectionDelete':'sectionSave',remove?'Удалить раздел':old?'Сохранить':'Создать раздел')
    target(id,server)
    if(remove) edit().querySelector('.primary').classList.add('danger')
    else if(old) edit().elements.name.select()
  }
  function removeChannel(id) {
    const {server}=context()
    const c=server.channels.find(c=>c.id===id && c.canManage)
    if(!c)return
    modal('Удалить канал?',`<p>«${escape(c.name)}» исчезнет у всех участников. ${c.kind==='text'?'Переписка станет недоступна.':'Текущий разговор завершится.'}</p>`,'channelDelete','Удалить канал')
    target(id,server)
    edit().querySelector('.primary').classList.add('danger')
  }
  // «Применить» меняет только интервал. Основная кнопка сохраняет обе формы.
  function slowSettings(c) {
    const choices=[0,5,10,15,30,60,120,300,600]
    if(!choices.includes(c.slowMode)) return
    const label=n=>!n?'Выкл.':n<60?n+' с':n/60+' мин'
    const form=document.createElement('form')
    form.id='slowModeForm'
    form.innerHTML=`<label>${icon('clock',17)}Медленный режим
      <select aria-label="Интервал между сообщениями" name="slowMode">
      ${choices.map(n=>`<option value="${n}" ${c.slowMode===n?'selected':''}>${label(n)}</option>`).join('')}
      </select></label><div hidden><small>Пауза между сообщениями. Не действует на владельца и админов.</small>
      <button type="submit">Применить</button></div>
      <output role="status"></output>`
    const editor=edit(), save=editor.querySelector('.primary')
    editor.before(form)
    const select=form.elements.slowMode, button=form.querySelector('button'), status=form.querySelector('output')
    let active=c.slowMode
    function sync() {
      button.parentElement.hidden=Number(select.value)===active
      save.textContent=button.parentElement.hidden?'Сохранить':'Сохранить всё'
    }
    select.onchange=()=>{status.textContent='';sync()}
    async function apply(saveChannel) {
      if(button.disabled) throw Error('Дождитесь сохранения интервала.')
      const interval=Number(select.value)
      const current=context().server?.channels.find(row=>row.id===c.id)
      if(interval!==active && current?.slowMode!==active && current?.slowMode!==interval)
        throw Error('Интервал уже изменился. Откройте настройки канала заново.')
      button.disabled=select.disabled=true
      let result
      try {
        if(saveChannel) result=await saveChannel()
        if(interval!==active) {
          await api('slow_mode',c.id,interval)
          active=interval
          sync()
          status.textContent=active?'Интервал сохранён':'Медленный режим выключен'
          if(!saveChannel) await refresh()
        }
        return result
      } catch(error) {
        if(result) throw Error('Канал сохранён. Не удалось изменить интервал. '+error.message)
        throw error
      } finally {button.disabled=select.disabled=false}
    }
    editor.withInterval=apply
    form.onsubmit=async e=>{
      e.preventDefault()
      e.stopPropagation()
      if(button.disabled || button.parentElement.hidden)return
      try {await apply()} catch(error) {status.textContent=error.message}
    }
  }
  function sectionPicker(form,server) {
    const picker=form.querySelector('.new-section')
    const panel=form.querySelector('.section-create')
    const select=form.elements.section
    const input=panel.querySelector('input'), add=panel.querySelector('button')
    const error=form.querySelector('#error')
    function toggle(open) {
      picker.setAttribute('aria-expanded',String(open))
      panel.hidden=!open
      error.textContent=''
      form.querySelector('.primary').disabled=open
      if(open)input.focus()
      else select.focus()
    }
    picker.onclick=()=>toggle(panel.hidden)
    panel.onkeydown=e=>{
      if(e.isComposing) return
      if(e.key==='Escape') { e.preventDefault();e.stopPropagation();toggle(false) }
      if(e.target===input && e.key==='Enter') { e.preventDefault();add.click() }
    }
    add.onclick=async ()=>{
      const name=input.value.trim()
      if(!name) {input.focus();return}
      picker.disabled=add.disabled=input.disabled=true
      try {
        const {id}=await api('section_save',server.id,'',name)
        select.add(new Option(name,id,false,true))
        input.value=''
        toggle(false)
        await refresh()
      } catch(err) {error.textContent=err.message}
      finally {picker.disabled=add.disabled=input.disabled=false}
    }
  }
  const csv=list=>list==null?'*':Array.isArray(list)?list.join(','):list
  const channelVersion=c=>JSON.stringify([c.name,String(c.section||0),csv(c.visibleRoles)+';'+csv(c.useRoles)])
  function accessPicker(form,{roles},rights,c) {
    const box=form.querySelector('.acl')
    const privateRight=rights.allowed('private')
    const selectable=roles.filter(r=>!['owner','none'].includes(r.id))
    const admins=selectable.filter(r=>r.id==='admin').map(r=>r.id)
    const all='Все роли'
    const check=(name,id,title)=>`<label><input type="checkbox" name="${name}" value="${id}" aria-label="${escape(title)}"></label>`
    const row=(role,name)=>`<div><span class="cut" title="${escape(name)}">${escape(name)}</span>
      ${privateRight?check(role?'view':'viewAll',role,'Видят · '+name):''}
      ${check(role?'use':'useAll',role,'Доступ · '+name)}</div>`
    box.innerHTML=`<div class="access-presets" role="group" aria-label="Быстрый выбор доступа">
      <button type="button" data-preset="public">${icon('people',16)}Общий</button>
      ${privateRight?`<label title="Видят роли с правом на закрытые каналы"><input type="checkbox" name="private">${icon('lock',15)}Закрытый</label>`:''}
      <button type="button" data-preset="news" title="Видят все, ${admins.length?'пишут владелец и админы':'пишет только владелец'}">${icon('announcement',16)}Объявления</button>
    </div>
    <div class="audience" aria-live="polite">
      <span>Видят</span><strong class="cut"></strong>
      <span></span><strong class="cut"></strong>
    </div>
    <small class="access-warning" role="status" hidden></small>
    <details><summary>${icon('shield',16)}Настроить по ролям${icon('down',15)}</summary>
      <div class="role-options ${privateRight?'':'use-only'}">
        <div><span>Роль</span>${privateRight?'<span>Видят</span>':''}<span class="use-title"></span></div>
        ${row('',all)}${selectable.map(r=>row(r.id,r.name)).join('')}
      </div>
      <small>Владелец имеет полный доступ. Права сервера действуют и здесь.</small>
    </details>`
    const field=s=>box.querySelector(s)
    const open=field('[data-preset=public]'), news=field('[data-preset=news]')
    const privacy=form.elements.private, fields=field('.role-options')
    const [viewText,useText]=box.querySelectorAll('.audience strong')
    const warning=field('.access-warning')
    // null сохраняет доступ будущим ролям, пустой список — только владельцу.
    let view=c?.visibleRoles??null, use=c?.useRoles??null
    const sees=r=>view==='@private'?r.permissions.includes('private'):!view||view.includes(r.id)
    const names=list=>list.length?['Владелец',...list.map(r=>r.name)].join(', '):'Только владелец'
    function sync() {
      const voice=(form.elements.kind?.value||form.dataset.kind)==='voice'
      const permission=voice?'voice':'write'
      const action=voice?'Входят':'Пишут'
      const canUse=r=>sees(r)&&r.permissions.includes(permission)
      const allowed=r=>canUse(r)&&(!use||use.includes(r.id))
      form.dataset.rules=csv(view)+';'+csv(use)
      form.elements.name.placeholder=voice?'Комната':'идеи'
      open.setAttribute('aria-pressed',String(!view&&!use))
      if(privacy) privacy.checked=view==='@private'
      news.hidden=voice
      news.setAttribute('aria-pressed',String(!view&&csv(use)===csv(admins)))
      viewText.textContent=viewText.title=view?names(selectable.filter(sees)):'Все на сервере'
      useText.previousElementSibling.textContent=field('.use-title').textContent=action
      useText.textContent=useText.title=names(selectable.filter(allowed))
      const self=rights.member.role
      warning.hidden=self==='owner'||((!view||selectable.some(r=>r.id===self&&sees(r)))&&(!use||use.includes(self)))
      warning.textContent=warning.hidden?'':'После сохранения вы не сможете настраивать этот канал.'
      if(privateRight)form.elements.viewAll.checked=!view
      form.elements.useAll.checked=!use
      form.elements.useAll.setAttribute('aria-label',action+' · '+all)
      selectable.forEach((role,i)=>{
        const line=fields.children[i+2]
        if(privateRight)line.querySelector('[name=view]').checked=sees(role)
        const input=line.querySelector('[name=use]')
        input.checked=allowed(role)
        input.disabled=!canUse(role)
        input.setAttribute('aria-label',action+' · '+role.name)
        input.title=!sees(role)?'Сначала откройте видимость':input.disabled?'Нет права на сервере':''
      })
    }
    open.onclick=()=>{view=use=null;sync()}
    news.onclick=()=>{view=null;use=admins;sync()}
    form.onchange=({target})=>{
      const chosen=name=>[...fields.querySelectorAll('input[name='+name+']:checked')].map(el=>el.value)
      switch(target.name) {
        case 'private': view=target.checked?'@private':null;break
        case 'viewAll': view=target.checked?null:[];break
        case 'useAll': use=target.checked?null:[];break
        case 'view': view=chosen('view');break
        case 'use': use=chosen('use');break
        case 'kind': break
        default: return
      }
      sync()
    }
    sync()
  }
  function channel(id,kind='text',access=false,group=0) {
    const {server,rights}=context()
    const c=server.channels.find(c=>c.id===id)
    if(id && !c?.canManage)return
    if(c)kind=c.kind
    const sections=(server.sections||[]).filter(s=>s.canManage||s.id===c?.section)
    const choice=server.sections?`<div class="section-field"><label for="channelSection">Раздел</label>
      <select id="channelSection" name="section">
      <option value="0">Без раздела</option>
      ${sections.map(s=>`<option value="${s.id}" ${s.id===(c?.section||group)?'selected':''}>${escape(s.name)}</option>`).join('')}
      </select><button type="button" class="new-section" aria-label="Новый раздел" aria-expanded="false" title="Новый раздел">${icon('plus',17)}</button></div>`:''
    const type=c?'':`<div class="type">${['text','voice'].map(k=>`<label>
      <input type="radio" name="kind" value="${k}" ${kind===k?'checked':''}>
      ${icon(k==='voice'?'volume':'hash',17)}${k==='text'?'Текстовый':'Голосовой'}</label>`).join('')}</div>`
    modal(c?'Настроить канал':'Новый канал',`<div class="channel-content">${type}
      <div class="channel-fields"><label>Название канала<input name="name" value="${escape(c?.name||'')}" autocomplete="off" required maxlength="48" autofocus></label>
      ${choice}</div>
      ${server.sections?`<div class="section-create" hidden><input aria-label="Название раздела" placeholder="Новый раздел" maxlength="48" autocomplete="off">
        <button type="button">Создать раздел</button></div><div class="acl"></div>`:
      rights.allowed('private')?'<label class="privacy"><input type="checkbox" name="private">Только с правом на закрытые каналы</label>':''}</div>`,
      'channel',c?'Сохранить':'Создать канал')
    const form=edit()
    target(id,server)
    form.dataset.kind=kind
    if(c && kind==='text' && admin(rights)) slowSettings(c)
    if(server.sections) {
      if(c) form.saved=channelVersion(c)
      sectionPicker(form,server)
      accessPicker(form,server,rights,c)
      if(access) {
        form.querySelector('.acl details').open=true
        form.querySelector('.acl summary').focus()
      }
    }
  }
  function magic(id) {
    const {server}=context()
    const channels=server.channels.filter(c=>c.kind==='voice' && !c.private && c.useRoles==null)
    const selected=id||server.magic
    modal('Магия',`<p>Когда в открытом канале есть собеседники, к вам могут присоединиться люди, которые ищут компанию.</p>
      <label class="once">Принимать участников через Магию<input name="enabled" type="checkbox" ${server.magic?'checked':''}></label>
      <label class="section-choice">Голосовой канал<select name="room" required>
        ${channels.map(c=>`<option value="${c.id}" ${selected===c.id?'selected':''}>${escape(c.name)}</option>`).join('')}</select>
      </label><small>Новый участник останется на сервере и получит доступ к истории и файлам по правам роли «Участник». Отключение остановит новые вступления.</small>`,'magicSettings')
    target('',server)
    const form=edit(),enabled=form.elements.enabled
    if(!channels.length || !server.roles.some(r=>r.id==='member')) {
      enabled.disabled=true
      form.querySelector('#error').textContent='Нужны открытый голосовой канал и роль «Участник».'
    }
    enabled.onchange=()=>{form.elements.room.disabled=!enabled.checked}
    enabled.onchange()
  }
  async function submit(form,data) {
    const {server}=context()
    if(Number(form.dataset.server)!==server.id)throw Error('Сервер изменился')
    const {type,target:id}=form.dataset
    const name=data.get('name')?.trim()
    if(type==='magicSettings') return api('magic_set',server.id,data.has('enabled')?data.get('room'):0)
    if(type==='sectionSave') return api('section_save',server.id,id,name)
    if(type==='sectionDelete') return api('section_delete',server.id,id)
    if(type==='channelDelete') return api('channel_delete',server.id,id)
    const kind=data.get('kind')||form.dataset.kind
    if(!server.sections)return api('create_channel',server.id,kind,name,data.has('private')?'1':'0')
    const section=data.get('section')||'0', rules=form.dataset.rules
    const version=JSON.stringify([name,section,rules])
    const saveChannel=async()=>{
      // Не перезаписываем права из старой формы при смене одного интервала.
      if(id && version===form.saved) return
      const current=server.channels.find(row=>row.id===Number(id))
      if(id && (!current?.canManage || channelVersion(current)!==form.saved))
        throw Error('Настройки канала изменились. Откройте их заново.')
      const result=await api('channel_save',server.id,id||kind,name,section,rules)
      form.saved=version
      return result
    }
    return form.withInterval?form.withInterval(saveChannel):saveChannel()
  }
  return {section,channel,removeChannel,magic,submit,close,sync}
}
