export function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)),
    x => x.toString(16).padStart(2,'0')).join('')
}

// The native bridge selects the Windows profile. The local browser fixture
// keeps one identity per storage origin.
export async function identity(storage = 'mortcord.1.', bind=false) {
  if(storage !== 'mortcord.1.') throw new Error('Неизвестный профиль Mortcord.')
  const saved = localStorage.getItem(storage+'key')
  const bridge = window.chrome?.webview
  if (!bridge) {
    if(saved && !/^[a-f0-9]{64}$/.test(saved)) throw new Error('Проверьте локальный профиль Mortcord.')
    const token = saved || randomHex(32)
    const previous = localStorage.getItem(storage+'id')
    const id = /^[a-f0-9]{16}$/.test(previous) ? previous : randomHex(8)
    localStorage.setItem(storage+'key',token)
    localStorage.setItem(storage+'id',id)
    return {token,id}
  }
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(null),10000)
    function finish(event) {
      if(event && (typeof event.data!=='string' || !/^(?:[a-f0-9]{64}:|identity:)/.test(event.data))) return
      clearTimeout(timer)
      bridge.removeEventListener('message',finish)
      if(event?.data==='identity:conflict') {
        reject(new Error('В этой папке другой профиль Mortcord. Данные не перезаписаны. Откройте приложение из чистой папки.'))
        return
      }
      if(!/^[a-f0-9]{64}:[a-f0-9]{16}$/.test(event?.data)) {
        reject(new Error('Не удалось прочитать профиль. Проверьте учётную запись Windows и данные Mortcord. Не удаляйте старую папку.'))
        return
      }
      const [token,id]=event.data.split(':')
      if(saved===token) localStorage.removeItem(storage+'key')
      resolve({token,id})
    }
    bridge.addEventListener('message',finish)
    try {bridge.postMessage(bind?'identity:bind':'identity:'+(saved||''))} catch {finish(null)}
  })
}

// The file never leaves the client. Only the square, re-encoded thumbnail is saved.
export async function prepareAvatar(file, personal=false) {
  if(!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size>8*1024*1024)
    throw new Error('Выберите PNG, JPEG или WebP до 8 МБ.')
  let image
  try {
    image=await createImageBitmap(file)
  } catch {
    throw new Error('Не удалось прочитать изображение.')
  }
  try {
    const side=Math.min(image.width,image.height)
    const canvas=document.createElement('canvas')
    const size=personal?96:192
    canvas.width=canvas.height=size
    const ctx=canvas.getContext('2d',{alpha:false})
    ctx.fillStyle='#252736'
    ctx.fillRect(0,0,size,size)
    ctx.imageSmoothingQuality='high'
    ctx.drawImage(image,(image.width-side)/2,(image.height-side)/2,side,side,0,0,size,size)
    for (const quality of [.86,.68,.5,.35]) {
      const encoded=canvas.toDataURL('image/jpeg',quality).split(',')[1]
      if(encoded && encoded.length<=(personal?8192:60*1024)) return encoded
    }
    throw new Error('Выберите изображение меньшего размера.')
  } finally {image.close()}
}
