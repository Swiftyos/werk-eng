"""OpenFOAM v1912 binary LSB32/64. Integrate pressure only; no shear."""
from pathlib import Path
import re
import numpy as np

def get(b,dtype='<f8',width=1,start=0):
    m=re.compile(rb'\n(\d+)\n\(').search(b,start)
    v=np.frombuffer(b,dtype=dtype,count=int(m[1])*width,offset=m.end())
    end=m.end()+v.nbytes
    assert b[end:end+1]==b')' and np.isfinite(v).all()
    return v,end+1

s,c=np.sin(np.deg2rad(4)),np.cos(np.deg2rad(4))
wind=np.array([[1,0,0],[0,c,s],[0,-s,c]])
results=np.zeros((6,5)); closure=np.zeros(3); area=0.; count=0
for i in range(6):
    root=Path('processor'+str(i)); mesh=root/'constant/polyMesh'
    data=(mesh/'faces').read_bytes()
    offsets,end=get(data,'<i4'); ids,_=get(data,'<i4',start=end)
    points=get((mesh/'points').read_bytes(),width=3)[0].reshape(-1,3)
    boundary=(mesh/'boundary').read_text().split('airframe')[1].split('}')[0]
    n,start=map(int,re.findall(r'(?:nFaces|startFace)\s+(\d+)',boundary))
    own=get((mesh/'owner').read_bytes(),'<i4')[0][start:start+n]
    off=offsets[start:start+n+1]; v=points[ids[off[0]:off[-1]]]; off=off-off[0]
    nxt=np.roll(v,-1,axis=0); nxt[off[1:]-1]=v[off[:-1]]
    sf=np.add.reduceat(np.cross(v,nxt),off[:-1],axis=0)*0.5
    area+=np.linalg.norm(sf,axis=1).sum(); closure+=sf.sum(axis=0); count+=n
    for j,row in enumerate(results):
        folder=root/str((j+1)*20)
        p=get((folder/'p').read_bytes())[0]
        row[:3]+=wind@(1.225*p[own]@sf)
        phi=(folder/'phi').read_bytes()
        for k,patch in enumerate((b'inlet',b'outlet')):
            b=phi[phi.index(patch):]; assert b'nonuniform' in b[:110]
            row[3+k]+=get(b)[0].sum()
assert count==25220 and np.linalg.norm(closure)<1e-9
assert np.allclose(results[:,3],-64*19.951281-96*1.395129)
print('Wall faces',count,'area m2',area,'vector area m2',closure)
print('Iteration side_N pressureDrag_N pressureLift_N inlet_m3ps outlet_m3ps imbalance_pct')
for i,r in enumerate(results):
    print((i+1)*20,*[f'{v:.8f}' for v in (*r,100*abs((r[3]+r[4])/r[3]))])
