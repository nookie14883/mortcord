import {icon} from './icons.js'

const fold=text=>text.normalize('NFKC').toLowerCase().replaceAll('ё','е')
  .replace(/(^|\s)#+/g,' ').replace(/\s+/g,' ').trim()

// Сопоставляем и «#канал сервер», и «сервер #канал» без поиска в сообщениях.
function match(query,words,channel,server) {
  if(!query || channel===query)return 0
  if(server===query || channel.startsWith(query))return 1
  if(server.startsWith(query) || channel.includes(query))return 2
  if(words.every(w=>channel.includes(w)||server.includes(w)))return 3
  return -1
}

export function channelSwitcher({context,dialog,modal,escape,mentions,go,storage,notify,hasDraft=()=>false}) {
  let recent=[],update
  const favorites=new Set()
  let slot
  function persist() {
    try {
      if(favorites.size)localStorage.setItem(slot,JSON.stringify([...favorites]))
      else localStorage.removeItem(slot)
      return true
    } catch {notify('Не удалось сохранить избранное на этом компьютере.');return false}
  }
  function syncFavorites(visible) {
    const {state,client,profile}=context()
    if(!state.me)return
    const key=storage+'favorites.'+profile.id+'.'+state.me+(client.api==='/api'?'.local':'.beta')
    if(key!==slot) {
      slot=key
      favorites.clear()
      try {
        const ids=JSON.parse(localStorage.getItem(slot))
        if(Array.isArray(ids))for(const id of ids)if(Number.isSafeInteger(id) && id>0)favorites.add(id)
      } catch {}
    }
    const before=favorites.size
    for(const id of favorites)if(!visible.has(id))favorites.delete(id)
    if(favorites.size!==before)persist()
  }
  function toggleFavorite(id) {
    if(!slot || !context().server?.channels.some(c=>c.id===id && c.kind==='text'))return
    if(!favorites.delete(id))favorites.add(id)
    if(persist())notify(favorites.has(id)?'Чат в избранном · Ctrl+J':'Чат убран из избранного')
  }
  // Channel IDs only. A trip back keeps the forward path until another chat is chosen.
  const visits=[]
  let position=-1
  function move(direction) {
    const {state,channel}=context()
    for(let i=position+direction;i>=0 && i<visits.length;i+=direction) {
      const id=visits[i]
      if(id===channel?.id)continue
      const server=state.servers.find(s=>s.channels.some(c=>c.id===id && c.kind==='text'))
      if(!server)continue
      position=i
      go(server.id,id)
      break
    }
  }
  function sync() {
    const {state,channel}=context()
    const id=channel?.id
    // Drop inaccessible channels, including after leaving the last server.
    const visible=new Set()
    for(const s of state.servers||[])for(const c of s.channels)if(c.kind==='text')visible.add(c.id)
    syncFavorites(visible)
    if(!id) {
      visits.length=0
      position=-1
      recent=[]
      return
    }
    for(let i=visits.length-1;i>=0;i--) {
      if(visible.has(visits[i]))continue
      visits.splice(i,1)
      if(i<=position)position--
    }
    if(visits[position]!==id) {
      visits.splice(position+1,visits.length,id)
      if(visits.length>64)visits.shift()
      position=visits.length-1
    }
    recent=recent.filter(n=>visible.has(n))
    if(id && recent[0]!==id) recent=[id,...recent.filter(n=>n!==id)].slice(0,20)
    if(dialog.open)update?.()
  }
  function show() {
    if(dialog.open || !context().server)return
    modal('Перейти в чат',`<section id="switcher">
      <label>${icon('search',18)}<input id="switchQuery" autofocus type="text" autocomplete="off" spellcheck="false"
        placeholder="Чат или сервер" aria-label="Чат или сервер" role="combobox" aria-autocomplete="list"
        aria-controls="switchList" aria-expanded="true"></label>
      <div id="switchFilters" role="group" aria-label="Фильтры чатов" hidden>
        <button type="button" data-filter="all">Все</button>
        <button type="button" data-filter="unread" title="Чаты с непрочитанными сообщениями">Новые <span></span></button>
        <button type="button" data-filter="mentions" title="Чаты с упоминаниями вас или вашей роли">${icon('mention',15)}<span></span></button>
        <button type="button" data-filter="favorites" title="Избранные чаты" hidden>${icon('star',15)}<span></span></button>
        <button type="button" data-filter="drafts" title="Чаты с черновиками">${icon('pencil',14)}<b>Черновики</b> <span></span></button>
      </div>
      <div id="switchList" role="listbox" aria-label="Текстовые чаты"></div>
      <div id="switchEmpty" role="status" hidden>Чатов не найдено</div>
      <footer aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> Выбрать <kbd>Enter</kbd> Открыть <kbd>Esc</kbd> Закрыть</footer>
    </section>`)
    const input=dialog.querySelector('#switchQuery')
    const list=dialog.querySelector('#switchList')
    const empty=dialog.querySelector('#switchEmpty')
    const filters=dialog.querySelector('#switchFilters')
    const avatars=new Map()
    let active,previous
    let scope='all'
    function updateFilters(totals) {
      filters.hidden=scope==='all' && !totals.unread && !totals.mentions && !totals.drafts && !totals.favorites
      for(const button of filters.children) {
        const key=button.dataset.filter
        button.setAttribute('aria-pressed',String(key===scope))
        if(key==='all')continue
        const count=totals[key]
        if(key==='favorites')button.hidden=!count && key!==scope
        button.querySelector('span').textContent=count>99?'99+':count
        button.setAttribute('aria-label',button.title+' · '+count)
        button.disabled=!count && key!==scope
      }
    }
    function highlight(row) {
      active?.setAttribute('aria-selected','false')
      active=row
      if(!row)return input.removeAttribute('aria-activedescendant')
      row.setAttribute('aria-selected','true')
      input.setAttribute('aria-activedescendant',row.id)
      row.scrollIntoView({block:'nearest'})
    }
    function render(reset=false) {
      if(!input.isConnected)return
      const {state,channel}=context()
      const q=fold(input.value), words=q.split(' ')
      const rows=[]
      const totals={unread:0,mentions:0,drafts:0,favorites:favorites.size}
      const names=new Set(),duplicates=new Set()
      for(const s of state.servers) {
        if(avatars.get(s.id)!==s.avatar) {
          avatars.set(s.id,s.avatar)
          previous=null
        }
        const name=fold(s.name)
        if(names.has(name))duplicates.add(name)
        names.add(name)
        for(const c of s.channels) {
          if(c.kind!=='text')continue
          const count=mentions.channel(c.id), draft=hasDraft(c.id), favorite=favorites.has(c.id)
          if(count.unread)totals.unread++
          if(count.mentions)totals.mentions++
          if(draft)totals.drafts++
          if(scope==='drafts' && !draft)continue
          if(scope==='favorites' && !favorite)continue
          if((scope==='unread'||scope==='mentions') && !count[scope])continue
          const score=match(q,words,fold(c.name),name)
          if(score<0)continue
          const priority=count.mentions?0:count.unread?1:favorite?2:3
          const index=recent.indexOf(c.id)
          const age=index>0?index:recent.length+(c.id===channel.id?1:0)
          rows.push({s,c,name,score,priority,age,count,draft,favorite})
        }
      }
      rows.sort((a,b)=>a.score-b.score||a.priority-b.priority||a.age-b.age)
      updateFilters(totals)
      empty.textContent=q?'Чатов не найдено':({unread:'Всё прочитано',mentions:'Нет новых упоминаний',favorites:'Нет избранных чатов',drafts:'Нет черновиков'})[scope]||'Чатов не найдено'
      const html=rows.map(({s,c,name,count,draft,favorite})=>{
        const server=escape(s.name)+(duplicates.has(name)?' · №'+s.id:'')
        const face=s.avatar?'<img loading="lazy" decoding="async" alt="">':escape(Array.from(s.name)[0].toUpperCase())
        return `<button type="button" id="switch-${c.id}" data-channel="${c.id}" data-server="${s.id}"
          role="option" aria-selected="false" tabindex="-1" ${c.id===channel.id?'aria-current="true"':''}>
          <span class="switch-face" aria-hidden="true">${face}</span>
          <span class="switch-name"><strong>${icon(c.private?'lock':'hash',15)}<span class="cut">${escape(c.name)}</span></strong>
          <small class="cut">${server}</small></span>
          ${favorite?`<span class="switch-star" role="img" aria-label="В избранном" title="В избранном">${icon('star',15)}</span>`:''}
          ${draft?`<span class="switch-draft" role="img" aria-label="Черновик" title="Черновик">${icon('pencil',15)}</span>`:''}
          ${mentions.badge(count)}
          ${c.id===channel.id?'<small>Открыт</small>':''}
        </button>`
      }).join('')
      if(previous===html) {
        if(reset)highlight(list.firstElementChild)
        return
      }
      previous=html
      const keep=!reset&&active?.id
      list.innerHTML=html
      // Не включаем копии base64 в разметку и её сравнение при каждом вводе.
      for(const img of list.querySelectorAll('img')) {
        img.src='data:image/jpeg;base64,'+avatars.get(Number(img.closest('button').dataset.server))
      }
      empty.hidden=!!rows.length
      highlight((keep&&list.querySelector('#'+keep))||list.firstElementChild)
    }
    function choose(row) {
      if(!row)return
      const sid=Number(row.dataset.server), id=Number(row.dataset.channel)
      const server=context().state.servers.find(s=>s.id===sid)
      if(!server?.channels.some(c=>c.id===id&&c.kind==='text'))return render()
      dialog.close()
      go(sid,id)
    }
    function key(e) {
      if(e.isComposing || !input.isConnected)return
      if((e.ctrlKey||e.metaKey)&&e.code==='KeyJ') {input.focus();input.select()}
      else if(e.key==='Escape')dialog.close()
      else if(e.target!==input)return
      else if(e.key==='Enter')choose(active)
      else if(e.key==='ArrowDown')highlight(active?.nextElementSibling||list.firstElementChild)
      else if(e.key==='ArrowUp')highlight(active?.previousElementSibling||list.lastElementChild)
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    input.oninput=()=>render(true)
    filters.onclick=e=>{
      const button=e.target.closest('button')
      if(!button || button.disabled)return
      scope=button.dataset.filter
      render(true)
      input.focus({preventScroll:true})
    }
    list.onclick=e=>choose(e.target.closest('[role=option]'))
    dialog.addEventListener('keydown',key)
    function cleanup() {
      // close приходит асинхронно, к этому моменту поиск могли уже открыть снова.
      if(dialog.open && input.isConnected)return
      dialog.removeEventListener('close',cleanup)
      dialog.removeEventListener('keydown',key)
      if(update===render)update=null
    }
    dialog.addEventListener('close',cleanup)
    update=render
    sync()
  }
  return {show,sync,move,favorite:id=>favorites.has(id),toggleFavorite}
}
