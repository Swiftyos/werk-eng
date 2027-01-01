"""Explicitly trust this local solver checkout for the specified 3D Build installation."""
import hashlib
import json
from pathlib import Path
import shutil
import sys

root = Path(__file__).resolve().parents[3]
mod = Path(sys.argv[1]).resolve()
if json.loads((mod/'mod.json').read_text())['id'] != '3d-build':
    raise ValueError('Expected 3D Build installation')
base = root/'projects/kestrel_vtol'
run = json.loads((base/'artifacts/latest/kestrel_vtol.studies.json').read_text())
files = [p for p in run['inputs'] if p.endswith(('.py','.rs','.toml','.m','.metal'))]
files.append('.agents/skills/design-review/scripts/check_inputs.py')
files.extend(str(p.relative_to(root)) for p in (root/'projects/kestrel_vtol/studies').glob('*/__init__.py'))
hashes = {p:hashlib.sha256((root/p).read_bytes()).hexdigest() for p in files}
for p,h in hashes.items():
    if p in run['inputs'] and h != run['inputs'][p]:
        raise ValueError('Solve first: '+p)
paths = [Path(sys.executable).parent, *(Path(shutil.which(tool)).parent for tool in ['ccx','rustc','ngspice','nec2c'])]
config = dict(root=str(root), paths=list(map(str,paths)), hashes=hashes)
(mod/'kestrel.local.json').write_text(json.dumps(config,indent=2)+'\n')
