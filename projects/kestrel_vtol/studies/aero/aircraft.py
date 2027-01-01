"""Solve a stationary Kestrel GLB in the engbench-lbm open wind tunnel."""
import json
import math
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time

import numpy as np
from scipy.ndimage import binary_fill_holes, map_coordinates

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
MODEL = HERE.parents[1]/'artifacts/latest/kestrel_vtol.glb'
CRATES = ROOT/'backend/rust/crates'


def triangles():
    raw = MODEL.read_bytes()
    n = struct.unpack_from('<I', raw, 12)[0]
    doc = json.loads(raw[20:20+n])
    nodes = doc['nodes']
    # Kestrel exports millimetre CAD coordinates beneath a single glTF Y-up root.
    assert nodes[0]['scale'] == [.001]*3 and len(nodes[0]['children']) == 115
    def array(i):
        a = doc['accessors'][i]
        view = doc['bufferViews'][a['bufferView']]
        dtype = {5123:'<u2', 5125:'<u4', 5126:'<f4'}[a['componentType']]
        offset = 28+n+view.get('byteOffset', 0)+a.get('byteOffset', 0)
        return np.frombuffer(raw, dtype, 3*a['count'] if a['type']=='VEC3' else a['count'], offset).reshape(-1, 3)
    for i in nodes[0]['children']:
        node = nodes[i]
        assert set(node)=={'mesh','name'}
        faces = []
        for p in doc['meshes'][node['mesh']]['primitives']:
            assert p['mode']==4
            faces.append(array(p['attributes']['POSITION'])[array(p['indices'])])
        yield node['name'], np.concatenate(faces).astype(float)*.001


def voxelize(shape, origin, rotation, dx):
    grid = np.zeros(shape[::-1], bool)
    counts = {}
    for name, faces in triangles():
        # Split the longest edge until every facet is sampled at <= half-cell spacing.
        f = (faces @ rotation.T-origin)/dx
        while True:
            length = np.sum((f-np.roll(f,-1,axis=1))**2,axis=2)
            split = length.max(axis=1)>.25
            if not split.any():
                break
            order = (length[split].argmax(axis=1)[:,None]+np.arange(3))%3
            a,b,c = np.take_along_axis(f[split],order[:,:,None],axis=1).transpose(1,0,2)
            m = (a+b)/2
            f = np.concatenate((f[~split],np.stack((a,m,c),1),np.stack((m,b,c),1)))
        ijk = np.floor(f.reshape(-1,3)).astype(int)[:,::-1]
        lo, hi = ijk.min(0), ijk.max(0)+1
        assert np.all(lo>2) and np.all(hi<np.array(grid.shape)-2)
        local = np.zeros(hi-lo, bool)
        local[tuple((ijk-lo).T)] = True
        filled = binary_fill_holes(local)
        counts[name] = int(filled.sum())
        grid[tuple(map(slice,lo,hi))] |= filled
    assert len(counts)==115 and min(counts.values())>0
    return grid, counts


def build(tmp, gpu):
    rust = ['rustc','--edition=2021','-O']
    lib = tmp/'libengbench_numerics.rlib'
    subprocess.run(rust+['--crate-type=rlib','--crate-name=engbench_numerics',CRATES/'engbench-numerics/src/lib.rs','-o',lib],check=True)
    if gpu:
        subprocess.run(['clang','-O2','-fobjc-arc','-c',HERE/'metal.m','-o',tmp/'metal.o'],check=True)
        rust += ['-C',f'link-arg={tmp}/metal.o','-lframework=Metal','-lframework=Foundation','-lobjc']
    subprocess.run(rust+[HERE/('gpu.rs' if gpu else 'tunnel.rs'),'--extern',f'engbench_numerics={lib}','-o',tmp/'tunnel'],check=True)


def refine(mask, velocity, u, dx):
    # One Berger-style rectangular cluster. Tag solid cells and strong flow
    # gradients from a disposable pilot, then pad for walls and the downstream wake.
    tag = mask.copy()
    for axis in range(3):
        d = np.diff(velocity,axis=axis)
        edge = np.einsum('...i,...i->...',d,d) > (.12*u)**2
        np.swapaxes(tag,0,axis)[:-1] |= np.swapaxes(edge,0,axis)
        np.swapaxes(tag,0,axis)[1:] |= np.swapaxes(edge,0,axis)
    # Exclude the impulsive start wave upstream and gradients far outside
    # the wake corridor; leave a band of unrefined open air around the patch.
    positions = np.argwhere(mask)[:,::-1]
    lo = np.maximum(0,positions.min(0)-np.ceil([.04/dx,.06/dx,.10/dx]).astype(int))
    hi = positions.max(0)+1+np.ceil([.42/dx,.06/dx,.10/dx]).astype(int)
    roi = tuple(map(slice,lo[::-1],hi[::-1]))
    selected = mask.copy()
    selected[roi] |= tag[roi]
    tag = selected
    cells = np.argwhere(tag)[:,::-1]
    pad = max(4,math.ceil(.16/dx))
    lo = np.maximum(2, cells.min(0)-pad)
    hi = np.minimum(np.array(mask.shape[::-1])-2, cells.max(0)+1+[pad,pad,pad])
    lo[0] -= (hi[0]-lo[0])%2 if lo[0]>2 else 0
    hi[0] -= (hi[0]-lo[0])%2
    assert np.all(positions>=lo+2) and np.all(positions<hi-2)
    return lo, 2*(hi-lo), tag


def solve(speed, rho, angle, dx, u, output, gpu=False, adaptive=False):
    # Wind is +X in tunnel coordinates; CAD +Y aft, +X starboard, +Z up.
    c,s = math.cos(math.radians(angle)), math.sin(math.radians(angle))
    rotation = np.array([[0,c,s],[-1,0,0],[0,-s,c]])
    shape = (np.ceil(np.array([3.6,4.2,1.92])/dx/4).astype(int)*4).tolist()
    origin = np.array([-1.4,-shape[1]*dx/2,.34-shape[2]*dx/2])
    dt = dx*u/speed
    steps = 40*math.ceil(3.2/(dx*u*40))
    extra = {}
    if adaptive:
        assert gpu and steps<=4096
        shape = [4*math.ceil(shape[0]/8),shape[1]//2,shape[2]//2]
    solid, parts = voxelize(shape, origin, rotation, dx*(2 if adaptive else 1))
    print('Grid',shape,'steps',steps,'solid',solid.sum(),'parts',len(parts),'dt',dt,flush=True)
    start = time.monotonic()
    with tempfile.TemporaryDirectory() as folder:
        tmp = Path(folder)
        build(tmp, gpu)
        def run(dims, count, outer=(), ratio=1):
            subprocess.run([tmp/'tunnel',*map(str,[*dims,count,u,1.5e-5*dt/dx**2/ratio,*outer])],cwd=tmp,check=True)
            return np.loadtxt(tmp/'force.csv',delimiter=','),np.fromfile(tmp/'wind.bin','<f4').reshape(*dims[::-1],3)
        np.zeros(16**3,'u1').tofile(tmp/'solid.bin')
        if adaptive:
            np.zeros(16**3,'u1').tofile(tmp/'outer.bin')
        check, uniform = run([16]*3,40,[16]*3+[4]*3 if adaptive else [])
        assert np.max(abs(check))<1e-6 and np.max(abs(uniform/u-[1,0,0]))<.001
        solid.tofile(tmp/'solid.bin')
        outer = []
        if adaptive:
            empty = np.fromfile(tmp/'outer.flow','<f4').reshape(-1,4)
            assert np.max(abs(empty[:,:3]-[1,0,0]))<.001
            pilot_steps = 40*math.ceil(.96/(dx*2*u*40))
            _, pilot = run(shape,pilot_steps,ratio=2)
            assert np.isfinite(pilot).all()
            offset, fine, tag = refine(solid,pilot,u,dx*2)
            outer = [*shape,*offset]
            extra.update(outer_origin=origin,outer_solid=solid,offset=offset,tags=tag,pilot_steps=pilot_steps)
            solid.tofile(tmp/'outer.bin')
            origin = origin+offset*dx*2
            shape = fine.tolist()
            solid, parts = voxelize(shape,origin,rotation,dx)
            solid.tofile(tmp/'solid.bin')
            print('Refined',shape,'offset',offset,'pilot',pilot_steps,'tagged',tag.sum(),'solid',solid.sum(),flush=True)
        force, wind = run(shape,steps,outer)
        if adaptive:
            flow = np.fromfile(tmp/'outer.flow','<f4').reshape(*outer[:3][::-1],4)
            assert np.isfinite(flow).all()
            extra['outer_wind'] = flow[...,:3]*speed
            # Feedback must replace the entire covered parent, not just its faces.
            x,y,z = offset
            w,h,l = fine//2
            feedback = flow[z:z+l,y:y+h,x:x+w,:3]
            avg = wind.reshape(l,2,h,2,w,2,3).mean((1,3,5))/u
            mismatch = np.max(abs(feedback-avg))
            print('Restriction error / free stream',mismatch,flush=True)
            assert mismatch<1e-4
        pressure = np.loadtxt(tmp/'skin.csv',delimiter=',')
    force *= rho*dx**4/dt**2
    wind *= dx/dt
    pressure[:,3] *= .5*rho*speed**2
    assert all(np.isfinite(v).all() for v in (force,wind,pressure))
    boundary = extra.get('outer_wind',wind)
    flux = sum(np.diff(np.take(boundary[...,k],[0,-1],axis=2-k),axis=2-k).sum(dtype=float) for k in range(3))
    imbalance = abs(flux)/float(boundary[:,:,0,0].sum())
    mean = force[steps*3//4:].mean(0)
    drift = np.linalg.norm(force[steps//2:steps*3//4].mean(0)-mean)/np.linalg.norm(mean)
    print('Elapsed',time.monotonic()-start,'mean N',mean,'flux error',imbalance,'drift',drift,'Pa',pressure[:,3].min(),pressure[:,3].max(),flush=True)
    if mean[0]<=0 or not np.isfinite(drift):
        raise ValueError('Invalid drag or force history')
    np.savez_compressed(output,solid=solid,force=force,wind=wind,pressure=pressure,origin=origin,rotation=rotation,dx=dx,dt=dt,parts=json.dumps(parts),drift=drift,imbalance=imbalance,**extra)


if __name__=='__main__':
    solve(*map(float,sys.argv[1:6]),sys.argv[6], '--metal' in sys.argv[7:], '--amr' in sys.argv[7:])
