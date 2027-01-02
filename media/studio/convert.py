from pathlib import Path
import numpy as np, trimesh as tm, xml.etree.ElementTree as ET
from trimesh import transformations as tf
from trimesh.visual.material import PBRMaterial
base=Path(__file__).resolve().parent
models={'arm':('franka_panda/panda',[0,-.44,.1,-2.2,-.2,1.74,.92,.032,.032]),'dog':('laikago/laikago',[0,.68,-1.27]*4),'rover':('husky/husky',[]),'iiwa':('kuka_iiwa/model',[.1,.45,0,-1.45,.06,.98,0]),'car':('racecar/racecar',[])}
def vec(node,key='xyz',default='0 0 0'):
 s=node.get(key,default) if node is not None else default
 return np.fromstring(' '.join(s[:-1].split()[-3:]) if s.startswith('$(optenv ') else s,sep=' ')
def origin(n):
 t=n.find('origin');return tf.translation_matrix(vec(t))@tf.euler_matrix(*vec(t,'rpy'))
for k,(src,pose) in models.items():
 u=base/'source'/'pybullet_data'/(src+'.urdf');robot=ET.parse(u).getroot();sc=tm.Scene();parents={};coords=iter(pose)
 for j in robot.findall('joint'):
    a=vec(j.find('axis'));q=0 if j.get('type')=='fixed' else next(coords,0)
    M=(tf.translation_matrix(a*q) if j.get('type')=='prismatic' else tf.rotation_matrix(q,a)) if q else np.eye(4)
    parents[j.find('child').get('link')]=(j.find('parent').get('link'),origin(j)@M)
 def world(link):
    if link not in parents:return tf.rotation_matrix(np.pi/2,[1,0,0]) if k=='dog' else np.eye(4)
    p,m=parents[link];return world(p)@m
 for l in robot.findall('link'):
    name=l.get('name');
    for v in l.findall('visual'):
        mesh=v.find('geometry/mesh')
        if mesh is None:continue
        file=u.parent/mesh.get('filename').replace('package://','');sub=tm.load_scene(file,process=False);scale=vec(mesh,'scale','1 1 1')
        for index,m in enumerate(sub.geometry.values()):
            m.apply_scale(scale);m.apply_transform(world(name)@origin(v));m.apply_scale(1000)
            mat=getattr(m.visual,'material',None);im=getattr(mat,'image',None);uv=getattr(m.visual,'uv',None)
            color=[233,236,240];metal=.16
            if k=='arm' and mat is not None:color=mat.diffuse[:3].tolist()
            if k=='rover':color=[48,50,54] if 'wheel' in name else [245,157,16] if 'base' in name else [105,109,113];metal=.06 if 'wheel' in name else .52
            if k=='iiwa':color=[244,91,12] if name[-1] in '123456' else [83,87,94]
            if k=='car' and im is None:color=[68,77,90]
            if im is not None:im=im.convert('RGB');im.thumbnail((1024,1024))
            m.visual=tm.visual.TextureVisuals(uv=uv,material=PBRMaterial(baseColorFactor=color+[255],baseColorTexture=im,roughnessFactor=.43,metallicFactor=metal,doubleSided=True))
            sc.add_geometry(m,node_name=name+'__'+str(index))
 print(k,len(sc.geometry),sc.bounds.round(),flush=True);sc.export(base/(k+'.glb'))
