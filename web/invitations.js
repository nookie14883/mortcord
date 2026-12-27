import {icon} from './icons.js'
import {inviteLink,parseInvite,ticket} from './sealed.js'
import {randomHex} from './profile.js'

export function invitationsUI({dialog,modal,context,api,refresh,notify,escape}) {
  const $=s=>dialog.querySelector(s)
  const codes=new WeakMap()
  const sent=new Set()
  const bridge=window.chrome?.webview
  let queued, copyTimer, copyRequest=0

  function clearCopy() {
    clearTimeout(copyTimer)
    const old=$('.invite-code .copied')
    if(old) {
      old.classList.remove('copied')
      old.setAttribute('aria-label','Скопировать ссылку')
      old.innerHTML=icon('copy',16)+'Копировать'
    }
  }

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
          <input readonly aria-label="${ring?'Идентификатор ссылки':'Ссылка на сервер'}" value="${escape(ring?code.slice(0,6)+' / '+host:inviteLink(code))}">
          <button data-action="copy" aria-live="polite" aria-label="Скопировать ссылку">${icon('copy',16)}Копировать</button>
        </div>
        <small class="invite-manual" role="status" hidden>Ссылка выделена. Нажмите Ctrl+C, чтобы скопировать.</small>
        <footer><span>${once?'На одного':'Для всех'} · ${expires?'До '+new Date(expires*1000).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'}):'Бессрочно'}</span>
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
    clearCopy()
    const request=++copyRequest
    const current=()=>request===copyRequest && button.isConnected && dialog.open
    const full=ring?client.api+'#join/'+ring.invite(server.id,code).split('#')[1]:inviteLink(code)
    try {
      await navigator.clipboard.writeText(full)
      if(!current()) return
      button.classList.add('copied')
      button.setAttribute('aria-label','Ссылка скопирована')
      button.innerHTML=icon('check',16)+'Скопировано'
      copyTimer=setTimeout(clearCopy,2200)
    } catch {
      if(!current()) return
      const field=button.parentElement.querySelector('input')
      const hint=button.closest('article').querySelector('.invite-manual')
      hint.hidden=false
      field.value=full
      field.onblur=()=>{field.value=field.defaultValue;hint.hidden=true}
      field.focus({preventScroll:true})
      field.select()
      hint.scrollIntoView({block:'nearest'})
    }
  }
  async function change(button) {
    if(button.dataset.action==='copy') return copy(button)
    const {server,ring}=context()
    const create=button.dataset.action==='newInvite'
    const code=create?randomHex(16):codes.get(button)
    if(!code) return
    const panel=$('.invites')
    const index=[...panel.querySelectorAll('[data-action=revoke]')].indexOf(button)
    const actions=panel.querySelectorAll('button')
    ++copyRequest
    clearCopy()
    for(const action of actions) action.disabled=true
    try {
      if(create && ring) ring.invite(server.id,code)
      if(create) await api($('#singleInvite').checked?'invite_once':'invite',server.id,code,$('#inviteTTL').value)
      else await api('revoke',server.id,code)
      await refresh()
      if(!dialog.open || $('.invites')!==panel || context().server?.id!==server.id) return
      show(code)
      const links=dialog.querySelectorAll('.invite-code [data-action=copy]')
      const target=links[create?0:Math.min(index,links.length-1)] || $('[data-action=newInvite]')
      target.focus({preventScroll:true})
      ;(target.closest('article') || target).scrollIntoView({block:'nearest'})
      if(create && ring && codes.get(target)===code) await copy(target)
    } catch(err) {
      if(!dialog.open || $('.invites')!==panel) return
      for(const action of actions) action.disabled=false
      button.focus({preventScroll:true})
      const error=$('.dialog-error')
      error.textContent=err.message
      error.scrollIntoView({block:'nearest'})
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
  bridge?.addEventListener('message',({data})=>{
    if(typeof data!=='string') return
    if(data.startsWith('invite:mortcord://join/#')) {
      try {parseInvite(data.slice(7),true)} catch {return}
      queued=data.slice(7)
      pending()
    }
    if(data==='invites:error') notify('Не удалось настроить ссылки. Вставьте приглашение в «Войти на сервер».')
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
  return {show,change,pending,grant,find,
    ready(){bridge?.postMessage('invites:enable');bridge?.postMessage('invites:ready')}}
}
