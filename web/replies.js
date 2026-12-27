import {icon} from './icons.js'
import {attachment} from './files.js'
import {directory,mentionText} from './mentions.js'

// До шифрования добавляется только ID. Цитату берём из текущей истории этого канала.
const prefix=id=>id?'mc-reply-1:'+id+'\n':''
export function unpack(message) {
  const match=/^mc-reply-1:([1-9]\d{0,15})\n/.exec(message.text)
  const id=Number(match?.[1])
  if(!Number.isSafeInteger(id) || id>=message.id || message.text.length===match[0].length)
    return {text:message.text}
  return {reply:id,text:message.text.slice(match[0].length)}
}

export function preview(source,users,entries,full=false) {
  if(!source) return null
  let {text}=unpack(source)
  let fileName
  if(text.startsWith('mc-file-1:')) {
    fileName=attachment(text)?.name
    text=fileName||'Вложение'
  }
  else {
    text=text.replace(/(?:https?:\/\/\S*?#join\/|mortcord:\/\/join\/#)[\da-f]{32}(?:\.[\da-f]{64})?/gi,'Приглашение на сервер')
    if(text.includes('<@')) text=mentionText(text,entries())
  }
  const short=text.replace(/\s+/g,' ').trim()
  return {author:users.get(source.author)?.name||'Участник',fileName,
    text:!full && short.length>120?Array.from(short).slice(0,116).join('')+'…':short}
}
export function replyLink(id,quote,escape) {
  if(!quote) return `<span class="reply-link missing">${icon('reply',15)}Исходное сообщение недоступно</span>`
  return `<button type="button" class="reply-link" data-action="jumpReply" data-id="${id}" title="К исходному сообщению">
    ${icon('reply',15)}<strong class="cut">${escape(quote.author)}</strong><span class="cut">${escape(quote.text)}</span></button>`
}

function reactionOptions(message) {
  const choices=[['🔥','Огонь'],['💜','Сердце'],['👍','Нравится'],['👀','Смотрю']]
  return '<div class="choices">'+choices.map(([emoji,label])=>{
    const mine=!!message.reactions?.some(r=>r.emoji===emoji && r.mine)
    return `<button type="button" data-action="react" data-id="${message.id}" data-emoji="${emoji}"
      aria-pressed="${mine}" aria-label="${label}" title="${mine?'Снять реакцию':label}">${emoji}</button>`
  }).join('')+'</div>'
}

export function chatControls({context,draft,feed,escape,notify,api,refresh,syncDraft,onReply}) {
  const selection=new Map()
  const composer=draft.form
  const limit=draft.maxLength
  const banner=document.createElement('div')
  const pace=document.createElement('div')
  const picker=document.createElement('div')
  banner.id='replying'
  pace.id='chatPace'
  pace.innerHTML=icon('clock',15)+'<span></span>'
  picker.id='quickReactions'
  picker.setAttribute('role','group')
  picker.setAttribute('aria-label','Выберите реакцию')
  banner.hidden=pace.hidden=picker.hidden=true
  composer.before(banner,pace)
  document.body.append(picker)
  let timer,deadline=0,previous,target,flash
  const waiting=()=>deadline>Date.now()
  const attach=composer.querySelector('[data-action=attach]')

  function paint() {
    clearTimeout(timer)
    const {channel,rights}=context()
    const ms=deadline-Date.now()
    const slow=channel?.slowMode
    const blocked=ms>0
    const label=channel?.spamMuted?'Пауза за частые сообщения':'Медленный режим'
    const interval=slow>=60?slow/60+' мин':slow+' с'
    const text=blocked?label+' · ещё '+Math.ceil(ms/1000)+' с':
      slow?'Медленный режим · '+interval+(['owner','admin'].includes(rights.member.role)?' для участников':''):''
    pace.hidden=!rights?.write || !text
    pace.classList.toggle('waiting',blocked)
    if(pace.lastElementChild.textContent!==text) pace.lastElementChild.textContent=text
    attach.disabled=blocked
    syncDraft()
    if(blocked) timer=setTimeout(paint,ms%1000+15)
  }
  function sync() {
    const {server,users,channel,rights}=context()
    if(!channel || !rights.write) selection.delete(channel?.id)
    const id=selection.get(channel?.id)
    const source=id && channel.messages.find(m=>m.id===id)
    const quote=source && preview(source,users,()=>directory(server,users))
    if(id && !source) selection.delete(channel.id)
    const html=quote?replyLink(id,quote,escape)+`<button type="button" class="icon" data-action="cancelReply"
      aria-label="Отменить ответ" title="Отменить ответ (Esc)">${icon('close',17)}</button>`:''
    if(html!==target) {
      banner.innerHTML=target=html
      banner.hidden=!quote
      draft.maxLength=limit-(quote?prefix(id).length:0)
    }
    if(!picker.hidden && !channel?.messages.some(m=>m.id===Number(picker.dataset.id) && rights.write)) closePicker()
    if(previous!==channel) {
      const after=channel?.retryAfter
      const next=Number.isSafeInteger(after) && after>0 && after<=600?Date.now()+after*1000:0
      if(previous?.id!==channel?.id || !next || !waiting() || Math.abs(next-deadline)>1000) deadline=next
      previous=channel
    }
    paint()
  }
  function select(id) {
    const {channel,rights}=context()
    if(!rights?.write) return
    if(id) selection.set(channel.id,id)
    else selection.delete(channel.id)
    sync()
    onReply()
    draft.focus()
  }
  // Filtering wraps matches in <mark>. After grouping messages again,
  // measure the word in the final layout, which can have a different width.
  function matchRange(message,match) {
    const body=message.querySelector('.text')
    if(!match || !body) return
    const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT)
    while(walker.nextNode()) {
      const node=walker.currentNode, start=node.data.indexOf(match)
      if(start<0) continue
      const range=document.createRange()
      range.setStart(node,start)
      range.setEnd(node,start+match.length)
      return range
    }
  }
  function jump(id,match) {
    const message=feed.querySelector('[data-message="'+id+'"]')
    if(!message) return notify('Исходное сообщение уже недоступно.')
    feed.querySelector('.reply-target')?.classList.remove('reply-target')
    message.tabIndex=-1
    message.focus({preventScroll:true})
    const behavior=matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'
    const range=matchRange(message,match)
    if(range && message.offsetHeight>feed.clientHeight) {
      const line=range.getBoundingClientRect()
      feed.scrollBy({top:line.top-feed.getBoundingClientRect().top-(feed.clientHeight-line.height)/2,behavior})
    } else message.scrollIntoView({block:'center',behavior})
    message.classList.add('reply-target')
    clearTimeout(flash)
    if(CSS.highlights) {
      CSS.highlights.delete('found-word')
      if(range) CSS.highlights.set('found-word',new Highlight(range))
    }
    flash=setTimeout(()=>{
      message.classList.remove('reply-target')
      CSS.highlights?.delete('found-word')
    },1800)
  }
  async function send(id,value) {
    const {channel,server,state,ring,rights}=context()
    if(id!==channel?.id || !rights.write) throw Error('Отправка недоступна.')
    if(waiting()) throw Error(pace.textContent)
    const parent=selection.get(id)
    const body=prefix(parent)+value
    if(body.length>limit) throw Error('Сократите сообщение до '+draft.maxLength+' символов.')
    const text=ring?await ring.seal(server.id,id,state.me,body):body
    try {
      await api('send',id,text)
    } catch(error) {
      // Даже отказ может изменить состояние канала, например при срабатывании антиспама.
      await refresh()
      throw error
    }
    if(selection.get(id)===parent) selection.delete(id)
    if(context().channel?.id===id) sync()
  }
  function closePicker() {
    if(picker.hidden) return
    picker.hidden=true
    opener?.setAttribute('aria-expanded','false')
    opener=null
    picker.replaceChildren()
  }
  let opener
  function dismiss() {
    const target=opener?.isConnected?opener:feed
    closePicker()
    target.focus({preventScroll:true})
  }
  function openReactions(button,id,point) {
    if(button && button===opener) return dismiss()
    const {channel,rights}=context()
    const message=channel?.messages.find(m=>m.id===id)
    if(!rights?.write || !message) return
    closePicker()
    opener=button
    opener?.setAttribute('aria-expanded','true')
    const anchor=point || button.getBoundingClientRect()
    picker.dataset.id=id
    picker.innerHTML=reactionOptions(message)
    picker.hidden=false
    const {offsetWidth:w,offsetHeight:h}=picker
    const left=anchor.left+(anchor.width-w)/2
    const top=anchor.top>=h+14?anchor.top-h-8:anchor.bottom+8
    picker.style.left=Math.max(6,Math.min(innerWidth-w-6,left))+'px'
    picker.style.top=Math.max(6,Math.min(innerHeight-h-6,top))+'px'
    picker.querySelector('button').focus({preventScroll:true})
  }
  feed.addEventListener('dblclick',e=>{
    const row=e.target.closest('.message[data-message]')
    if(!row || e.shiftKey || e.target.closest('button,a,.day') || !context().rights?.write) return
    window.getSelection()?.removeAllRanges()
    openReactions(null,Number(row.dataset.message),new DOMRect(e.clientX,e.clientY,0,0))
  })
  document.addEventListener('pointerdown',e=>{
    if(picker.hidden || picker.contains(e.target)) return
    // Keep focus in the picker until the second click toggles it closed.
    if(e.button===0 && opener?.contains(e.target)) e.preventDefault()
    else closePicker()
  },true)
  picker.addEventListener('keydown',e=>{
    if(e.key==='Escape') {
      e.stopPropagation()
      dismiss()
    } else if(e.key==='ArrowLeft' || e.key==='ArrowRight') {
      e.preventDefault()
      const buttons=[...picker.querySelectorAll('button')]
      const delta=e.key==='ArrowLeft'?-1:1
      buttons[(buttons.indexOf(e.target)+delta+buttons.length)%buttons.length].focus({preventScroll:true})
    }
  })
  picker.addEventListener('click',()=>{
    closePicker()
    feed.focus({preventScroll:true})
  })
  picker.addEventListener('focusout',e=>{if(!picker.contains(e.relatedTarget)) closePicker()})
  feed.addEventListener('scroll',()=>{if(!picker.hidden)closePicker()},{passive:true})
  window.addEventListener('resize',closePicker)
  return {select,jump,sync,send,waiting,openReactions,selected:id=>selection.has(id),forget:id=>selection.delete(id),
    parent:id=>selection.get(id)||0,restore:(id,parent)=>selection.set(id,parent)}
}
