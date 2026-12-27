// Only the desktop bridge can persist drafts. The browser build stays in memory.
const positive=n=>Number.isSafeInteger(n) && n>0
const valid=row=>positive(row?.server) && positive(row.channel) &&
  (row.parent===0 || positive(row.parent)) && typeof row.text==='string' &&
  row.text.length<=2000 && !row.text.includes('\0') && Array.isArray(row.mentions) &&
  row.mentions.every(pair=>Array.isArray(pair) && pair.length===2 &&
    typeof pair[0]==='string' && pair[0].startsWith('@') && pair[0].length<=160 &&
    typeof pair[1]==='string' && /^(?:[1-9]\d{0,15}|&(?:owner|admin|moderator|member|guest|none|r[1-9]\d{0,15}))$/.test(pair[1]))

export function createDrafts({draft,context,chat,mentionInput,notify}) {
  const rows=new Map()
  const positions=new Map()
  let bridge,profile,scope,user,loaded,timer,dirty=false,full=false,pending=0,quietAfter=0
  function unavailable() {
    if(!bridge) return
    bridge=null
    notify('Хранилище черновиков недоступно. Новые правки останутся в памяти до выхода.')
  }
  async function load(id,origin) {
    bridge=window.chrome?.webview
    if(!bridge) return
    profile=id
    scope=origin
    const host=bridge
    await new Promise(resolve=>{
      function done() {
        clearTimeout(timeout)
        host.removeEventListener('message',receive)
        resolve()
      }
      function receive({data}) {
        if(typeof data!=='string' || !data.startsWith('drafts:')) return
        try {
          if(data==='drafts:empty') return
          if(!data.startsWith('drafts:data:')) throw Error()
          const value=JSON.parse(data.slice(12))
          if(value?.v!==1 || value.profile!==id || value.scope!==scope || !positive(value.user) ||
            !Array.isArray(value.rows) || !value.rows.every(valid)) throw Error()
          loaded=value
        } catch {unavailable()} finally {done()}
      }
      const timeout=setTimeout(()=>{unavailable();done()},3000)
      host.addEventListener('message',receive)
      try {host.postMessage('drafts:load')} catch {unavailable();done()}
    })
    if(!bridge) return
    host.addEventListener('message',({data})=>{
      if(data==='drafts:error') unavailable()
      if(data==='drafts:ok' && pending) pending--
    })
    window.addEventListener('pagehide',flush)
    window.addEventListener('blur',flush)
    document.addEventListener('visibilitychange',()=>{if(document.hidden) flush()})
  }
  function flush() {
    clearTimeout(timer)
    if(!dirty || !bridge || !user) return
    const data=JSON.stringify({v:1,profile,scope,user,rows:[...rows.values()]})
    if(new TextEncoder().encode(data).length>150*1024) {
      if(!full) notify('Черновики заняли 150 КБ. Чтобы сохранить правки, отправьте или очистите один из них.')
      full=true
      return
    }
    dirty=full=false
    pending++
    try {bridge.postMessage('drafts:save:'+data)} catch {unavailable()}
  }
  function remove(id) {
    positions.delete(id)
    if(rows.delete(id)) dirty=true
    mentionInput.forget(id)
    chat.forget(id)
  }
  function reconcile(state) {
    if(!state.me || state.needsName) return
    if(user && user!==state.me) {
      for(const id of rows.keys()) remove(id)
      draft.value=''
      unavailable()
    }
    user=state.me
    if(loaded && loaded.user!==user) {loaded=null;unavailable()}
    if(loaded) for(const row of loaded.rows) rows.set(row.channel,row)
    if(!rows.size) {loaded=null;return}
    const available=new Map()
    for(const s of state.servers) for(const c of s.channels)
      if(c.kind==='text' && rows.get(c.id)?.server===s.id) available.set(c.id,c)
    let changed=false
    for(const [id,row] of rows) {
      const channel=available.get(id)
      if(!channel) {remove(id);changed=true;continue}
      if(row.parent && (channel.canUse===false || !channel.messages.some(m=>m.id===row.parent))) {
        chat.forget(id)
        row.parent=0
        dirty=changed=true
        if(!row.text.trim()) {remove(id);continue}
      }
      if(loaded) {
        if(row.parent) chat.restore(id,row.parent)
        if(row.mentions.length) mentionInput.restore(id,row.mentions)
      }
    }
    loaded=null
    if(changed) flush()
  }
  // Selection and scrolling stay local to this window and never enter the
  // serialized draft. Two channels can have exactly the same draft text.
  function switchTo(from,to) {
    if(rows.has(from) && rows.get(from).text===draft.value) {
      positions.set(from,{start:draft.selectionStart,end:draft.selectionEnd,
        direction:draft.selectionDirection,top:draft.scrollTop})
    }
    draft.value=rows.get(to)?.text||''
    const saved=positions.get(to)
    const end=draft.value.length
    draft.setSelectionRange(saved?.start??end,saved?.end??end,saved?.direction??'none')
    draft.scrollTop=saved?.top??draft.scrollHeight
    positions.delete(to)
  }
  function edited() {
    const {channel,server}=context()
    if(!channel) return
    const id=channel.id, parent=chat.parent(id), text=draft.value
    if(!text.trim() && !parent) {remove(id);flush();return}
    rows.set(id,{server:server.id,channel:id,text,parent,mentions:mentionInput.bindings(id,text)})
    quietAfter=performance.now()+60_000
    dirty=true
    clearTimeout(timer)
    if(bridge) timer=setTimeout(flush,350)
  }
  function sent(id,value) {
    const row=rows.get(id)
    if(row) {
      row.parent=chat.parent(id)
      if(row.text===value) {
        positions.delete(id)
        row.text=''
        row.mentions=[]
        mentionInput.forget(id)
      }
      if(!row.text.trim() && !row.parent) remove(id)
      dirty=true
      flush()
    }
    if(context().channel?.id===id && draft.value===value) draft.value=''
  }
  function blockUpdate() {
    if(bridge && pending) return 'Дождитесь сохранения черновиков.'
    if(!rows.size) return ''
    if(!bridge || dirty) return 'Сначала отправьте или очистите несохранённые черновики.'
    if(performance.now()<quietAfter) return 'Черновик сохранён. Обновление продолжится через минуту после ввода.'
    return ''
  }
  return {load,reconcile,flush,switchTo,edited,sent,blockUpdate,text:id=>rows.get(id)?.text||'',has:id=>rows.has(id)}
}
