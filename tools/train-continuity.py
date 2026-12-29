"""Train the streaming speech continuity GRU on synthetic mixtures only."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
import torch
from torch import nn


def dump(gru, out):
    with torch.no_grad():
        weights = torch.cat((gru.weight_ih_l0, gru.bias_ih_l0[:, None],
                             gru.weight_hh_l0, gru.bias_hh_l0[:, None]), 1)
        for layer in (weights, torch.cat((out.weight, out.bias[:, None]), 1)):
            for row in layer.tolist():
                print('    ' + json.dumps([round(x, 5) for x in row], separators=(',', ':')) + ',')


def add_contrast(batch, result):
    """Reconstruct six slow room references from the log powers, grouped by hop size."""
    # Each scene starts with fresh state. Silent frames reset the envelopes.
    steps = np.array([225, 206, 225, 300, 225, 225, 206, 300])
    group = steps.sum()
    for size in np.unique(steps):
        offsets = np.cumsum(steps)[steps == size] - size
        starts = (np.arange(0, len(batch), group)[:, None] + offsets).reshape(-1, 1)
        idx = starts + np.arange(size)
        powers = batch[idx, :18].reshape(-1, size, 3, 6)
        energy = np.maximum(1e-9, 10. ** (2 * powers.min(axis=2)) * .0001000001 - 1e-10)
        level = np.zeros_like(energy[:, 0])
        floor = level.copy()
        age = np.zeros((len(level), 1))
        for k in range(size):
            live = np.any(powers[:, k] != 0, axis=(1, 2))[:, None]
            age *= live
            level = (level + .52 * (energy[:, k] - level)) * live
            floor = np.where(age < .03, level, floor)
            room = np.maximum(1e-8, floor)
            contrast = .5 * np.log10((level + 1e-10) / (room + 1e-10))
            result[idx[:, k]] = np.clip(contrast, -1.2, 2) * live
            floor += np.minimum(2 * room, level - floor) * np.where(level > room, .018, .29)
            age += live * 2.4 / size


def load():
    """Stream 128 synthetic scenes at a time without writing any audio."""
    # Each cycle of eight scenes at four sample rates spans 1912 hops.
    frames = 1912 // 8
    data = np.empty((7680 * frames, 120), dtype=np.float16)
    generator = str(Path(__file__).with_suffix('.cjs'))

    def fill(start):
        stop = start + 768
        rows = 128 * frames
        with subprocess.Popen(['node', generator, str(start), str(stop)], stdout=subprocess.PIPE) as child:
            for pos in range(start * frames, stop * frames, rows):
                block = child.stdout.read(rows * 114 * 4)
                batch = np.frombuffer(block, dtype='<f4').reshape(rows, 114)
                if not np.isfinite(batch).all():
                    raise ValueError('Invalid synthetic scene')
                dest = data[pos:pos + rows]
                dest[:, :104] = batch[:, :104]
                dest[:, 110:] = batch[:, 104:]
                add_contrast(batch, dest[:, 104:110])
            if child.stdout.read(1) or child.wait():
                raise RuntimeError('Invalid output from synthetic scene generator')

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(fill, range(0, 7680, 768)))

    # Hold out 512 scenes from each family. Preserve sequence order.
    valid = np.concatenate((data[4096 * frames:4608 * frames], data[7168 * frames:]))
    data[4096 * frames:6656 * frames] = data[4608 * frames:7168 * frames]
    return torch.from_numpy(data[:6656 * frames]), torch.from_numpy(valid)


def sequences(data, offset=0):
    count = (len(data) - offset) // 64
    return data[offset:offset + count * 64].view(-1, 64, 120)


def main():
    torch.manual_seed(740)
    torch.set_num_threads(2)
    raw, hold = load()
    gru = nn.GRU(110, 24, batch_first=True)
    out = nn.Linear(24, 10)
    # Voice presence, six spectral ratios, head, low-band speech and tail.
    weights = torch.tensor([1.6, 1., 1.2, 1.2, 1., .65, .45, .6, 1., .6])
    parameters = list(gru.parameters()) + list(out.parameters())
    opt = torch.optim.AdamW(parameters, lr=.009)

    def estimate(batch):
        return out(gru(batch[:, :, :110])[0])

    for epoch in range(34):
        seq = sequences(raw, int(torch.randint(0, 64, ())))
        for indices in torch.randperm(len(seq)).split(240):
            batch = seq[indices].float()
            loss = nn.functional.binary_cross_entropy_with_logits(
                estimate(batch), batch[:, :, 110:], weight=weights)
            opt.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(parameters, 1.)
            opt.step()
        if epoch in (19, 27):
            opt.param_groups[0]['lr'] *= .35

    with torch.no_grad():
        valid = sequences(hold)
        scores = torch.cat([estimate(x.float()).sigmoid() for x in valid.split(256)])
        error = (scores - valid[:, :, 110:]).abs().mean((0, 1))
        print('Band MAE', round(float(error[1:7].mean()), 4),
              'speech MAE', round(float(error[0]), 4), file=sys.stderr)
    dump(gru, out)


if __name__ == '__main__':
    main()
