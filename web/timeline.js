import {icon} from './icons.js'
import {attachment,fileCard} from './files.js'
import {directory,mentionText} from './mentions.js'

const clock=new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit'})
const calendar=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',year:'numeric'})
// Keep the full invitation out of the DOM. Only the message ID and part index are rendered.
export function messageLinks(text,network,api='') {
  if(!network) return text.split(/(\bmortcord:\/\/join\/#[\da-f]{32}\b(?!\.))/gi)
  const web=api?'|'+api.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'#join/':''
  return text.split(new RegExp('(\\b(?:mortcord://join/#'+web+')[\\da-f]{32}\\.[\\da-f]{64}\\b)','gi'))
}

export function createTimeline({feed,latest,results,escape,avatar,btn,paintAvatars,network,endpoint}) {
  const list=feed.querySelector('#messages')
  const template=document.createElement('template')
  let rows=new Map(), lastId=0, filter='', empty=''
  const atBottom=()=>feed.scrollHeight-feed.scrollTop-feed.clientHeight<8

  function updateJump() {
    latest.hidden=!!filter || atBottom()
    if(latest.hidden) latest.classList.remove('unread')
  }
  feed.addEventListener('scroll',updateJump,{passive:true})
  new ResizeObserver(updateJump).observe(feed)
  latest.addEventListener('click',()=>{
    feed.scrollTop=feed.scrollHeight
    feed.focus({preventScroll:true})
    updateJump()
  })

  function text(m,pattern,entries,me,role) {
    const format=value=>pattern?value.split(pattern).map((part,i)=>i%2?'<mark>'+escape(part)+'</mark>':escape(part)).join(''):escape(value)
    return messageLinks(m.text,network(),endpoint()).map((part,i)=>{
      if(i%2) return `<button type="button" class="chat-invite" data-action="openInvite" data-id="${m.id}" data-part="${i}">${icon('invite',17)}Войти на сервер${icon('right',16)}</button>`
      return part.includes('<@')?mentionText(part,entries,me,role,format):format(part)
    }).join('')
  }

  function clear() {
    rows.clear()
    list.replaceChildren()
    lastId=0
    empty=filter=''
    latest.hidden=true
    latest.classList.remove('unread')
  }

  function render({channel,users,me,rights,server,query,jump,unreadFrom}) {
    const near=jump || atBottom()
    const changedQuery=filter!==query
    filter=query
    const pattern=filter?new RegExp('('+filter.replace(/[.*+?^{}()|[\]\\$]/g,'\\$&')+')','iu'):null
    const today=new Date().toDateString()
    const next=new Map()
    let entries
    let previous, day, changed=false, incoming=false
    for(const m of channel.messages) {
      const old=rows.get(m.id)
      const meta=old?.text===m.text?old.meta:attachment(m.text)
      const tagged=!meta && m.text.includes('<@')
      if(tagged) entries??=directory(server,users)
      const display=tagged?mentionText(m.text,entries):m.text
      if(pattern && !pattern.test(meta?.name??display)) continue
      const user=users.get(m.author)
      const date=new Date(m.time*1000)
      const label=date.toDateString()===today?'Сегодня':calendar.format(date)
      const grouped=!filter && day===label && previous?.author===m.author &&
        m.time>=previous.time && m.time-previous.time<300
      const divider=day===label?'':label
      previous=m
      day=label
      const reactions=m.reactions||[]
      // Reuse unchanged nodes even when the API returns new objects or trims history.
      const fields=[m.author,m.time,m.text,user.name,!!user.avatar,me,rights.write,filter,divider,grouped]
      if(tagged) fields.push(display,rights.member.role)
      for(const r of reactions) fields.push(r.emoji,r.count,r.mine)
      if(old && old.fields.length===fields.length && fields.every((v,i)=>v===old.fields[i])) {
        next.set(m.id,old)
        continue
      }
      const time=clock.format(date)
      const chips=reactions.map(r=>`<button data-action="react" data-id="${m.id}" data-emoji="${escape(r.emoji)}" class="reaction ${r.mine?'mine':''}" aria-pressed="${r.mine}" ${rights.write?'':'disabled'}>${escape(r.emoji)} <span>${r.count}</span></button>`).join('')
      const add=rights.write?btn('addReaction','react','Добавить реакцию',m.id,'react-add'):''
      const head=grouped?`<time aria-label="${escape(user.name)}, ${time}">${time}</time>`:avatar(m.author)
      template.innerHTML=`<article data-message="${m.id}" class="message ${me===m.author?'own':''} ${grouped?'grouped':''}">
        ${divider?`<div class="day">${divider}</div>`:''}
        ${head}<div class="copy">
          ${grouped?'':`<div class="meta"><button data-action="member" data-id="${m.author}">${escape(user.name)}</button><time>${time}</time></div>`}
          ${meta?fileCard(m,meta,escape):`<div class="text">${text(m,pattern,entries,m.author===me?null:me,rights.member.role)}</div>`}
          ${chips?`<div class="reactions">${chips}${add}</div>`:''}
          ${chips?'':add}
        </div></article>`
      const node=template.content.firstElementChild
      paintAvatars(node)
      if(!jump && !filter && !changedQuery && m.id>lastId) {
        incoming=true
        if(near) node.classList.add('arrive')
      }
      if(old && !changedQuery && chips!==old.chips) node.querySelector('.reactions')?.classList.add('pop')
      next.set(m.id,{node,fields,text:m.text,meta,chips})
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
    const count=filter?'Найдено '+rows.size:''
    if(results.textContent!==count) results.textContent=count
    // При входе показываем начало непрочитанного, даже если самые ранние
    // сообщения уже выпали из доступной истории.
    const first=jump && !filter && unreadFrom && [...rows].find(([id])=>id>=unreadFrom)
    if(first) {
      feed.scrollTop+=first[1].node.getBoundingClientRect().top-feed.getBoundingClientRect().top-12
      latest.classList.add('unread')
    } else if(changedQuery && filter) feed.scrollTop=0
    else if(jump || (changed && near && !filter)) feed.scrollTop=feed.scrollHeight
    if(incoming && !near) latest.classList.add('unread')
    if(jump) feed.classList.add('arrive')
    if(changed || jump || changedQuery) updateJump()
  }
  return {render,clear}
}
