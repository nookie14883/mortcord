"""Fit the overlap mask for a keyboard already heard between syllables.

python -I tools/train-clatter.py prints the rows for web/mic.js, bias last.
All inputs, including the reference profiles, are synthesised on the CPU.
"""
import json
import sys

import numpy as np
import torch
from torch import nn


def examples(rng, hz, n=96):
    size = 2 ** int(np.log2(.024 * hz))
    t = np.arange(-size, size)[None, :] / hz
    win = np.sin(np.pi * (np.arange(size) + .5) / size)
    freq = np.fft.rfftfreq(size, 1/hz)
    bins = np.fft.rfftfreq(2*size, 1/hz)

    def uniform(lo=0., hi=1.):
        return rng.uniform(lo, hi, (n, 1))

    def noise():
        return rng.standard_normal((n, size*2))

    def tone(f):
        return np.sin(2*np.pi*f*t + uniform(0, 2*np.pi))

    def shape(x, response):
        return np.fft.irfft(np.fft.rfft(x) * response)

    def spectrum(x, start):
        return np.fft.rfft(x[:, start:start+size]*win)

    def power(x):
        return np.abs(spectrum(x, size//2))**2

    # Share resonances across taps, varying the force, onset and keycap.
    cutoff = np.minimum(1, (uniform(4900, 21000)/np.maximum(1, bins))**8)
    peaks = [uniform(220, 980), uniform(950, 2400), uniform(1700, 4600)]
    levels = [uniform(.03, .48), uniform(.25, 1.1), uniform(.08, .68)]
    roll = np.minimum(1, (uniform(1700, 7600)/np.maximum(1, bins))**2)

    def strike(age):
        onset = t + age
        dt = np.maximum(0, onset)
        impact = noise()*np.exp(-dt*uniform(220, 2000))*uniform(.3, 2.)
        for f, level in zip(peaks, levels):
            impact += tone(f*uniform(.93, 1.07))*level*np.exp(-dt*uniform(65, 390))
        # Short mouse switches and the ringing tail of a heavier key.
        switch = tone(uniform(2400, 6600))*uniform(.3, 1.3)*np.exp(-dt*uniform(190, 600))
        dry = (onset >= 0)*np.where(uniform() < .18, .28*impact+switch, impact)
        delay = int(hz*rng.uniform(.001, .007))
        dry[:, delay:] += uniform(.03, .45)*dry[:, :-delay]
        return shape(dry, cutoff*roll)

    profile = sum(power(strike(uniform(.0001, .009))) for _ in range(4))/4
    profile[:, 1:-1] = (profile[:, :-2]+2*profile[:, 1:-1]+profile[:, 2:])/4
    key = strike(uniform(-.009, .032))*np.exp(uniform(-1.6, 1.2))*(uniform() > .23)

    # Moving formants and harmonics, breath, plosives and fricatives.
    pitch = uniform(74, 330)*(1+t*uniform(-1.4, 1.4))
    source = sum(tone(pitch*k)*uniform(.3, 1)/k**.75 for k in range(1, 26))
    formants = sum(np.exp(-((bins-centre)/uniform(85, 440))**2)*uniform(.3, 2)
                   for centre in (uniform(240, 900), uniform(900, 2450), uniform(2150, 3700)))
    voiced = shape(source, .25 + 2.8*formants)
    air = shape(noise(), np.exp(-((bins-uniform(1800, 8000))/uniform(500, 3000))**2))
    ramp = np.clip(.5 + (t+uniform(-.016, .016))*uniform(30, 210), 0, 1)
    kind = rng.integers(0, 7, (n, 1))
    voice = np.select([kind == i for i in range(6)],
                      [voiced, voiced*ramp, air*(1-ramp)+voiced*ramp, air, air*ramp,
                       air*np.exp(-((t+uniform(-.008, .008))/uniform(.003, .009))**2)], 0.)
    voice = shape(voice*np.exp(uniform(-2.8, 1.4)) + noise()*np.exp(uniform(-7, -3)), cutoff)
    mix = voice + key
    spectra = [spectrum(mix, j) for j in (0, size//2, size)]
    left, main, right = (np.abs(z)**2 for z in spectra)
    row = np.arange(n)[:, None]
    idx = rng.integers(2, int(8000*size/hz), (n, 48))
    idx[:, :16] = rng.integers(2, int(1250*size/hz), (n, 16))

    def ratio(u, v):
        return np.clip(.5*np.log10((u+1e-10)/(v+1e-10)), -2, 2)

    def around(x):
        return x[row, idx-2]+x[row, idx-1]+x[row, idx+1]+x[row, idx+2]

    def band(x, lo=1050, hi=4500):
        return x[:, (freq >= lo) & (freq < hi)].sum(axis=1, keepdims=True)

    mid = band(main)
    local = around(main)
    p = main[row, idx]
    # cos of the change in phase advance, weighted by energy balance.
    a, b, c = (z[row, idx] for z in spectra)
    coherence = 2*(a*c*b.conj()**2).real / (p*(left[row, idx]+right[row, idx])+1e-20)
    floor = np.minimum(np.minimum(left, right), main)
    inputs = [np.log2(1+freq[idx]/250)/3-1, ratio(p, profile[row, idx]),
              ratio(p, left[row, idx]), ratio(p, right[row, idx]), ratio(p, local*.25),
              ratio(local, around(profile)), ratio(local, around(left)), ratio(local, around(right)),
              ratio(p, mid/size), ratio(mid, band(profile)), ratio(mid, band(left)),
              ratio(mid, band(right)), ratio(band(main, 125, 1050), mid),
              ratio(band(main, 4500, 9000), mid), coherence,
              ratio(floor[row, idx], around(floor)*.25)]
    clean, click = power(voice)[row, idx], power(key)[row, idx]
    target = (clean+1e-10)/(clean+click+1e-10)
    weight = np.clip((p*size/(mid+1e-9))**.35, .15, 5.)
    return (np.stack(np.broadcast_arrays(*inputs), axis=-1).reshape(-1, len(inputs)),
            target.reshape(-1, 1), weight.reshape(-1, 1))


def dataset(seed, batches):
    rng = np.random.default_rng(seed)
    data = [examples(rng, rng.choice([32000, 44100, 48000, 48000, 96000])) for _ in range(batches)]
    return [torch.tensor(np.concatenate(col), dtype=torch.float32) for col in zip(*data)]


if __name__ == '__main__':
    torch.manual_seed(253)
    torch.set_num_threads(2)
    x, y, w = dataset(61, 110)
    model = nn.Sequential(nn.Linear(16, 16), nn.ReLU(), nn.Linear(16, 8), nn.ReLU(), nn.Linear(8, 1))
    optim = torch.optim.Adam(model.parameters(), lr=.006)
    loss = nn.BCEWithLogitsLoss(reduction='none')
    for epoch in range(16):
        for batch in torch.randperm(len(x)).split(2048):
            optim.zero_grad()
            (w[batch]*loss(model(x[batch]), y[batch])).mean().backward()
            optim.step()
    with torch.no_grad():
        x, y, w = dataset(29, 18)
        err = ((model(x).sigmoid()-y)**2*w).mean()
        print(f'weighted MSE {err:.4f} vs unity {((1-y)**2*w).mean():.4f}', file=sys.stderr)
        for layer in model[::2]:
            weights = torch.cat((layer.weight, layer.bias[:, None]), 1).tolist()
            for row in weights:
                print(json.dumps([round(v, 5) for v in row], separators=(',', ':')) + ',')
