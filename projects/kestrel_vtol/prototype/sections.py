"""Generate full-size inert fit samples; run via backend/.venv/bin/python -B."""
from pathlib import Path
import csv
import hashlib
import math
import sys
import tempfile
import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT/'scripts'))
from kestrel import build, cq, yaml, UnitRegistry

params = yaml.safe_load((ROOT/'spine.yaml').read_text())['root']['children'][0]['parameters']
units = UnitRegistry()
p = {k: units.Quantity(v['value'], v['unit']) for k, v in params.items()}
model = build(p)
assert [p[k].to('mm').magnitude for k in ('span','boom_offset','tail_rise')] == [3000,520,365]
rows = []
volumes = {}
STL = np.dtype([('normal','<3f'),('v','<9f'),('attr','<u2')])


def slab(solid, axis, low, high):
    corner, size = [-2000]*3, [4000]*3
    corner[axis], size[axis] = low, high-low
    return solid.intersect(cq.Solid.makeBox(*size, corner))


def read(path):
    data = path.read_bytes()
    count = int.from_bytes(data[80:84], 'little')
    facets = np.frombuffer(data[84:], dtype=STL).copy()
    assert len(facets) == count > 0
    return data[:84], facets, facets['v'].reshape(-1,3,3)


def verify(path, volume):
    _, _, v = read(path)
    v = v.astype(float)
    lo, hi = v.min((0,1)), v.max((0,1))
    assert np.allclose(lo,0,atol=.001) and np.all(hi <= [204,204,240]), (path,lo,hi)
    a,b,c = v.transpose(1,0,2)
    cross = np.cross(b-a,c-a)
    assert (np.linalg.norm(cross,axis=1)>0).all(), path
    # Every directed edge occurs once and has exactly one opposite.
    _, ix = np.unique(v.reshape(-1,3), axis=0, return_inverse=True)
    f = ix.reshape(-1,3)
    i,j = f.ravel(),np.roll(f,1,axis=1).ravel()
    edges = set(zip(i,j))
    assert len(edges) == len(i) and edges == set(zip(j,i)), path
    mesh = np.sum(a*cross)/6
    assert abs(mesh/volume-1) < .01, (path,mesh,volume)
    return hi, len(v), mesh


def emit(name, solid, tag, cut, axis='X', angle=0):
    assert solid.isValid() and len(solid.Solids()) == 1, name
    part = solid.Solids()[0]
    volume = part.Volume(1e-7)
    volumes[name] = volumes.get(name,0)+volume
    if angle:
        part = part.rotate((0,0,0), (1,0,0) if axis=='X' else (0,1,0), angle)
    path = target/(name+'_'+tag+'.stl')
    assert part.exportStl(str(path), tolerance=.035, angularTolerance=.09, relative=False)
    header, facets, v = read(path)
    origin = v.min((0,1)).copy()
    v -= origin
    # OCCT spherical fillet poles can collapse at float32 precision.
    a,b,c = v.astype(float).transpose(1,0,2)
    facets = facets[np.linalg.norm(np.cross(b-a,c-a),axis=1)>0]
    path.write_bytes(header[:80]+len(facets).to_bytes(4,'little')+facets.tobytes())
    size, n, mesh = verify(path,volume)
    rows.append(dict(id=name,file=path.name,qty=1,station_mm=cut,rotate_axis=axis,degrees=round(angle,8),
                     **{k:round(float(x),5) for k,x in zip(('origin_x','origin_y','origin_z','bed_x','bed_y','height'),[*origin,*size])},
                     triangles=n,cad_mm3=round(volume,3),stl_mm3=round(mesh,3),sha256=hashlib.sha256(path.read_bytes()).hexdigest()))


def generate():
    for child in model.children:
        name,s = child.name,child.obj
        if name in ('fuselage','access_hatch'):
            stations = [-592,-366,-140,86,312] if name=='fuselage' else [-513,-357,-201]
            for i,(a,b) in enumerate(zip(stations,stations[1:]),1):
                piece = slab(s,1,a if i>1 else -800,b if b!=stations[-1] else 400)
                emit(name,piece,str(i),f'Y {a}:{b}',angle=(-90 if i==1 else 90) if name=='fuselage' else 0)
        elif name=='nose_radome':
            emit(name,s,'1','whole',angle=-90)
        elif name=='tail_crown':
            emit(name,s,'1','whole')
        elif '_wing' in name:
            k = -1 if name.startswith('port') else 1
            limits = [0,61,497,543,1300,1312,1447,1500]
            idx = 6 if name.endswith('let') else int(name[-1])
            x,y = limits[idx:idx+2]
            count = math.ceil((y-x)/195)
            stations = np.linspace(x,y,count+1)
            for i,(a,b) in enumerate(zip(stations,stations[1:]),1):
                piece = s if count==1 else slab(s,0,*sorted((k*(a-1 if a==x else a),k*(b+1 if b==y else b))))
                for tag,low,high,ang in [('LE',-300,20,-90),('TE',20,300,90)]:
                    cut = 'whole span' if idx==6 else f'|X| {a:.4f}:{b:.4f}'
                    emit(name,slab(piece,1,low,high),f'{i}_{tag}',cut+' '+tag+' Y20',angle=ang)
        elif '_tail_' in name and not name.endswith('socket'):
            k = -1 if name.startswith('port') else 1
            ang = math.degrees(math.atan2(k*520,365))
            if name.endswith('_1'):
                flat = s.rotate((0,0,0),(0,1,0),ang)
                z = (346*365-520**2)/math.hypot(365,520)
                points = np.linspace(.055,.94,4)
                for i,(a,b) in enumerate(zip(points,points[1:]),1):
                    chunk = slab(flat,2,z+a*math.hypot(365,520)-(i==1),z+b*math.hypot(365,520)+(i==3))
                    emit(name,chunk.rotate((0,0,0),(0,1,0),-ang),str(i),f't {a}:{b}','Y',ang)
            else:
                emit(name,s,'1','whole','Y',ang)
    assert len(volumes)==24 and len(rows)==66, (len(volumes),len(rows))
    for name,vol in volumes.items():
        orig = model.objects[name].obj.Volume(1e-7)
        assert abs(vol/orig-1)<.001, (name,vol,orig)


with tempfile.TemporaryDirectory() as temp:
    target = Path(temp)
    generate()
    out = HERE/'stl'
    out.mkdir(exist_ok=True)
    for row in rows:
        (out/row['file']).write_bytes((target/row['file']).read_bytes())
    with (HERE/'schedule.csv').open('w',newline='') as f:
        writer = csv.DictWriter(f,fieldnames=rows[0],lineterminator='\n')
        writer.writeheader()
        writer.writerows(rows)
    print(cq.__version__,len(rows),'verified sections')
