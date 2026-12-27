import {icon} from './icons.js'
import {attachment,fileCard} from './files.js'
import {directory,mentionText} from './mentions.js'
import {unpack,preview,replyLink} from './replies.js'

const clock=new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit'})
const calendar=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',year:'numeric'})
// Keep the full invitation out of the DOM. Only the message ID and part index are rendered.
export function messageLinks(text,network,api='') {
  if(!network) return text.split(/(\bmortcord:\/\/join\/#[\da-f]{32}\b(?!\.))/gi)
  const web=api?'|'+api.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'#join/':''
  return text.split(new RegExp('(\\b(?:mortcord://join/#'+web+')[\\da-f]{32}\\.[\\da-f]{64}\\b)','gi'))
}

export function createTimeline({feed,latest,firstUnread,onResults,escape,avatar,btn,paintAvatars,network,endpoint}) {
  const list=feed.querySelector('#messages')
  const template=document.createElement('template')
  const bookmarks=new Map()
  let viewed, follow=true
  let receipt, boundary
  let rows=new Map(), lastId=0, filter='', empty=''
  const atBottom=()=>feed.scrollHeight-feed.scrollTop-feed.clientHeight<8

  // Remember a message, not a document offset. History may be trimmed meanwhile.
  function remember() {
    bookmarks.delete(viewed)
    if(receipt?.manual || atBottom()) return
    const top=feed.getBoundingClientRect().top
    for(const [id,{node}] of rows) {
      const rect=node.getBoundingClientRect()
      if(rect.bottom<=top) continue
      bookmarks.set(viewed,{id,offset:rect.top-top})
      if(bookmarks.size>32) bookmarks.delete(bookmarks.keys().next().value)
      break
    }
  }

  function updateJump() {
    follow=atBottom()
    latest.hidden=!!filter || follow
    firstUnread.hidden=latest.hidden || !receipt?.unread || !rows.has(boundary)
    latest.classList.toggle('unread',!firstUnread.hidden)
    if(!firstUnread.hidden) {
      const label='Новые · '+receipt.unread
      if(firstUnread.textContent!==label) firstUnread.textContent=label
    }
  }
  function showStart(node) {
    feed.scrollTop+=node.getBoundingClientRect().top-feed.getBoundingClientRect().top-12
  }
  function toUnread() {
    const row=rows.get(boundary)
    if(!row) return
    showStart(row.node)
    feed.focus({preventScroll:true})
    updateJump()
  }
  firstUnread.addEventListener('click',toUnread)
  feed.addEventListener('scroll',updateJump,{passive:true})
  // Keep the last line visible when the composer, reply preview or video
  // takes space from the feed. Leave readers of older messages in place.
  new ResizeObserver(()=>{
    if(follow && !filter && !atBottom()) feed.scrollTop=feed.scrollHeight
    updateJump()
  }).observe(feed)
  latest.addEventListener('click',()=>{
    feed.scrollTop=feed.scrollHeight
    feed.focus({preventScroll:true})
    updateJump()
  })

  function text(m,body,pattern,entries,me,role) {
    const format=value=>pattern?value.split(pattern).map((part,i)=>i%2?'<mark>'+escape(part)+'</mark>':escape(part)).join(''):escape(value)
    return messageLinks(body,network(),endpoint()).map((part,i)=>{
      if(i%2) return `<button type="button" class="chat-invite" data-action="openInvite" data-id="${m.id}" data-part="${i}">${icon('invite',17)}Войти на сервер${icon('right',16)}</button>`
      return part.includes('<@')?mentionText(part,entries,me,role,format):format(part)
    }).join('')
  }

  function clear() {
    bookmarks.clear()
    viewed=null
    follow=true
    rows.clear()
    list.replaceChildren()
    lastId=0
    empty=filter=''
    receipt=boundary=null
    firstUnread.hidden=latest.hidden=true
    latest.classList.remove('unread')
  }

  function render({channel,users,me,rights,server,query,jump,receipt:current,visible,bookmarked}) {
    if(viewed && !filter && (channel.id!==viewed || query)) remember()
    viewed=channel.id
    const restore=!query && bookmarks.get(viewed)
    if(restore) bookmarks.delete(viewed)
    const near=jump || atBottom()
    const changedQuery=filter!==query
    filter=query
    receipt=current
    // Keep the separator stable while reading. Do not insert one for every
    // live message in an active chat. Only use IDs still in the short history.
    if(jump || filter || !receipt.unread || boundary<receipt.first) boundary=null
    if(!filter && receipt.first && (receipt.manual || jump || changedQuery || !near || !visible)) {
      boundary=channel.messages.find(m=>m.id>=receipt.first && m.author!==me)?.id
    }
    const pattern=filter?new RegExp('('+filter.replace(/[.*+?^{}()|[\]\\$]/g,'\\$&')+')','iu'):null
    const today=new Date().toDateString()
    const next=new Map()
    let entries
    const roster=()=>entries??=directory(server,users)
    const byId=new Map(channel.messages.map(m=>[m.id,m]))
    let previous, day, changed=false
    for(const m of channel.messages) {
      const old=rows.get(m.id)
      const body=old?.text===m.text?old.body:unpack(m)
      const meta=old?.text===m.text?old.meta:attachment(body.text)
      const tagged=!meta && body.text.includes('<@')
      const display=tagged?mentionText(body.text,roster()):body.text
      if(pattern && !pattern.test(meta?.name??display)) continue
      const quote=body.reply && preview(byId.get(body.reply),users,roster)
      const user=users.get(m.author)
      const date=new Date(m.time*1000)
      const label=date.toDateString()===today?'Сегодня':calendar.format(date)
      const split=!filter && m.id===boundary
      const held=split && !!receipt.manual
      const grouped=!filter && !split && day===label && previous?.author===m.author &&
        m.time>=previous.time && m.time-previous.time<300
      const divider=day===label?'':label
      previous=m
      day=label
      const reactions=m.reactions||[]
      // Reuse unchanged nodes even when the API returns new objects or trims history.
      const saved=bookmarked(m.id)
      const fields=[m.author,m.time,m.text,user.name,!!user.avatar,me,rights.write,filter,divider,grouped,split,held,saved]
      if(tagged) fields.push(display,rights.member.role)
      if(body.reply) fields.push(quote?.author,quote?.text)
      for(const r of reactions) fields.push(r.emoji,r.count,r.mine)
      if(old && old.fields.length===fields.length && fields.every((v,i)=>v===old.fields[i])) {
        next.set(m.id,old)
        continue
      }
      const time=clock.format(date)
      const chips=reactions.map(r=>`<button data-action="react" data-id="${m.id}" data-emoji="${escape(r.emoji)}" class="reaction ${r.mine?'mine':''}" aria-pressed="${r.mine}" ${rights.write?'':'disabled'}>${escape(r.emoji)} <span>${r.count}</span></button>`).join('')
      const add=rights.write?btn('addReaction','react','Добавить реакцию',m.id,'react-add'):''
      const reply=rights.write?btn('reply','reply','Ответить',m.id,'reply-add'):''
      const head=grouped?`<time aria-label="${escape(user.name)}, ${time}">${time}</time>`:
        `<button class="author-face" data-action="member" data-id="${m.author}" aria-label="Профиль · ${escape(user.name)}">${avatar(m.author)}</button>`
      template.innerHTML=`<article data-message="${m.id}" data-user-id="${m.author}" ${saved?'data-bookmarked aria-label="В закладках"':''} class="message ${me===m.author?'own':''} ${grouped?'grouped':''}">
        ${divider?`<div class="day">${divider}</div>`:''}
        ${held?`<div class="day new-line">Читать отсюда<button data-action="readChannel" data-id="${channel.id}" title="Отметить канал прочитанным">${icon('check',14)}Прочитано</button></div>`:
          split?'<div class="day new-line" role="separator" aria-label="Новые сообщения">Новые</div>':''}
        ${head}<div class="copy">
          ${grouped?'':`<div class="meta"><button data-action="member" data-id="${m.author}">${escape(user.name)}</button><time>${time}</time>
            ${filter?`<button class="hit-jump" data-action="showResult" data-id="${m.id}" title="Показать в чате">В чат${icon('right',14)}</button>`:''}</div>`}
          ${body.reply?replyLink(body.reply,quote,escape):''}
          ${meta?fileCard(m,meta,escape):`<div class="text">${text(m,body.text,pattern,entries,m.author===me?null:me,rights.member.role)}</div>`}
          ${chips?`<div class="reactions">${chips}${add}</div>`:''}
          ${reply?`<div class="message-tools">${reply}${chips?'':add}</div>`:''}
        </div></article>`
      const node=template.content.firstElementChild
      paintAvatars(node)
      if(near && !jump && !filter && !changedQuery && m.id>lastId) node.classList.add('arrive')
      if(old && !changedQuery && chips!==old.chips) node.querySelector('.reactions')?.classList.add('pop')
      next.set(m.id,{node,fields,text:m.text,meta,chips,body})
      changed=true
    }
    for(const [id,row] of rows) {
      if(next.get(id)!==row) {
        row.node.remove()
        changed=true
      }
    }
    rows=next
    if(!rows.size) {
      const invite=!filter && rights.allowed('invite') && !channel.private && server.members.length===1
      const html=`<div class="empty"><span>${icon(filter?'search':channel.private?'lock':'hash',32)}</span>
        <b>${filter?'Ничего не найдено':escape(channel.name)}</b>
        ${filter?'Попробуйте другой запрос':rights.write?'Отправьте первое сообщение':'Здесь пока нет сообщений'}
        ${invite?`<button class="primary" data-action="invite">${icon('invite')}Пригласить друзей</button>`:''}</div>`
      if(empty!==html) list.innerHTML=empty=html
    } else if(changed) {
      if(empty) {list.replaceChildren();empty=''}
      let cursor=list.firstElementChild
      for(const {node} of rows.values()) {
        if(node!==cursor) list.insertBefore(node,cursor)
        else cursor=cursor.nextElementSibling
      }
    }
    lastId=channel.messages.at(-1)?.id??0
    // Hidden chats may fill more than a screen. Stop following when the
    // beginning of the unread batch reaches the top of the viewport.
    const first=receipt.unread && rows.get(boundary)
    const anchor=restore && rows.get(restore.id)
    if(anchor) {
      feed.scrollTop+=anchor.node.getBoundingClientRect().top-feed.getBoundingClientRect().top-restore.offset
    } else if(first && (jump || changedQuery || (changed && near && !visible))) {
      showStart(first.node)
    } else if(changedQuery && filter) feed.scrollTop=0
    else if(jump || (!filter && (changedQuery || (changed && near)))) feed.scrollTop=feed.scrollHeight
    if(jump) feed.classList.add('arrive')
    updateJump()
    if(changed || jump || changedQuery) onResults(filter,rows,changedQuery)
  }
  return {render,clear,toUnread}
}
