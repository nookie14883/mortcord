import {icon} from './icons.js'
import {directory} from './mentions.js'
import {preview} from './replies.js'

const fold=text=>text.normalize('NFKC').toLowerCase().replaceAll('ё','е')
const date=new Intl.DateTimeFormat('ru',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})

// Keep references only. The current snapshot is the sole source of message contents.
export function createBookmarks({context,dialog,modal,escape,notify,storage,go,onChange}) {
  const saved=new Map()
  let key
  function load(next) {
    key=next
    saved.clear()
    try {
      const entries=JSON.parse(localStorage.getItem(key))
      if(Array.isArray(entries)) for(const row of entries) {
        if(Array.isArray(row) && row.length===3 && row.every(n=>Number.isSafeInteger(n) && n>0))
          saved.set(row[2],row)
      }
    } catch {}
  }
  function persist() {
    try {
      if(saved.size)localStorage.setItem(key,JSON.stringify([...saved.values()]))
      else localStorage.removeItem(key)
    } catch {notify('Не удалось сохранить закладки на этом компьютере.')}
  }
  function sync() {
    const {state,client,profile}=context()
    const next=storage+'bookmarks.'+profile.id+'.'+state.me+(client.api==='/api'?'.local':'.beta')
    if(next!==key) load(next)
    const panel=dialog.open && dialog.querySelector('#bookmarks')
    if(!saved.size && !panel)return
    const rows=[]
    const size=saved.size
    for(const [sid,cid,id] of saved.values()) {
      const server=state.servers.find(s=>s.id===sid)
      const channel=server?.channels.find(c=>c.id===cid && c.kind==='text')
      const message=channel?.messages.find(m=>m.id===id)
      if(!message) saved.delete(id)
      else if(panel) rows.push({server,channel,message})
    }
    if(size!==saved.size)persist()
    if(panel)panel.update(rows.reverse())
  }
  function toggle(id) {
    const {server,channel}=context()
    if(!saved.delete(id)) {
      if(!channel?.messages.some(m=>m.id===id))return
      saved.set(id,[server.id,channel.id,id])
    }
    persist()
    sync()
    onChange()
  }
  function show() {
    modal('Закладки',`<section id="bookmarks">
      <label>${icon('search',18)}<input id="bookmarkQuery" autofocus type="text" autocomplete="off" spellcheck="false"
        placeholder="Текст, автор или канал" aria-label="Поиск по закладкам" aria-controls="bookmarkList"></label>
      <div id="bookmarkList"></div>
      <div id="bookmarkEmpty" role="status" hidden></div>
      <footer>${icon('bookmark',15)}Только на этом компьютере <kbd>Ctrl+B</kbd></footer>
    </section>`)
    const panel=dialog.querySelector('#bookmarks')
    const input=panel.querySelector('input')
    const list=panel.querySelector('#bookmarkList')
    const empty=panel.querySelector('#bookmarkEmpty')
    let previous,active
    function highlight(row) {
      active?.classList.remove('current')
      active=row
      if(!row)return
      row.classList.add('current')
      row.scrollIntoView({block:'nearest'})
    }
    panel.update=rows=>{
      const {users}=context()
      const words=fold(input.value).trim().split(/\s+/).map(w=>w.replace(/^[#@]/,''))
      let html=''
      for(const {server,channel,message} of rows) {
        const {author,text}=preview(message,users,()=>directory(server,users),true)
        const haystack=fold([author,server.name,channel.name,text].join(' '))
        if(!words.every(w=>haystack.includes(w)))continue
        html+=`<div class="bookmark-row" data-id="${message.id}">
          <button class="bookmark-open">
            <span class="bookmark-head"><strong class="cut">${escape(author)}</strong><time>${date.format(message.time*1000)}</time></span>
            <span class="bookmark-text">${escape(text)}</span>
            <small class="cut">#${escape(channel.name)} · ${escape(server.name)}</small>
          </button>
          <button class="icon bookmark-remove" aria-label="Убрать из закладок" title="Убрать из закладок">${icon('close',16)}</button>
        </div>`
      }
      if(html===previous)return
      previous=html
      const selected=active?.dataset.id
      if(list.contains(document.activeElement))input.focus({preventScroll:true})
      list.innerHTML=html
      empty.hidden=!!html
      empty.textContent=rows.length?'Ничего не найдено':'Нажмите правой кнопкой на сообщение и выберите «В закладки».'
      highlight(list.querySelector('[data-id="'+selected+'"]')||list.firstElementChild)
    }
    list.onclick=e=>{
      const row=e.target.closest('.bookmark-row')
      const entry=saved.get(Number(row?.dataset.id))
      if(!entry)return
      if(e.target.closest('.bookmark-remove'))return toggle(entry[2])
      if(e.target.closest('.bookmark-open')) {
        dialog.close()
        go(...entry)
      }
    }
    input.oninput=()=>{active=null;previous=null;sync()}
    input.onkeydown=e=>{
      if(e.isComposing || !active)return
      if(e.key==='ArrowDown') highlight(active.nextElementSibling||list.firstElementChild)
      else if(e.key==='ArrowUp') highlight(active.previousElementSibling||list.lastElementChild)
      else if(e.key==='Enter')active.querySelector('.bookmark-open').click()
      else return
      e.preventDefault()
    }
    sync()
  }
  return {sync,toggle,show,has:id=>saved.has(id)}
}
