// Isolated Chromium and synthetic video. No capture request or HTTP server.
const {chromium} = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')
const host = 'http://127.0.0.1:45939/'

async function main() {
  const browser = await chromium.launch({
    executablePath:process.env.MORTCORD_CHROMIUM || undefined, chromiumSandbox:true,
    args:['--disable-background-networking','--disable-sync','--metrics-recording-only',
      '--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND']
  })
  try {
    const page = await browser.newPage({serviceWorkers:'block'})
    const errors = []
    page.on('pageerror',e=>errors.push(e.name))
    await page.route('**/*',route=>{
      const url = route.request().url()
      if (url === host) return route.fulfill({contentType:'text/html',body:'<!doctype html><title>VP8</title>'})
      if (url === host+'screencodec.js') return route.fulfill({contentType:'text/javascript',
        path:path.resolve(__dirname,'../web/screencodec.js')})
      errors.push('Внешний запрос')
      return route.abort()
    })
    await page.goto(host)
    const result = await page.evaluate(async () => {
      const {screenCodecAvailable,encodeScreen,decodeScreen} = await import('/screencodec.js')
      const check = (v,reason) => { if (!v) throw Error(reason) }
      check(screenCodecAvailable(),'Нет WebCodecs или потокового видео')
      const delay = ms => new Promise(resolve=>setTimeout(resolve,ms))
      const results = []
      for (const kind of ['pause','screen','camera','noise']) {
        const source = new MediaStreamTrackGenerator({kind:'video'})
        const writer = source.writable.getWriter()
        const canvas = new OffscreenCanvas(1600,900), paint = canvas.getContext('2d')
        const image = new OffscreenCanvas(16,9).getContext('2d',{willReadFrequently:true})
        const packets = [], frames = []
        let error, loss=false, recovered=false, first, delta, overflow=false
        const fail = e => { error = e }
        const until = async (test,reason) => {
          for (let i=0;i<180;i++) {
            if (error) throw error
            if (test()) return
            await delay(20)
          }
          throw Error(kind+' · '+reason+' · '+packets.length+' пакетов, '+frames.length+' кадров')
        }
        const receiver = decodeScreen(fail)
        const reader = new MediaStreamTrackProcessor({track:receiver.track}).readable.getReader()
        const consume = (async () => {
          for (;;) {
            const {done,value} = await reader.read()
            if (done) return
            try {
              image.drawImage(value,0,0,16,9)
              const [red,green] = image.getImageData(7,4,1,1).data
              frames.push({width:value.displayWidth,height:value.displayHeight,ts:value.timestamp,red,green})
            } finally { value.close() }
          }
        })()
        const settings = {kind:kind==='camera'?'camera':'screen',width:2560,height:1440,fps:120}
        // VP8 sizes depend on the platform encoder. Inject one oversized
        // output to force the retry even on a codec that always hits its rate.
        const NativeEncoder = VideoEncoder
        if (kind==='noise') window.VideoEncoder = class extends NativeEncoder {
          constructor(init) {
            super({...init,output(chunk) {
              if (overflow) return init.output(chunk)
              overflow=true
              init.output({type:'key',byteLength:126001})
            }})
          }
        }
        const sender = encodeScreen(source,settings,(bytes,key)=>{
          packets.push({size:bytes.length,key,time:performance.now()})
          if (key) first ??= bytes
          else delta ??= bytes
          if (loss && !key) {
            loss=false
            receiver.reset()
            if (receiver.push(bytes,false)) error=Error('Дельта прошла без опорного кадра')
            sender.keyframe()
            return
          }
          if (receiver.push(bytes,key) && key && delta && !loss) recovered=true
        },fail)
        window.VideoEncoder = NativeEncoder
        async function send(i) {
          if (kind==='noise') {
            const pixels=paint.createImageData(canvas.width,canvas.height)
            let seed=5
            for(let j=0;j<pixels.data.length;j+=4) {
              seed=(Math.imul(seed,1664525)+1013904223)>>>0
              pixels.data[j]=seed>>24&255
              pixels.data[j+1]=seed>>16&255
              pixels.data[j+2]=seed>>8&255
              pixels.data[j+3]=255
            }
            paint.putImageData(pixels,0,0)
          } else {
            paint.fillStyle=kind==='camera'?'#19e419':'#e41919'
            paint.fillRect(0,0,1600,900)
            paint.fillStyle='white'
            paint.font='32px sans-serif'
            paint.fillText('Mortcord '+i,24,90)
            paint.fillRect(10+i*20,120,100,100)
            if (kind==='pause' && i===2) {
              paint.fillStyle='#19e419'
              paint.fillRect(660,360,180,180)
            }
          }
          const frame = new VideoFrame(canvas,{timestamp:i*50000})
          try { await writer.write(frame) } finally { frame.close() }
        }
        // Hold one write while several actual VP8 frames finish decoding.
        // Only the most recent one may follow it, and none after a reset.
        async function slowOutput(reset) {
          const NativeDecoder=VideoDecoder, proto=WritableStreamDefaultWriter.prototype
          const write=proto.write, writes=[], decoded=[]
          let run, release
          const blocked=new Promise(resolve=>{release=resolve})
          receiver.reset()
          try {
            window.VideoDecoder=class extends NativeDecoder {
              constructor(init) {
                super({...init,output(frame) {
                  decoded.push(frame.timestamp)
                  init.output(frame)
                }})
                run=this
              }
            }
            proto.write=function(frame) {writes.push(frame.timestamp);return blocked}
            for(let i=0;i<3;i++) check(receiver.push(first,true),'Приём ключевого кадра')
            await run.flush()
            check(decoded.length===3 && writes.length===1,'Занятый вывод')
            if(reset) receiver.reset()
            release()
            await delay(10)
            check(writes.length===(reset?1:2) && (reset || writes[1]===decoded[2]),'Очередь вывода')
          } finally {
            release()
            proto.write=write
            window.VideoDecoder=NativeDecoder
          }
        }
        try {
          await send(0)
          await until(()=>frames.length,'Первый ключевой кадр')
          check(packets[0].key,'Первый пакет не ключевой')
          const {width,height,red,green} = frames[0]
          if (kind==='pause') {
            const start=performance.now()
            await send(1)
            await send(2)
            await until(()=>frames.at(-1).green>160,'Последнее изменение не дошло')
            const lastUpdateMs=Math.round(performance.now()-start)
            const keys=packets.filter(p=>p.key).length
            check(lastUpdateMs<500 && keys===1,'Последнее изменение дожидалось ключевого кадра')
            const count=packets.length
            await delay(120)
            check(packets.length===count,'Повторная отправка неподвижного кадра')
            results.push({lastUpdateMs,keys})
            sender.close()
            await slowOutput(false)
            await slowOutput(true)
          } else if (kind==='screen') {
            check(width===1280 && height===720 && red>160 && green<60,'Размер или цвет экрана')
            await until(()=>frames.length>=2,'Неподвижный экран')
            check(packets[1].key && packets[1].time-packets[0].time<=1550,'Интервал ключевых кадров')
            loss=true
            for(let i=1;i<=26;i++) {await send(i);await delay(64)}
            await until(()=>recovered && frames.length>15,'Возврат после потери')
            const bad=first.slice()
            bad[6]=255; bad[7]=7
            check(!receiver.push(bad,true) && !receiver.push(delta,false),'Проверка разрешения')
            check(!receiver.push(first,false) && !receiver.push(new Uint8Array(126001),true),'Проверка типа и размера')
            sender.adapt(true)
            await send(27)
            await delay(1650)
            sender.adapt(true)
            await send(28)
            await until(()=>frames.at(-1).width<=960,'Снижение разрешения')
            const before=packets.length
            source.enabled=false
            await send(29)
            sender.keyframe()
            await delay(350)
            check(packets.length===before,'Отключённый источник продолжил передачу')
            source.enabled=true
            await send(30)
            await until(()=>packets.length>before,'Возврат источника')
            check(packets[before].key,'Нет ключевого кадра при возврате источника')
          } else if (kind==='camera') {
            check(width===960 && height===540 && green>160 && red<60,'Размер или цвет камеры')
            for(let i=1;i<12;i++) {await send(i);await delay(60)}
            await until(()=>frames.length>=8,'Поток камеры')
          } else check(overflow && width<=960 && height<=540,'Восстановление после переполнения')
          check(frames.every((f,i)=>!i || f.ts>frames[i-1].ts),'Немонотонный PTS')
          check(packets.every(p=>p.size>0 && p.size<=(p.key?126000:16000)),'Размер VP8')
          results.push({kind,width,height,frames:frames.length,maxBytes:Math.max(...packets.map(p=>p.size))})
        } finally {
          sender.close()
          receiver.close()
          await delay(40)
          check(source.readyState==='live' && receiver.track.readyState==='ended','Владение треками')
          await reader.cancel()
          await consume
          await writer.close()
          source.stop()
        }
        if (error) throw error
      }
      return results
    })
    console.log(result)
    assert.deepEqual(errors,[])
  } finally { await browser.close() }
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
