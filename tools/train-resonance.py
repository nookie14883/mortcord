"""Train the shared low-band mask on synthetic mixtures only, using CPU."""
import sys
import json
from pathlib import Path
import subprocess
import numpy as np
import torch
from torch import nn


def load():
    path = str(Path(__file__).with_suffix('.cjs'))
    raw = np.empty((5376, 12, 192, 50), dtype=np.float32)
    with subprocess.Popen(['node', path, '0', '5376'], stdout=subprocess.PIPE) as child:
        for pos in range(0, len(raw), 32):
            target = raw[pos:pos+32].ravel()
            if child.stdout.readinto(target) != target.nbytes:
                raise RuntimeError('Missing synthetic features')
        if child.stdout.read(1) or child.wait():
            raise RuntimeError('Scene generator failed')
    if not np.isfinite(raw).all():
        raise ValueError("Non-finite training inputs")
    return torch.from_numpy(raw)


def train(raw):
    torch.manual_seed(7614)
    torch.set_num_threads(3)
    gru = nn.GRU(48, 14, batch_first=True)
    out = nn.Linear(14, 1)
    params = list(gru.parameters()) + list(out.parameters())
    opt = torch.optim.AdamW(params, lr=.008)
    training = raw[:-256].flatten(0, 1)
    hold = raw[-256:].flatten(0, 1)

    def estimate(batch):
        return out(gru(batch[..., :48])[0]).squeeze(-1)

    for epoch in range(24):
        # Full and truncated contexts, always inside one bin of a single scene.
        start = int(torch.randint(0, 33, ()))
        steps = start + torch.arange(32)
        for indices in torch.randperm(len(training)*5).split(768):
            batch = training[indices[:, None]//5, (indices[:, None]%5)*32+steps]
            logits = estimate(batch)
            loss = nn.functional.binary_cross_entropy_with_logits(
                logits, batch[..., 48], weight=batch[..., 49])
            opt.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(params, 1.)
            opt.step()
        if epoch in (13, 21):
            opt.param_groups[0]['lr'] *= .35
        if epoch in (0, 4, 10, 16, 21, 23):
            with torch.no_grad():
                pred = torch.cat([estimate(b).sigmoid() for b in hold.split(256)])
                y, w = hold[..., 48], hold[..., 49]
                print('epoch', epoch+1, 'MAE', round(float(((pred-y).abs()*w).sum()/w.sum()), 5),
                      'voice', round(float(pred[(y>.9)&(w>1)].mean()), 5),
                      'noise', round(float(pred[(y<.1)&(w>1)].mean()), 5), file=sys.stderr, flush=True)
    with torch.no_grad():
        gates = torch.cat((gru.weight_ih_l0, gru.bias_ih_l0[:, None],
                           gru.weight_hh_l0, gru.bias_hh_l0[:, None]), 1)
        head = torch.cat((out.weight, out.bias[:, None]), 1)
        for row in gates.tolist() + head.tolist():
            print('    ' + json.dumps([round(x, 5) for x in row], separators=(',', ':')) + ',')


if __name__ == '__main__':
    train(load())
