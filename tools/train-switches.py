"""Train the local switch detector on synthetic signals only. No audio files.

python -I tools/train-switches.py
Output rows contain weights followed by bias, in SpeechMask.predict order.
"""
import json
import sys

import numpy as np
import torch
from torch import nn


def batch(rng, rate, n=192):
    def rand(a=0., b=1.):
        return rng.uniform(a, b, (n, 1))

    def noise():
        return rng.standard_normal((n, length))

    step = 2 ** int(np.log2(.024 * rate)) // 8
    length = step * 12
    t = np.arange(length)[None, :] / rate
    # Vowels, breathing, sustained fricatives and the edges of syllables.
    phase = 2*np.pi*t*(rand(80, 330)+t*rand(-900, 900))
    voice = sum(np.sin(phase*k+rand(0, 6.28))*rand(.1, 1.)/k
                for k in (1, 2, 3, 4, 6, 9, 12, 16, 23))
    age = t - rand(0, length/rate)
    edge = np.clip(age/rand(.0006, .015), 0, 1)
    vowel = voice * np.choose(rng.integers(0, 5, (n, 1)), [0., 1., edge, 1-edge, 1.])
    air = noise() * rand(.06, .55) * np.choose(
        rng.integers(0, 6, (n, 1)), [0., 0., 1., edge, 1-edge,
                                      (age >= 0)*np.exp(-np.maximum(0, age)*rand(40, 145))])
    clean = vowel + air + noise()*np.exp(rand(-8, -2.8))
    clean += .22*np.roll(clean, rng.integers(70, 200), axis=1)

    # Fast mouse switches and heavier keys, including paired impacts and
    # damped housing resonances. Move the strike across FFT boundaries.
    age = t - rand(-.004, .026*step/128)
    attack = np.maximum(age, 0)
    pitch = np.exp(rand(np.log(380), np.log(7200)))
    hard = rand() < .5
    strike = noise()*np.exp(-attack*np.where(hard, rand(130, 750), rand(400, 3400)))
    for f in (1., 1.85, .48):
        fall = np.where(hard, rand(55, 220), rand(145, 780))
        strike += np.sin(2*np.pi*f*pitch*age+rand(0, 6.28))*rand(.04, .8)*np.exp(-attack*fall)
    strike *= (age >= 0) * np.exp(rand(-1.6, 2.2))
    for delay in (1, 3, 6, 11):
        offset = round(rate*(delay+rng.uniform(0, 1))*.001)
        strike += np.roll(strike, offset, axis=1)*rand(.04, .55)*(age > offset/rate)
    strike *= rand() < .56
    # Different mic bandwidths and levels. Keep release-only tails out
    # of the positive class when their high-frequency energy is negligible.
    freq = np.fft.rfftfreq(length, 1/rate)
    eq = np.minimum(1., (rand(3700, 21000)/np.maximum(1., freq))**7)*np.exp(rand(-6, -2))

    def filtered(x):
        return np.fft.irfft(np.fft.rfft(x)*eq)

    click, speech = filtered(strike), filtered(clean)
    x = click+speech
    slope = np.diff(x, prepend=x[:, :1], axis=1)*rate/48000
    power = (x.reshape(n, 12, step)**2).mean(axis=2)
    d = slope.reshape(n, 12, step)**2
    high = d.mean(axis=2)
    p, h = power[:, :8].max(axis=1, keepdims=True), high[:, :8].max(axis=1, keepdims=True)
    crest = d[:, :8].max(axis=(1, 2))[:, None]

    def ratio(a, b):
        return np.clip(.5*np.log10((a+1e-10)/(b+1e-10)), -2, 2)

    def peak(a):
        return (np.diff(a[:, :8*step], axis=1)**2).max(axis=1, keepdims=True)

    active = (age[:, :8*step] >= 0) & (age[:, :8*step] < .008)
    label = active.any(axis=1)[:, None] & (peak(click) > .28*peak(speech))
    return np.concatenate([ratio(power, p), ratio(high, h), ratio(h, p), ratio(crest, h)], axis=1), label


def data(seed, count):
    rng = np.random.default_rng(seed)
    batches = [batch(rng, (32000, 44100, 48000, 96000)[i % 4]) for i in range(count)]
    return [torch.tensor(np.concatenate(x), dtype=torch.float32) for x in zip(*batches)]


if __name__ == '__main__':
    torch.manual_seed(58)
    torch.set_num_threads(1)
    net = nn.Sequential(nn.Linear(26, 16), nn.ReLU(), nn.Linear(16, 8), nn.ReLU(), nn.Linear(8, 1))
    opt = torch.optim.AdamW(net.parameters(), lr=.006)
    x, y = data(58, 320)
    for epoch in range(45):
        for i in torch.randperm(len(x)).split(512):
            opt.zero_grad()
            loss = nn.functional.binary_cross_entropy_with_logits(net(x[i]), y[i])
            loss.backward()
            opt.step()
    with torch.no_grad():
        x, y = data(109, 52)
        fired = net(x).sigmoid() > .9
        hits = y[fired].sum()
        print(f'synthetic precision {hits/fired.sum():.3f}, recall {hits/y.sum():.3f}', file=sys.stderr)
        for layer in net[::2]:
            rows = torch.cat((layer.weight, layer.bias[:, None]), dim=1).tolist()
            for row in rows:
                print('    '+json.dumps([round(w, 5) for w in row], separators=(',', ':'))+',')
