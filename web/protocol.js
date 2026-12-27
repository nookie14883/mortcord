// Сетевой клиент. Отбрасываем некорректный снимок до расшифровки и отрисовки.
const id=n=>Number.isSafeInteger(n) && n>0
const list=(v,max)=>Array.isArray(v) && v.length<=max
const string=(v,max)=>typeof v==='string' && v.length<=max
const name=v=>string(v,96) && !!v.trim()
const portrait=(v,max)=>v===null || string(v,max) && /^\/9j\/[a-zA-Z0-9+/]*={0,2}$/.test(v)
const validRole=v=>string(v,24) && /^(owner|admin|moderator|member|guest|none|r[1-9]\d*)$/.test(v)
const invalid=()=>new Error('Не удалось проверить ответ Mortcord.')

function unique(rows,max) {
  if(!list(rows,max)) throw invalid()
  const ids=new Set()
  for(const row of rows) {
    if(!id(row?.id) || ids.has(row.id)) throw invalid()
    ids.add(row.id)
  }
  return ids
}

// До версии 0.9 клиент понимал только guest. Одинаково для локального и сетевого движков.
export function normalizeRoles(server) {
  if(server.baseRole===undefined) return
  if(server.baseRole?.id!=='none'||!list(server.roles,17)) throw invalid()
  server.roles.push(server.baseRole)
  delete server.baseRole
  for(const m of server.members) if(m.unassigned===true) m.role='none'
}

export function checkState(data) {
  if(data?.me===null && (data.requiresInvite===undefined || data.requiresInvite===true)
     && Object.keys(data).every(k=>k==='me'||k==='requiresInvite')) return
  const users=unique(data?.users,64)
  if(!users.has(data.me) || data.users.some(u=>!name(u.name) || !portrait(u.avatar,8192)
    || (u.status!==undefined && !['online','dnd','away','offline'].includes(u.status))
    || (u.bio!==undefined && !string(u.bio,360)) || (u.banner!=null && !id(u.banner)))) throw invalid()
  unique(data.servers,24)
  unique(data.archived,24)
  if(data.archived.some(s=>!name(s.name))) throw invalid()
  const rooms=new Map()
  const channels=new Set()
  for(const server of data.servers) {
    const members=unique(server.members,32)
    if(!name(server.name) || !portrait(server.avatar,61440) || !members.has(data.me) ||
       server.members.some(m=>!users.has(m.id) || !validRole(m.role))) throw invalid()
    normalizeRoles(server)
    if(server.sections!==undefined) {
      unique(server.sections,12)
      if(server.sections.some(s=>!name(s.name))) throw invalid()
    }
    if(server.magic!=null && !id(server.magic)) throw invalid()
    if(server.banner!=null && !id(server.banner)) throw invalid()
    if(!list(server.roles,18) || server.roles.some(r=>!validRole(r?.id) || !name(r.name)
      || (r.color!=null && (typeof r.color!=='string' || !/^#[a-f0-9]{6}$/i.test(r.color)))
      || !list(r.permissions,8) || r.permissions.some(k=>!string(k,32)))) throw invalid()
    if(!list(server.invites,10) || server.invites.some(t=>!string(t?.code,32)
      || !/^[0-9a-f]{32}$/i.test(t.code) || !Number.isSafeInteger(t.expires) || t.expires<0
      || t.expires>8640000000000 || (t.once!==undefined && typeof t.once!=='boolean'))) throw invalid()
    if(!list(server.channels,24) || !server.channels.some(c=>c?.kind==='text')) throw invalid()
    for(const c of server.channels) {
      if(!id(c?.id) || channels.has(c.id) || !name(c.name) || !['text','voice'].includes(c.kind)) throw invalid()
      if(c.section && !id(c.section)) throw invalid()
      for(const roles of [c.visibleRoles,c.useRoles]) {
        if(roles!=null && roles!=='@private' && (!list(roles,18)||roles.some(r=>!validRole(r)))) throw invalid()
      }
      channels.add(c.id)
      if(c.kind==='voice') rooms.set(c.id,members)
      unique(c.messages,c.kind==='text'?80:0)
      for(const m of c.messages) {
        if(!users.has(m.author) || !string(m.text,8200) || !Number.isSafeInteger(m.time)
          || m.time<0 || m.time>8640000000000 || !list(m.reactions,4)
          || m.reactions.some(r=>!string(r?.emoji,16) || !id(r.count))) throw invalid()
      }
    }
  }
  const voice=data.voice
  unique(voice?.members,64)
  if(data.magicRequests!==undefined && (!list(data.magicRequests,4)||data.magicRequests.some(r=>
    !id(r?.user)||!id(r.server)||!id(r.channel)||!string(r.key,130)||!/^04[0-9a-f]{128}$/.test(r.key)))) throw invalid()
  if([voice.relay,voice.magic,voice.status,voice.video,voice.videoRelay,voice.streamAudio].some(v=>v!==undefined && typeof v!=='boolean')
     || voice.members.some(m=>!rooms.get(m.channel)?.has(m.id) || !id(m.session) || typeof m.muted!=='boolean'
       || (m.status!==undefined && !['mic','deaf','on'].includes(m.status))
       || (m.v4!==undefined && typeof m.v4!=='boolean')
       || (m.v5!==undefined && typeof m.v5!=='boolean')
       || (m.v6!==undefined && (typeof m.v6!=='boolean'||(m.v6 && (!m.v5 || !voice.videoRelay))))
       || (m.v7!==undefined && (typeof m.v7!=='boolean'||(m.v7 && (!m.v6 || !voice.streamAudio))))
       || (m.streamAudio!==undefined && (typeof m.streamAudio!=='boolean'||(m.streamAudio && (!m.v7 || m.video!=='screen'))))
       || (m.video!==undefined && (!m.v5 || !['screen','camera'].includes(m.video)))
       || (m.key!==undefined && (!string(m.key,130) || !/^04[0-9a-f]{128}$/.test(m.key)))
       || (m.relay!==undefined && (typeof m.relay!=='boolean' || !m.key)))
     || !list(voice.signals,7) || voice.signals.some(s=>!id(s?.from) || !id(s.session) || !string(s.payload,16384))) throw invalid()
}

// Даже для сжатых ответов или без Content-Length считаем фактически прочитанные байты.
export async function readPayload(response,limit) {
  const reader=response.body?.getReader()
  if(!reader) throw invalid()
  const decoder=new TextDecoder('utf-8',{fatal:true})
  let text=''
  try {
    if(Number(response.headers.get('Content-Length'))>limit) throw invalid()
    for(;;) {
      const {value,done}=await reader.read()
      if(done) return text+decoder.decode()
      limit-=value.byteLength
      if(limit<0) throw invalid()
      text+=decoder.decode(value,{stream:true})
    }
  } catch {
    await reader.cancel().catch(()=>{})
    throw invalid()
  } finally {reader.releaseLock()}
}
