"""Publish actual wind-tunnel samples; the viewer never synthesizes flow."""
import json
from pathlib import Path
import subprocess
import sys
import numpy as np
import scipy
from scipy.ndimage import map_coordinates
from aircraft import solve, MODEL, ROOT, CRATES, HERE

speed, rho, angle = map(float, sys.argv[1:4])
cell = float(sys.argv[4])
assert cell in (16,20,24,28,32)
adaptive = bool(int(sys.argv[5]))
dest = Path(sys.argv[6])
gpu = sys.platform == 'darwin'
backend = 'Metal GPU' if gpu else 'CPU'
if gpu:
    print(subprocess.check_output(['clang','--version'],text=True),flush=True)
raw = dest/'tunnel.npz'
print(sys.version, np.__version__, scipy.__version__, subprocess.check_output(['rustc','-V'],text=True))
solve(speed, rho, angle, cell/1000, .10, raw, gpu, adaptive)
case = np.load(raw)
wind, solid, force, pressure = (case[k] for k in ['wind','solid','force','pressure'])
origin, rotation = case['origin'], case['rotation']
dx, dt = map(float,(case['dx'],case['dt']))
mean = force[3*len(force)//4:].mean(0)
# Instantaneous streamlines integrated through the final velocity snapshot.
# Stop on impact, low velocity, domain exit or the integration length cap.
seeds = np.array([[-1.05,y,z] for y in np.linspace(-1.55,1.55,23) for z in (.16,.32,.39,.47,.59)])
pos = (seeds-origin)/dx-.5
active = np.ones(len(pos), bool)
paths = [[] for _ in pos]
mask = solid.astype('u1')
if adaptive:
    outer = case['outer_wind']
    base = case['outer_origin']
for step in range(round(240*.032/dx)):
    coords = pos.T[::-1]
    v = np.column_stack([map_coordinates(wind[...,k],coords,order=1) for k in range(3)])
    inside = ((pos>=0)&(pos<=np.array(solid.shape[::-1])-1)).all(1)
    if adaptive:
        # Trace each segment in the finest available velocity field.
        xyz = (pos[~inside]+.5)*dx+origin
        q = ((xyz-base)/(2*dx)-.5).T[::-1]
        v[~inside] = np.column_stack([map_coordinates(outer[...,k],q,order=1) for k in range(3)])
    norm = np.linalg.norm(v,axis=1)
    active &= (norm>speed*.02) & ~map_coordinates(mask,coords,order=0,cval=0).astype(bool)
    if not step%3:
        for i in np.flatnonzero(active):
            paths[i].extend((((pos[i]+.5)*dx+origin) @ rotation).round(5).tolist())
    pos[active] += .42*v[active]/norm[active,None]
lines = [p for p in paths if len(p)>=6]
blocks = force.reshape(-1,10,3).mean(1)
field = dict(kind='aircraft',backend=backend,speed=speed,angle=angle,dx=dx,shape=list(solid.shape[::-1]),origin=origin.tolist(),
             rotation=rotation.flatten().tolist(),lines=lines,mean=mean.tolist(),
             pressure=[[int(x),int(y),int(z),round(p,3)] for x,y,z,p in pressure])
if adaptive:
    field.update(outerShape=list(outer.shape[:3][::-1]), offset=case['offset'].tolist())
metrics = [('Voxelized parts',len(json.loads(str(case['parts']))),'1'),('Solid cells',int(solid.sum()),'1'),
           ('Flux imbalance',float(case['imbalance'])*100,'%'),('Window drift',float(case['drift'])*100,'%'),
           ('Mean drag',mean[0],'N'),('Mean lift',mean[2],'N')]
if adaptive:
    metrics.extend([('Pilot tags',int(case['tags'].sum()),'cells'),('Fine patch',solid.size,'cells'),('Outer grid',outer[...,0].size,'cells')])
mesh = f'{2*cell:g} → {cell:g} mm pilot-adapted patch' if adaptive else f'{cell:g} mm uniform grid'
result = dict(title='Kestrel · whole airframe',solver=f'engbench-lbm · {backend} · D3Q19 TRT / Smagorinsky',field=field,
    summary=f'All 115 parts, fixed blades. {speed:g} m/s, {angle:g}° incidence, {rho:g} kg/m³. Final-quarter mean pressure and forces. Lines trace final velocity. Force history uses 10-step means.',
    limitations=f'Exploratory only. Open tunnel, {mesh}. Thin surfaces and gaps under-resolved, no rotor motion, powered wake or resolved boundary layer. Grid convergence not established. Not flight loads.',
    metrics=[dict(label=k,value=round(v,6),unit=u) for k,v,u in metrics],
    plots=[dict(title=label+' history',x='Time (s)',y=label+' (N)',points=[[round((i+1)*10*dt,7),round(v,5)] for i,v in enumerate(blocks[:,k])]) for label,k in [('Drag',0),('Lift',2)]],
    inputs=[str(p.relative_to(ROOT)) for p in [MODEL,HERE/'whole.py',HERE/'aircraft.py',HERE/'tunnel.rs',HERE/'gpu.rs',HERE/'metal.m',HERE/'transfer.metal',CRATES/'engbench-gpu/src/chip.rs',CRATES/'engbench-lbm/src/fluid.rs']])
(dest/'aero.json').write_text(json.dumps(result,allow_nan=False))
