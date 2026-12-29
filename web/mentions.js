import {icon} from './icons.js'

// Идентификаторы находятся только в тексте сообщения, до его шифрования.
const token=/<@([1-9]\d{0,15}|&(?:owner|admin|moderator|member|guest|none|r[1-9]\d{0,15}))>/g
const lower=s=>s.toLocaleLowerCase('ru')
const boundary=/[\s([{"'«.,:;!?—]/
const continues=ch=>/[\p{L}\p{N}_#]/u.test(ch||'')
const personal=(id,me,role)=>me!=null && (id===String(me)||id==='&'+role)
const directMention='Упоминание'

// Only encoded IDs count. Names can change or be shared by several members.
export function addressedTo(text,me,role) {
  if(!text.includes('<@') || /^(?:mc-reply-1:\d+\n)?mc-file-1:/.test(text))return ''
  let group=false
  for(const [,id] of text.matchAll(token)) {
    if(id===String(me))return directMention
    if(id==='&'+role)group=true
  }
  return group?'Роль':''
}

export function directory(server,users) {
  const people=server.members.map(m=>({
    id:String(m.id),name:users.get(m.id).name,
    hint:server.roles.find(r=>r.id===m.role)?.name||'Участник'
  }))
  const roles=server.roles.map(r=>({
    id:'&'+r.id,name:r.name,hint:'Роль · '+server.members.filter(m=>m.role===r.id).length
  }))
  const choices=[...people,...roles]
  const counts=new Map()
  for(const entry of choices) {
    entry.folded=lower(entry.name)
    counts.set(entry.folded,(counts.get(entry.folded)||0)+1)
  }
  for(const entry of choices) {
    const duplicate=counts.get(entry.folded)>1
    entry.label='@'+entry.name+(duplicate?'#'+(entry.id.startsWith('&')?'роль':entry.id):'')
  }
  return new Map(choices.map(entry=>[entry.id,entry]))
}

// Обрабатываем только обычный текст, отдельно от HTML, файлов и приглашений.
export function mentionText(text,entries,me,role,format) {
  return text.split(token).map((part,i)=>{
    if(i%2===0) return format?format(part):part
    const entry=entries.get(part)
    const group=part.startsWith('&')
    const name=entry?.name||(group?'Удалённая роль':'Участник №'+part)
    if(!format) return '@'+name
    const mine=personal(part,me,role)
    const attrs=group?`data-role="${part.slice(1)}"`:`data-person="${part}" title="Участник №${part}"`
    const body=format('@'+name)
    if(!entry) return `<span class="mention" ${attrs}>${body}</span>`
    return `<button class="mention${mine?' mine':''}" data-action="${group?'roleMembers':'member'}"
      data-id="${group?part.slice(1):part}" ${attrs}>${body}</button>`
  }).join('')
}

export function mentionControls({draft,context,avatar,paintAvatars,escape,notify}) {
  const list=document.createElement('div')
  list.id='mentionList'
  list.hidden=true
  list.setAttribute('role','listbox')
  list.setAttribute('aria-label','Участники и роли')
  document.querySelector('#board').append(list)
  draft.setAttribute('aria-autocomplete','list')
  draft.setAttribute('aria-controls',list.id)
  let options=[],index=0,from=0,caret=0
  // Закрепляем выбор в черновике, даже если участника переименовали до отправки.
  const selected=new Map()
  function close() {
    list.hidden=true
    list.replaceChildren()
    options=[]
    draft.removeAttribute('aria-activedescendant')
  }
  function highlight(next) {
    if(!options.length) return
    list.children[index].setAttribute('aria-selected','false')
    index=(next+options.length)%options.length
    const row=list.children[index]
    row.setAttribute('aria-selected','true')
    row.scrollIntoView({block:'nearest'})
    draft.setAttribute('aria-activedescendant',row.id)
  }
  function suggest() {
    const {server,users,state,rights}=context()
    const pos=draft.selectionStart
    const start=draft.value.lastIndexOf('@',pos-1)
    if(!server || !rights?.write || pos!==draft.selectionEnd || start<0 || start>=pos ||
      start && !boundary.test(draft.value[start-1])) return close()
    const query=lower(draft.value.slice(start+1,pos))
    if(query.length>96 || query.includes('\n')) return close()
    const rank=e=>Number(!e.folded.startsWith(query))*2+Number(e.id===String(state.me))
    options=[...directory(server,users).values()].filter(e=>e.folded.includes(query) ||
      (!e.id.startsWith('&') && (query==='#'+e.id || query==='№'+e.id)))
      .sort((a,b)=>rank(a)-rank(b))
    if(!options.length) return close()
    from=start
    caret=pos
    index=0
    list.innerHTML=options.map((entry,i)=>{
      const group=entry.id.startsWith('&')
      const face=group?`<span class="mention-role">${icon('shield',17)}</span>`:avatar(Number(entry.id))
      const number=group?'':' · №'+entry.id
      return `<div id="mention-${i}" role="option" aria-selected="false" data-index="${i}"
        title="${escape(entry.name+' · '+entry.hint+number)}">
        ${face}<span class="cut">${escape(entry.name)}</span>
        <small><span class="cut">${escape(entry.hint)}</span>${number}</small></div>`
    }).join('')
    paintAvatars(list)
    list.hidden=false
    highlight(0)
  }
  function insert(entry,start) {
    const {channel,rights}=context()
    if(!channel || !rights?.write) return close()
    const value=draft.value
    let end=draft.selectionEnd
    if(!list.hidden) {
      if(draft.selectionStart!==caret || end!==caret || value[start]!=='@') return close()
      // Editing an existing mention in the middle must replace its suffix too.
      const tail=lower(value.slice(start,start+160))
      for(const row of options) {
        const label=lower(row.label)
        if(tail.startsWith(label) && !continues(value[start+label.length])) end=Math.max(end,start+label.length)
      }
    }
    const space=start && !boundary.test(value[start-1]) && start===draft.selectionStart?' ':''
    let text=space+entry.label
    const spare=draft.maxLength-value.length-text.length+(end-start)
    if(spare<0 || (!spare && continues(value[end]))) return notify('Недостаточно места для упоминания.')
    if(spare && !/[\s.,:;!?)}\]»]/.test(value[end]||'')) text+=' '
    draft.setRangeText(text,start,end,'end')
    if(value[end]===' ') draft.setSelectionRange(draft.selectionEnd+1,draft.selectionEnd+1)
    if(!selected.has(channel.id)) selected.set(channel.id,new Map())
    selected.get(channel.id).set(lower(entry.label),entry.id)
    draft.focus()
    draft.dispatchEvent(new Event('input'))
    close()
  }
  function person(id) {
    const {server,users}=context()
    const entry=directory(server,users).get(String(id))
    if(entry) insert(entry,draft.selectionStart)
  }
  function encode(value) {
    if(!value.includes('@')) return value.trim()
    const {server,users,channel}=context()
    const entries=directory(server,users)
    const labels=new Map([...entries.values()].map(e=>[lower(e.label),e.id]))
    // A stored recipient who left must not silently redirect to a namesake.
    for(const [label,id] of selected.get(channel.id)||[]) labels.set(label,entries.has(id)?id:null)
    const order=[...labels.keys()].sort((a,b)=>b.length-a.length)
    const folded=lower(value)
    let result='',last=0
    for(let i=0;i<value.length;i++) {
      if(value[i]!=='@'||i && !boundary.test(value[i-1])) continue
      const label=order.find(name=>folded.startsWith(name,i) && !continues(value[i+name.length]))
      if(!label) continue
      if(!labels.get(label)) {i+=label.length-1;continue}
      result+=value.slice(last,i)+'<@'+labels.get(label)+'>'
      last=i+label.length
      i=last-1
    }
    const message=(result+value.slice(last)).trim()
    if(message.length>draft.maxLength) throw Error('Сократите сообщение с упоминаниями до 2000 символов.')
    return message
  }
  draft.addEventListener('input',e=>{
    if(!draft.value) selected.delete(context().channel?.id)
    if(!e.isComposing) suggest()
  })
  draft.addEventListener('click',suggest)
  draft.addEventListener('blur',close)
  draft.addEventListener('keydown',e=>{
    if(e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
    if(list.hidden && !e.shiftKey && draft.selectionStart===draft.value.length &&
      (e.key==='ArrowDown' || e.key==='ArrowUp')) {
      suggest()
      if(list.hidden) return
      if(e.key==='ArrowUp') highlight(-1)
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if(list.hidden) return
    if(e.shiftKey && (e.key==='ArrowUp' || e.key==='ArrowDown')) return close()
    if(e.key==='ArrowDown'||e.key==='ArrowUp') highlight(index+(e.key==='ArrowDown'?1:-1))
    else if(e.key==='Escape') close()
    else if((e.key==='Enter'||e.key==='Tab')&&!e.shiftKey) insert(options[index],from)
    else {
      if(['ArrowLeft','ArrowRight','Home','End','Tab','Enter'].includes(e.key)) close()
      return
    }
    e.preventDefault()
    e.stopPropagation()
  })
  list.addEventListener('mousedown',e=>e.preventDefault())
  list.addEventListener('click',e=>{
    const row=e.target.closest('[role=option]')
    if(row) insert(options[Number(row.dataset.index)],from)
  })
  // Keep the intended recipient even when two users have the same nickname.
  function bindings(id,text) {
    if(!selected.has(id)) return []
    const body=lower(text)
    return [...selected.get(id)].filter(([label])=>body.includes(label))
  }
  return {close,person,encode,bindings,forget:id=>selected.delete(id),
    restore:(id,entries)=>selected.set(id,new Map(entries))}
}

const empty={unread:0,mentions:0}
function total(rows) {
  let unread=0,mentions=0
  for(const row of rows) {
    unread+=row.unread
    mentions+=row.mentions
  }
  return {unread,mentions}
}

export function readReceipts({feed,context,renderNav,storage,onMention}) {
  const channels=new Map(),servers=new Map()
  let book={},slot,timer,watching,blurred=false
  function save() {
    try {localStorage.setItem(slot,JSON.stringify(book));return true} catch {return false}
  }
  // Храним только ID, счётчики и флаги чтения и звука. Выпавшие из короткой
  // истории сообщения остаются непрочитанными, повторный опрос не удваивает их.
  function observe(state,profileId) {
    // При запуске восстанавливаем счётчики из истории без звука.
    const key=profileId==null?slot:storage+'unread.v1.'+profileId
    const live=!!slot && slot===key
    if(!live) {
      clearTimeout(timer)
      timer=null
      book={}
      slot=key
      try {
        const data=JSON.parse(localStorage.getItem(slot))
        if(data && typeof data==='object' && !Array.isArray(data)) book=data
      } catch {}
    }
    channels.clear()
    servers.clear()
    let changed=false, ping=false
    for(const server of state.servers) {
      const role=server.members.find(m=>m.id===state.me)?.role
      const known=book[server.id]
      const records={}
      const previous=Number.isSafeInteger(known?.last)?known.last:null
      let newest=previous??0
      for(const c of server.channels) {
        if(c.kind!=='text') continue
        const end=c.messages.at(-1)?.id||0
        let row=known?.[c.id]
        const tracked=row && [row.last,row.unread,row.mentions].every(n=>Number.isSafeInteger(n)&&n>=0)
        if(!tracked) {
          // Первая загрузка сервера задаёт точку отсчёта для старой истории.
          row={last:Math.min(end,previous??end),unread:0,mentions:0}
          changed=true
        }
        if(end>row.last) {
          for(const m of c.messages) {
            if(m.id<=row.last || m.author===state.me) continue
            if(!row.unread) row.first=m.id
            row.unread++
            const kind=addressedTo(m.text,state.me,role)
            if(kind) row.mentions++
            if(live && tracked && row.quiet!==true && kind===directMention) ping=true
          }
          row.last=end
          changed=true
        }
        newest=Math.max(newest,row.last)
        records[c.id]=row
        channels.set(c.id,row)
      }
      servers.set(server.id,total(Object.values(records)))
      records.last=newest
      if(known && Object.keys(known).some(id=>!Object.hasOwn(records,id))) changed=true
      book[server.id]=records
    }
    // Drop counters as soon as the corresponding server or channel disappears.
    for(const id of Object.keys(book)) {
      if(servers.has(Number(id))) continue
      delete book[id]
      changed=true
    }
    if(changed) save()
    if(ping) onMention?.()
  }
  function visible() {
    return !blurred && document.hasFocus() && !document.hidden &&
      !document.querySelector('dialog[open]') && !feed.closest('main').inert && document.querySelector('#search').hidden &&
      feed.clientHeight>0
  }
  function reading() {
    const row=channels.get(context().channel?.id)
    return row?.unread && !row.manual && visible() &&
      feed.scrollHeight-feed.scrollTop-feed.clientHeight<8
  }
  function check() {
    if(!reading()) {
      clearTimeout(timer)
      timer=null
      return
    }
    const id=context().channel.id
    if(timer && watching===id) return
    clearTimeout(timer)
    watching=id
    timer=setTimeout(()=>{
      timer=null
      const {channel,state}=context()
      if(channel?.id!==id || !reading()) return
      Object.assign(channels.get(id),empty,{first:0})
      save()
      observe(state)
      renderNav()
    },350)
  }
  feed.addEventListener('scroll',check,{passive:true})
  new ResizeObserver(check).observe(feed)
  window.addEventListener('focus',()=>{blurred=false;check()})
  window.addEventListener('blur',()=>{blurred=true;check()})
  window.addEventListener('visibilitychange',check)
  // The expanded player owns a separate dialog. Its tile moves back into
  // the chat on close, so check the final scroll position on the next frame.
  document.addEventListener('close',()=>requestAnimationFrame(check),true)
  const channel=id=>channels.get(id)||empty
  const server=id=>servers.get(id)||empty
  function setQuiet(id,quiet) {
    const row=channels.get(id)
    if(!row) return false
    if(quiet) row.quiet=true
    else delete row.quiet
    return save()
  }
  // Opening the same conversation later resumes normal read-on-scroll.
  function resume(id) {
    const row=channels.get(id)
    if(!row?.manual) return
    delete row.manual
    save()
  }
  function markUnread(id) {
    const {state,channel,rights}=context()
    const row=channels.get(channel?.id)
    if(!row) return false
    const start=channel.messages.findIndex(m=>m.id===id && m.author!==state.me)
    if(start<0) return false
    clearTimeout(timer)
    timer=null
    Object.assign(row,empty,{first:id,manual:true})
    for(const message of channel.messages.slice(start)) {
      if(message.author===state.me) continue
      row.unread++
      if(addressedTo(message.text,state.me,rights.member.role)) row.mentions++
    }
    save()
    observe(state)
    renderNav()
    return true
  }
  function markRead(id,all) {
    const {state,server}=context()
    const target=all?state.servers.find(s=>s.id===id):server
    if(!target) return
    for(const c of target.channels) {
      if((all||c.id===id) && channels.has(c.id)) {
        const row=channels.get(c.id)
        delete row.manual
        Object.assign(row,empty,{first:0})
      }
    }
    save()
    observe(state)
    renderNav()
  }
  function badge({unread,mentions}) {
    if(mentions) return `<span class="mention-badge" role="img" aria-label="Упоминаний: ${mentions}">@${mentions>99?'99+':mentions}</span>`
    return unread?`<span class="unread-badge" role="img" aria-label="Непрочитанных: ${unread}"></span>`:''
  }
  return {observe,check,visible,channel,server,badge,markRead,markUnread,resume,setQuiet,group:group=>total(group.map(c=>channel(c.id)))}
}
