// Подготовка обложек перед отправкой.
const limit=46*1024
const asGif=bytes=>'data:image/gif;base64,'+btoa(String.fromCharCode(...bytes))

// У небольших GIF сохраняем исходные кадры без перекодировки. Пропускаем
// комментарии и служебные расширения по длине блоков, не просматривая пиксели.
function cleanGif(bytes) {
  const invalid=()=>{throw new Error('Не удалось прочитать GIF.')}
  const table=flags=>flags&128?6<<(flags&7):0
  if(!/^GIF8[79]a$/.test(String.fromCharCode(...bytes.subarray(0,6)))) invalid()
  let pos=13+table(bytes[10]),written=pos,frames=0
  while(pos<bytes.length) {
    const start=pos,kind=bytes[pos++]
    if(kind===0x3b && frames) {
      bytes[written++]=0x3b
      return bytes.subarray(0,written)
    }
    let label
    if(kind===0x2c) {
      // Дескриптор кадра, локальная палитра и размер кода LZW.
      pos+=9+table(bytes[pos+8])
      if(!(bytes[pos]>=2 && bytes[pos]<=8 && bytes[pos+1])) invalid()
      pos++
      frames++
    } else if(kind===0x21) label=bytes[pos++]
    else invalid()
    const data=pos
    while(true) {
      if(pos>=bytes.length) invalid()
      const n=bytes[pos++]
      if(!n) break
      pos+=n
    }
    if(label===0xf9) {
      // Graphic Control Extension: задержка, прозрачность, смена кадра.
      if(bytes[data]!==4 || pos-data!==6) invalid()
    } else if(label===0xff) {
      const app=String.fromCharCode(...bytes.subarray(data+1,data+12))
      if(bytes[data]!==11 || !['NETSCAPE2.0','ANIMEXTS1.0'].includes(app) ||
        bytes[data+12]!==3 || bytes[data+13]!==1) continue
      // У расширения цикла нужен только счётчик, без произвольных данных.
      bytes.copyWithin(written,start,data+16)
      written+=data+16-start
      bytes[written++]=0
      continue
    } else if(kind!==0x2c) continue
    bytes.copyWithin(written,start,pos)
    written+=pos-start
  }
  invalid()
}

function crop(source,w,h,width,ratio) {
  const canvas=document.createElement('canvas')
  canvas.width=width
  canvas.height=Math.round(width/ratio)
  const scale=Math.max(width/w,canvas.height/h)
  const ctx=canvas.getContext('2d',{alpha:false})
  ctx.fillStyle='#272347'
  ctx.fillRect(0,0,width,canvas.height)
  ctx.imageSmoothingQuality='high'
  ctx.drawImage(source,(width-w*scale)/2,(canvas.height-h*scale)/2,w*scale,h*scale)
  return canvas
}

// Индексированная палитра 3:3:2. Короткий словарь позволяет писать только 9-битные коды GIF.
function pixels(out,rgba) {
  let bits=0,size=0
  const codes=[],dict=new Map()
  function emit(value) {
    bits|=value<<size
    size+=9
    while(size>=8) {codes.push(bits&255);bits>>>=8;size-=8}
  }
  emit(256)
  let prev=-1
  for(let i=0;i<rgba.length;i+=4) {
    const color=(rgba[i]&224)|((rgba[i+1]&224)>>3)|(rgba[i+2]>>6)
    if(prev<0) {prev=color;continue}
    const key=prev*256+color
    if(dict.has(key)) {prev=dict.get(key);continue}
    emit(prev)
    if(dict.size<250) dict.set(key,258+dict.size)
    else {emit(256);dict.clear()}
    prev=color
  }
  emit(prev)
  emit(257)
  if(size) codes.push(bits&255)
  for(let i=0;i<codes.length;i+=255) out.push(Math.min(codes.length-i,255),...codes.slice(i,i+255))
  out.push(0)
}

async function animate(bytes,w,h,ratio) {
  if(!window.ImageDecoder) throw new Error('В этой версии WebView2 выберите GIF до 46 КБ.')
  const decoder=new ImageDecoder({data:bytes,type:'image/gif',preferAnimation:true})
  try {
    await decoder.tracks.ready
    await decoder.completed
    const count=decoder.tracks.selectedTrack.frameCount
    if(!count || count>240 || count*w*h>100e6) throw new Error('Выберите более короткую GIF.')
    const le=n=>[n&255,n>>8]
    for(const [width,cap] of [[240,16],[180,12],[144,8],[120,5]]) {
      const height=Math.round(width/ratio)
      const dims=[...le(width),...le(height)]
      const out=[71,73,70,56,57,97,...dims,247,0,0]
      for(let i=0;i<256;i++) out.push(Math.round((i>>5)*255/7),Math.round((i>>2&7)*255/7),(i&3)*85)
      out.push(33,255,11,...new TextEncoder().encode('NETSCAPE2.0'),3,1,0,0,0)
      const frames=Math.min(count,cap)
      for(let i=0;i<frames && out.length<limit;i++) {
        const {image}=await decoder.decode({frameIndex:Math.floor(i*count/frames)})
        try {
          const delay=Math.max(2,Math.min(65535,Math.round((image.duration||1e5)*count/frames/1e4)))
          out.push(33,249,4,0,...le(delay),0,0,44,0,0,0,0,...dims,0,8)
          const ctx=crop(image,w,h,width,ratio).getContext('2d')
          pixels(out,ctx.getImageData(0,0,width,height).data)
        } finally {image.close()}
      }
      if(out.length<limit) return asGif([...out,59])
    }
    throw new Error('Не удалось сжать GIF. Попробуйте короче.')
  } finally {decoder.close()}
}

export async function bannerFile(file,server) {
  const ratio=server?2:3
  if(!file.size || file.size>8*1024*1024 || !/^image\/(gif|png|jpeg|webp)$/.test(file.type))
    throw new Error('Выберите JPG, PNG, WebP или GIF до 8 МБ.')
  if(file.type==='image/gif') {
    const bytes=new Uint8Array(await file.arrayBuffer())
    const w=bytes[6]+bytes[7]*256,h=bytes[8]+bytes[9]*256
    if(!w||!h||w*h>12e6) throw new Error('Слишком большая GIF.')
    if(bytes.length<=limit && w<=1920 && h<=1080) return asGif(cleanGif(bytes))
    return animate(bytes,w,h,ratio)
  }
  const bitmap=await createImageBitmap(file)
  try {
    const canvas=crop(bitmap,bitmap.width,bitmap.height,server?576:672,ratio)
    for(const quality of [.91,.78,.62,.45,.28]) {
      const data=canvas.toDataURL('image/jpeg',quality)
      if(data.length<=23+Math.floor(limit/3)*4) return data
    }
    throw new Error('Выберите картинку поменьше.')
  } finally {bitmap.close()}
}
