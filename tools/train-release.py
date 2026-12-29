"""Fit the short-term speech mask in web/mic.js on synthetic audio."""
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
import torch
from torch import nn


def main():
    torch.manual_seed(72)
    torch.set_num_threads(2)
    # The generator has no device access. Keep its float32 rows off disk.
    generator = Path(__file__).with_suffix('.cjs')
    samples = subprocess.check_output(['node', str(generator)])
    rows = np.frombuffer(samples, dtype='<f4').reshape(-1,65)
    assert np.isfinite(rows).all()
    train, valid = torch.tensor(rows[:-12000]),torch.tensor(rows[-12000:])
    model = nn.Sequential(nn.Linear(64,16),nn.ReLU(),nn.Linear(16,8),nn.ReLU(),nn.Linear(8,1))
    opt = torch.optim.AdamW(model.parameters(),lr=.005)
    loss = nn.BCEWithLogitsLoss()
    for epoch in range(50):
        for batch in torch.randperm(len(train)).split(640):
            opt.zero_grad()
            y = model(train[batch,:-1])[:,0]
            error = loss(y,train[batch,-1])
            error.backward()
            opt.step()
        if epoch==32:
            opt.param_groups[0]['lr']=.0015
        if epoch in (9,34,49):
            with torch.no_grad():
                p = model(valid[:,:-1]).sigmoid()[:,0]
                pos = valid[:,-1]>0
                for cut in (.01,.04,.12,.45):
                    noise = (p[~pos]<cut).float().mean()
                    lost = (p[pos]<cut).float().mean()
                    print(f'epoch {epoch+1} cutoff {cut:.2f} rejected {noise:.4f} lost {lost:.4f}',file=sys.stderr)
    for layer in model[::2]:
        for row in torch.cat((layer.weight,layer.bias[:,None]),dim=1).tolist():
            print('    '+json.dumps([round(z,5) for z in row],separators=(',',':'))+',')


if __name__=='__main__':
    main()
