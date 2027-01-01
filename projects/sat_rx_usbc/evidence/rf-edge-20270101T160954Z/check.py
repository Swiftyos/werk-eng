"""Run via python3 -B from workspace root; checks retained runs, does not solve."""
import hashlib
from pathlib import Path
import subprocess
import sys

folder = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(folder.parents[1]/'scripts'))
from validate_rf import load, pattern, compare, require

failed = False
results = {}
for m in sorted(folder.glob('*/manifest.json')):
    subprocess.run([sys.executable,'.agents/skills/design-review/scripts/check_inputs.py','check',str(m)], check=True)
    root = m.parent
    if not (root/'openems-summary.json').exists():
        print(root.name, 'no completed summary')
        if root.name != 'fine':  # interrupted attempt; retried with same XML as refined
            failed = True
        continue
    s = load(root/'openems-summary.json')
    require(s['run_id'] == root.name and load(root/'preview/inputs.json') == s['inputs'], 'ID or inputs changed')
    require(hashlib.sha256((root/'solve/model.xml').read_bytes()).hexdigest() == s['inputs']['model_sha256'], 'Model mismatch')
    require('end-criteria of -70dB reached' in (root/'solver.log').read_text(), 'Check decay')
    pattern(s)
    grid = s['farfield_3d']['gain_dbi']
    print(root.name, 'front/horizon/back dBi:', [round(grid[i][0],3) for i in (0,18,36)])
    print({k:s[k] for k in ('resonant_frequency_ghz','s11_target_db','s11_min_db','peak_gain_dbi','boresight_gain_dbi','radiation_efficiency','target_ohm')})
    print('Worker count:', s['inputs']['case'].pop('threads'))  # CPU scheduling only; not a physical control
    results[root.name] = s

for name, variable in [('refined','refine'), ('farther','air_mm')]:
    try:
        print(name)
        compare(results['offset87'], results[name], variable)
    except (KeyError, ValueError) as e:
        print('Comparison incomplete or failed:', e)
        failed = True
for name in ('offset87','refined','farther'):
    s = results.get(name)
    if not s or abs(s['resonant_frequency_ghz']-1.694) > .005000001 or s['s11_target_db'] > -10:
        failed = True
        print(name, 'match or resonance gate not demonstrated')
sys.exit(int(failed))
