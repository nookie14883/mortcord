import {icon} from './icons.js'

const permissions = [
  ['write','Сообщения, файлы и реакции','chat'],
  ['voice','Голосовые каналы','volume'],
  ['private','Доступ к закрытым каналам','lock'],
  ['channels','Настройка каналов и разделов','hash'],
  ['avatar','Аватар и обложка сервера','image'],
  ['invite','Создание и отзыв приглашений','invite'],
  ['mute','Мут голоса и чата','muted'],
  ['kick','Отключение и исключение участников','removeUser']
]
const systemNames={owner:'Владелец',admin:'Админ',moderator:'Модератор',member:'Участник',guest:'Гость'}
const glyph=id=>({owner:'crown',admin:'shield',moderator:'shield',member:'people',guest:'people'})[id]||'star'
const presets=[
  ['Чтение',[]],
  ['Общение',['write','voice']],
  ['Модерация',['write','voice','mute','kick']]
]
function presetControls(form) {
  const checks=[...form.querySelectorAll('input[name=permission]')]
  const buttons=[...form.querySelectorAll('.role-presets button')]
  function reflect() {
    buttons.forEach((b,i)=>b.setAttribute('aria-pressed',String(checks.every(c=>c.checked===presets[i][1].includes(c.value)))))
  }
  buttons.forEach((b,i)=>b.onclick=()=>{
    for(const c of checks) c.checked=presets[i][1].includes(c.value)
    reflect()
  })
  for(const c of checks) c.onchange=reflect
  reflect()
}
const roleOf=(server,id)=>server.roles?.find(r=>r.id===id)
export const roleName=(server,id)=>roleOf(server,id)?.name||systemNames[id]||'Участник'
const listKey=server=>JSON.stringify([server.id,server.roles,server.members.map(m=>m.role).sort()])
const choiceKey=(server,m,role)=>m?.canAssign && role?.assignable?
  JSON.stringify([server.id,m.id,m.role,role.id,role.name,role.permissions]):null
function summary(role) {
  if(role.id==='admin') return 'Все права администратора'
  const captions={write:'Сообщения',voice:'Голос',private:'Закрытые каналы',channels:'Управление каналами',
    avatar:'Оформление сервера',invite:'Приглашения',mute:'Мут',kick:'Исключение участников'}
  return role.permissions.map(key=>captions[key]).filter(Boolean).join(' · ') || 'Только чтение открытых чатов'
}

export function access(server,me) {
  const member=server.members.find(m=>m.id===me)
  const role=roleOf(server,member.role)
  // Во время обновления старый сервер может ещё не прислать список прав.
  const allowed=key=>role?role.permissions.includes(key):
    (key==='write'||key==='voice') && ['owner','admin','member'].includes(member.role)
  return {member,allowed,write:allowed('write')&&!member.textMuted}
}

const colors=['#a598ff','#628bff','#22b8d5','#31c89c','#efb245','#fa7968','#ef73b6']
function palette() {
  return `<fieldset class="role-colors"><legend>Цвет имени</legend>
    <button type="button" data-color="" title="Стандартный цвет">${icon('restore',15)}</button>
    ${colors.map(c=>`<button type="button" data-color="${c}" title="${c}"></button>`).join('')}
    <input type="color" aria-label="Свой цвет" title="Свой цвет"></fieldset>`
}
function setupColor(form,role) {
  const custom=form.querySelector('input[type=color]')
  if(!custom) return
  form.originalColor=role?.color||''
  function choose(color) {
    form.dataset.color=color
    custom.value=color||'#afa0ff'
    for(const swatch of form.querySelectorAll('[data-color]')) {
      swatch.style.backgroundColor=swatch.dataset.color
      swatch.setAttribute('aria-pressed',String(color===swatch.dataset.color))
      swatch.onclick=()=>choose(swatch.dataset.color)
    }
    custom.classList.toggle('picked',!!color&&!colors.includes(color))
    const name=form.querySelector('input[name=name]')
    if(name) name.style.color=color
  }
  custom.oninput=()=>choose(custom.value)
  choose(form.originalColor)
}

export function roleControls({context,dialog,modal,avatar,escape,api,refresh,notify,cards}) {
  const back=`<button type="button" class="role-back" data-action="roles">${icon('back',16)}Все роли</button>`
  let signature
  function list() {
    const {server,me}=context()
    if(!server.roles) return modal('Роли и права','<p>Дождитесь обновления службы Mortcord.</p>')
    signature=listKey(server)
    const owner=me.role==='owner'
    const custom=server.roles.filter(r=>r.custom)
    const removed=owner && server.sections?Object.keys(systemNames).filter(id=>id!=='owner'&&!roleOf(server,id)):[]
    const row=r=>{
      const count=server.members.filter(m=>m.role===r.id).length
      return `<button type="button" class="row role-row" data-action="editRole" data-id="${r.id}">
        ${icon(glyph(r.id),18)}<span class="cut">${escape(r.name)}</span>
        <small title="Участников">${count}</small>${icon(owner&&r.custom?'pencil':'right',16)}</button>`
    }
    modal('Роли и права',`<section class="role-list">
      ${owner && custom.length<12?`<button class="primary" data-action="newRole">${icon('plus',18)}Создать роль</button>`:''}
      ${custom.length?`<h3>Свои роли</h3>${custom.map(row).join('')}`:''}
      <h3>Стандартные</h3>${server.roles.filter(r=>!r.custom).map(row).join('')}
      ${removed.length?`<h3>Вернуть стандартную роль</h3>${removed.map(id=>`<button type="button" class="row role-row" data-action="restoreRole" data-id="${id}">
        ${icon('restore',17)}${systemNames[id]}</button>`).join('')}`:''}
      <p class="role-hint">${me.role==='owner'||me.role==='admin'?'Чтобы назначить роль, нажмите на участника в списке.':'Нажмите на роль, чтобы посмотреть её права.'}</p>
    </section>`)
    cards.decorate()
  }

  function editor(id='') {
    const {server,me}=context()
    const role=roleOf(server,id)
    if(id && !role) return list()
    const value=role?.permissions||['write','voice']
    const canEdit=me.role==='owner' && (!id || role.custom)
    const tint=['owner','admin'].includes(me.role) && id!=='none' && (role||server.roles[0])?.color!==undefined
    if(!canEdit) {
      if(!role) return list()
      const extra=role.id==='owner'?'Создание и назначение ролей, передача сервера':
        role.id==='admin'?'Назначение ролей ниже админа':''
      const rows=permissions.filter(([key])=>value.includes(key)).map(([,label])=>label)
      if(extra) rows.push(extra)
      modal(role.name,back+(tint?palette():'')+`<div class="role-read">${['Чтение открытых чатов',...rows].map(text=>
        `<div>${icon('check',16)}${text}</div>`).join('')}</div>`+
        (role.canDelete?`<button type="button" class="role-delete danger" data-action="deleteRole" data-id="${id}">${icon('trash',16)}Удалить роль</button>`:''),tint?'roleColor':'','Сохранить цвет')
      if(tint) {
        const form=dialog.querySelector('form')
        form.dataset.role=id
        setupColor(form,role)
      }
      return
    }
    const count=id && server.members.filter(m=>m.role===id).length
    const rights=permissions.map(([key,label,symbol])=>`<label class="role-check">
      ${icon(symbol,17)}<span>${label}</span>
      <input type="checkbox" name="permission" value="${key}" ${value.includes(key)?'checked':''}></label>`).join('')
    modal(id?'Настроить роль':'Новая роль','<div class="role-fields">'+back+
      `<label>Название<input name="name" autocomplete="off" placeholder="Например, Организатор" value="${escape(role?.name||'')}" required maxlength="32" autofocus></label>
      ${tint?palette():''}
      <div class="role-presets" role="group" aria-label="Шаблоны прав">${presets.map(([label])=>
        `<button type="button">${label}</button>`).join('')}</div>
      <fieldset class="permissions"><legend>Права на сервере</legend>${rights}</fieldset>
      <small class="role-note">Модерация действует на участников и гостей.</small>
      ${id && (!count || role.canDelete)?`<button type="button" class="role-delete danger" data-action="deleteRole" data-id="${id}">${icon('trash',16)}Удалить роль</button>`:''}</div>`,
      'roleSave',id?'Сохранить права':'Создать роль')
    dialog.querySelector('form').dataset.role=id
    setupColor(dialog.querySelector('form'),role)
    presetControls(dialog.querySelector('form'))
  }

  function confirm(kind,id) {
    const {server,users}=context()
    if(kind==='roleRestore' && Object.hasOwn(systemNames,id)) {
      modal('Вернуть роль «'+systemNames[id]+'»?',`<p>Роль появится с исходными правами. Прежним участникам её нужно назначить заново.${id==='member'?' Новые участники получат эту роль при входе. Магия останется выключенной.':''}</p>`,kind,'Вернуть роль')
      dialog.querySelector('form').dataset.target=id
      return
    }
    const removing=kind==='roleDelete'
    const name=removing?roleOf(server,id)?.name:users.get(Number(id))?.name
    if(!name) return dialog.close()
    const prompt=removing?'Удалить роль?':'Исключить участника?'
    const detail=removing?`Роль исчезнет из списка. Её участники останутся без роли и смогут только читать открытые чаты.${id==='member'?' Новые участники тоже будут без роли. Магия отключится.':''}`:
      `Доступ к «${escape(server.name)}» будет закрыт. Вернуться можно по действующему приглашению.`
    modal(prompt,`<strong class="role-target">${escape(name)}</strong><p>${detail}</p>`,kind,removing?'Удалить роль':'Исключить с сервера')
    const form=dialog.querySelector('form')
    form.dataset.target=id
    form.querySelector('.primary').classList.add('danger')
  }

  function info(id) {
    const {server,users,inVoice}=context()
    const m=server.members.find(m=>m.id===id)
    const connected=inVoice(id)
    return {m,connected,key:JSON.stringify([m,server.roles,connected,users.get(id)])}
  }

  function member(id,keep,inVoice=false) {
    const {server,users}=context()
    const {m,connected,key}=info(id)
    if(!users.has(id)) return dialog.close()
    signature=key
    const muted=m?[inVoice&&connected&&m.voiceMuted?'Голос отключён':'',m.textMuted?'Чат отключён':''].filter(Boolean).join(' · '):''
    const tag=m?roleName(server,m.role):'Покинул сервер'
    const user=users.get(id)
    const profile=`<div class="card-cover">${cards.badge(user)}</div><section class="member-card" data-server="${server.id}" data-user="${id}" data-voice="${inVoice}">
      ${avatar(id,true)}<div><strong>${escape(user.name)}</strong>
      <small>${cards.statusLabel(user)} · ${escape(tag)}</small>${muted?`<small class="danger">${muted}</small>`:''}</div></section>
      ${user.bio?`<p class="about">${escape(user.bio)}</p>`:''}`
    const roles=server.roles?.filter(r=>r.assignable)||[]
    const assign=m?.canAssign && roles.length>0
    const selected=roles.some(r=>r.id===keep)?keep:m?.role
    const picker=assign?`<label>Роль на сервере<select name="role" aria-describedby="rolePreview">${roles.map(r=>
      `<option value="${r.id}" ${r.id===selected?'selected':''}>${escape(r.name)}</option>`).join('')}</select></label>
      <output id="rolePreview" hidden></output>`:''
    modal('Участник',profile+picker,assign?'role':'','Сохранить роль')
    cards.mount(dialog.querySelector('.card-cover'),'user',user).catch(()=>{})
    cards.decorate()
    if(assign) {
      const form=dialog.querySelector('form')
      form.dataset.user=id
      const select=form.querySelector('select'), preview=form.querySelector('#rolePreview')
      select.onchange=()=>{
        const role=roleOf(server,select.value)
        form.pendingRole=select.value===m.role?null:choiceKey(server,m,role)
        form.querySelector('.primary').hidden=preview.hidden=!form.pendingRole
        preview.textContent=form.pendingRole?summary(role):''
        preview.classList.remove('changed')
      }
      select.onchange()
    }
    if(!m) return
    const toggle=(action,pressed,symbol,off,on)=>`<button class="secondary" data-action="${action}" data-id="${id}" aria-pressed="${pressed}">
      ${icon(symbol,17)}${pressed?on:off}</button>`
    const controls=m.canMute?`<div class="mute-actions">
      ${inVoice&&connected?toggle('muteVoice',m.voiceMuted,'muted','Мут голоса','Вернуть голос'):''}
      ${toggle('muteText',m.textMuted,'chatOff','Мут чата','Вернуть чат')}
    </div>`:''
    const kick=m.canKick?`${inVoice&&connected?`<button class="row" data-action="disconnect" data-id="${id}">${icon('phone',18)}Отключить от голоса</button>`:''}
      <button class="row danger" data-action="kick" data-id="${id}">${icon('removeUser',18)}Исключить с сервера</button>`:''
    dialog.insertAdjacentHTML('beforeend',controls||kick?
      `<section class="moderation">${controls}${kick}<div class="dialog-error" role="alert"></div></section>`:
      `<button class="row role-more" data-action="roles">${icon('shield',18)}Роли и права${icon('right',16)}</button>`)
  }

  function sync() {
    if(!dialog.open) return
    const {server}=context()
    if(dialog.querySelector('.role-list')) {
      if(signature===listKey(server)) return
      const {action,id}=document.activeElement.dataset
      const scroll=dialog.scrollTop
      list()
      dialog.scrollTop=scroll
      const previous=[...dialog.querySelectorAll('button[data-action]')].find(button=>
        button.dataset.action===action && button.dataset.id===id)
      previous?.focus({preventScroll:true})
      return
    }
    const card=dialog.querySelector('.member-card')
    if(!card) return
    if(Number(card.dataset.server)!==server.id) return dialog.close()
    const id=Number(card.dataset.user)
    const {m,key}=info(id)
    if(key===signature) return
    const select=dialog.querySelector('select[name=role]')
    // Keep edits across presence and mute updates, but not after a different
    // assignment or a change to the permissions being granted.
    const pending=select?.form.pendingRole
    const changed=pending && pending!==choiceKey(server,m,roleOf(server,select.value))
    const active=dialog.querySelector(':focus')
    const focus=active?.dataset.action
    const field=active?.matches('select[name=role]')?'select[name=role]':
      active?.matches('#edit .primary')?'#edit .primary':null
    const scroll=dialog.scrollTop
    member(id,pending && !changed?select.value:undefined,card.dataset.voice==='true')
    const preview=dialog.querySelector('#rolePreview')
    if(changed && preview && select.value!==m?.role) {
      preview.hidden=false
      preview.classList.add('changed')
      preview.textContent='Роль или её права изменились. Выберите роль заново.'
    }
    dialog.scrollTop=scroll
    if(field) (dialog.querySelector(field+':not([hidden])')||dialog.querySelector('select[name=role]'))?.focus()
    if(focus) dialog.querySelector(`[data-action="${focus}"]`)?.focus()
  }

  async function moderate(button) {
    const {action,id}=button.dataset
    const panel=button.closest('.moderation')||button
    const {server}=context()
    const user=Number(id)
    if(panel.dataset.pending) return
    panel.dataset.pending='1'
    button.disabled=true
    try {
      if(action==='disconnect') await api('disconnect',server.id,user)
      else await api('mute',server.id,user,action==='muteVoice'?'voice':'text',button.getAttribute('aria-pressed')==='true'?'0':'1')
      await refresh()
    } catch(error) {
      if(panel.isConnected && dialog.open) panel.querySelector('[role=alert]').textContent=error.message
      else notify(error.message)
    } finally {delete panel.dataset.pending;button.disabled=false}
  }

  async function submit(form,data) {
    const {server}=context()
    const {type,target,user,role}=form.dataset
    if(type==='role') {
      const m=server.members.find(row=>row.id===Number(user))
      const next=roleOf(server,data.get('role'))
      if(!form.pendingRole || form.pendingRole!==choiceKey(server,m,next))
        throw Error('Роль или её права изменились. Выберите роль заново.')
      await api('role',server.id,user,next.id)
    }
    if(type==='kick') await api('kick',server.id,target)
    if(type==='roleDelete') await api('role_delete',server.id,target)
    if(type==='roleRestore') await api('role_restore',server.id,target)
    if(type==='roleSave'||type==='roleColor') {
      const {color}=form.dataset
      let id=role
      if(type==='roleSave') {
        const result=await api('role_save',server.id,role,data.get('name').trim(),data.getAll('permission').join(','))
        id=result.id
        form.dataset.role=id
      }
      if(color!==undefined && color!==form.originalColor && color!==(roleOf(server,id)?.color||''))
        await api('role_color',server.id,id,color)
    }
    const showList=type==='roleColor'||type==='roleSave'||type==='roleDelete'||type==='roleRestore'
    if(!showList && form.isConnected) dialog.close()
    await refresh()
    if(showList && dialog.open && form.isConnected && server.id===context().server?.id) list()
  }

  return {list,editor,member,confirm,moderate,submit,sync}
}
