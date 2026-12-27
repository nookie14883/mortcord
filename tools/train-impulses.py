"""Reproduce the short impact classifier in web/mic.js, using only synthetic audio.

python -I tools/train-impulses.py
Rows contain the input weights followed by the bias. No recordings or downloads.
"""
import json
import sys

import numpy as np
import torch
from torch import nn


def examples(rng, hz, n=256):
    def uniform(lo=0., hi=1.):
        return rng.uniform(lo, hi, (n, 1))

    def noise():
        return rng.standard_normal((n, 8 * hop))

    def tone(freq):
        return np.sin(2 * np.pi * freq * t + uniform(0, 6.28))

    hop = round(hz / 375)
    t = np.arange(8 * hop)[None, :] / hz
    age = t - uniform(3, 5) * hop / hz
    a = np.maximum(0, age)
    f0 = uniform(76, 350)
    vowel = sum(tone(f0 * h) * uniform(.3, 1.) / h**.85 for h in (1, 2, 3, 5, 8, 11))
    speech = vowel * (1 + .26 * tone(uniform(5, 35)))
    ramp = np.clip(age / uniform(.0002, .009), 0, 1)
    fricative = noise() * uniform(.08, .55)
    kind = rng.integers(0, 7, (n, 1))
    background = np.select(
        [kind == i for i in range(6)],
        [speech, speech * ramp, fricative * ramp, speech * (1 - ramp),
         fricative, speech * ramp + fricative * np.exp(-a * 120) * (age >= 0)],
        0.)
    background += uniform(.002, .08) * (noise() + tone(uniform(50, 280)))
    # Positive cases include low thumps, spring resonance and short mouse switches.
    pitch = np.exp(uniform(np.log(240), np.log(5000)))
    strike = (age >= 0) * (
        noise() * np.exp(-a * uniform(250, 2300)) +
        tone(pitch) * uniform(.05, .85) * np.exp(-a * uniform(60, 490)) +
        tone(pitch * uniform(1.7, 3.4)) * uniform(.05, .45) * np.exp(-a * uniform(130, 760)))
    label = uniform() < .5
    x = background + label * strike * np.exp(uniform(-.8, 1.8))
    # Different microphone bandwidths, including low-pass filtered audio.
    freq = np.fft.rfftfreq(x.shape[1], 1/hz)
    filt = np.minimum(1, (uniform(3400, 25000) / np.maximum(1, freq))**8)
    x = np.fft.irfft(np.fft.rfft(x) * filt) * np.exp(uniform(-6, -2))
    slope = np.diff(x, prepend=x[:, :1], axis=1) * (hz/48000)
    power = (x.reshape(n, 8, hop)**2).mean(axis=2)
    d = slope.reshape(n, 8, hop)**2
    high = d.mean(axis=2)
    crest = d[:, 3:5].max(axis=(1, 2))
    p = power[:, 3:5].max(axis=1)
    h = high[:, 3:5].max(axis=1)

    def ratio(u, v):
        return np.clip(.5*np.log10((u+1e-10)/(v+1e-10)), -2, 2)

    inputs = [ratio(row[:, j], peak) for row, peak in [(power, p), (high, h)]
              for j in range(8)] + [ratio(h, p), ratio(crest, h)]
    return np.stack(inputs, axis=1), label


def dataset(seed, batches):
    rng = np.random.default_rng(seed)
    rows = [examples(rng, rng.choice([16000, 32000, 44100, 48000])) for _ in range(batches)]
    return [torch.tensor(np.concatenate(col), dtype=torch.float32) for col in zip(*rows)]


if __name__ == '__main__':
    torch.manual_seed(47)
    torch.set_num_threads(2)
    x, y = dataset(91, 240)
    net = nn.Sequential(nn.Linear(18, 12), nn.ReLU(), nn.Linear(12, 6), nn.ReLU(), nn.Linear(6, 1))
    optim = torch.optim.Adam(net.parameters(), lr=.006)
    loss = nn.BCEWithLogitsLoss()
    for epoch in range(26):
        for batch in torch.randperm(len(x)).split(384):
            optim.zero_grad()
            loss(net(x[batch]), y[batch]).backward()
            optim.step()
    with torch.no_grad():
        x, y = dataset(310, 48)
        detected = net(x).sigmoid() > .93
        hits = y[detected].sum()
        print(f'precision {hits/detected.sum():.3f}, recall {hits/y.sum():.3f}', file=sys.stderr)
        for layer in net[::2]:
            weights = torch.cat((layer.weight, layer.bias[:, None]), 1).tolist()
            print(json.dumps([[round(w, 5) for w in row] for row in weights], separators=(',', ':')))
