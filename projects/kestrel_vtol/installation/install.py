"""Exposed Kestrel mockup, mm. Run with backend/.venv/bin/python -B."""
import sys, csv, json, struct, math
from pathlib import Path
import yaml
from eng_core.physical_wiring import solve_physical
D = Path(__file__).resolve().parent
sys.path.insert(0, str(D.parent/'scripts'))
import kestrel as k
cq, V = k.cq, k.V
config = yaml.safe_load((D.parent/'spine.yaml').read_text())['root']['children'][0]
u = k.UnitRegistry()
p = {n:u.Quantity(v['value'],v['unit']) for n,v in config['parameters'].items()}
ext = k.build(p)
b = p['boom_offset'].to('mm').magnitude
assert b == 520, 'Recheck harness against revised boom spacing'
model = cq.Assembly(name='Installation')
navy, grey, alloy, amber, gold, blue, pale = '#162432','#44566B',k.alloy,k.orange,'#FFBA36','#098790','#E4F1EF'
parts, groups, obstacles, solids = [], {}, [], {}
def put(name, s, color, group, cat='electronics', note='Module envelope; details included'):
    assert s.isValid() and len(s.Solids()), name
    model.add(s, name=name, color=cq.Color(color) if isinstance(color,str) else color)
    solids[name] = s
    parts.append(dict(id=name,category=cat,label=name.replace('_',' '),notes=note,**(dict(process='Filament print',material='PETG') if cat=='printable' else {})))
    groups.setdefault(group,[]).append(name)
def block(c,d,r=0):
    w=cq.Workplane().box(*d)
    return (w.edges().fillet(r) if r else w).val().translate(c)
def cyl(c,r,h,axis=(0,0,1)):
    return cq.Solid.makeCylinder(r,h,c,axis)
def batch(n,items,col,g):
    put(n,cq.Compound.makeCompound(items),col,g,note='Included detail set; do not order separately')
def module(n,c,d,col,g):
    put(n,block(c,d,2),col,g)
    obstacles.append(dict(id=n,min=[x-y/2 for x,y in zip(c,d)],max=[x+y/2 for x,y in zip(c,d)]))
def printed(n,s,at,file):
    assert len(s.Solids())==1
    cq.exporters.export(s,str(D/(file+'.stl')),tolerance=.05,angularTolerance=.15)
    put(n,s.translate(at),blue,'Fit carrier' if n=='Equipment_tray' else 'Place combs','printable','Fit coupon only; print flat')
tray=cq.Workplane().box(112,186,3,centered=(True,True,False)).edges('|Z').fillet(6).val()
for sign in (-1,1):
    tray=tray.fuse(block((sign*54,0,5),(4,160,6)))
    for y in (-86,86):
        tray=tray.cut(cyl((sign*48,y,-1),1.8,6))
    for y in (-40,-10,20,50,73):
        tray=tray.cut(cyl((sign*40,y,-1),6,6))
printed('Equipment_tray',tray,(0,-18,256),'tray')
comb=block((0,0,1.5),(12,22,3))
for y in (-10,-3,3,10):
    comb=comb.fuse(block((0,y,6),(12,1.6,7)))
module('Battery_12S_44V4',(0,-340,280),(94,240,85),navy,'Dummy pack')
batch('Cell_index_bands',[block((0,-450+20*i,323.5),(80,16,2),.8) for i in range(12)],amber,'Dummy pack')
for i,y in enumerate((-415,-265)):
    strap=block((0,y,280),(100,20,95),3).cut(block((0,y,280),(96,24,89)))
    put('Webbing_'+str(i+1),strap,grey,'Dummy pack','purchased','Retention concept only')
module('Main_fuse_and_service_isolator',(0,-163,307),(58,60,25),grey,'Protected feed')
put('Isolator_pull',block((0,-165,324),(34,20,9),2),amber,'Protected feed')
module('Fused_distribution',(0,0,274),(64,90,30),grey,'Protected feed')
put('Bus_input_tower',block((0,-32,299),(32,26,20),2),navy,'Protected feed')
batch('Branch_fuse_windows',[block((x,y,291),(10,12,4),1) for x in (-17,17) for y in (-6,12,30)],gold,'Protected feed')
module('Autopilot_IMU',(0,-82,271),(56,48,24),navy,'Avionics')
put('Orientation_chevron',cq.Workplane('XY').polyline([(-9,-76),(0,-93),(9,-76),(0,-81)]).close().extrude(1).val().translate((0,0,283)),pale,'Avionics')
module('Regulator_12S_to_5V',(-41,-80,268),(20,42,18),blue,'Avionics')
module('Receiver_2GHz4',(41,-80,266),(20,42,14),blue,'Avionics')
put('GNSS_dome',cyl((0,-190,357),24,12),pale,'Navigation')
put('GNSS_patch',block((0,-190,370),(26,26,2),.8),gold,'Navigation')
put('Dipole_balun',cyl((75,-109,365),4,6),navy,'Navigation')
for sign,tag in [(-1,'lower'),(1,'upper')]:
    put('Dipole_'+tag,cyl((75,-109,368+sign),.9,28.5,(0,0,sign)),gold,'Navigation')
for name,o in ext.objects.items():
    if name.startswith(('camera','cruise_')) or name in ('optic','iris','barrel','trim','indicator') or name.endswith(('_base','_shaft','_bell','_rim')):
        put(name,o.obj,o.color,'Drive and payload',note='Imported exterior detail; part of parent module')
# Split shroud and latch indicate polarity, not a vendor connector.
for name,y,col in [('Pack_socket',-212,amber),('Service_plug',-201,navy)]:
    plug=block((0,y,307),(32,11,15),1)
    for x in (-8,8):
        plug=plug.cut(cyl((x,y-6,307),4.1,12,(0,1,0)))
    put(name,plug,col,'Main leads','hardware','Keyed 2-pole shell reference only')
put('Key_latch',block((-6,-206,316),(6,14,3),.7),grey,'Main leads','hardware','Part of shroud')
exec((D/'routes.py').read_text())
exec((D/'publish.py').read_text())
