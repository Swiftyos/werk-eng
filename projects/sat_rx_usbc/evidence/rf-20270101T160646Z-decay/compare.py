"""From workspace root: python3 projects/sat_rx_usbc/evidence/rf-20270101T160646Z-decay/compare.py"""
from pathlib import Path
import sys
import subprocess

base = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(base.parents[1]/'scripts'))
from validate_rf import load, pattern, compare, require

checks = {}
for suffix in ('', '-decay', '-fine', '-air'):
    folder = base.with_name(base.name.removesuffix('-decay') + suffix)
    subprocess.run([sys.executable, '.agents/skills/design-review/scripts/check_inputs.py',
                    'check', str(folder/'manifest.json')], check=True)
    solve = folder/'solve'
    require((solve/'openems_fdtd/model.xml').read_bytes() ==
            (folder/'preflight/openems_fdtd/model.xml').read_bytes(), 'XML mismatch')
    if not suffix:
        print(folder.name, 'Rejected: step cap and non-passive sweep')
        continue
    s = load(solve/'openems_fdtd/openems-summary.json')
    require('end-criteria of -70dB reached' in (solve/'solver.log').read_text(), 'Decay missing')
    case = s['inputs']['case']
    require(case == load(folder/'case.json') and case.pop('id') == folder.name, 'Wrong case')
    checks[suffix] = s  # Compare physical inputs, not unique run labels.
    pattern(s)
    print(folder.name, {k:round(s[k],5) for k in ('resonant_frequency_ghz','s11_min_db',
          's11_target_db','vswr_target','radiation_efficiency','peak_gain_dbi','boresight_gain_dbi')})
    grid = s['farfield_3d']['gain_dbi']
    print('front/horizon/back dBi at phi=0:', [round(grid[i][0],3) for i in (0,18,36)])
failed = False
for suffix, mode in [('-fine','refine'), ('-air','air_mm')]:
    print(mode)
    try:
        compare(checks['-decay'], checks[suffix], mode)
    except ValueError as e:
        print(e)
        failed = True
sys.exit(int(failed))
