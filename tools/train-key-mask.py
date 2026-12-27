"""Fit the short spectral mask for confirmed impacts. CPU, synthetic signals only.

Run python -I tools/train-key-mask.py. Each output row ends with its bias.
"""
import json
import sys

import numpy as np
import torch
from torch import nn


def examples(rng, hz, n=96):
    def uniform(lo=0., hi=1.):
        return rng.uniform(lo, hi, (n, 1))

    def noise():
        return rng.standard_normal((n, size*2))

    def tone(freq):
        return np.sin(2*np.pi*freq*t + uniform(0, 6.28))

    size = 2 ** int(np.log2(.024*hz))
    bins = size//2+1
    win = np.sin(np.pi*(np.arange(size)+.5)/size)
    freq = np.fft.rfftfreq(size, 1/hz)
    t = np.arange(-size, size)[None, :]/hz
    age = uniform(-.009, .030)
    dt = t + age - uniform(-.0004, .0028)
    a = np.maximum(0, dt)
    # Voiced transitions, unvoiced consonants, steady room sound and pauses.
    pitch = uniform(77, 340)*(1+t*uniform(-2, 2))
    voiced = sum(tone(pitch*k)*uniform(.2, 1.)/k**.9 for k in (1, 2, 3, 5, 6, 9, 14, 19))
    centre, width = uniform(1800, 7200), uniform(320, 1850)
    hiss = np.fft.irfft(np.fft.rfft(noise()) *
                       np.exp(-((np.fft.rfftfreq(2*size, 1/hz)-centre)/width)**2))
    change = np.clip(.5 + (t+uniform(-.025,.025))*uniform(30, 200), 0, 1)
    kind = rng.integers(0, 6, (n, 1))
    voice = np.select([kind == i for i in range(5)],
                      [voiced, hiss, voiced*change, hiss*change, hiss*(1-change)+voiced*change], 0.)
    voice *= np.exp(uniform(-4, .6))*(1 + .21*tone(uniform(5, 32)))
    voice += np.exp(uniform(-6, -2.6))*(noise() + tone(uniform(50, 300)))
    # Key-down, switch bounce and resonant case, with varied attenuation
    # to account for the time-domain repair that runs before the FFT.
    f = np.exp(uniform(np.log(210), np.log(4700)))
    key = (dt >= 0)*(
        noise()*np.exp(-a*uniform(280, 1800))*uniform(.1, 1.5) +
        tone(f)*np.exp(-a*uniform(52, 420))*uniform(.12, 1.) +
        tone(f*uniform(1.7, 4))*np.exp(-a*uniform(100, 710))*uniform(.07, .62))
    key *= (uniform() > .085)*np.exp(uniform(-1.6, .75))
    cutoff = uniform(4500, 28000)
    band = np.minimum(1, (cutoff/np.maximum(np.fft.rfftfreq(2*size, 1/hz), 1))**8)
    voice = np.fft.irfft(np.fft.rfft(voice)*band)
    key = np.fft.irfft(np.fft.rfft(key)*band*np.minimum(1, (uniform(850, 33000)/
                         np.maximum(np.fft.rfftfreq(2*size, 1/hz), 1))**1.5))

    def power(x, start):
        return np.abs(np.fft.rfft(x[:, start:start+size]*win))**2

    def ratio(u, v):
        return np.clip(.5*np.log10((u+1e-10)/(v+1e-10)), -2, 2)

    mix = voice+key
    left, main, right = (power(mix, j) for j in (0, size//2, size))
    clean, click = power(voice, size//2), power(key, size//2)
    idx = np.clip(np.rint(uniform(.04,1)*rng.random((n, 40))**1.65 *
                          min(bins-4, 12500*size/hz)).astype(int), 2, bins-4)
    row = np.arange(n)[:,None]

    def around(x):
        return x[row,idx-2]+x[row,idx-1]+x[row,idx+1]+x[row,idx+2]

    local = around(main)
    p = main[row,idx]
    total = main.sum(axis=1,keepdims=True)
    low, middle, high = [x.sum(axis=1,keepdims=True) for x in
                         np.split(main,np.searchsorted(freq,[350,3300]),axis=1)]
    inputs = [np.log2(1+freq[idx]/250)/3-1, age/.02, ratio(p,total/size),
              ratio(p,left[row,idx]),ratio(p,right[row,idx]),ratio(p,local*.25),
              ratio(local,around(left)),ratio(local,around(right)),
              ratio(total,left.sum(axis=1,keepdims=True)),
              ratio(total,right.sum(axis=1,keepdims=True)),
              ratio(low,total),ratio(middle,total),ratio(high,total)]
    target = (clean+1e-10)/(clean+click+1e-10)
    # Emphasise bins audible in this window, while retaining some examples
    # from the quieter portions of the spectrum.
    weight = np.clip((p*size/(total+1e-9))**.35, .15, 5.)
    return (np.stack(np.broadcast_arrays(*inputs),axis=-1).reshape(-1,len(inputs)),
            target[row,idx].reshape(-1,1), weight.reshape(-1,1))


def dataset(seed, batches):
    rng = np.random.default_rng(seed)
    data = [examples(rng,rng.choice([32000,44100,48000,48000])) for _ in range(batches)]
    return [torch.tensor(np.concatenate(col),dtype=torch.float32) for col in zip(*data)]


if __name__ == '__main__':
    torch.manual_seed(171)
    torch.set_num_threads(2)
    x,y,w = dataset(325,110)
    model = nn.Sequential(nn.Linear(13,12), nn.ReLU(), nn.Linear(12,6), nn.ReLU(), nn.Linear(6,1))
    optim = torch.optim.Adam(model.parameters(),lr=.007)
    loss = nn.BCEWithLogitsLoss(reduction='none')
    for epoch in range(15):
        for batch in torch.randperm(len(x)).split(2048):
            optim.zero_grad()
            (w[batch]*loss(model(x[batch]),y[batch])).mean().backward()
            optim.step()
    with torch.no_grad():
        x,y,w = dataset(79,20)
        err = ((model(x).sigmoid()-y)**2*w).mean()
        print(f'weighted MSE {err:.4f} vs unity {((1-y)**2*w).mean():.4f}',file=sys.stderr)
        for layer in model[::2]:
            weights = torch.cat((layer.weight,layer.bias[:,None]),1).tolist()
            print(json.dumps([[round(w,5) for w in row] for row in weights],separators=(',',':')))
