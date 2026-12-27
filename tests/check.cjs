// Launch each scenario with its own journal. No dependencies are downloaded.
const {spawn} = require('node:child_process')
const {once} = require('node:events')
const {setTimeout: delay} = require('node:timers/promises')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname,'..')
const target = fs.realpathSync(path.join(root,'target'))
if (path.dirname(target) !== fs.realpathSync(root)) throw new Error('Expected local target directory')
const exe = path.join(target,'debug',process.platform==='win32'?'mortcord.exe':'mortcord')
if (!fs.existsSync(exe)) throw new Error('Build Mortcord first')
const signals = ['SIGINT','SIGTERM','SIGHUP']
if (process.platform==='win32') signals.push('SIGBREAK')

async function test(script, args=[]) {
  const temp=fs.mkdtempSync(path.join(target,'ui-'))
  const env={...process.env,TMP:temp,TEMP:temp,TMPDIR:temp}
  const server=spawn(exe,['--test-ui'],{cwd:temp,env,windowsHide:true,stdio:['ignore','ignore','inherit']})
  const serverExit=once(server,'exit').then(()=>null)
  let child, childExit, interrupted=false
  function stop() {
    for (const p of [child,server]) {
      if (p?.pid && p.exitCode===null && p.signalCode===null && !p.killed) p.kill()
    }
  }
  function interrupt() {
    interrupted=true
    stop()
  }
  for (const signal of signals) process.on(signal,interrupt)
  try {
    // Rust creates this journal only after binding port 4142. Never probe another instance.
    const journal=path.join(temp,'data','mortcord.log')
    const deadline=Date.now()+15000
    while (!fs.existsSync(journal)) {
      if (Date.now()>=deadline) throw new Error('Test server startup timed out')
      if (!await Promise.race([serverExit,delay(50,true)])) {
        throw new Error('Test server did not start. Is port 4142 available?')
      }
    }
    if (interrupted || server.exitCode!==null || server.signalCode!==null) throw new Error('Test server stopped')
    child=spawn(process.execPath,[path.join(__dirname,script),...args],
      {env,stdio:'inherit',windowsHide:true})
    childExit=once(child,'exit')
    const result=await Promise.race([childExit,serverExit])
    if (!result) throw new Error('Test server stopped during '+script)
    if (result[0]!==0) throw new Error(script+' failed')
  } finally {
    stop()
    await Promise.allSettled([childExit,serverExit])
    for (const signal of signals) process.off(signal,interrupt)
  }
  if (interrupted) throw new Error('Tests interrupted')
}

async function run(){
  const preview=process.argv.includes('--preview')?['--preview']:[]
  if(process.argv.includes('--voice')) return test('voice.cjs')
  if(process.argv.includes('--video')) return test('video.cjs',preview)
  if(process.argv.includes('--screen')) return test('screen.cjs')
  if(process.argv.includes('--streamsound')) return test('streamsound.cjs',preview)
  if(process.argv.includes('--mentions')) return test('mentions.cjs',preview)
  if(process.argv.includes('--switcher')) return test('switcher.cjs',preview)
  if(process.argv.includes('--replies')) return test('chat.cjs')
  if(process.argv.includes('--cards')) return test('cards.cjs')
  if(process.argv.includes('--relay')) return test('relay.cjs')
  if(process.argv.includes('--manage')) return test('manage.cjs',preview)
  if(process.argv.includes('--magic')) return test('magic.cjs')
  if(process.argv.includes('--roles')) return test('roles.cjs',preview)
  if(process.argv.includes('--chat')) return test('ui.cjs')
  await test('motion.cjs',preview)
  if(process.argv.includes('--motion')) return
  await test('ui.cjs',preview)
  await test('roles.cjs',preview)
  await test('manage.cjs',preview)
  await test('mentions.cjs',preview)
  await test('switcher.cjs',preview)
  await test('chat.cjs')
  await test('cards.cjs')
  await test('video.cjs')
  await test('screen.cjs')
  await test('streamsound.cjs')
  await test('magic.cjs')
  await test('voice.cjs')
  await test('relay.cjs')
}
run().catch(e=>{console.error(e.message);process.exitCode=1})
