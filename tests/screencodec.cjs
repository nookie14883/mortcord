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
      for (const file of ['screencodec.js','screenrelay.js','base64.js']) if (url === host+file)
        return route.fulfill({contentType:'text/javascript',path:path.resolve(__dirname,'../web',file)})
      errors.push('Внешний запрос')
      return route.abort()
    })
    await page.goto(host)
    await page.evaluate(async () => {
      const {base64,unbase64,packet64}=await import('/base64.js')
      const encode=Uint8Array.prototype.toBase64, decode=Uint8Array.fromBase64
      try {
        for(const fallback of [false,true]) {
          if(fallback) Uint8Array.prototype.toBase64=Uint8Array.fromBase64=undefined
          for(const n of [0,1,2,3,512,3840,8191,8192,8193,32784,44528]) {
            const bytes=Uint8Array.from({length:n+7},(_,i)=>i*37).subarray(5,5+n)
            const expected=btoa(String.fromCharCode(...bytes))
            for(const url of [false,true]) {
              const wire=url ? expected.replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'') : expected
              const result=unbase64(wire,url)
              if(base64(bytes,url)!==wire || result.length!==n || !result.every((b,i)=>b===bytes[i]))
                throw Error('Base64 round trip '+n)
            }
            if(packet64(bytes.subarray(0,12),bytes.slice(12).buffer)!==expected) throw Error('Packet header '+n)
          }
        }
      } finally {
        Uint8Array.prototype.toBase64=encode
        Uint8Array.fromBase64=decode
      }
    })
    const result = await page.evaluate(async () => {
      const {screenCodecAvailable,encodeScreen,decodeScreen,SCREEN_FPS} = await import('/screencodec.js')
      const {publisher,createScreenRelay} = await import('/screenrelay.js')
      const check = (v,reason) => { if (!v) throw Error(reason) }
      check(screenCodecAvailable(),'Нет WebCodecs или потокового видео')
      const delay = ms => new Promise(resolve=>setTimeout(resolve,ms))
      const results = []
      for (const [kind,hz=0] of [['motion',30],['motion',60],['camera',60],['pause'],['resize'],['screen'],['spike'],['budget'],['noise']]) {
        const source = new MediaStreamTrackGenerator({kind:'video'})
        const writer = source.writable.getWriter()
        const canvas = new OffscreenCanvas(1600,900), paint = canvas.getContext('2d')
        const image = new OffscreenCanvas(16,9).getContext('2d',{willReadFrequently:true})
        const packets = [], frames = [], configs = []
        let error, loss=false, recovered=false, first, delta, overflow=false, spikes=0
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
              frames.push({width:value.displayWidth,height:value.displayHeight,ts:value.timestamp,red,green,time:performance.now()})
            } finally { value.close() }
          }
        })()
        const settings = {kind:kind==='camera'?'camera':'screen',width:2560,height:1440,fps:120}
        // VP8 sizes depend on the platform encoder. Inject oversized
        // outputs to exercise retries even on a codec that hits its rate.
        const NativeEncoder = VideoEncoder
        window.VideoEncoder = class extends NativeEncoder {
          constructor(init) {
            super({...init,output(chunk) {
              const inject = kind==='spike' ? 2 : kind==='budget' ? 1 : 0
              if (chunk.type==='delta' && spikes<inject) {
                spikes++
                return init.output({type:'delta',byteLength:16001})
              }
              if (kind!=='noise' || overflow) return init.output(chunk)
              overflow=true
              init.output({type:'key',byteLength:126001})
            }})
          }
          configure(config) {
            configs.push(config)
            super.configure(config)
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
            paint.fillRect(10+(i*20)%1450,120,100,100)
            if (kind==='pause' && i===2) {
              paint.fillStyle='#19e419'
              paint.fillRect(660,360,180,180)
            }
          }
          const frame = new VideoFrame(canvas,{timestamp:Math.round(i*1e6/(hz||20))})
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
          if (hz) {
            if (kind==='camera') check(width===960 && height===540 && green>160 && red<60,'Размер или цвет камеры')
            else check(width===1280 && height===720 && red>160 && green<60,'Размер или цвет экрана')
            // Pace real 30/60 Hz sources against an absolute clock. Count
            // decoded frames during two seconds, excluding initial warm-up.
            const start=performance.now()
            for(let i=1;i<=Math.ceil(hz*2.25);i++) {
              await delay(Math.max(0,start+i*1000/hz-performance.now()))
              await send(i)
            }
            const sample=frames.filter(f=>f.time>=start+250 && f.time<start+2250)
            const camera=kind==='camera'
            check(configs[0].framerate===(camera?20:SCREEN_FPS) && configs[0].bitrate===1100000,
              'Начальная частота кадров и битрейт')
            check(sample.length>=(camera?30:50),'Мало декодированных кадров при '+hz+' Гц')
            const fps=+(1000*(sample.length-1)/(sample.at(-1).time-sample[0].time)).toFixed(1)
            check(fps>=(camera?15:25) && fps<=(camera?21:31),'Частота кадров при '+hz+' Гц — '+fps)
            results.push({kind,hz,fps})
            check(sample.every(f=>f.width===width && f.height===height),'Разрешение в движении')
          } else if (kind==='pause') {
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
          } else if (kind==='resize') {
            // Change the frame rate alone, too. Never write another source
            // frame: editing quality on an idle desktop must update viewers.
            for (const [height,fps,bitrate] of [[480,12,580000],[480,20,700000],[720,30,1100000]]) {
              const count=frames.length
              sender.reconfigure({width:height===480?854:1280,height,fps,bitrate})
              await until(()=>frames.length>count,'Смена качества на статичном экране')
              const config=configs.at(-1), last=frames.at(-1)
              check(last.height===height && last.red>160 && packets.at(-1).key,'Опорный кадр нового размера')
              check(config.framerate===fps && config.bitrate<=bitrate,'Частота и бюджет после смены качества')
            }
            sender.close()
            const intent={kind:'screen',profile:settings,live:true,sound:true,track:source,room:new Set([2])}
            let emit,applied
            const tx=publisher(intent,fail,(_,options,output)=>{
              emit=output
              return {reconfigure:p=>{applied=p},close(){}}
            })
            emit(new Uint8Array(512),true)
            tx.take(160,performance.now())
            emit(new Uint8Array(32),false)
            intent.profile={width:960,height:540,fps:12,bitrate:580000}
            tx.reconfigure()
            emit(new Uint8Array(32),false)
            check(applied===intent.profile && !tx.take(1024,performance.now()),'Остаток прежнего кадра или дельты')
            emit(new Uint8Array(64),true)
            const packet=tx.take(44500,performance.now())
            check(packet?.length===82 && packet.buffer.byteLength===82,'Лишняя память под малый кадр')
            tx.close()

            // Hold one exchange carrying stream audio. Neither a stale
            // dialog nor the current one may abort the in-flight response.
            let release,flight,audio=0,calls=0
            const blocked=new Promise(resolve=>{release=resolve})
            const videoKey=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt'])
            const peer={id:2,session:2,route:{videoKey},v6:true,v7:true}
            const relay=createScreenRelay({session:1,channel:1,notify:fail,
              streamAudio:{take:()=>{audio++;return new Uint8Array(8)}},
              exchange:async (channel,session,seq,to,data,signal)=>{
                calls++
                if (!flight) {flight=signal;await blocked}
                return {frames:[]}
              }})
            try {
              relay.sync(new Map([[2,peer]]),intent,null,null,fail)
              await until(()=>flight,'Первый запрос со звуком')
              relay.reconfigure({...intent})
              intent.profile=settings
              relay.reconfigure(intent)
              check(!flight.aborted && audio===1,'Обрыв звука при смене качества')
              release()
              await until(()=>calls>=2 && audio>=2,'Продолжение звука после смены качества')
            } finally {release();relay.close()}
          } else if (kind==='budget') {
            await send(1)
            await until(()=>frames.length>=2,'Восстановление одиночной дельты')
            check(spikes===1 && configs[0].bitrate===1100000 && configs.at(-1).bitrate===800000,
              'Временное ограничение бюджета VP8')
            // Advance the call clock while the shared window is idle.
            const now=performance.now.bind(performance)
            let offset=0
            performance.now=()=>now()+offset
            try {
              for (const [elapsed,rate,reset] of [[1250,800000,true],[8000,1100000,true],[1250,1100000,false]]) {
                const count=frames.length, before=configs.length
                offset+=elapsed
                sender.adapt(false)
                await until(()=>frames.length>count,'Неподвижный экран после потери')
                check(configs.length===before+Number(reset) && configs.at(-1).bitrate===rate,
                  'Возврат к штатным настройкам VP8')
                check(packets.at(-1).key && frames.at(-1).height===720,'Опорный кадр в паузе')
              }
            } finally {delete performance.now}
          } else if (kind==='spike') {
            for(let i=1;i<=2;i++) {
              await send(i)
              await until(()=>frames.length>i,'Восстановление после переполнения дельты')
              check(spikes===i && packets[i].key && frames[i].height===720,'Повторный ключевой кадр')
              check(configs.at(-1).framerate===(i===1?SCREEN_FPS:20),'Реакция на повторное переполнение')
            }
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
            check(configs.at(-1).width===1280 && configs.at(-1).framerate===20 && configs.at(-1).bitrate===800000,
              'Сначала понизить частоту и битрейт, сохранив 720p')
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
