"""Read-only: run python3 -B <this script> from workspace root."""
import hashlib
import math
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT.parents[1]/'scripts'))
from validate_rf import compare, load, pattern, require

results = {}
failed = False
for name in ('nominal','refined','boundary','finer'):
    p = ROOT/name
    subprocess.run([sys.executable,'.agents/skills/design-review/scripts/check_inputs.py',
                    'check',str(p/'manifest.json')],check=True)
    if not (p/'openems-summary.json').exists():
        print(name, 'no completed solve')
        if name != 'finer':
            failed = True
        continue
    s = load(p/'openems-summary.json')
    require(s['run_id'] == name and load(p/'preview/inputs.json') == s['inputs']
            and load(p/'case.json') == s['inputs']['case'], 'Mismatched run or case')
    require(hashlib.sha256((p/'solve/model.xml').read_bytes()).hexdigest() == s['inputs']['model_sha256'],
            'Preflight and solved XML differ')
    log = (p/'solver.log').read_text()
    decay = next(line for line in log.splitlines() if 'end-criteria of -70dB reached' in line)
    pattern(s)
    z = complex(*s['target_ohm'])
    require(abs(s['s11_target_db'] - 20*math.log10(abs((z-50)/(z+50)))) < 1e-6,'Impedance inconsistency')
    ff = s['farfield_3d']
    g = ff['gain_dbi']
    avg = sum(sum(10**(v/10) for v in row[:-1])/48*math.sin(math.radians(th))
              for th,row in zip(ff['theta_deg'],g))*math.radians(5)/2
    expected = s['power']['radiated']/s['power']['incident']
    peak = max((v,ff['theta_deg'][i],ff['phi_deg'][j]) for i,row in enumerate(g) for j,v in enumerate(row))
    print(name, decay, 'sphere average vs radiated/incident:',avg,expected)
    print('peak dBi/theta/phi',peak,'front/horizon/back dBi', [g[i][0] for i in (0,18,36)])
    print({k:s[k] for k in ('resonant_frequency_ghz','s11_min_db','s11_target_db','target_ohm','vswr_target','radiation_efficiency')})
    if abs(s['resonant_frequency_ghz']-1.694) > .005000001 or s['s11_target_db'] > -10:
        print(name,'FAIL resonance or match')
        failed = True
    results[name] = s

for a,b,key in [('nominal','refined','refine'), ('nominal','boundary','air_mm'), ('refined','finer','refine')]:
    if a not in results or b not in results:
        continue
    print(a, 'to', b)
    try:
        compare(results[a],results[b],key)
    except ValueError as e:
        print('FAIL', e)
        failed = True
sys.exit(int(failed))
