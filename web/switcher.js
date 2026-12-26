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

export function channelSwitcher({context,dialog,modal,escape,mentions,go,hasDraft=()=>false}) {
  let recent=[],update
  function sync() {
    const id=context().channel?.id
    if(id && recent[0]!==id) recent=[id,...recent.filter(n=>n!==id)].slice(0,20)
    if(dialog.open)update?.()
  }
  function show() {
    if(dialog.open || !context().server)return
    modal('Перейти в чат',`<section id="switcher">
      <label>${icon('search',18)}<input id="switchQuery" autofocus type="text" autocomplete="off" spellcheck="false"
        placeholder="Чат или сервер" aria-label="Чат или сервер" role="combobox" aria-autocomplete="list"
        aria-controls="switchList" aria-expanded="true"></label>
      <div id="switchList" role="listbox" aria-label="Текстовые чаты"></div>
      <div id="switchEmpty" role="status" hidden>Чатов не найдено</div>
      <footer aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> Выбрать <kbd>Enter</kbd> Открыть <kbd>Esc</kbd> Закрыть</footer>
    </section>`)
    const input=dialog.querySelector('#switchQuery')
    const list=dialog.querySelector('#switchList')
    const empty=dialog.querySelector('#switchEmpty')
    const avatars=new Map()
    let active,previous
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
          const score=match(q,words,fold(c.name),name)
          if(score<0)continue
          const count=mentions.channel(c.id)
          const priority=count.mentions?0:count.unread?1:2
          const index=recent.indexOf(c.id)
          const age=index>0?index:recent.length+(c.id===channel.id?1:0)
          rows.push({s,c,name,score,priority,age,count})
        }
      }
      rows.sort((a,b)=>a.score-b.score||a.priority-b.priority||a.age-b.age)
      const html=rows.map(({s,c,name,count})=>{
        const server=escape(s.name)+(duplicates.has(name)?' · №'+s.id:'')
        const face=s.avatar?'<img loading="lazy" decoding="async" alt="">':escape(Array.from(s.name)[0].toUpperCase())
        return `<button type="button" id="switch-${c.id}" data-channel="${c.id}" data-server="${s.id}"
          role="option" aria-selected="false" tabindex="-1" ${c.id===channel.id?'aria-current="true"':''}>
          <span class="switch-face" aria-hidden="true">${face}</span>
          <span class="switch-name"><strong>${icon(c.private?'lock':'hash',15)}<span class="cut">${escape(c.name)}</span></strong>
          <small class="cut">${server}</small></span>
          ${hasDraft(c.id)?`<span class="switch-draft" role="img" aria-label="Черновик" title="Черновик">${icon('pencil',15)}</span>`:''}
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
      if((e.ctrlKey||e.metaKey)&&e.code==='KeyJ')input.select()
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
  return {show,sync}
}
