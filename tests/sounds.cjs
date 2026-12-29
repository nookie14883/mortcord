const assert = require('node:assert/strict')
const {mkdirSync, readFileSync, realpathSync, writeFileSync} = require('node:fs')
const {join, relative} = require('node:path')

const root = realpathSync(join(__dirname, '..'))
const kinds = ['join','leave','mute','unmute','deafen','undeafen','peerIn','peerOut','screenStart','mention']
const previewRate = 48000

function check([left,right], label) {
  assert.ok(left instanceof Float32Array && right instanceof Float32Array, label)
  assert.ok(left.length > 2 && left.length === right.length, label)
  for (const channel of [left,right]) {
    assert.ok(channel[0] === 0 && channel.at(-1) === 0, label+' · края не в нуле')
    assert.ok(Math.max(Math.abs(channel[1]),Math.abs(channel.at(-2))) < .01, label+' · резкий край')
  }
  let peak = 0, mid = 0, side = 0
  for (let i = 0; i < left.length; i++) {
    const l = left[i], r = right[i]
    peak = Math.max(peak,Math.abs(l),Math.abs(r))
    mid += (l+r)**2
    side += (l-r)**2
  }
  assert.ok(peak >= .08 && peak <= .2, label+' · пик '+peak)
  assert.ok(mid > side, label+' · сильное ослабление в моно')
  assert.ok(side > mid*1e-6, label+' · нет стерео')
}

function wave(cues,level) {
  const gap = i => i === 0 ? 0 : Math.round(previewRate * (i%2 ? .32 : .6))
  const frames = cues.reduce((n,[left],i)=>n+gap(i)+left.length,0)
  const wav = Buffer.alloc(44+frames*4)
  wav.write('RIFF',0)
  wav.writeUInt32LE(wav.length-8,4)
  wav.write('WAVEfmt ',8)
  wav.writeUInt32LE(16,16)
  wav.writeUInt16LE(1,20) // PCM
  wav.writeUInt16LE(2,22)
  wav.writeUInt32LE(previewRate,24)
  wav.writeUInt32LE(previewRate*4,28)
  wav.writeUInt16LE(4,32)
  wav.writeUInt16LE(16,34)
  wav.write('data',36)
  wav.writeUInt32LE(frames*4,40)
  let offset = 44
  cues.forEach(([left,right],i)=>{
    offset += gap(i)*4
    for (let j = 0; j < left.length; j++) {
      wav.writeInt16LE(Math.round(left[j]*level*32767),offset)
      wav.writeInt16LE(Math.round(right[j]*level*32767),offset+2)
      offset += 4
    }
  })
  assert.equal(offset,wav.length)
  return wav
}

function preview(cues, name='sounds', level=3.5) {
  const dir = join(root,'dist')
  mkdirSync(dir,{recursive:true})
  assert.equal(relative(root,realpathSync(dir)),'dist')
  const version = readFileSync(join(root,'Cargo.toml'),'utf8').match(/^version = "(\d+\.\d+\.\d+)"/m)[1]
  const path = join(dir,'Mortcord-'+version+'-'+name+'.wav')
  writeFileSync(path,wave(cues,level),{flag:'wx'})
  console.log(path)
}

async function main() {
  const source = readFileSync(join(root,'web','sounds.js'))
  const {renderCue} = await import('data:text/javascript;base64,'+source.toString('base64'))
  const cues = []
  for (const kind of kinds) {
    const cue = renderCue(previewRate,kind)
    check(cue,kind+' '+previewRate)
    cues.push(cue)
    for (const rate of [44100,96000]) {
      const other = renderCue(rate,kind)
      check(other,kind+' '+rate)
      assert.ok(Math.abs(other[0].length/rate-cue[0].length/previewRate) <= 1/44100, kind+' · длительность')
    }
  }
  const mention = [renderCue(previewRate,'mention')]
  const asset = join(root,'assets','mention.wav')
  const native = wave(mention,1)
  if (process.argv.includes('--asset')) {
    assert.equal(relative(root,realpathSync(join(root,'assets'))),'assets')
    writeFileSync(asset,native,{flag:'wx'})
  }
  assert.ok(readFileSync(asset).equals(native),'Сигнал Windows отличается от звука в звонке')
  if (process.argv.includes('--preview')) preview(cues)
  if (process.argv.includes('--mention')) preview(mention,'mention',.75)
  console.log('OK: '+kinds.length+' стереосигналов, 44,1 / 48 / 96 кГц, пики, плавные края и моно')
}
main().catch(e=>{ console.error(e.message); process.exitCode = 1 })
