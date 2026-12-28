// Карточки участников рядом с сообщением.
import {icon} from './icons.js'

export function memberPreview({context,cards,avatar,paintAvatars,escape,api,refresh,notify,action}) {
  const box=document.createElement('section')
  box.id='peek'
  box.hidden=true
  box.setAttribute('role','dialog')
  document.body.append(box)
  let panel,stamp
  const clamp=(n,max)=>Math.max(8,Math.min(n,max-8))
  const dot='<i class="role-dot"></i>'
  const dismiss=`<button class="peek-close" aria-label="Закрыть" data-close>${icon('close',17)}</button>`
  const role=(server,id)=>server.roles.find(r=>r.id===id)
  const label=(title,back=false)=>`<header>${back?`<button data-back aria-label="Назад">${icon('back',17)}</button>`:''}
    <strong class="cut">${escape(title)}</strong>${dismiss}</header>`

  function close(focus=false) {
    if(!panel) return
    const node=panel.node
    panel=null
    box.hidden=true
    box.replaceChildren()
    node.removeAttribute('aria-expanded')
    if(focus && node.isConnected) node.focus({preventScroll:true})
  }
  function open(id,node,mode='profile') {
    const same=panel?.node===node
    close()
    if(same || !node?.isConnected) return
    const {server,channel}=context()
    panel={node,id,mode,server:server.id,channel:channel.id}
    node.setAttribute('aria-expanded','true')
    sync(true)
  }
  function position() {
    if(panel.node.isConnected) panel.bounds=panel.node.getBoundingClientRect()
    const {left,right,top,bottom}=panel.bounds
    const composer=document.getElementById('composer')
    const edge=!composer.hidden && innerWidth<640?composer.getBoundingClientRect().top:innerHeight
    const limit=edge>200?edge:innerHeight
    box.style.maxHeight=(limit-16)+'px'
    const w=box.offsetWidth,h=box.offsetHeight
    const x=right+12+w+8<=innerWidth?right+12:left-w-12
    const overlaps=x<8 && right+w+20>innerWidth
    const y=overlaps?(bottom+12+h+8<=limit?bottom+12:top-h-12):top-18
    box.style.left=clamp(x,innerWidth-w)+'px'
    box.style.top=clamp(y,limit-h)+'px'
  }
  function list(server,users,group) {
    const rows=server.members.filter(m=>m.role===group.id)
    rows.sort((a,b)=>Number(users.get(b.id).online)-Number(users.get(a.id).online)||
      users.get(a.id).name.localeCompare(users.get(b.id).name,'ru'))
    return label('@'+group.name+' · '+rows.length)+`<div class="peek-list">${rows.map(({id})=>
      `<button data-person="${id}" class="row">${avatar(id,true)}<span class="cut">${escape(users.get(id).name)}</span>${icon('right',15)}</button>`
    ).join('')||'<p>У роли пока нет участников</p>'}</div>`
  }
  function choices(server,m,u) {
    const next=role(server,panel.choice)
    if(next?.assignable) {
      return label(u.name,true)+`<div class="grant">
        <strong>Назначить роль «${escape(next.name)}»?</strong>
        <small>${next.id==='admin'?'Участник получит права администратора.':'Роль даёт дополнительные права на сервере.'}</small>
        <button class="primary" data-approve>Назначить</button></div>`
    }
    return label(u.name,true)+`<div class="peek-list" role="group" aria-label="Назначить роль">
      ${server.roles.filter(r=>r.assignable).map(r=>`<button data-pick="${r.id}" data-tone="${r.id}" class="row"
        aria-pressed="${r.id===m.role}">${dot}<span class="cut">${escape(r.name)}</span>${r.id===m.role?icon('check',16):''}</button>`).join('')}</div>`
  }
  function profile(server,m,u,own,write) {
    const r=m&&role(server,m.role)
    const tag=r?`<span class="peek-tag" data-tone="${r.id}">${dot}<span class="cut">${escape(r.name)}</span></span>`:''
    return `<div class="peek-content"><div class="card-cover">
      ${panel.group?'<button data-back aria-label="К участникам роли">'+icon('back',17)+'</button>':''}${dismiss}${cards.badge(u)}</div>
      <div class="peek-body">
        <div class="peek-intro">${avatar(u.id,true)}${tag}</div>
        <strong class="peek-name" data-tone="${r?.id||''}" dir="auto">${escape(u.name)}</strong>
        <small>${m?cards.statusLabel(u):'Покинул сервер'} · №${u.id}</small>
        ${u.bio?`<p dir="auto">${escape(u.bio)}</p>`:''}</div></div>
        <div class="peek-tools">${own?`<button data-action="profile">${icon('pencil',16)}Изменить профиль</button>`:
          (m&&write?`<button data-action="mention" data-id="${u.id}">${icon('mention',17)}Упомянуть</button>`:'')+
          (m?.canAssign?`<button data-assign>${icon('shield',16)}Роль</button>`:'')+
          (m?`<button data-action="member" data-id="${u.id}" title="Профиль и действия" aria-label="Профиль и действия">${icon('right',18)}</button>`:'')}
        </div>`
  }
  function sync(force=false) {
    if(!panel) return
    const {state,server,channel,rights,users}=context()
    const {id,mode}=panel
    if(panel.server!==server?.id || panel.channel!==channel?.id) return close()
    // A rename or reaction can replace the source row while the card is open.
    if(!panel.node.isConnected) {
      const source=panel.node
      const message=source.closest('[data-message]')
      const root=message?document.querySelector('#messages [data-message="'+message.dataset.message+'"]'):document
      const selector=source.matches('.mention')?'.mention':source.matches('.author-face')?'.author-face':
        source.matches('.listener')?'.listener':source.matches('.member')?'.member':'.meta [data-action=member]'
      const next=root && [...root.querySelectorAll(selector)].find(el=>el.dataset.id===source.dataset.id)
      if(!next) return close()
      panel.node=next
      next.setAttribute('aria-expanded','true')
      position()
    }
    if(panel.saving) return
    const group=mode==='group' && role(server,id)
    const u=users.get(id),m=server.members.find(p=>p.id===id)
    if(mode==='group'?!group:!u || (mode==='assign' && !m?.canAssign)) return close()
    const info=u=>[u.id,u.name,u.status,u.online,!!u.avatar,u.banner,u.bio]
    const next=JSON.stringify(group?[group,server.members.filter(p=>p.role===id).map(p=>info(users.get(p.id)))]:
      [mode,m,info(u),server.roles,rights.write])
    if(!force && stamp===next) return
    if(!force && mode==='assign') panel.choice=null
    const active=!force && box.contains(document.activeElement) && document.activeElement
    const scroll=!force && box.querySelector('.peek-content,.peek-list')?.scrollTop
    stamp=next
    box.dataset.view=mode
    box.setAttribute('aria-label',group?group.name:u.name)
    box.innerHTML=group?list(server,users,group):mode==='assign'?choices(server,m,u):profile(server,m,u,id===state.me,rights.write)
    for(const node of box.querySelectorAll('[data-tone]')) {
      const color=role(server,node.dataset.tone)?.color
      if(/^#[a-f0-9]{6}$/i.test(color)) node.style.color=color
    }
    if(mode==='profile') cards.mount(box.querySelector('.card-cover'),'user',u).catch(()=>{})
    paintAvatars(box)
    box.hidden=false
    position()
    if(scroll) box.querySelector('.peek-content,.peek-list').scrollTop=scroll
    if(force || active) {
      const previous=active && [...box.querySelectorAll('button')].find(b=>
        ['person','pick','action','assign','close','back'].some(k=>k in active.dataset && active.dataset[k]===b.dataset[k]))
      const first=previous||box.querySelector('[aria-pressed=true],[data-approve],.peek-tools button,.peek-list button[data-person]')||box.querySelector('button')
      first.focus({preventScroll:true})
      if(mode!=='profile') first.scrollIntoView({block:'nearest'})
    }
  }
  async function pick(value,confirmed) {
    const {server}=context(),{id}=panel
    const m=server.members.find(p=>p.id===id),r=role(server,value)
    if(!m?.canAssign || !r?.assignable || server.id!==panel.server || value===m.role) return close(true)
    if(!confirmed && (value==='admin'||r.permissions.some(key=>['kick','mute','channels','private','avatar'].includes(key)))) {
      panel.choice=value
      return sync(true)
    }
    const current=panel
    current.saving=true
    box.querySelectorAll('button:not([data-close])').forEach(b=>b.disabled=true)
    try {
      await api('role',server.id,id,value)
      if(panel===current) close(true)
      await refresh()
      notify('Роль «'+r.name+'» назначена')
    } catch(e) {
      if(panel===current) {current.saving=false;sync(true)}
      notify(e.message)
    }
  }
  box.addEventListener('click',e=>{
    e.stopPropagation()
    const b=e.target.closest('button')
    if(!b||!panel) return
    const d=b.dataset
    if('close' in d) return close(true)
    if(panel.saving) return
    if(d.action) {close(true);return action(b).catch(e=>notify(e.message))}
    if(d.pick) return pick(d.pick,false)
    if('approve' in d) return pick(panel.choice,true)
    if('back' in d) {
      if(panel.choice) panel.choice=null
      else if(panel.mode==='profile' && panel.group) {
        const person=panel.id
        panel.id=panel.group
        panel.mode='group'
        sync(true)
        return box.querySelector('[data-person="'+person+'"]')?.focus()
      }
      else panel.mode='profile'
    } else if('assign' in d) panel.mode='assign'
    else if(d.person) {panel.group=panel.id;panel.id=Number(d.person);panel.mode='profile'}
    sync(true)
  })
  box.addEventListener('keydown',e=>{
    if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return
    const options=[...box.querySelectorAll('.peek-list button')]
    if(!options.length) return
    e.preventDefault()
    const i=options.indexOf(document.activeElement)
    options[e.key==='Home'?0:e.key==='End'?options.length-1:(i+options.length+(e.key==='ArrowDown'?1:-1))%options.length].focus()
  })
  document.addEventListener('keydown',e=>{
    if(panel && e.key==='Escape') {e.preventDefault();e.stopPropagation();close(true)}
  },true)
  document.addEventListener('pointerdown',e=>{
    if(panel && !box.contains(e.target) && (e.button!==0 || !panel.node.contains(e.target))) close()
  },true)
  document.addEventListener('focusin',e=>{
    if(panel && !box.contains(e.target) && !panel.node.contains(e.target)) close()
  })
  document.addEventListener('scroll',e=>{if(panel && e.target.contains(panel.node)) close()},true)
  window.addEventListener('resize',()=>{
    if(!panel) return
    if(!panel.node.getClientRects().length) close()
    else position()
  })
  return {open,close,sync}
}
