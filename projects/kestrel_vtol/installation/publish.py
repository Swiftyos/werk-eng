model.export(str(D/'installation.step'))
path=D/'installation.glb'
k.exportGLTF(model,str(path),tolerance=.08,angularTolerance=.14)
data=path.read_bytes()
end=20+struct.unpack_from('<I',data,12)[0]
doc=json.loads(data[20:end])
for idx in doc['scenes'][0]['nodes']:
    doc['nodes'][idx]['scale']=[.001]*3
chunk=json.dumps(doc,separators=(',',':')).encode()
chunk+=b' '*(-len(chunk)%4)
body=struct.pack('<I4s',len(chunk),b'JSON')+chunk+data[end:]
path.write_bytes(data[:8]+struct.pack('<I',12+len(body))+body)
print(len(parts),'parts',list(groups),flush=True)
exec((D/'guide.py').read_text())
from itertools import combinations
clashes=[]
boxes={n:s.BoundingBox() for n,s in solids.items()}
for a,b in combinations(solids,2):
    if 'ferrules' in a+b: continue
    if any(getattr(boxes[x],axis+'max') <= getattr(boxes[y],axis+'min')+.001 for axis in 'xyz' for x,y in ((a,b),(b,a))):continue
    vol=solids[a].intersect(solids[b]).Volume()
    if vol>.001: clashes.append([a,b,round(vol,4)])
print('clashes',clashes,flush=True)
