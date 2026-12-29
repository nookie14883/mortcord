"""Train the streaming speech continuity GRU on synthetic mixtures only."""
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


def sequences(data, offset=0):
    count = (len(data) - offset) // 32
    return data[offset:offset + count * 32].view(-1, 32, 73)


def main():
    torch.manual_seed(73)
    torch.set_num_threads(2)
    raw = subprocess.check_output(['node', str(Path(__file__).with_suffix('.cjs'))])
    a = np.frombuffer(raw, dtype='<f4').reshape(-1, 73).copy()
    assert a.shape == (420640, 73) and np.isfinite(a).all()
    del raw
    # 1,600 independent scenes for training. Hold out the last 160.
    train, valid = torch.from_numpy(a[:-38240]), torch.from_numpy(a[-38240:])
    gru = nn.GRU(66, 16, batch_first=True)
    out = nn.Linear(16, 7)
    parameters = [*gru.parameters(), *out.parameters()]
    opt = torch.optim.AdamW(parameters, lr=.009)

    def estimate(batch):
        return out(gru(batch[:, :, :66])[0])

    for epoch in range(32):
        seq = sequences(train, int(torch.randint(0, 32, ())))
        for indices in torch.randperm(len(seq)).split(192):
            batch = seq[indices]
            loss = nn.functional.binary_cross_entropy_with_logits(
                estimate(batch), batch[:, :, 66:], reduction='none')
            error = loss[:, :, 0].mean() * 1.4 + loss[:, :, 1:].mean()
            opt.zero_grad()
            error.backward()
            nn.utils.clip_grad_norm_(parameters, 1)
            opt.step()
        if epoch in (17, 26):
            opt.param_groups[0]['lr'] *= .34

    with torch.no_grad():
        hold = sequences(valid)
        scores = estimate(hold).sigmoid()
        error = (scores[:, :, 1:] - hold[:, :, 67:]).abs().mean()
        print('Band MAE', round(float(error), 4), file=sys.stderr)
    dump(gru, out)


if __name__ == '__main__':
    main()
