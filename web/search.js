import {icon} from './icons.js'

// Keep only message IDs. Reactions can replace a result while the user is reading.
export function messageSearch(input,feed,jump) {
  const steps=document.getElementById('searchSteps')
  const count=document.getElementById('results')
  let ids=[], index=0
  function highlight(scroll) {
    const active=feed.querySelector('[data-hit]')
    const row=ids.length?feed.querySelector(`[data-message="${ids[index]}"]`):null
    if(active!==row) active?.removeAttribute('data-hit')
    if(!row) return
    row.setAttribute('data-hit','')
    const label=ids.length===1?'Найдено 1':`${index+1} из ${ids.length}`
    if(count.textContent!==label) count.textContent=label
    if(scroll) {
      // A single result can span many screens. Bring the matched words into
      // view instead of leaving the reader at the start of a long message.
      const mark=row.offsetHeight>feed.clientHeight && row.querySelector('mark')
      if(mark) mark.scrollIntoView({block:'center',inline:'nearest'})
      else row.scrollIntoView({block:'nearest'})
    }
  }
  function move(delta) {
    if(!ids.length) return
    index=(index+delta+ids.length)%ids.length
    highlight(true)
  }
  for(const [i,button] of [...steps.children].entries()) {
    button.innerHTML=icon('down',18)
    button.onclick=e=>{
      move(i?1:-1)
      // A mouse click followed by Enter opens the result. Preserve Tab focus
      // when the user explicitly operates the button from the keyboard.
      if(e.detail) input.focus({preventScroll:true})
    }
  }
  input.addEventListener('keydown',e=>{
    if(e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || !ids.length) return
    if(e.key==='ArrowDown' || e.key==='ArrowUp') move(e.key==='ArrowDown'?1:-1)
    else if(e.key==='Enter') jump(ids[index])
    else return
    e.preventDefault()
  })
  return function onResults(query,rows,changedQuery) {
    const current=ids[index]
    ids=query?[...rows.keys()]:[]
    steps.hidden=ids.length<2
    index=changedQuery?0:Math.max(0,ids.indexOf(current))
    if(!ids.length) {
      count.textContent=query?'Найдено 0':''
      return
    }
    // A reaction or an incoming message must not reset a manual scroll.
    highlight(changedQuery || current!==ids[index])
  }
}
