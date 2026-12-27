import {icon} from './icons.js'
import {addressedTo,directory} from './mentions.js'
import {preview,unpack} from './replies.js'

const fold=text=>text.normalize('NFKC').toLowerCase().replaceAll('ё','е')
const date=new Intl.DateTimeFormat('ru',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})
const batch=40

// Keep the hit in view even if the message starts several screens earlier.
function excerpt(text,match,escape) {
  if(!match)return escape(text)
  const start=match.index, end=start+match[0].length
  const before=Array.from(text.slice(0,start)).slice(-22).join('')
  const after=Array.from(text.slice(end)).slice(0,100).join('')
  return (before.length<start?'…':'')+escape(before)+'<mark>'+escape(match[0])+'</mark>'+
    escape(after)+(end+after.length<text.length?'…':'')
}

function searchableMessages(state,users,inbox,authorId) {
  const rows=[]
  for(const server of state.servers) {
    const role=inbox && server.members.find(m=>m.id===state.me)?.role
    let entries
    const roster=()=>entries??=directory(server,users)
    for(const channel of server.channels) {
      if(channel.kind!=='text')continue
      const mine=inbox && new Set(channel.messages.filter(m=>m.author===state.me).map(m=>m.id))
      for(const message of channel.messages) {
        if(authorId && message.author!==authorId)continue
        let reason=''
        if(inbox) {
          if(message.author===state.me)continue
          reason=mine.has(unpack(message).reply)?'Ответ':addressedTo(message.text,state.me,role)
          if(!reason)continue
        }
        const {author,text,fileName}=preview(message,users,roster,true)
        const kind=inbox || !fileName?'':/\.(png|jpe?g|gif|webp|bmp|avif|ico)$/i.test(fileName)?'image':'file'
        rows.push({server,channel,message,author,text,reason,kind})
      }
    }
  }
  return rows.sort((a,b)=>b.message.time-a.message.time||b.message.id-a.message.id)
}

function findMessages(index,{state,users},query,inbox,scope,authorId) {
  if(!query && !inbox && !authorId && scope==='all')return []
  if(!index.has(state))index.set(state,searchableMessages(state,users,inbox,authorId))
  const rows=index.get(state)
  if(!query && scope==='all')return rows
  const literal=query.replace(/[.*+?^{}()|[\]\\$]/g,'\\$&').replace(/[её]/giu,'[её]')
  const pattern=query && new RegExp(literal,'iu')
  const words=inbox && queryWords(query)
  const results=[]
  for(const row of rows) {
    if(scope==='files' && !row.kind || scope==='images' && row.kind!=='image')continue
    if(!query) {results.push(row);continue}
    const match=pattern.exec(row.text)
    if(match)results.push({...row,match})
    else if(inbox && includesWords(words,row,row.author,row.text))results.push(row)
  }
  return results
}

const queryWords=query=>fold(query).split(/\s+/).map(w=>w.replace(/^[#@]/,''))
function includesWords(words,{server,channel},author,text) {
  const haystack=fold([author,server.name,channel.name,text].join(' '))
  return words.every(w=>haystack.includes(w))
}

// Keep references only. The current snapshot is the sole source of message contents.
export function createBookmarks({context,dialog,modal,escape,notify,storage,go,onChange,mentions}) {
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
    const panel=dialog.open && dialog.querySelector('.message-picker')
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
  function show(prefix='bookmark',initial='',authorId=0) {
    const inbox=prefix==='inbox', savedOnly=prefix==='bookmark'
    const heading=inbox?'Для вас':savedOnly?'Закладки':'Поиск по всем чатам'
    modal(heading,`<section class="message-picker" id="${inbox?'inbox':savedOnly?'bookmarks':'allSearch'}">
      <div class="picker-query">
        <label>${icon('search',18)}<input id="${prefix}Query" autofocus type="text" autocomplete="off" spellcheck="false" maxlength="120"
          placeholder="${prefix==='all'?'Текст сообщения или имя файла':'Текст, автор или канал'}" aria-label="${inbox?'Поиск в ответах и упоминаниях':savedOnly?'Поиск по закладкам':heading}" aria-controls="${prefix}List"></label>
        ${authorId?`<button id="allAuthor" type="button"><span class="cut"></span>${icon('close',15)}</button>`:''}
      </div>
      ${prefix==='all'?`<div id="allFilters" role="group" aria-label="Тип сообщения">
        <button type="button" data-filter="all" aria-pressed="true">Все</button>
        <button type="button" data-filter="files" aria-pressed="false" title="Все вложения, включая изображения">${icon('file',15)}Файлы</button>
        <button type="button" data-filter="images" aria-pressed="false">${icon('image',15)}Изображения</button>
      </div>`:''}
      <div id="${prefix}List" class="picker-list"></div>
      <div id="${prefix}Empty" class="picker-empty" role="status" hidden></div>
      ${!savedOnly?`<footer><span role="status"></span><kbd>${inbox?'Ctrl+I':'Ctrl+Shift+F'}</kbd></footer>`:
        `<footer>${icon('bookmark',15)}Только на этом компьютере <kbd>Ctrl+B</kbd></footer>`}
    </section>`)
    const panel=dialog.querySelector('.message-picker')
    const input=panel.querySelector('input')
    const placeholder=input.placeholder
    const filters=panel.querySelector('#allFilters')
    const authorFilter=panel.querySelector('#allAuthor')
    const list=panel.querySelector('.picker-list')
    const empty=panel.querySelector('.picker-empty')
    const count=panel.querySelector('footer span')
    // Reuse formatted text only while searching this snapshot in this dialog.
    let index=new WeakMap()
    input.value=initial
    if(initial)input.select()
    let previous,active,limit=batch,scope='all'
    function highlight(row) {
      active?.classList.remove('current')
      active=row
      if(!row)return
      row.classList.add('current')
      row.scrollIntoView({block:'nearest'})
    }
    panel.update=savedRows=>{
      const {users,state}=context()
      const unavailable=authorId && (!users.has(authorId) || !state.servers.some(s=>s.members.some(m=>m.id===authorId)))
      if(authorId) {
        const name=unavailable?'Недоступен':'@'+users.get(authorId).name
        if(authorFilter.firstElementChild.textContent!==name) {
          authorFilter.firstElementChild.textContent=name
          authorFilter.title='Снять фильтр по автору · '+name
          authorFilter.setAttribute('aria-label',authorFilter.title)
          previous=null
        }
      }
      const query=input.value.trim().replace(/\s+/g,' ')
      const rows=savedOnly?savedRows:unavailable?[]:findMessages(index,{state,users},query,inbox,scope,authorId)
      if(count)count.textContent=query || scope!=='all' || authorId?'Найдено в истории · '+rows.length:
        inbox?'Ответы и упоминания · '+rows.length:'В доступной истории'
      const words=savedOnly && queryWords(query)
      let html=''
      for(const row of savedOnly?rows:rows.slice(0,limit)) {
        const {server,channel,message,match,reason}=row
        const {author,text}=savedOnly?preview(message,users,()=>directory(server,users),true):row
        if(savedOnly && !includesWords(words,row,author,text))continue
        const first=inbox && mentions.channel(channel.id).first
        const unread=first && message.id>=first
        html+=`<div class="bookmark-row" data-id="${message.id}" data-channel="${channel.id}" data-server="${server.id}">
          <button class="bookmark-open">
            <span class="bookmark-head">${unread?'<span class="unread-badge" role="img" aria-label="Новое"></span>':''}<strong class="cut">${escape(author)}</strong><time>${date.format(message.time*1000)}</time></span>
            <span class="bookmark-text">${row.kind?icon(row.kind,15):''}${excerpt(text,match,escape)}</span>
            <small class="cut">${reason?`<span class="inbox-kind">${reason}</span> · `:''}#${escape(channel.name)} · ${escape(server.name)}</small>
          </button>
          ${savedOnly?`<button class="icon bookmark-remove" aria-label="Убрать из закладок" title="Убрать из закладок">${icon('close',16)}</button>`:''}
        </div>`
      }
      if(!savedOnly && rows.length>limit)
        html+=`<button class="picker-more">Показать ещё ${Math.min(batch,rows.length-limit)}</button>`
      if(html===previous)return
      previous=html
      const selected=active?.dataset.id
      if(list.contains(document.activeElement))input.focus({preventScroll:true})
      list.innerHTML=html
      empty.hidden=!!html
      empty.textContent=unavailable?'Участник больше недоступен.':query?'Ничего не найдено':inbox?'Здесь появятся ответы на ваши сообщения и упоминания вас или вашей роли.':
        savedOnly?'Нажмите правой кнопкой на сообщение и выберите «В закладки».':
        authorId?'У этого автора нет подходящих сообщений в доступной истории.':
        scope==='files'?'В доступной истории нет файлов.':scope==='images'?'В доступной истории нет изображений.':
        'Введите текст или выберите тип вложения.'
      highlight(list.querySelector('[data-id="'+selected+'"]')||list.firstElementChild)
    }
    function more() {
      const first=limit
      limit+=batch
      sync()
      highlight(list.children[first])
      input.focus({preventScroll:true})
    }
    list.onclick=e=>{
      if(e.target.closest('.picker-more'))return more()
      const row=e.target.closest('.bookmark-row')
      if(!row)return
      const id=Number(row.dataset.id)
      if(savedOnly && e.target.closest('.bookmark-remove') && saved.has(id))return toggle(id)
      if(e.target.closest('.bookmark-open')) {
        const sid=Number(row.dataset.server),cid=Number(row.dataset.channel)
        const server=context().state.servers.find(s=>s.id===sid)
        if(!server?.channels.find(c=>c.id===cid && c.kind==='text')?.messages.some(m=>m.id===id))return sync()
        dialog.close()
        go(sid,cid,id,row.querySelector('mark')?.textContent)
      }
    }
    function reset() {active=null;previous=null;limit=batch;sync()}
    input.oninput=reset
    if(authorFilter)authorFilter.onclick=()=>{
      authorId=0
      authorFilter.remove()
      index=new WeakMap()
      reset()
      input.focus({preventScroll:true})
    }
    if(filters)filters.onclick=e=>{
      const button=e.target.closest('button')
      if(!button)return
      scope=button.dataset.filter
      for(const item of filters.children)item.setAttribute('aria-pressed',String(item===button))
      input.placeholder=scope==='all'?placeholder:'Имя файла'
      reset()
      input.focus({preventScroll:true})
    }
    input.onkeydown=e=>{
      if(e.isComposing || !active)return
      if(e.key==='ArrowDown' && active.nextElementSibling?.matches('.picker-more'))more()
      else if(e.key==='ArrowDown') highlight(active.nextElementSibling||list.firstElementChild)
      else if(e.key==='ArrowUp') highlight(active.previousElementSibling||list.querySelector('.bookmark-row:last-of-type'))
      else if(e.key==='Enter')active.querySelector('.bookmark-open').click()
      else return
      e.preventDefault()
    }
    sync()
  }
  function byUser(id,initial='') {
    if(!context().users.has(id))return notify('Участник больше недоступен.')
    show('all',initial,id)
  }
  return {sync,toggle,show,byUser,inbox:()=>show('inbox'),search:initial=>show('all',initial),has:id=>saved.has(id)}
}
