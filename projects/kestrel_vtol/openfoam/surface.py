import trimesh, pathlib, numpy as np
s=trimesh.load('../artifacts/latest/kestrel_vtol.glb')
m=s.to_geometry()
m.vertices=np.column_stack((m.vertices[:,0],-m.vertices[:,2],m.vertices[:,1]))
assert abs(m.extents[0]-3)<.001
print(trimesh.__version__,np.__version__,len(s.geometry),len(m.faces),m.bounds)
p=pathlib.Path('constant/triSurface'); p.mkdir(parents=True,exist_ok=True)
m.merge_vertices(merge_tex=True,merge_norm=True,digits_vertex=7)
m.update_faces(m.nondegenerate_faces(height=1e-9))
m.update_faces(m.unique_faces())
print(len(m.faces),m.is_watertight)
m.export(p/'airframe.stl')
