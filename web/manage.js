import {icon} from './icons.js'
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

export function management({context,dialog,modal,api,refresh,notify,escape,action,select}) {
  const menu=document.querySelector('#actions')
  const edit=()=>dialog.querySelector('#edit')
  const target=(id,server)=>{
    edit().dataset.target=id||''
    edit().dataset.server=server.id
  }
  const item=(action,glyph,text,id='',danger=false,pressed=false)=>
    `<button type="button" class="row ${danger?'danger':''}" role="menuitem" data-action="${action}" data-id="${id}" aria-pressed="${pressed}">${icon(glyph,17)}${escape(text)}</button>`
  const admin=s=>['owner','admin'].includes(s.member.role)
  let origin
  function close(focus=false) {
    if(menu.hidden) return
    menu.hidden=true
    menu.replaceChildren()
    if(focus && origin?.isConnected) origin.focus({preventScroll:true})
    origin=null
  }
  function open(e) {
    close()
    const {state,server,rights,users,voice}=context()
    if(!server || dialog.open || e.target.closest('input,textarea,select')) return
    const node=e.target.closest('.server-tile,.cover,.channel,.group-head,.listener,[data-action=member],.message .avatar,#channels,#servers,#profile')
    if(!node) return
    const id=Number(node.dataset.id||node.dataset.userId)
    let rows='',heading='',sid=server.id
    if(node.matches('.server-tile,.cover')) {
      const current=node.matches('.cover')?server:state.servers.find(s=>s.id===id)
      if(!current) return
      sid=current.id
      const r=access(current,state.me)
      heading=current.name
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
      if(who===state.me) {
        rows=item('profile','settings','Мой профиль')+item('userAvatar','image','Изменить аватар')+item('audio','audio','Микрофон и звук')
        if(inVoice && voice.channelId) rows+=item('mute','muted',voice.muted?'Включить микрофон':'Отключить микрофон')
      } else {
        const value=voice.volume(who)
        if(inVoice) rows=`<div class="listen">
          <label for="listenVolume">${icon('volume',15)}Громкость</label>
          <output for="listenVolume">${value}%</output>
          <button type="button" class="listen-reset" aria-label="Вернуть 100%" title="Вернуть 100%">${icon('restore',14)}</button>
          <input type="range" id="listenVolume" data-id="${who}" min="0" max="200" value="${value}" aria-valuetext="${value}%">
        </div>`
        if(person && rights.write) rows+=item('mention','mention','Упомянуть',who)
        if(person) rows+=item('member','people',person.canAssign?'Профиль и роль':'Профиль',who)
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
    } else if(node.matches('.channel')) {
      const c=server.channels.find(c=>c.id===id)
      if(!c) return
      heading=c.name
      if(c.kind==='text') rows=item('open','hash','Открыть чат',id)
      else if(c.id===voice.channelId) rows=item('leave','phone','Отключиться',id)
      else if(c.canUse) rows=item('voice','volume','Подключиться',id)
      if(c.canManage) {
        rows+=item('editChannel','settings','Настроить канал',id)+item('accessChannel','shield','Доступ по ролям',id)
        if(c.kind==='voice' && admin(rights)) rows+=item('magicSettings','magic','Настроить Магию',id)
        rows+=item('deleteChannel','trash','Удалить канал',id,true)
      }
    } else if(node.id==='servers') rows=item('homeMenu','compass','Меню Mortcord')
    else if(rights.allowed('channels')) {
      const section=server.sections?.find(s=>s.id===Number(node.dataset.section))
      heading=section?.name||'Каналы'
      rows=item('channel','plus','Создать канал',section?.id||node.dataset.kind||'text')
      if(section?.canManage) rows+=item('section','pencil','Переименовать раздел',section.id)+item('deleteSection','trash','Удалить раздел',section.id,true)
      else rows+=item('section','folder','Создать раздел')
    }
    if(!rows) return
    e.preventDefault()
    origin=node
    menu.dataset.server=sid
    menu.innerHTML=(heading?`<strong class="cut">${escape(heading)}</strong>`:'')+rows
    menu.hidden=false
    const box=node.getBoundingClientRect()
    const [x,y]=e.clientX||e.clientY?[e.clientX,e.clientY]:[box.x,box.bottom]
    menu.style.left=Math.max(6,Math.min(x,innerWidth-menu.offsetWidth-8))+'px'
    menu.style.top=Math.max(6,Math.min(y,innerHeight-menu.offsetHeight-8))+'px'
    menu.querySelector('input,button[data-action]')?.focus({preventScroll:true})
  }
  document.addEventListener('contextmenu',open)
  document.addEventListener('pointerdown',e=>{if(!menu.contains(e.target))close()},true)
  window.addEventListener('resize',()=>close())
  window.addEventListener('blur',()=>close())
  function changeVolume(input,save) {
    const level=input.valueAsNumber
    input.setAttribute('aria-valuetext',level+'%')
    menu.querySelector('output').value=level+'%'
    context().voice.setVolume(Number(input.dataset.id),level,save)
  }
  menu.addEventListener('input',e=>{if(e.target.id==='listenVolume')changeVolume(e.target,false)})
  menu.addEventListener('change',e=>{if(e.target.id==='listenVolume')changeVolume(e.target,true)})
  menu.addEventListener('keydown',e=>{
    if(e.target.id==='listenVolume' && !['Escape','Tab'].includes(e.key)) return
    if(['Escape','Tab','ArrowDown','ArrowUp','Home','End'].includes(e.key)) {
      e.preventDefault();e.stopPropagation()
      if(e.key==='Escape') return close(true)
      const buttons=[...menu.querySelectorAll('button,input')]
      const i=buttons.indexOf(document.activeElement)
      if(e.key==='Tab') {
        const next=buttons[i+(e.shiftKey?-1:1)]
        return next?next.focus():close(true)
      }
      buttons[e.key==='Home'?0:e.key==='End'?buttons.length-1:
        (i+buttons.length+(e.key==='ArrowDown'?1:-1))%buttons.length].focus()
    }
  })
  menu.addEventListener('click',e=>{
    e.stopPropagation()
    const button=e.target.closest('button')
    if(e.target.closest('.listen')) {
      if(button?.matches('.listen-reset')) {
        const slider=menu.querySelector('input')
        slider.value='100'
        changeVolume(slider,true)
        slider.focus()
      }
      return
    }
    const sid=Number(menu.dataset.server)
    close()
    if(!button || !context().state.servers.some(s=>s.id===sid))return
    if(sid!==context().server?.id) select(sid)
    action(button).catch(err=>notify(err.message))
  })

  function section(id,remove) {
    const {server}=context()
    const old=server.sections?.find(s=>s.id===id)
    if(remove && !old)return
    modal(remove?'Удалить раздел?':old?'Название раздела':'Новый раздел',
      remove?`<p>Каналы из «${escape(old.name)}» вернутся в основные разделы. Переписка сохранится.</p>`:
      `<label>Название<input name="name" value="${escape(old?.name||'')}" autocomplete="off" placeholder="Например, Игры" required maxlength="48" autofocus></label>`,
      remove?'sectionDelete':'sectionSave',remove?'Удалить раздел':old?'Сохранить':'Создать раздел')
    target(id,server)
    if(remove) edit().querySelector('.primary').classList.add('danger')
  }
  function removeChannel(id) {
    const {server}=context()
    const c=server.channels.find(c=>c.id===id && c.canManage)
    if(!c)return
    modal('Удалить канал?',`<p>«${escape(c.name)}» исчезнет у всех участников. ${c.kind==='text'?'Переписка станет недоступна.':'Текущий разговор завершится.'}</p>`,'channelDelete','Удалить канал')
    target(id,server)
    edit().querySelector('.primary').classList.add('danger')
  }
  // Отдельное сохранение интервала не затрагивает черновик названия и прав.
  function slowSettings(c) {
    const choices=[0,5,10,15,30,60,120,300,600]
    if(!choices.includes(c.slowMode)) return
    const label=n=>!n?'Выкл.':n<60?n+' с':n/60+' мин'
    const form=document.createElement('form')
    form.id='slowModeForm'
    form.innerHTML=`<details><summary>${icon('clock',17)}Медленный режим
      <strong>${label(c.slowMode)}</strong>${icon('down',15)}</summary>
      <p>Пауза между сообщениями одного участника. Для владельца и админов ограничение не действует.</p>
      <div><select aria-label="Интервал между сообщениями" name="slowMode">
      ${choices.map(n=>`<option value="${n}" ${c.slowMode===n?'selected':''}>${label(n)}</option>`).join('')}
      </select><button type="submit" disabled>Применить</button></div>
      <output role="status"></output></details>`
    edit().before(form)
    const select=form.elements.slowMode, button=form.querySelector('button'), status=form.querySelector('output')
    let active=c.slowMode
    select.onchange=()=>{
      status.textContent=''
      button.disabled=Number(select.value)===active
    }
    form.onsubmit=async e=>{
      e.preventDefault()
      e.stopPropagation()
      if(button.disabled)return
      button.disabled=select.disabled=true
      try {
        await api('slow_mode',c.id,select.value)
        active=Number(select.value)
        form.querySelector('strong').textContent=label(active)
        status.textContent=active?'Интервал сохранён':'Медленный режим выключен'
        await refresh()
      } catch(error) {
        status.textContent=error.message
        button.disabled=false
      } finally {select.disabled=false}
    }
  }
  function channel(id,kind='text',access=false,group=0) {
    const {server,rights}=context()
    const c=server.channels.find(c=>c.id===id)
    if(id && !c?.canManage)return
    if(c)kind=c.kind
    const sections=(server.sections||[]).filter(s=>s.canManage||s.id===c?.section)
    const choice=sections.length?`<label class="section-choice">Раздел<select name="section">
      <option value="0">По типу канала</option>
      ${sections.map(s=>`<option value="${s.id}" ${s.id===(c?.section||group)?'selected':''}>${escape(s.name)}</option>`).join('')}
      </select></label>`:''
    const roles=server.roles.filter(r=>!['owner','none'].includes(r.id))
    const filter=(name,list,title)=>`<fieldset>
      <legend>${title}</legend>
      <label><input type="checkbox" name="${name}All" ${!Array.isArray(list)?'checked':''}>Все с правом на сервере</label>
      <div class="role-options">${roles.map(r=>`<label><input type="checkbox" name="${name}" value="${r.id}"
        ${list?.includes(r.id)?'checked':''}><span class="cut">${escape(r.name)}</span></label>`).join('')}</div>
      </fieldset>`
    const acl=server.sections?`<details class="acl" ${access?'open':''}><summary>${icon('shield',17)}Доступ по ролям${icon('down',16)}</summary>
      ${rights.allowed('private')?filter('view',c?.visibleRoles,'Кто видит канал'):''}
      ${filter('use',c?.useRoles,'Кто может писать')}
      <small>Владелец всегда имеет доступ. У остальных должны быть права и на сервере, и в этом канале.</small></details>`:''
    modal(c?'Настроить канал':'Новый канал',`<div class="type">
      ${['text','voice'].map(k=>`<label><input type="radio" name="kind" value="${k}" ${kind===k?'checked':''} ${c?'disabled':''}>
      ${icon(k==='voice'?'volume':'hash')}${k==='text'?'Текстовый':'Голосовой'}</label>`).join('')}</div>
      <label>Название канала<input name="name" value="${escape(c?.name||'')}" autocomplete="off" placeholder="${kind==='text'?'идеи':'Комната'}" required maxlength="48" autofocus></label>
      ${choice}
      ${rights.allowed('private')?`<label class="privacy"><input type="checkbox" name="private" ${c?.visibleRoles==='@private'?'checked':''}>Только с правом на закрытые каналы</label>`:''}
      ${acl}`,'channel',c?'Сохранить':'Создать канал')
    const form=edit()
    target(id,server)
    form.dataset.kind=kind
    if(c && kind==='text' && admin(rights)) slowSettings(c)
    form.onchange=()=>{
      const use=form.querySelector('fieldset:last-of-type legend')
      if(use) use.textContent=form.elements.kind.value==='voice'?'Кто может подключиться':'Кто может писать'
      for(const field of form.querySelectorAll('fieldset')) {
        const all=field.querySelector('input')
        field.querySelector('.role-options').hidden=all.checked
        if(all.name==='viewAll')field.hidden=form.elements.private.checked
      }
    }
    form.onchange()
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
    const csv=k=>!form.elements[k+'All'] || data.has(k+'All')?'*':data.getAll(k).join(',')
    return api('channel_save',server.id,id||kind,name,data.get('section')||'0',(data.has('private')?'@private':csv('view'))+';'+csv('use'))
  }
  return {section,channel,removeChannel,magic,submit,close}
}
