import {icon} from './icons.js'
import {inviteLink,parseInvite,ticket} from './sealed.js'
import {randomHex} from './profile.js'

export function invitationsUI({dialog,modal,context,api,refresh,notify,escape}) {
  const $=s=>dialog.querySelector(s)
  const codes=new WeakMap()
  const sent=new Set()
  const bridge=window.chrome?.webview
  let queued,registration='disabled'

  function show(fresh) {
    const {server,ring,client}=context()
    const ttl=$('#inviteTTL')?.value??'604800'
    const single=$('#singleInvite')?.checked??!!ring
    const active=server.invites.slice().sort((a,b)=>(b.code===fresh)-(a.code===fresh)||b.expires-a.expires)
    const host=ring?new URL(client.api).host:''
    modal('Пригласить друзей',`<div class="invites">
      <div class="invite-server">${icon('invite',20)}<strong class="cut">${escape(server.name)}</strong></div>
      <label class="expires">Срок действия<select id="inviteTTL">
        <option value="3600">1 час</option><option value="86400">24 часа</option>
        <option value="604800">7 дней</option><option value="2592000">30 дней</option>
        <option value="0">Бессрочно</option>
      </select></label>
      <label class="once">Одноразовая ссылка<input type="checkbox" id="singleInvite" ${single?'checked':''}></label>
      <button class="primary" data-action="newInvite">${icon('link',18)}${ring?'Создать и скопировать':'Создать ссылку'}</button>
      <p role="alert" class="dialog-error"></p>
      <small>${ring?'Ссылка содержит ключ переписки. Передайте её лично.':'Эта ссылка работает на одном компьютере.'}</small>
      ${active.length?`<h3>Активные ссылки · ${active.length}</h3>`:''}
      ${active.map(({code,expires,once})=>`<article>
        <div class="invite-code">
          <input readonly aria-label="Ссылка на сервер" value="${escape(ring?host+' / '+code.slice(0,6):inviteLink(code))}">
          <button data-action="copy" aria-label="Скопировать ссылку">${icon('copy',16)}Копировать</button>
        </div><footer><span>${once?'На одного':'Для всех'} · ${expires?'До '+new Date(expires*1000).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'}):'Бессрочно'}</span>
          <button data-action="revoke">Отозвать</button></footer>
      </article>`).join('')}
    </div>`)
    $('#inviteTTL').value=ttl
    dialog.querySelectorAll('article').forEach((row,i)=>{
      for(const b of row.querySelectorAll('button')) codes.set(b,active[i].code)
    })
  }
  async function copy(button) {
    const {server,ring,client,rights}=context()
    const code=codes.get(button)
    if(!code || !rights.allowed('invite') || !server.invites.some(t=>t.code===code)) return show()
    const full=ring?client.api+'#join/'+ring.invite(server.id,code).split('#')[1]:inviteLink(code)
    try { await navigator.clipboard.writeText(full); button.innerHTML=icon('check',16)+'Скопировано' }
    catch {
      if(!button.isConnected||!dialog.open) return
      const field=button.parentElement.querySelector('input')
      field.value=full
      field.onblur=()=>{field.value=field.defaultValue}
      field.select()
    }
  }
  async function change(button) {
    if(button.dataset.action==='copy') return copy(button)
    const {server,ring}=context()
    const create=button.dataset.action==='newInvite'
    const code=create?randomHex(16):codes.get(button)
    if(!code) return
    button.disabled=true
    try {
      if(create && ring) ring.invite(server.id,code)
      if(create) await api($('#singleInvite').checked?'invite_once':'invite',server.id,code,$('#inviteTTL').value)
      else await api('revoke',server.id,code)
      await refresh()
      if(!dialog.open || !$('.invites') || context().server?.id!==server.id) return
      show(code)
      const first=$('[data-action=copy]')
      if(create && ring && codes.get(first)===code) await copy(first)
    } catch(err) {
      if($('.dialog-error')) $('.dialog-error').textContent=err.message
      button.disabled=false
    }
  }
  function pending() {
    const {state,ring}=context()
    if(!queued || !ring || !state?.me || state.needsName || dialog.open) return
    const link=queued
    queued=null
    modal('Войти на сервер?',`<p>Вы открыли приглашение из браузера. После входа участники увидят ваш ник и аватар.</p>`,'join','Войти')
    $('#edit').invitation=parseInvite(link,true)
  }
  function sync() {
    const button=$('[data-action=inviteHandler]')
    if(!button) return
    button.setAttribute('aria-pressed',String(registration==='enabled'))
    button.querySelector('small').textContent=registration==='enabled'?'Вкл.':'Выкл.'
  }
  bridge?.addEventListener('message',({data})=>{
    if(typeof data!=='string') return
    if(data.startsWith('invite:mortcord://join/#')) {
      try {parseInvite(data.slice(7),true)} catch {return}
      queued=data.slice(7)
      pending()
    }
    if(data.startsWith('invites:')) {
      registration=data.slice(8)
      sync()
      if(['conflict','error'].includes(registration)) {
        const msg=registration==='conflict'?'Ссылки уже открывает другая копия Mortcord.':'Не удалось настроить открытие ссылок.'
        if($('#error')) $('#error').textContent=msg
        else notify(msg)
      }
    }
    if(data==='open:error') notify('Не удалось запустить браузер.')
  })

  // Принимать заявки могут только люди, уже находящиеся в открытом канале.
  function grant() {
    const {state,voice,ring}=context()
    if(!ring || !voice.session || !state.magicRequests?.length) return sent.clear()
    const active=new Set(state.magicRequests.map(r=>r.key))
    for(const key of sent) if(!active.has(key)) sent.delete(key)
    const session=voice.session
    for(const r of state.magicRequests) {
      const s=state.servers.find(s=>s.id===r.server)
      if(!s || s.magic!==r.channel || voice.channelId!==r.channel || sent.has(r.key)) continue
      sent.add(r.key)
      ring.grant(r.server,r.user,r.key).then(envelope=>{
        if(voice.session===session && sent.has(r.key)) return api('magic_grant',session,r.user,r.key,envelope)
      }).catch(()=>sent.delete(r.key))
    }
  }

  async function find() {
    const {state,ring}=context()
    const pair=ring?await ticket():{pub:'local'}
    await api('magic_seek',pair.pub)
    const end=Date.now()+14000
    let retried=false
    let result
    do {
      if(result?.pending) await new Promise(resolve=>setTimeout(resolve,450))
      try { result=await api('magic_join',pair.pub) }
      catch(error) {
        // Если ответ потерялся после вступления, забираем ключ по той же заявке.
        if(retried || !(error instanceof TypeError || error.name==='TimeoutError')) throw error
        retried=true
        result={pending:true}
        continue
      }
      if(!result.pending) {
        if(![result.channel,result.id].every(n=>Number.isSafeInteger(n)&&n>0)) throw new Error('Комната недоступна.')
        if(ring) await ring.receive(result.id,state.me,pair,result.envelope)
        return result
      }
    } while(Date.now()<end)
    throw new Error('Собеседники не ответили. Повторите поиск.')
  }
  return {show,change,pending,grant,find,sync,
    ready(){bridge?.postMessage('invites:ready');bridge?.postMessage('invites:status')},
    toggle(){bridge?.postMessage(registration==='enabled'?'invites:disable':'invites:enable')}}
}
