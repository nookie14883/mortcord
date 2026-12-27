"""Fit the optional Mortcord spectral mask on procedural audio. No files or network as input."""
import json
import sys

import numpy as np
import torch
from torch import nn


RNG = np.random.default_rng(3127)
RATE = 48000
N = 1024
F = np.fft.rfftfreq(N, 1 / RATE)
T = np.arange(32 * N) / RATE
WINDOW = np.sin(np.pi * (np.arange(N) + .5) / N)
U = RNG.uniform


def shaped(envelope):
    white = RNG.normal(size=len(T))
    return np.fft.irfft(np.fft.rfft(white) * envelope)


def scale(x, level):
    return x * (level / (np.std(x) + 1e-10))


def mixture():
    """Voiced harmonics, breath and consonants over fans, hum and decaying impacts."""
    freq = np.fft.rfftfreq(len(T), 1 / RATE)
    voice = np.zeros_like(T)
    for _ in range(RNG.integers(1, 4)):
        start = U(.08, .51)
        end = start + U(.07, .27)
        pitch = U(78, 312)
        phase = 2*np.pi*pitch*(T + U(-.17, .17)*T*T)
        harmonics = np.arange(1, min(49, int(7200 / pitch)))
        strength = harmonics ** U(-1.6, -.65)
        for centre, width in [(U(280, 930), 150), (U(900, 2450), 240), (U(2450, 3600), 360)]:
            strength *= 1 + U(2, 8) * np.exp(-((harmonics*pitch-centre)/width)**2)
        offsets = U(-np.pi, np.pi, len(harmonics))
        vowel = sum(a * np.sin(k*phase+b) for a, k, b in zip(strength, harmonics, offsets))
        level = 10 ** U(-2.35, -1.02)
        contour = np.clip(np.minimum((T-start)/.025, (end-T)/.036), 0, 1)
        voice += scale(vowel, level) * contour
        centre = U(1750, 8200)
        air = shaped(np.exp(-((freq-centre)/U(700, 3000))**2))
        onset = start - U(.03, .14)
        voice += scale(air, level * U(.16, .86)) * np.clip(np.minimum(T-onset, start+.012-T)/.009, 0, 1)
    fan = shaped((1 + (freq / U(80, 2600))**2) ** U(-1.1, -.02))
    fan += U(0, .22) * np.sin(2*np.pi*U(42, 320)*T)
    fan = scale(fan, 10 ** U(-3.3, -1.65))
    noise = fan.copy()
    # A key down and its release ring differently. The time-domain stage
    # can already have attenuated the attack when this frame reaches the FFT.
    body = U(240, 950)
    for _ in range(RNG.integers(0, 7)):
        start = U(.015, .62)
        level = 10**U(-2.35, -.65)
        for dt, gain in [(0, 1), (U(.03, .11), U(.05, .6))]:
            t = T - start - dt
            hit = RNG.normal(size=len(T)) * U(.05, 1.5) * np.exp(-np.abs(t)*U(220, 810))
            for f in [body * U(.8, 1.2), U(1300, 3700)]:
                hit += U(.08, .95)*np.sin(2*np.pi*f*t)*np.exp(-np.abs(t)*U(56, 240))
            noise += gain * level * hit * (t > 0)
    return voice, noise, fan


def spectrum(x):
    frames = np.lib.stride_tricks.sliding_window_view(x, N)[::N//2]
    return np.abs(np.fft.rfft(frames * WINDOW))**2


def ratio(a, b):
    return np.clip(.5*np.log10((a+1e-10)/(b+1e-10)), -2, 2)


def examples():
    voice, noise, fan = mixture()
    v, n = spectrum(voice), spectrum(noise)
    p = spectrum(voice + noise)
    # Room estimate can be stale, absent, or calculated between keystrokes.
    floor = spectrum(fan).mean(axis=0) * 10**U(-.6, .35)
    if U() < .15:
        floor *= 0
    before = np.vstack([np.zeros_like(p[0]), p[:-1]])
    after = np.vstack([p[1:], p[-1]])
    band = np.where(F < 350, 0, np.where(F < 3300, 1, 2))
    def bands(a):
        return np.stack([a[..., band == i].sum(axis=-1) for i in range(3)], axis=-1)
    energy, ambient, past = bands(p), bands(floor), bands(before)
    frames = np.arange(len(p))[:, None]
    bins = RNG.integers(0, 240, size=(len(p), 44))
    cur = p[frames, bins]
    prev = before[frames, bins]
    near = sum(p[frames, np.maximum(0, bins+i)] for i in [-3, -2, 2, 3]) / 4
    whole = energy.sum(axis=1, keepdims=True)
    values = [
        np.log2(1 + F[bins] / 250) / 3 - 1, ratio(cur, floor[bins]),
        ratio(cur, prev), ratio(cur, near), ratio(cur, whole / N),
        ratio(whole, .0001 * N*N), ratio(energy[:, 2:3], whole),
        ratio(energy[:, 0:1], whole),
        *np.split(ratio(energy, ambient), 3, axis=1),
        *np.split(ratio(energy, past), 3, axis=1),
        ratio(cur, after[frames, bins]),
        *np.split(ratio(energy, bands(after)), 3, axis=1),
    ]
    x = np.stack(np.broadcast_arrays(*values), axis=-1)
    clean, disturbance = v[frames, bins], n[frames, bins]
    y = np.sqrt(clean / (clean + disturbance + 1e-10))
    weight = (.25 + np.minimum(3, cur**.28)) * (1 + 1.5*y)
    return np.column_stack((x.reshape(-1, len(values)), y.ravel(), weight.ravel())).astype('f')


def main():
    torch.manual_seed(139)
    torch.set_num_threads(2)
    train = torch.from_numpy(np.concatenate([examples() for _ in range(500)]))
    valid = torch.from_numpy(np.concatenate([examples() for _ in range(40)]))
    model = nn.Sequential(nn.Linear(18, 16), nn.ReLU(), nn.Linear(16, 8), nn.ReLU(),
                          nn.Linear(8, 1), nn.Sigmoid())
    opt = torch.optim.Adam(model.parameters(), lr=.008)
    def loss(batch):
        prediction = model(batch[:, :-2]).squeeze(1)
        return (batch[:, -1] * (prediction - batch[:, -2]).square()).mean()
    for epoch in range(13):
        if epoch in (8, 11):
            opt.param_groups[0]['lr'] *= .3
        for batch in train[torch.randperm(len(train))].split(4096):
            opt.zero_grad()
            loss(batch).backward()
            opt.step()
        if epoch in (0, 7, 12):
            print(f'epoch {epoch+1} validation {loss(valid).item():.6f}', file=sys.stderr)
    # Each row ends with its bias. Only the rounded numbers ship in mic.js.
    for layer in model:
        if isinstance(layer, nn.Linear):
            params = torch.column_stack((layer.weight, layer.bias)).detach().numpy()
            for row in params:
                print("    " + json.dumps([round(float(w), 5) for w in row], separators=(',', ':')) + ",")


if __name__ == '__main__':
    main()
