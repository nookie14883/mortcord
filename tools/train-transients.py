"""Train the short transient mask in web/mic.js. Synthetic signals only.

python -I tools/train-transients.py prints weight rows with the bias last.
The application needs neither Python nor Torch.
"""
import json
import sys

import numpy as np
import torch
from torch import nn


def examples(rng, hz, n=96):
    size = 2 ** int(np.log2(.024 * hz))
    time = np.arange(-size, size)[None, :] / hz
    freq = np.fft.rfftfreq(size, 1 / hz)
    bins = np.fft.rfftfreq(2 * size, 1 / hz)
    win = np.sin(np.pi * (np.arange(size) + .5) / size)

    def uniform(lo=0., hi=1.):
        return rng.uniform(lo, hi, (n, 1))

    def noise():
        return rng.standard_normal((n, size*2))

    def shape(x, response):
        return np.fft.irfft(np.fft.rfft(x) * response)

    def edge():
        age = time - uniform(-.017, .017)
        onset = np.clip(age / uniform(.001, .018), 0, 1)
        return np.choose(rng.integers(0, 5, (n, 1)), [1., 1., onset, 1-onset, 0.])

    # Gliding harmonics with moving amplitude. Formants, air and consonants
    # have independent envelopes, including the start/end of a word.
    phase = 2*np.pi*time*(uniform(74, 342) + time*uniform(-660, 660))
    vowel = sum(np.sin(phase*k + uniform(0, 6.28))*uniform(.05, 1.)/k
                for k in [1, 2, 3, 4, 5, 6, 7, 9, 12, 15, 18, 21, 25, 30])
    formants = sum(uniform(.1, 4.)/(1+((bins-uniform(a, b))/uniform(65, 390))**2)
                   for a, b in [(260, 870), (920, 2400), (2600, 4200)])
    air = shape(noise(), .015 + (bins/(bins+uniform(500, 5200)))**uniform(1, 5))
    speech = shape(vowel, .4+formants)*edge() + air*edge()*np.exp(uniform(-5, -.4))
    speech += noise()*np.exp(uniform(-9, -3.5))
    speech += np.roll(speech, int(hz*.0037), axis=1)*uniform(.01, .26)

    # Key press, soft return stroke, double clicks, narrow resonances and
    # room reflections. Offsets vary independently of analysis boundaries.
    age = time - uniform(-.021, .012)
    soft = uniform() < .43
    switch = np.exp(uniform(np.log(1900), np.log(7500)))
    transient = 0.
    for offset in [0., uniform(.002, .018)]:
        t = age-offset
        dt = np.maximum(t, 0)
        strength = 1. if np.isscalar(offset) else (uniform() < .5)*uniform(.04, .66)
        strike = noise()*np.exp(-dt*uniform(220, 2500))
        for f, gain, decay in [(uniform(240, 1130), .65, 72),
                                (uniform(820, 2600), .63, 125), (switch, .9, 270)]:
            ring = np.sin(2*np.pi*f*t + uniform(0, 6.28))
            strike += ring*uniform(.025, gain)*np.exp(-dt*uniform(.55, 2.8)*decay)
        transient += (t >= 0)*strike*strength
    transient += np.roll(transient, round(hz*.0021), axis=1)*(age>.0021)*uniform(.02, .41)
    transient *= np.exp(uniform(-3.5, 1.9))*(uniform() < .78)
    transient = shape(transient, np.where(soft, .85, 1/(1+(bins/uniform(1600, 8700))**2)))
    eq = np.minimum(1., (uniform(4200, 21000)/np.maximum(1., bins))**9)*np.exp(uniform(-5.4, -2))
    clean, tap = shape(speech, eq), shape(transient, eq)
    mix = clean+tap

    def fft(x, start=size//2):
        return np.fft.rfft(x[:, start:start+size]*win)

    def ratio(x, y):
        return np.clip(.5*np.log10((x+1e-10)/(y+1e-10)), -2, 2)

    before, now, after = (fft(mix, i) for i in [0, size//2, size])
    a, b, c = (np.abs(x)**2 for x in (before, now, after))
    phase = 2*(before*after*now.conj()**2).real/(b*(a+c)+1e-20)
    bands = [x[:, (freq >= lo) & (freq < hi)].sum(axis=1, keepdims=True)*4/size**2
             for x in [a, b, c]
             for lo, hi in [(1, 1050), (1050, 4500), (4500, 9000), (9000, 16000)]]
    # Predict one gain for each group of three bins. Sample around speech
    # fundamentals as well as across the entire available treble range.
    end = min(len(freq)-3, int(15000*size/hz))
    choices = np.arange(4, end, 3)
    idx = np.concatenate([rng.choice(choices[choices*hz/size < top], (n, 12))
                          for top in [1500, 4000, 8000, 15000]], axis=1)
    rows = np.arange(n)[:, None]

    def group(power):
        return power[rows, idx-1]+power[rows, idx]+power[rows, idx+1]

    p, q, r = map(group, (a, b, c))
    local = b[rows, idx-3]+b[rows, idx-2]+b[rows, idx+2]+b[rows, idx+3]
    peak = np.maximum.reduce([b[rows, idx+i] for i in [-1, 0, 1]])
    low, mid, top, air = bands[4:8]
    features = [ratio(bands[i], bands[i+d]) for i in range(4, 8) for d in [-4, 4]]
    features += [ratio(mid, low), ratio(top, mid), ratio(air, top), ratio(top+air, .0001),
                 idx*hz/size/8000, ratio(q, p), ratio(q, r), ratio(q, local),
                 ratio(q*4/size**2, mid), ratio(q*4/size**2, top+air),
                 group(phase*b)/(q+1e-10), peak/(q+1e-10),
                 group(np.minimum(a, c))/(q+p+r+1e-10)]
    x = np.stack(np.broadcast_arrays(*features), axis=-1)
    voice, strike = map(lambda s: group(np.abs(fft(s))**2), (clean, tap))
    y = strike/(voice+strike+1e-9)
    weight = np.clip((q/size**2*1e8)**.28, .05, 4.)
    return np.column_stack((x.reshape(-1, len(features)), y.ravel(), weight.ravel())).astype('f')


def dataset(seed, count):
    rng = np.random.default_rng(seed)
    rates = [32000, 44100, 48000, 48000, 96000]
    data = np.concatenate([examples(rng, rates[i % len(rates)]) for i in range(count)])
    return torch.from_numpy(data)


def main():
    torch.set_num_threads(2)
    torch.manual_seed(917)
    model = nn.Sequential(nn.Linear(21, 16), nn.ReLU(), nn.Linear(16, 8), nn.ReLU(), nn.Linear(8, 1))
    train = dataset(184, 200)
    valid = dataset(337, 20)
    optim = torch.optim.Adam(model.parameters(), lr=.007)

    def loss(batch):
        estimate = model(batch[:, :-2]).squeeze(1).sigmoid()
        return ((estimate-batch[:, -2]).square()*batch[:, -1]).mean()

    for epoch in range(18):
        for batch in torch.randperm(len(train)).split(4096):
            optim.zero_grad()
            loss(train[batch]).backward()
            optim.step()
        if epoch % 4 == 1:
            print(f'epoch {epoch+1}: validation {loss(valid).item():.5f}', file=sys.stderr)
    for layer in model[::2]:
        for row in torch.cat((layer.weight, layer.bias[:, None]), 1).tolist():
            print('    '+json.dumps([round(v, 5) for v in row], separators=(',', ':'))+',')


if __name__ == '__main__':
    main()
