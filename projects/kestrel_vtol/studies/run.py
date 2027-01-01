"""Run from workspace root with python3. Publish one complete, checked set or none."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
import json
import math
import sys
import fcntl
import subprocess

project = Path('projects/kestrel_vtol')
studies = project/'studies'
model = project/'artifacts/latest/kestrel_vtol.glb'
# One writer for shared solver outputs, including concurrent CLI and viewer runs.
lock = (studies/'run.py').open()
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
parameters = {
    'heat': [('Sink (°C)', 35, 0, 60, 1), ('Cooling (W/m²K)', 40, 20, 100, 1)],
    'aero': [('Airspeed (m/s)', 20, 5, 50, 1), ('Density (kg/m³)', 1.225, .5, 1.5, .001), ('Incidence (°)', 4, -8, 12, 1), ('Fine cell (mm)', 16 if sys.platform=='darwin' else 32, 16, 32, 4), ('Adaptive mesh', int(sys.platform=='darwin'), 0, int(sys.platform=='darwin'), 1)],
    'electronics': [('Pack (V)',44.4,40,50.4,.1),('Each ESC (A)',10,2,25,1)],
    'rf': [('Frequency (MHz)',2440,2400,2480,1),('Distance (m)',500,10,2000,1)],
    'control': [('Initial roll (°)', 10, 1, 15, 1), ('Motor lag (ms)', 45, 10, 70, 1)],
}
settings = {k: [dict(label=l, value=v, min=lo, max=hi, step=step) for l,v,lo,hi,step in spec]
            for k,spec in parameters.items()}
if len(sys.argv) > 1:
    # Reapply the other two panels' settings, never values from an unchecked draft.
    values = json.loads(sys.argv[1])
    if set(values) != set(settings):
        raise ValueError('Unexpected studies')
    for key, specs in settings.items():
        for spec, value in zip(specs, values[key], strict=True):
            if type(value) not in (int, float) or not spec['min'] <= value <= spec['max'] or not math.isclose(
                    value/spec['step'], round(value/spec['step']), abs_tol=1e-8):
                raise ValueError(spec['label'])
            spec['value'] = value
checker = ['python3', '.agents/skills/design-review/scripts/check_inputs.py']
run = datetime.now(timezone.utc)
evidence = studies/'evidence'/run.strftime('%Y%m%dT%H%M%S%fZ')
evidence.mkdir(parents=True)
commands = {
    'heat': ['backend/.venv/bin/python', '-B', str(studies/'heat/run.py')],
    'aero': ['python3', str(studies/'aero/whole.py')],
    'control': ['python3', str(studies/'control/solve.py')],
}
scripts = [Path(c[-1]) for c in commands.values()]
config = evidence/'parameters.json'
config.write_text(json.dumps(settings, indent=2, allow_nan=False)+'\n')
for key, command in commands.items():
    command.extend(str(p['value']) for p in settings[key])
rust = Path('backend/rust')
inputs = [model, project/'spine.yaml', project/'scripts/kestrel.py', studies/'run.py',
          studies/'aero/tunnel.rs', studies/'aero/gpu.rs', studies/'aero/metal.m',
          rust/'crates/engbench-gpu/src/chip.rs', studies/'aero/aircraft.py', config, rust/'Cargo.toml',
          Path('backend/python/eng_core/src/eng_core/adapters/calculix_adapter.py')]
commands['aero'].append(str(evidence))
inputs.append(rust/'crates/engbench-lbm/src/fluid.rs')
for name in ['numerics']:
    crate = rust/'crates'/('engbench-'+name)
    inputs.extend([crate/'Cargo.toml', *sorted((crate/'src').rglob('*.rs'))])
inputs.extend(scripts)
systems = project/'systems/run.py'
inputs.extend([systems, studies/'aero/transfer.metal'])
commands['systems'] = ['python3',str(systems),str(evidence.resolve()),
                       *(str(p['value']) for key in ('electronics','rf') for p in settings[key])]
manifest = evidence/'inputs.json'
subprocess.run(checker+['record', manifest, *inputs], check=True)


def execute(item):
    key, command = item
    with (evidence/(key+'.log')).open('x') as log:
        print(' '.join(command), file=log, flush=True)
        subprocess.run(command, check=True, stdout=log, stderr=subprocess.STDOUT, timeout=180)
    return {name: read(name) for name in (('electronics','rf') if key=='systems' else (key,))}


def read(key):
    source = studies/key/'result.json' if key in ('heat','control') else evidence/(key+'.json')
    data = json.loads(source.read_text())
    if not set(map(Path, data['inputs'])).issubset(inputs):
        raise RuntimeError('Unrecorded solver dependency')
    data['parameters'] = settings[key]
    data['inputs'].append(str(config))
    return data


with ThreadPoolExecutor(4) as pool:
    results = {k:v for group in pool.map(execute, commands.items()) for k,v in group.items()}
subprocess.run(checker+['check', manifest], check=True)
payload = dict(version=2, runId=evidence.name, createdAt=run.isoformat(), inputs=json.loads(manifest.read_text()), studies=results)
text = json.dumps(payload, allow_nan=False, separators=(',', ':'))+'\n'
(evidence/'results.json').write_text(text)
sidecar = model.with_suffix('.studies.json')
tmp = evidence/'publish.tmp'
tmp.write_text(text)
tmp.replace(sidecar)
print(evidence)
