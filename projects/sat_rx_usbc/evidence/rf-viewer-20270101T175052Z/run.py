"""Native eng-bench staged entry point for the Rev C refined proxy."""
import json
import shutil
import sys
from pathlib import Path

sys.dont_write_bytecode = True
stage = Path.cwd()
project = stage.parents[2]
case = project / 'evidence/rf-viewer-20270101T175052Z'
sys.path.insert(0, str(project / 'scripts'))
import rf_edge_study

shutil.copyfile(case/'case.json', stage/'case.json')
shutil.copytree(case/'preview', stage/'preview')
sys.argv = ['rf_edge_study.py', str(stage), '--solve']
rf_edge_study.main()
summary = stage/'openems-summary.json'
data = json.loads(summary.read_text())
data['run_id'] = stage.parent.name
data['farfield_3d']['run_id'] = stage.parent.name
summary.write_text(json.dumps(data, allow_nan=False))
