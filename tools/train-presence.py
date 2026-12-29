"""Train the three-frame speech detector in mic.js. Synthetic signals only."""
import json
import sys

import numpy as np
import torch
from torch import nn


def examples(rng, rate, n=128):
    size = 2**int(np.log2(rate*.024))
    t = np.arange(-size, size)[None, :]/rate
    freq = np.fft.rfftfreq(2*size, 1/rate)

    def uniform(a=0, b=1):
        return rng.uniform(a, b, (n, 1))

    def tone(cycles):
        return np.sin(2*np.pi*(cycles + uniform()))

    def noise():
        return rng.standard_normal((n, 2*size))

    def filtered(x, eq):
        return np.fft.irfft(np.fft.rfft(x)*eq)

    def level(x, db):
        return x * 10**(db/20) / np.sqrt(1e-15 + (x*x).mean(axis=1, keepdims=True))

    # A fan, room hum and changing broadband background between syllables.
    room = filtered(noise(), (1 + freq/uniform(80, 900))**uniform(-2.1, -.45))
    room = level(room, uniform(-69, -40))
    room += tone(uniform(70, 360))*10**(uniform(-75, -43)/20)
    fan = filtered(noise(), np.exp(-((freq-uniform(125, 470))/uniform(80, 310))**2))
    room += level(fan, uniform(-71, -39))

    # Overlapping resonances of a desk, a switch or its return spring.
    age = t - uniform(-.039, .008)
    a = age.clip(0)
    desk = uniform() < .4
    key = uniform() < .55
    carrier = np.where(desk, uniform(57, 203), np.where(key, uniform(760, 2300), uniform(2900, 9200)))
    decay = np.where(desk, uniform(16, 48), np.where(key, uniform(55, 180), uniform(190, 650)))
    hit = tone(carrier*a)*np.exp(-decay*a)
    hit += uniform(.2, 1.2)*tone(carrier*uniform(1.38, 3.7)*a)*np.exp(-2*decay*a)
    hit += uniform(.1, .9)*tone(uniform(280, 820)*a)*np.exp(-uniform(42, 106)*a)
    hit += tone(uniform(1080, 2200)*a)*np.where(desk, uniform(.003, .16), .23)*np.exp(-115*a)
    hit += noise()*np.where(desk, uniform(.001, .04), uniform(.15, 2))*np.exp(-4*decay*a)
    hit *= (age > 0)*(1-np.exp(-a*uniform(800, 16000)))
    hit = filtered(hit, np.where(desk, (1+(freq/uniform(550, 3000))**4)**(-.5), 1))
    hit *= 10**(uniform(-36, -2)/20)*(uniform() < .83)
    echo = int(rate*.006)
    hit[:, echo:] += .24*hit[:, :-echo]

    # Formants move independently of pitch. Include weak and single tones,
    # changes of pitch, fricatives and short starts/ends in the centre frame.
    pitch = uniform(76, 333)
    phase = pitch*t + uniform(-145, 145)*t*t
    voice = tone(phase)
    f1, f2 = uniform(290, 910), uniform(940, 3100)
    single = uniform() < .12
    for k in range(2, 13):
        strength = .45/k + 1.6*np.exp(-((pitch*k-f1)/175)**2) + .51*np.exp(-((pitch*k-f2)/345)**2)
        voice += tone(k*phase)*strength*uniform(.4, 1.6)*(~single)
    hiss = filtered(noise(), np.exp(-((freq-uniform(2200, 7800))/uniform(700, 4100))**2))
    speech = np.where(uniform() < .21, hiss, voice + hiss*uniform(0, .035)*(~single))
    speech = level(speech, uniform(-47, -14))
    slope = np.where(uniform() < .5, -1, 1)
    speech *= np.clip((uniform(-.004, .036)+t*slope)/uniform(.003, .021), 0, 1)
    speech *= uniform() < .55
    eq = np.minimum(1, (uniform(4100, 22000)/np.maximum(freq, 1))**9)
    x = filtered(speech + room + hit, eq)

    # Same sine window, half overlap, band edges and phase test as SpeechMask.
    win = np.sin(np.pi*(np.arange(size)+.5)/size)
    frames = np.stack([x[:, start:start+size] for start in (0, size//2, size)], axis=1)
    spec = np.fft.rfft(frames*win)*(2/size)
    power = abs(spec)**2
    f = np.fft.rfftfreq(size, 1/rate)
    edges = [1, 125, 340, 1050, 4500, 9000, 16000]
    bands = [(f >= lo) & (f < hi) for lo, hi in zip(edges, edges[1:])]
    energy = np.stack([power[:, :, b].sum(axis=-1) for b in bands], axis=2)
    shape = np.clip(.5*np.log10((energy + 1e-10)/.0001), -2, 2).reshape(n, -1)
    p, c, q = spec.transpose(1, 0, 2)
    coherence = 2*(p*q*c.conj()**2).real / (abs(c)**2*(abs(p)**2+abs(q)**2)+1e-20)
    features = [shape]
    for b in [bands[0] | bands[1], bands[2], bands[3]]:
        band = power[:, 1, b]
        energy = band.sum(axis=-1)+1e-10
        features.append((band.max(axis=-1)/energy)[:, None])
        features.append(((coherence[:, b]*band).sum(axis=-1)/energy)[:, None])
    audible = (speech[:, size//2:size+size//2]**2).mean(axis=1)
    clutter = ((room+hit)[:, size//2:size+size//2]**2).mean(axis=1)
    label = audible > np.maximum(5e-8, .12*clutter)
    return np.concatenate(features, axis=1), label[:, None]


def data(seed, batches):
    rng = np.random.default_rng(seed)
    rows = [examples(rng, (32000, 44100, 48000, 96000)[i % 4]) for i in range(batches)]
    return [torch.tensor(np.concatenate(v), dtype=torch.float32) for v in zip(*rows)]


if __name__ == '__main__':
    torch.manual_seed(64)
    torch.set_num_threads(1)
    model = nn.Sequential(nn.Linear(24, 16), nn.ReLU(), nn.Linear(16, 8), nn.ReLU(), nn.Linear(8, 1))
    opt = torch.optim.AdamW(model.parameters(), lr=.005)
    x, y = data(64, 480)
    for epoch in range(45):
        for i in torch.randperm(len(x)).split(512):
            opt.zero_grad()
            loss = nn.functional.binary_cross_entropy_with_logits(model(x[i]), y[i])
            loss.backward()
            opt.step()
    with torch.no_grad():
        x, y = data(164, 48)
        quiet = model(x).sigmoid() < .15
        print(f'synthetic rejection {quiet[y==0].float().mean():.3f}, '
              f'voice recall {(~quiet[y==1]).float().mean():.3f}', file=sys.stderr)
        for layer in model[::2]:
            for row in torch.cat((layer.weight, layer.bias[:, None]), dim=1).tolist():
                print('    '+json.dumps([round(w, 5) for w in row], separators=(',', ':'))+',')
