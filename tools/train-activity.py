"""Train the gain-independent speech gate in web/mic.js using synthetic data.

python -I tools/train-activity.py > weights.txt
"""
import json
import sys

import numpy as np
import torch
from torch import nn


def scene(rng, rate, n=128):
    length = round(rate*.04)
    t = np.arange(length)[None, :]/rate
    f = np.fft.rfftfreq(length, 1/rate)

    def u(a=0., b=1.):
        return rng.uniform(a, b, (n, 1))

    def wave(phase):
        return np.sin(2*np.pi*(phase+u()))

    def noise():
        return rng.standard_normal((n, length))

    def eq(x, mask):
        return np.fft.irfft(np.fft.rfft(x)*mask)

    def scale(x, db):
        return x*10**(db/20)/np.sqrt(np.mean(x*x, axis=1, keepdims=True)+1e-18)

    # Voices with varying pitch, formants and a noisy, unvoiced onset.
    pitch = u(74, 349)
    phase = pitch*t*(1+t*u(-1.8, 1.8))+u(0, .05)*wave(t*u(10, 36))
    source = sum(wave(k*phase)*u(.1, 1.8)/k for k in range(1, 13))
    formant = sum(u(.8, 7)/(1+((f-u(a, b))/u(75, 360))**2)
                  for a, b in [(240, 820), (890, 2300), (2400, 3900)])
    source = np.where(u()<.1, wave(phase), eq(source, .25+formant))
    fricative = u()<.33
    centre = u(2150, 7700)
    breath = eq(noise(), np.exp(-((f-centre)/u(480, 3100))**2))
    source = np.where(fricative, breath, source)
    start = u(-.064, .024)
    end = u(.018, .110)
    amp = np.clip(np.minimum((t-start)/u(.001, .016), (end-t)/u(.002, .019)), 0, 1)
    speech = scale(source, u(-51, -10))*amp*(u()<.56)

    # Gain and room colour vary independently. Include fan resonances,
    # speech-band hum, wideband rustle, fabric rubs and granular scraping.
    # Simulate a fan's blade tone with independent narrow and diffuse noise.
    room = eq(noise(), (1+f/u(55, 1000))**u(-2, -.3))
    room = scale(room, u(-78, -31))
    room += scale(wave(t*u(50, 310)), u(-86, -40))
    room += scale(eq(noise(), np.exp(-((f-u(110, 620))/u(38, 340))**2)), u(-81, -43))
    texture = noise()*(u(.05, .5)+np.abs(wave(u(11, 150)*t))**u(1, 12))
    texture *= 1+u(0, 3)*(rng.random(texture.shape)<u(.005, .09))
    texture = eq(texture, (1+f/u(180, 5200))**u(-1.7, .35) * (f/(f+u(40, 3800)))**u(.4, 1.4))
    texture *= np.clip(np.minimum((t-u(-.05, .026))/.01, (u(.012, .075)-t)/.01), 0, 1)
    room += scale(texture, u(-64, -20))*(u()<.50)

    base = u(95,350)
    fan = wave(base*t) + u(.0,.3)*wave(base*t*2) + u(.0,.13)*wave(base*t*3)
    fan += u(.06,.45)*wave(t*u(110,600))
    fan += u(.08,.57)*scale(eq(noise(),np.exp(-((f-u(128,535))/u(90,275))**2)),0)
    fan += u(.06,.35)*scale(eq(noise(),np.exp(-((f-u(600,1900))/u(320,1430))**2)),0)
    fan += u(.004,.056)*noise()
    fan *= (u(.68,1.1)+u(.0,.38)*wave(t*u(5,54)))
    room = np.where(u()<.45, scale(fan,u(-62,-24)) + room*.16, room)

    # Overlapping switches, key releases and resonant impacts on the desk.
    hit = np.zeros_like(room)
    desk = u()<.32
    mouse = (u()<.52) & ~desk
    for off in range(3):
        age = t-u(-.047,.037)
        d = age.clip(0)
        hz = np.where(desk,u(68,230),np.where(mouse,u(1700,10900),u(340,2100)))
        decay = np.where(desk,u(17,58),np.where(mouse,u(190,1200),u(53,195)))
        carrier = wave(d*hz)*np.exp(-d*decay)
        carrier += u(.08,.65)*wave(d*u(340,970))*np.exp(-d*u(54,171))
        carrier += np.where(desk,u(.002,.18),u(.1,1.3))*wave(d*u(1000,3500))*np.exp(-d*u(88,398))
        carrier += np.where(desk,u(.005,.11),u(.22,1.9))*noise()*np.exp(-d*u(290,1800))
        carrier *= (age>0)*(1-np.exp(-d*u(1310,22500)))
        hit += carrier*10**(u(-35,-3)/20)*(u()<(.75 if off==0 else .4))
    hit *= (u()<.77)
    # A fabric surface, handling noise and clusters of paper crackle.
    rustle = eq(noise()*(.36+np.abs(wave(t*u(7,110)))**u(2,6)),1/(1+(f/u(250,5100))**u(.2,1.9)))
    rustle += u(.01,.38)*noise()*(u(.18,.54)+np.abs(wave(t*u(10,65))))
    room += scale(rustle,u(-56,-18))*(u()<.24)

    # Microphone response, narrowband resampling, short room echo and clipping.
    response = np.minimum(1,(u(4400,22000)/np.maximum(1,f))**9)
    response *= np.minimum(1,f/u(44,145))**u(.45,2)
    delay = np.rint(rate*u(.0015,.014))
    response = response*(1+u(.0,.35)*np.exp(-2j*np.pi*delay*f/rate))
    y, a, b = (eq(x,response) for x in (speech,room,hit))
    v, h, r = (np.mean(x*x,axis=1) for x in (y,b,a))
    keep = (v>1e-15) & (v>np.maximum(.34*r,.018*h))
    reliable = (v==0) | keep
    mix = np.clip((y+b+a)*10**(u(-4,12)/20),-1,1)
    return mix, keep, reliable


def features(wave, rate):
    n, width = wave.shape
    step = int(rate/4800+.5)
    count = width//step
    eps = 1e-12
    used = count*step
    st = wave[:,:used].reshape(n,count,step)
    slopes = np.diff(wave[:,:used],axis=1,prepend=wave[:,:1])
    dd = np.diff(slopes,axis=1,prepend=slopes[:,:1])
    high = (slopes**2).reshape(n,count,step).mean(2)*(rate/48000)**2
    bend = (dd**2).mean(1)*(rate/48000)**4
    y = st.mean(2)
    power = np.mean(st**2,axis=(1,2))
    low = np.mean(y*y,axis=1)
    x = np.empty_like(y)
    slow = np.zeros(n)
    for k in range(count):
        slow += .16*(y[:,k]-slow)
        x[:,k] = y[:,k]-slow
    ene = x*x
    prefix = np.cumsum(ene,axis=1)
    energy = prefix[:,-1]
    spec = np.fft.rfft(x,n=2*count)
    ac = np.fft.irfft(spec*spec.conj())[:,:count]
    lags = np.arange(2,int(.0138*rate/step)+1)
    norm = energy[:,None]-prefix[:,lags-1]+prefix[:,count-lags-1]
    ac = 2*ac[:,lags]/(norm+eps)
    valley = np.minimum.accumulate(ac,axis=1)
    eligible = np.where((valley<-.03)&(lags>=.0023*rate/step),ac,0.)
    best = np.maximum(0,eligible.max(1))
    lag = np.where(best>0,lags[eligible.argmax(1)],0)
    j = np.arange(1,count)[None,:]
    z = x[:,1:]-x[:,:-1]
    d = np.take_along_axis(z, j-lag[:,None]-1, axis=1)
    live = (j>lag[:,None]) & (lag[:,None]>0)
    details = 2*(d*z*live).sum(1)/(((d*d+z*z)*live).sum(1)+eps)

    def ratio(a,b):
        return np.clip(.5*np.log10((a+1e-10)/(b+1e-10)),-2.,2.)

    treble = high.mean(1)
    out = [best, lag*step/rate*80, details, valley.min(1).clip(max=0), ratio(low,power),
           ratio(energy/count,low),ratio(treble,power),ratio(bend,treble),
           ratio(ene.max(1),energy/count),ratio(high.max(1),treble)]
    for a in [ene,high]:
        q = [a[:,np.arange(count)*4//count==i].sum(1) for i in range(4)]
        out.extend([ratio(q[1],q[0]),ratio(q[2],q[1]),ratio(q[3],q[2]),
                    ratio(q[2]+q[3],q[0]+q[1])])
    size = 2**int(np.log2(rate*.024))
    start = size//2
    y = wave[:,start:start+size]*np.sin(np.pi*(np.arange(size)+.5)/size)
    f = np.fft.rfftfreq(size,1/rate)
    p = np.abs(np.fft.rfft(y))**2*4/size**2
    bands = [p[:,(f>=l)&(f<r)] for l,r in [(1,340),(340,1050),(1050,4500),(4500,9000),(9000,16000)]]
    a,b,c,d,e = [b.sum(1) for b in bands]
    out.extend([ratio(b,a),ratio(c,b),ratio(d,c),ratio(e,d)])
    for b in bands[:4]:
        out.append(b.max(1)/(b.sum(1)+eps))
    return np.stack(out,1)


def data(seed,batches):
    rng = np.random.default_rng(seed)
    rates = [48000,44100,48000,32000,48000,96000]
    rows = []
    for k in range(batches):
        rate = rates[k%len(rates)]
        signal, labels, use = scene(rng,rate)
        x = features(signal,rate)
        rows.append(np.column_stack((x,labels))[use])
    return torch.tensor(np.concatenate(rows),dtype=torch.float32)


def main():
    torch.manual_seed(71)
    torch.set_num_threads(2)
    train = data(741,512)
    valid = data(383,48)
    model = nn.Sequential(nn.Linear(26,16),nn.ReLU(),nn.Linear(16,8),nn.ReLU(),nn.Linear(8,1))
    opt = torch.optim.AdamW(model.parameters(),lr=.009)
    loss = nn.BCEWithLogitsLoss()
    for epoch in range(48):
        for batch in torch.randperm(len(train)).split(384):
            opt.zero_grad()
            y = model(train[batch,:-1])[:,0]
            error = loss(y,train[batch,-1])
            error.backward()
            opt.step()
        if epoch in (0,11,23,47):
            with torch.no_grad():
                p = model(valid[:,:-1]).sigmoid()[:,0]
                pos = valid[:,-1]>0
                hit = (p[pos]>.8).float().mean()
                false = (p[~pos]>.8).float().mean()
                print(f'epoch {epoch+1} recall {hit:.4f} false {false:.4f}',file=sys.stderr)
    for layer in model[::2]:
        for row in torch.cat((layer.weight,layer.bias[:,None]),dim=1).tolist():
            print('    '+json.dumps([round(z,5) for z in row],separators=(',',':'))+',')


if __name__=='__main__':
    main()
