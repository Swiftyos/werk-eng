import sys
from pathlib import Path
import bpy
sys.path.insert(0,str(Path.home()/'.agents/skills/engineering-render/scripts'))
import studio
out = Path(__file__).resolve().parent
preview = '--preview' in sys.argv
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=str(out.parent/'artifacts/latest/kestrel_vtol.glb'))
scene = bpy.context.scene
parts = [o for o in scene.objects if o.type=='MESH']
lo,hi = studio.bounds(parts)
print('GLB',len(parts),lo,hi,flush=True)
assert len(parts)==115 and abs(hi.x-lo.x-3)<.002
for o in parts:
    for mat in o.data.materials:
        bs = mat.node_tree.nodes.get('Principled BSDF')
        bs.inputs['Metallic'].default_value = .08
        bs.inputs['Roughness'].default_value = .34
bpy.ops.object.camera_add()
cam = bpy.context.object
floor = studio.studio(scene,parts,cam,preview=True,elevation=29,azimuth=-66)
studio.apply(floor,'rubber',(.085,.106,.139))
scene.render.resolution_x,scene.render.resolution_y = (960,600) if preview else (2160,1350)
scene.cycles.samples = 4 if preview else 24
scene.cycles.max_bounces = 5
cam.location = (lo+hi)/2 + (cam.location-(lo+hi)/2)*.72
scene.render.filepath = str(out/('preview.png' if preview else 'Kestrel.png'))
if not preview:
    bpy.ops.wm.save_as_mainfile(filepath=str(out/'studio.blend'))
bpy.ops.render.render(write_still=True)
