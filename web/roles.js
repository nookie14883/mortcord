import {icon} from './icons.js'

const permissions = [
  ['write','Сообщения, файлы и реакции','chat'],
  ['voice','Голосовые каналы','volume'],
  ['private','Доступ к закрытым каналам','lock'],
  ['channels','Настройка каналов и разделов','hash'],
  ['avatar','Аватар сервера','image'],
  ['invite','Создание и отзыв приглашений','invite'],
  ['mute','Мут голоса и чата','muted'],
  ['kick','Отключение и исключение участников','removeUser']
]
const systemNames={owner:'Владелец',admin:'Админ',moderator:'Модератор',member:'Участник',guest:'Гость'}
const glyph=id=>({owner:'crown',admin:'shield',moderator:'shield',member:'people',guest:'people'})[id]||'star'
const roleOf=(server,id)=>server.roles?.find(r=>r.id===id)
export const roleName=(server,id)=>roleOf(server,id)?.name||systemNames[id]||'Участник'

export function access(server,me) {
  const member=server.members.find(m=>m.id===me)
  const role=roleOf(server,member.role)
  // Во время обновления старый сервер может ещё не прислать список прав.
  const allowed=key=>role?role.permissions.includes(key):
    (key==='write'||key==='voice') && ['owner','admin','member'].includes(member.role)
  return {member,allowed,write:allowed('write')&&!member.textMuted}
}

export function roleControls({context,dialog,modal,avatar,escape,api,refresh,notify}) {
  const back=`<button type="button" class="role-back" data-action="roles">${icon('back',16)}Все роли</button>`
  let signature
  function list() {
    const {server,me}=context()
    if(!server.roles) return modal('Роли и права','<p>Дождитесь обновления службы Mortcord.</p>')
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
  }

  function editor(id='') {
    const {server,me}=context()
    const role=roleOf(server,id)
    if(id && !role) return list()
    const value=role?.permissions||['write','voice']
    const canEdit=me.role==='owner' && (!id || role.custom)
    if(!canEdit) {
      if(!role) return list()
      const extra=role.id==='owner'?'Создание и назначение ролей, передача сервера':
        role.id==='admin'?'Назначение ролей ниже админа':''
      const rows=permissions.filter(([key])=>value.includes(key)).map(([,label])=>label)
      if(extra) rows.push(extra)
      modal(role.name,back+`<div class="role-read">${['Чтение открытых чатов',...rows].map(text=>
        `<div>${icon('check',16)}${text}</div>`).join('')}</div>`+
        (role.canDelete?`<button type="button" class="role-delete danger" data-action="deleteRole" data-id="${id}">${icon('trash',16)}Удалить роль</button>`:''))
      return
    }
    const count=id && server.members.filter(m=>m.role===id).length
    const rights=permissions.map(([key,label,symbol])=>`<label class="role-check">
      ${icon(symbol,17)}<span>${label}</span>
      <input type="checkbox" name="permission" value="${key}" ${value.includes(key)?'checked':''}></label>`).join('')
    modal(id?'Настроить роль':'Новая роль',back+
      `<label>Название<input name="name" autocomplete="off" placeholder="Например, Организатор" value="${escape(role?.name||'')}" required maxlength="32" autofocus></label>
      <fieldset class="permissions"><legend>Права на сервере</legend>${rights}</fieldset>
      <small class="role-note">Читать открытые чаты могут все. Модерация действует только на участников и гостей.</small>
      ${id && (!count || role.canDelete)?`<button type="button" class="role-delete danger" data-action="deleteRole" data-id="${id}">${icon('trash',16)}Удалить роль</button>`:''}`,
      'roleSave',id?'Сохранить права':'Создать роль')
    dialog.querySelector('form').dataset.role=id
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
    return {m,connected,key:JSON.stringify([m,server.roles,connected,users.get(id)?.name])}
  }

  function member(id,keep) {
    const {server,users}=context()
    const {m,connected,key}=info(id)
    if(!users.has(id)) return dialog.close()
    signature=key
    const muted=m?[m.voiceMuted?'Голос отключён':'',m.textMuted?'Чат отключён':''].filter(Boolean).join(' · '):''
    const tag=m?roleName(server,m.role):'Покинул сервер'
    const profile=`<section class="member-card" data-user="${id}">
      ${avatar(id,true)}<div><strong>${escape(users.get(id).name)}</strong>
      <small>${escape(tag)} · №${id}</small>${muted?`<small class="danger">${muted}</small>`:''}</div></section>`
    const roles=server.roles?.filter(r=>r.assignable)||[]
    const assign=m?.canAssign && roles.length>0
    const selected=roles.some(r=>r.id===keep)?keep:m?.role
    const picker=assign?`<label>Роль на сервере<select name="role">${roles.map(r=>
      `<option value="${r.id}" ${r.id===selected?'selected':''}>${escape(r.name)}</option>`).join('')}</select></label>`:''
    modal('Участник',profile+picker,assign?'role':'','Сохранить роль')
    if(assign) {
      const form=dialog.querySelector('form')
      form.dataset.user=id
      const select=form.querySelector('select')
      select.onchange=()=>{form.querySelector('.primary').hidden=select.value===m.role}
      select.onchange()
    }
    if(!m) return
    const toggle=(action,pressed,symbol,off,on)=>`<button class="secondary" data-action="${action}" data-id="${id}" aria-pressed="${pressed}">
      ${icon(symbol,17)}${pressed?on:off}</button>`
    const controls=m.canMute?`<div class="mute-actions">
      ${toggle('muteVoice',m.voiceMuted,'muted','Мут голоса','Вернуть голос')}
      ${toggle('muteText',m.textMuted,'chatOff','Мут чата','Вернуть чат')}
    </div>`:''
    const kick=m.canKick?`${connected?`<button class="row" data-action="disconnect" data-id="${id}">${icon('phone',18)}Отключить от голоса</button>`:''}
      <button class="row danger" data-action="kick" data-id="${id}">${icon('removeUser',18)}Исключить с сервера</button>`:''
    dialog.insertAdjacentHTML('beforeend',controls||kick?
      `<section class="moderation">${controls}${kick}<div class="dialog-error" role="alert"></div></section>`:
      `<button class="row role-more" data-action="roles">${icon('shield',18)}Роли и права${icon('right',16)}</button>`)
  }

  function sync() {
    if(!dialog.open) return
    const card=dialog.querySelector('.member-card')
    if(!card) return
    const id=Number(card.dataset.user)
    if(info(id).key===signature) return
    const select=dialog.querySelector('select[name=role]')
    const focus=dialog.querySelector(':focus')?.dataset.action
    member(id,select && !dialog.querySelector('#edit .primary').hidden?select.value:undefined)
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
    if(type==='role') await api('role',server.id,user,data.get('role'))
    if(type==='kick') await api('kick',server.id,target)
    if(type==='roleDelete') await api('role_delete',server.id,target)
    if(type==='roleRestore') await api('role_restore',server.id,target)
    if(type==='roleSave') await api('role_save',server.id,role,data.get('name').trim(),data.getAll('permission').join(','))
    const showList=type==='roleSave'||type==='roleDelete'||type==='roleRestore'
    if(!showList && form.isConnected) dialog.close()
    await refresh()
    if(showList && dialog.open && form.isConnected && server.id===context().server?.id) list()
  }

  return {list,editor,member,confirm,moderate,submit,sync}
}
