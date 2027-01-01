"""Read exported files independently. Run with backend/.venv/bin/python -B."""
import cadquery as cq
from collections import Counter
import struct, yaml, json, subprocess, csv
from pathlib import Path
from eng_core.physical_wiring import solve_physical
D=Path(__file__).resolve().parent
for f in ['comb','tray']:
    data=(D/(f+'.stl')).read_bytes()
    edges=Counter()
    for record in struct.iter_unpack('<12fH',data[84:]):
        a,b,c=record[3:6],record[6:9],record[9:12]
        for pair in [(a,b),(b,c),(c,a)]:edges[tuple(sorted(pair))]+=1
    assert set(edges.values())=={2}
    print(f,len(edges)*2//3,'triangles, two uses per edge')
plan=json.loads(subprocess.check_output(['node','backend/build-it/inspect.mjs',D/'installation.glb',D/'installation.glb.build.json']))
assert not plan['generated']
print('Guide',len(plan['steps']),'steps incl prep;',Counter(x['category'] for x in plan['parts']))
model=cq.importers.importStep(str(D/'installation.step')).val()
box=model.BoundingBox()
print('STEP',len(model.Solids()),'solids, mm bounds',box.xmin,box.xmax,box.ymin,box.ymax,box.zmin,box.zmax,'valid',model.isValid())
assert model.isValid()
for i,axis in enumerate(['x','z','y']):
    points=[(1 if i!=2 else -1)*1000*(p['center'][i]+s*p['size'][i]/2) for p in plan['parts'] for s in [-1,1]]
    assert abs(min(points)-getattr(box,axis+'min'))<.2 and abs(max(points)-getattr(box,axis+'max'))<.2
h=yaml.safe_load((D/'harness.yaml').read_text())
rows=list(csv.DictReader((D/'schedule.csv').open()))
assert len(rows)==len(h['wires'])==56 and len(h['physical']['ports'])==112
for row,w in zip(rows,h['wires']):
    assert row['ID']==w['id'] and all(w[k]==row[k] for k in ('from','to','net'))
result=solve_physical(h)
print(len(rows),'links;',len(result['issues']),'physical issues;',result['unchecked'])
assert not result['issues']
