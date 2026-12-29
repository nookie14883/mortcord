"""Train the causal percussion GRU in web/mic.js on synthetic scenes only.

python -I tools/train-percussion.py > weights.txt
Rows are input weights, input bias, recurrent weights, recurrent bias for
reset/update/candidate, followed by one readout row per output.
"""
import json
import sys

import numpy as np
import torch
from torch import nn


def scene(rng, rate, n=24, steps=42):
    size = 2**int(np.log2(rate*.024))
    hop = size//2
    length = (steps+3)*hop
    t = np.arange(length)[None, :]/rate
    end = length/rate
    f = np.fft.rfftfreq(length, 1/rate)

    def u(a=0, b=1):
        return rng.uniform(a, b, (n, 1))

    def noise():
        return rng.standard_normal((n, length))

    def shape(x, eq):
        return np.fft.irfft(np.fft.rfft(x)*eq)

    def level(x, db):
        return x*10**(db/20)/np.sqrt((x*x).mean(axis=-1, keepdims=True)+1e-15)

    def tone(phase):
        return np.sin(2*np.pi*(phase+u()))

    # A syllable, a pause and a second syllable. Vary consonants independently
    # of voicing, including isolated hiss, plosive starts and very soft speech.
    pitch = u(73, 341)
    phase = t*pitch+t*t*u(-48, 48) + u(0, .27)*tone(t*u(2, 9))
    source = sum(tone(k*phase)*u(.15, 1.6)/k for k in range(1, 16))
    formants = sum(u(.4, 5)/(1+((f-u(a, b))/u(65, 360))**2)
                   for a, b in [(240, 820), (890, 2300), (2400, 3900)])
    source = np.where(u()<.1, tone(phase), shape(source, .23+formants))
    volume = u(-49, -14)
    hiss = shape(noise(), np.exp(-((f-u(1700, 7500))/u(500, 4300))**2))
    onset = u(-.06, end*.51)
    duration = u(.044, .26)
    speech = 0
    for offset in [0., duration+u(.012, .124)]:
        age = t-onset-offset
        envelope = np.clip(np.minimum(age/u(.001, .027), (duration-age)/u(.004, .046)), 0, 1)
        breath = np.clip(np.minimum((age+u(.015, .12))/.01, (u(-.01, .05)-age)/.014), 0, 1)
        speech += level(source, volume+u(-4, 3))*envelope*(u()>.12)
        speech += level(hiss, volume+u(-14, 2))*breath*(u()<.72)
    speech *= u()<.72
    room = level(shape(noise(), (1+f/u(74, 920))**u(-2, -.28)), u(-77, -40))
    room += level(tone(t*u(53, 330)), u(-84, -40))
    room += level(shape(noise(), np.exp(-((f-u(100, 650))/u(60, 240))**2)), u(-82, -42))

    # Clicks have a second edge. A desk couples the impact into bass
    # resonances, while switches have a longer midrange ring and a bright tip.
    desk = u()<.37
    mouse = (u()<.55) & ~desk
    centre = np.where(desk, u(53, 235), np.where(mouse, u(2600, 10500), u(820, 2500)))
    decay = np.where(desk, u(14, 54), np.where(mouse, u(240, 1200), u(48, 209)))
    gain = np.where(desk, u(-26, -4), np.where(mouse, u(-39, -10), u(-30, -5)))
    when = u(-.022, end*.62)
    spacing = u(.047, .224)
    hit = np.zeros_like(room)
    for i in range(5):
        age = t-when-i*spacing-u(-.016, .016)
        if np.all(age<0):
            break
        part = age.clip(0)
        burst = tone(part*centre*u(.92, 1.08))*np.exp(-part*decay)
        burst += tone(part*u(330, 1060))*u(.04, .52)*np.exp(-part*u(39, 164))
        burst += tone(part*u(1120, 3290))*np.where(desk, u(.005, .18), u(.12, .85))*np.exp(-part*u(88, 360))
        burst += noise()*np.where(desk, u(.001, .07), u(.1, 1.9))*np.exp(-part*u(256, 2200))
        burst *= (age>0)*(1-np.exp(-part*u(920, 22000)))
        hit += burst*10**((gain+u(-6, 3))/20)*(u()>.23)
    addon = np.arange(length)[None, :]-np.rint(rate*u(.018, .12)).astype(int)
    hit += np.take_along_axis(hit, addon.clip(0), 1)*(addon>=0)*u(.15, 1.1)*mouse
    hit *= u()<.82
    hit = shape(hit, np.where(desk, 1/np.sqrt(1+(f/u(620, 4100))**4), 1))
    eq = np.minimum(1, (u(4300, 22200)/np.maximum(1, f))**9)
    eq *= np.minimum(1, f/u(40, 140))**u(.7, 2)
    delay = round(rate*rng.uniform(.002, .012))
    echo = u(.01, .36)
    eq = eq*(1+echo*np.exp(-2j*np.pi*delay*f/rate))
    speech, hit, room = (shape(x, eq) for x in (speech, hit, room))

    def frames(x):
        return np.lib.stride_tricks.sliding_window_view(x, size, axis=-1)[:, ::hop]

    win = np.sin(np.pi*(np.arange(size)+.5)/size)
    freq = np.fft.rfftfreq(size, 1/rate)
    edges = [1, 125, 340, 1050, 4500, 9000, 16000]
    bands = [(freq>=lo) & (freq<hi) for lo, hi in zip(edges, edges[1:])]

    def energies(spec):
        power = abs(spec)**2
        return np.stack([power[:, :, b].sum(-1) for b in bands], axis=-1)

    def fft(x):
        return np.fft.rfft(frames(x)*win)*(2/size)

    voice, tap, background = (fft(x) for x in (speech, hit, room))
    spec = voice+tap+background
    prev, now, ahead = spec[:, :-2], spec[:, 1:-1], spec[:, 2:]
    power = abs(now)**2
    coherence = 2*(prev*ahead*now.conj()**2).real/(power*(abs(prev)**2+abs(ahead)**2)+1e-20)
    # Same 24 spectral inputs as Percussion.presence, plus concentration
    # of power and slope in the eight subframes of the current window.
    log = np.clip(.5*np.log10((energies(spec)+1e-10)/.0001), -2, 2)
    features = [log[:, k:k+steps] for k in range(3)]
    for band in [bands[0] | bands[1], bands[2], bands[3]]:
        p = power[:, :, band]
        total = p.sum(-1, keepdims=True)+1e-10
        features.extend([p.max(-1, keepdims=True)/total, (coherence[:, :, band]*p).sum(-1, keepdims=True)/total])
    wave = frames(speech+hit+room)[:, 1:-1]
    slope = np.diff(wave, prepend=wave[:, :, :1], axis=-1)*48000**-1*rate
    for signal in [wave, slope]:
        short = (signal**2).reshape(n, steps, 8, -1).mean(-1)
        features.append(short.max(-1, keepdims=True)/(short.sum(-1, keepdims=True)+1e-10))
    features.append(np.clip(.5*np.log10((np.max(slope*slope, axis=-1, keepdims=True)+1e-10) /
                                         (np.mean(slope*slope, axis=-1, keepdims=True)+1e-10)), 0, 2))
    x = np.concatenate(features, -1)
    v, h, r = (energies(y[:, 1:-1]) for y in (voice, tap, background))
    mask = h/(h+v+.45*r+1e-10)
    v, h, r = (y.sum(-1, keepdims=True) for y in (v, h, r))
    speech_present = v > np.maximum(7e-8, .035*(h+r))
    knock = (h>np.maximum(1e-7, .02*(v+r))) & desk[:, None]
    click = (h>np.maximum(1e-8, .0005*(v+r))) & ~desk[:, None]
    y = np.concatenate([mask, speech_present, knock, click], -1)
    return np.concatenate([x, y], -1).astype('f')


def data(seed, batches):
    rng = np.random.default_rng(seed)
    rates = [48000, 44100, 48000, 32000, 48000, 96000]
    return torch.from_numpy(np.concatenate([scene(rng, rates[k % len(rates)]) for k in range(batches)]))


def main():
    torch.manual_seed(70)
    torch.set_num_threads(2)
    gru = nn.GRU(27, 16, batch_first=True)
    out = nn.Linear(16, 9)
    opt = torch.optim.AdamW([*gru.parameters(), *out.parameters()], lr=.008)
    train, valid = data(721, 320), data(872, 30)
    loss = nn.BCEWithLogitsLoss()

    def evaluate(batch):
        return out(gru(batch[:, :, :27])[0])

    for epoch in range(32):
        for batch in torch.randperm(len(train)).split(96):
            opt.zero_grad()
            error = loss(evaluate(train[batch]), train[batch, :, 27:])
            error.backward()
            nn.utils.clip_grad_norm_(gru.parameters(), 1.)
            opt.step()
        if epoch in (3, 11, 23, 31):
            with torch.no_grad():
                pred = evaluate(valid).sigmoid()
                target = valid[:, :, 27:]
                mae = (pred[:, :, :6]-target[:, :, :6]).abs().mean()
                recall = (pred[:, :, 6][target[:, :, 6]>0]>.1).float().mean()
                print(f'epoch {epoch+1}, mask MAE {mae:.4f}, speech recall {recall:.4f}', file=sys.stderr)
    with torch.no_grad():
        gates = torch.cat([gru.weight_ih_l0, gru.bias_ih_l0[:, None],
                           gru.weight_hh_l0, gru.bias_hh_l0[:, None]], 1)
        for layer in [gates, torch.cat([out.weight, out.bias[:, None]], 1)]:
            for row in layer.tolist():
                print('    '+json.dumps([round(x, 5) for x in row], separators=(',', ':'))+',')


if __name__ == '__main__':
    main()
