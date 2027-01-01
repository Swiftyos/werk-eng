"""Reusable uniform Metal tunnel. No project paths or implicit CAD conventions."""
import argparse
import hashlib
import json
import subprocess
import tempfile
import sys
from pathlib import Path
from importlib.metadata import version

import numpy as np
from geometry import classify, cuts, prepare

HERE=Path(__file__).resolve().parent
CRATES=HERE.parent/'rust/crates'


def build(tmp):
    lib=tmp/'libengbench_numerics.rlib'
    rust=['rustc','--edition=2021','-O']
    subprocess.run(rust+['--crate-type=rlib','--crate-name=engbench_numerics',CRATES/'engbench-numerics/src/lib.rs','-o',lib],check=True)
    subprocess.run(['clang','-O2','-fobjc-arc','-c',HERE/'metal.m','-o',tmp/'metal.o'],check=True)
    subprocess.run(rust+[HERE/'gpu.rs','--extern',f'engbench_numerics={lib}','-C',f'link-arg={tmp}/metal.o','-lframework=Metal','-lframework=Foundation','-lobjc','-o',tmp/'tunnel'],check=True)
    return tmp/'tunnel'


def simulate(binary,folder,mesh,c,dx,info):
    origin=np.array(c['origin'],float)
    size=np.array(c['size'],float)
    ref=np.array(c['reference'],float)
    shape=np.rint(size/dx).astype(int)
    dt=c['dt']
    steps=round(c['duration']/dt)
    u=c['speed']*dt/dx
    nu=c['nu']*dt/dx**2
    if (shape<8).any() or shape[0]%4 or not np.allclose(size/dx,shape,rtol=0,atol=1e-7):
        raise ValueError('Use integral dimensions >=8 and X divisible by four on every grid')
    if not 0<u<=.12 or not 0<nu<.5 or not 1<=steps<=1000000 or int(np.prod(shape.astype(object)))>50000000:
        raise ValueError('Check cell budget, time step, speed and viscosity')
    info.update(shape=shape.tolist(),dx=dx,steps=steps,lattice_speed=u,lattice_viscosity=nu,flow_throughs=steps*dt*c['speed']/size[0])
    mask,stats=classify(mesh,shape,origin,dx)
    info.update(stats)
    mask.tofile(folder/'solid.bin')
    def invoke(n):
        proc=subprocess.run([binary,*map(str,[*shape,n,u,nu])],cwd=folder,stderr=subprocess.PIPE,text=True)
        if proc.returncode:
            raise RuntimeError(proc.stderr)
        return proc.stderr.strip()
    invoke(0)
    links=np.fromfile(folder/'links.bin','<u4').reshape(-1,6)
    data,stats=cuts(mesh,links,mask,origin,dx,ref)
    normals=stats.pop('cut_normals',np.empty((0,3)))
    info.update(stats)
    data.astype('<f4').tofile(folder/'cuts.bin')
    info['device']=invoke(steps)
    raw=np.fromfile(folder/'output.bin','<f4')
    if not np.isfinite(raw).all():
        raise ValueError('Nonfinite solution')
    history=raw[:6*steps].reshape(-1,6).astype(float)*c['rho']*dx**4/dt**2
    # Lever arms already in metres. LOOK stores u/U and gauge Cp.
    field=raw[6*steps:].reshape(*shape[::-1],4)
    wind=field[...,:3]*c['speed']
    net=sum(np.diff(np.take(wind[...,k],[0,-1],axis=2-k),axis=2-k).sum(dtype=float) for k in range(3))
    inlet=wind[:,:,0,0].sum(dtype=float)
    if inlet<=0:
        raise ValueError('Invalid inlet flux')
    info.update(volume_flux_error=abs(net)/inlet,max_speed_ratio=float(np.linalg.norm(field[...,:3],axis=-1).max()))
    np.savez_compressed(folder/'solution.npz',solid=mask,origin=origin,dx=dx,reference=ref,dt=dt,loads=history,wind=wind,cp=field[...,3],links=links,cuts=data.astype('f4'),normals=normals)
    np.savetxt(folder/'loads.csv',np.column_stack([dt*np.arange(1,steps+1),history]),delimiter=',',header='time_s,Fx_N,Fy_N,Fz_N,Mx_Nm,My_Nm,Mz_Nm',comments='')
    return history,wind
