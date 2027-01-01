"""Read back populated STEP, glTF and routing, in mm. Run from the project directory with CadQuery + numpy."""
import cadquery as cq
import numpy as np
from pathlib import Path
import json,struct,re,math,heapq
s=Path('usb_interface.glb').read_bytes();l=struct.unpack('<I',s[12:16])[0];g=json.loads(s[20:20+l]);binary=s[28+l:]
def walk(i,parent=np.eye(4),label=''):
    n=g['nodes'][i];a,b,c,d=n.get('rotation',[0,0,0,1]);t=np.eye(4);t[:3,:3]=np.array([[1-2*(b*b+c*c),2*(a*b-c*d),2*(a*c+b*d)],[2*(a*b+c*d),1-2*(a*a+c*c),2*(b*c-a*d)],[2*(a*c-b*d),2*(b*c+a*d),1-2*(a*a+b*b)]])@np.diag(n.get('scale',[1]*3));t[:3,3]=n.get('translation',[0]*3);t=parent@t
    assert not 'matrix' in n
    if 'mesh' in n:
        pts=[]
        for prim in g['meshes'][n['mesh']]['primitives']:
            acc=g['accessors'][prim['attributes']['POSITION']];v=g['bufferViews'][acc['bufferView']];assert acc['componentType']==5126
            pts.append(np.ndarray((acc['count'],3),dtype='<f4',buffer=binary,offset=v.get('byteOffset',0)+acc.get('byteOffset',0),strides=(v.get('byteStride',12),4)))
        xyz=(np.vstack(pts)@t[:3,:3].T+t[:3,3])*1000;xyz=xyz[:,[0,2,1]]*[1,-1,1]
        print(label or i,'GLB in STEP',xyz.min(0).round(4),xyz.max(0).round(4))
        if label in ('J1','J2'):
            front=xyz[np.abs(xyz[:,0]-(xyz[:,0].max() if label=='J1' else xyz[:,0].min()))<.005];print('Lip',front.min(0).round(4),front.max(0).round(4),'center',((front.min(0)+front.max(0))/2).round(4))
    for j in n.get('children',[]):walk(j,t,n.get('name',''))
for i in g['scenes'][g['scene']]['nodes']: walk(i)
s=cq.importers.importStep('usb_interface.step');print('STEP solids',len(s.solids().vals()))
for t in [s.val()]+s.solids().vals():
    b=t.BoundingBox()
    if b.zlen>2 or b.zlen>1 and b.xlen>40:
        print('STEP',*[round(getattr(b,k),4) for k in 'xmin xmax ymin ymax zmin zmax'.split()])
        if b.xlen>54 and b.zlen<2:
            for f in t.Faces():
                if f.geomType()=='CYLINDER' and abs(f.BoundingBox().xlen-2.8)<.01:print('Hole',np.round(f.Center().toTuple(),4))
raw=Path('usb_interface.kicad_pcb').read_text()
for name,y,ends in [('-',14,[14.75,15.75]),('+',16,[15.25,14.25])]:
    graph={}
    def edge(a,b,l):
        graph.setdefault(a,{})[b]=l;graph.setdefault(b,{})[a]=l
    for block in raw.split('\n\t(')[1:]:
        if '"/USB_D'+name+'"' not in block:continue
        def at(key):return tuple(map(float,re.search(r'\('+key+r' (.*?)\)',block)[1].split()))
        if block.startswith('segment'):
            layer=re.search(r'layer "(.)',block)[1];a=at('start');b=at('end');edge(a+(layer,),b+(layer,),math.dist(a,b))
        if block.startswith('via'):
            a=at('at');edge(a+('F',),a+('B',),1.6)
    q=[(0,(13.78,y,'F'))];seen={}
    while q:
        dist,a=heapq.heappop(q)
        if a in seen:continue
        seen[a]=dist
        for b,l in graph[a].items():heapq.heappush(q,(dist+l,b))
    print('USB_D'+name,'A/B mm',[round(seen[47.645,end,'F'],4) for end in ends])
