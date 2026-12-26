export function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)),
    x => x.toString(16).padStart(2,'0')).join('')
}

// Native windows keep their keys under Windows DPAPI. The browser-only test
// mode stays independent, using one origin-scoped profile per slot.
export async function identity(storage) {
  const saved = localStorage.getItem(storage+'key')
  const bridge = window.chrome?.webview
  if (!bridge) {
    const token = saved || randomHex(32)
    const id = localStorage.getItem(storage+'id') || randomHex(8)
    localStorage.setItem(storage+'key',token)
    localStorage.setItem(storage+'id',id)
    return {token,id}
  }
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(null),10000)
    function finish(event) {
      clearTimeout(timer)
      bridge.removeEventListener('message',finish)
      if(!/^[a-f0-9]{64}:[a-f0-9]{16}$/.test(event?.data)) {
        reject(new Error('Не удалось открыть профиль. Проверьте учётную запись Windows и папку данных Mortcord.'))
        return
      }
      const [token,id]=event.data.split(':')
      if(saved===token) localStorage.removeItem(storage+'key')
      resolve({token,id})
    }
    bridge.addEventListener('message',finish)
    bridge.postMessage('identity:'+(saved||''))
  })
}

// The file never leaves the client. Only the square, re-encoded thumbnail is saved.
export async function prepareAvatar(file) {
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
    canvas.width=canvas.height=192
    const ctx=canvas.getContext('2d',{alpha:false})
    ctx.fillStyle='#252736'
    ctx.fillRect(0,0,192,192)
    ctx.imageSmoothingQuality='high'
    ctx.drawImage(image,(image.width-side)/2,(image.height-side)/2,side,side,0,0,192,192)
    for (const quality of [.86,.68,.5]) {
      const encoded=canvas.toDataURL('image/jpeg',quality).split(',')[1]
      if(encoded?.length<=60*1024) return encoded
    }
    throw new Error('Выберите изображение меньшего размера.')
  } finally {image.close()}
}
