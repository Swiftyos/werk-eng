"""Guarded comparison of equal-duration, gain-locked on/off energy windows."""
import json
import sys
from pathlib import Path
import numpy as np


def detected(on, off):
    return on > off * 10**(1.5/10)


if __name__ == '__main__':
    folder = Path(sys.argv[1])
    screen = json.loads((folder/'results.json').read_text())
    rng = np.random.default_rng(4155)
    results = []
    for snr, duty, drift in [(None,0,.5),(0,1,-.5),(screen['base']['output_snr_db'],1,-.5),
                              (screen['base']['output_snr_db'],.1,-.5),(0,.5,-.5)]:
        n, count = 5000, 100000
        active = int(n*duty)
        ratio = 0 if snr is None else 10**(snr/10)
        on = rng.gamma(active,1+ratio,count) + rng.gamma(n-active,1,count)
        off = rng.gamma(n,1,count)
        hits = int(detected(on*10**(drift/10),off).sum())
        results.append(dict(snr_db=snr,duty=duty,drift_db=drift,positives=hits,trials=count))
    print(results)
    with (folder/'guarded.json').open('x') as f:
        json.dump(results,f,indent=2)
