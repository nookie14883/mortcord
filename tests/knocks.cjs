// Воспроизводим смену громкости без доступа к микрофону и личным записям.
const assert = require('node:assert/strict')
let Mic
globalThis.AudioWorkletProcessor = class { constructor() { this.port = {postMessage(){}} } }
globalThis.registerProcessor = (name,ctor)=>{ if(name==='mortcord-mic') Mic=ctor }
require('../web/mic.js')

const wave = cycles=>Math.sin(2*Math.PI*cycles)
function render(input,automatic=true) {
  globalThis.currentTime=0
  const mic=new Mic({processorOptions:{reset:true,enabled:true,noise:true,neural:true,
    automatic,calibrate:automatic,gain:1,gainDb:0,threshold:-45,tone:'natural'}})
  const output=new Float32Array(input.length)
  let dip=0, clang=0, knock=0
  for(let i=0;i<input.length;i+=128) {
    globalThis.currentTime=i/sampleRate
    mic.process([[input.subarray(i,i+128)]],[[output.subarray(i,i+128)]])
    const desk=mic.filter.neural.desk
    if (desk.clang) clang++
    if (desk.thump) knock++
    if (currentTime<.9) dip=Math.min(dip,mic.gainDb)
  }
  assert.ok(output.every(v=>Number.isFinite(v) && Math.abs(v)<=1))
  return {audio:output.subarray(Math.round(.04*sampleRate)),dip,clang,knock}
}

function measure(rate,pitch) {
  globalThis.sampleRate=rate
  const silence=new Float32Array(128*Math.ceil(rate*1.7/128))
  const knock=silence.map((_,i)=>{
    const t=i/rate-.45
    if(t<0 || t>.29) return 0
    return .66*wave(74*t)*Math.exp(-19*t) + .09*wave(312*t)*Math.exp(-52*t) +
      .026*wave(1600*t)*Math.exp(-170*t)
  })
  const voice=silence.map((_,i)=>{
    const t=i/rate-.9
    if(t<0 || t>.4) return 0
    const phase=pitch*t+22*t*t
    return Math.min(1,t/.012,(.4-t)/.04)*(.028*wave(phase)+.014*wave(3*phase)+.009*wave(7*phase))
  })
  const ring=silence.map((_,i)=>{
    const t=i/rate-.518
    if(t<0 || t>.19) return 0
    return .09*Math.exp(-12*t)*(wave(225*t)+wave(2830*t)+wave(5400*t)+wave(10300*t))
  })
  const hiss=silence.map((_,i)=>{
    const t=i/rate-.515
    return t>=0 && t<.16 ? .043*(wave(4150*t)+wave(5700*t)+wave(9900*t)) : 0
  })
  const mixed=render(voice.map((v,i)=>v+knock[i]))
  const clean=render(voice)
  const metal=render(ring.map((v,i)=>v+knock[i]),false)
  const consonant=render(hiss,false)
  function energy(x,a,b) {
    let sum=0
    for(let i=Math.round(a*rate);i<b*rate;i++) sum+=x[i]*x[i]
    return sum
  }
  const speech=Math.sqrt(energy(mixed.audio,.91,1.02)/energy(clean.audio,.91,1.02))
  const db=(x,y,a,b)=>10*Math.log10(energy(x,a,b)/energy(y,a,b)+1e-12)
  return {rate,pitch,dip:+mixed.dip.toFixed(2),speech:+speech.toFixed(2),knock:mixed.knock,
    knockDb:+db(mixed.audio,knock,.45,.73).toFixed(1),ring:metal.clang,
    ringDb:+db(metal.audio,ring,.54,.69).toFixed(1),hiss:consonant.clang,
    hissDb:+db(consonant.audio,hiss,.54,.64).toFixed(1)}
}
const results=[]
for (const rate of [32000,44100,48000]) for(const pitch of [107,194]) results.push(measure(rate,pitch))
console.table(results)
for(const row of results) {
  assert.ok(row.knock && row.knockDb < -45,'Слышна вибрация стола')
  assert.ok(row.dip > -2,'Удар сбил усиление микрофона')
  assert.ok(row.speech>.94 && row.speech<1.06,'Скачок уровня первого слога')
  assert.ok(row.ring && row.ringDb < -25,'Слышен металлический звон')
  assert.ok(!row.hiss && row.hissDb > -2,'Потеряна шипящая согласная')
}
