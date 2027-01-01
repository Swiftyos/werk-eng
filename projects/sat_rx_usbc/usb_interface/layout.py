"""Layout body of generate.py, executed after generating schematic."""
Path('sym-lib-table').write_text('(sym_lib_table (version 7)\n'+'\n'.join(line for line in (lib/'template/sym-lib-table').read_text().splitlines() if any('(name "'+k+'")' in line for k in {key.split(':')[0] for key in cache}))+'\n)\n')
import subprocess
subprocess.run([str(lib.parent/'MacOS/kicad-cli'),'sch','export','netlist','-o',project+'.net',project+'.kicad_sch'],check=True)
export={}
for block in Path(project+'.net').read_text().split('(net\n')[1:]:
    name=re.search('name "(.*?)"',block)[1]
    for node in block.split('(node\n')[1:]:
        ref,pin,*info=re.findall('"(.*?)"',node.split('\n\t\t\t)')[0]);func,kind=info if len(info)==2 else ('',info[0])
        expected=parts[ref][6][pin]
        assert name=='/'+expected if expected else name.startswith('unconnected-'),(ref,pin,expected,name)
        export[ref,pin]=(name,func,kind)
b=p.BOARD();b.SetCopperLayerCount(4)
mm=p.FromMM
def pt(x,y):return p.VECTOR2I(mm(x),mm(y))
nets={}
for name in sorted(set(n[0] for n in export.values())):
    n=p.NETINFO_ITEM(b,name);b.Add(n);nets[name.lstrip('/')]=n
for ref,(sym,val,foot,xy,place,silk,pins,brand) in parts.items():
    if not place:continue
    group,name=foot.split(':');folder=local if group=='Interface' else lib/'footprints'/(group+'.pretty')
    f=p.FootprintLoad(str(folder.resolve()),name);f.SetFPID(p.LIB_ID(group,name));f.SetReference(ref);f.SetValue(val)
    f.SetPath(p.KIID_PATH('/'+root+'/'+uid(ref)));f.SetSheetfile(project+'.kicad_sch')
    f.SetPosition(pt(*place[:2]));f.SetOrientationDegrees(place[2]);r=f.Reference();r.SetTextAngleDegrees(0);r.SetPosition(pt(*silk));r.SetTextSize(pt(.85,.85));r.SetTextThickness(mm(.14));r.SetVisible(True);r.SetLayer(p.F_SilkS)
    b.Add(f)
    for pad in f.Pads():
        pin=pad.GetNumber()
        if pin:
            net,func,kind=export[ref,pin];pad.SetNet(nets[net.lstrip('/')]);pad.SetPinType(kind);pad.SetPinFunction(func)
outline=[(0,0),(55,0),(55,30),(0,30),(0,0)]
for a,z in zip(outline,outline[1:]):
    e=p.PCB_SHAPE(b);e.SetLayer(p.Edge_Cuts);e.SetWidth(mm(.05));e.SetStart(pt(*a));e.SetEnd(pt(*z));b.Add(e)
for text,x,y,size in [('NESDR   /   USB 2.0',27.5,4,1.25),('RX   <',18,10,.9),('5V   /   SINK',36,25.8,.9),('INTERFACE   A',19,25.8,.9)]:
    t=p.PCB_TEXT(b);t.SetText(text);t.SetLayer(p.F_SilkS);t.SetPosition(pt(x,y));t.SetTextSize(pt(size,size));t.SetTextThickness(mm(size*.16));b.Add(t)
def trace(net,w,*points,layer=p.F_Cu):
    for a,z in zip(points,points[1:]):
        t=p.PCB_TRACK(b);t.SetLayer(layer);t.SetWidth(mm(w));t.SetStart(pt(*a));t.SetEnd(pt(*z));t.SetNet(nets[net]);b.Add(t)
def via(net,x,y):
    v=p.PCB_VIA(b);v.SetPosition(pt(x,y));v.SetWidth(mm(.6));v.SetDrill(mm(.3));v.SetLayerPair(p.F_Cu,p.B_Cu);v.SetNet(nets[net]);b.Add(v)
# Short fan-outs, inline flow-through ESD. 250 um traces and 200 um pair gap.
for n,s in [(M,-1),(D,1)]:
    y=15+s*.95
    tune=[] if n==D else [(29,14.775),(29.7,14.075),(29.7,11.675),(30.4,10.975),(31.6,10.975),(32.3,11.675),(32.3,14.075),(33,14.775)]
    trace(n,.25,(13.78,15+s),(16,15+s),(16.775,15+s*.225),*tune,(35,15+s*.225),(35.725,y),(37.8625,y),(40.1375,y))
    trace(n,.25,(40.1375,y),(42,y),(42.725,15+s*.225),(43.5,15+s*.225),(44.225,y))
# USB-C mirrored contacts. Cross D+ under D- using two through vias.
trace(M,.2,(47.645,15.75),(46.85,15.75),(46.6,15.5),(46.6,15),(46.85,14.75),(47.645,14.75))
trace(M,.2,(46.6,15),(45.65,14.05),(44.225,14.05))
trace(D,.2,(47.645,14.25),(48.55,14.25),(48.95,14.65),(48.95,15.25),(47.645,15.25))
via(D,48.95,15.25);via(D,45.35,15.95)
trace(D,.25,(48.95,15.25),(48.25,15.95),(45.35,15.95),layer=p.B_Cu)
trace(D,.25,(45.35,15.95),(44.225,15.95))
trace('CC1',.2,(47.645,16.25),(46.85,16.25),(44,19.1),(44,19.175))
trace('CC2',.2,(47.645,13.25),(46.425,13.25),(44,10.825))
for y,vy in [(20.825,21.75),(9.175,8.25)]:
    via(G,44,vy);trace(G,.35,(44,y),(44,vy))
for net,x,vx in [(G,37.8625,36.7),(V,40.1375,41.3)]:
    via(net,vx,15);trace(net,.35,(x,15),(vx,15))
for y in (11.8,18.2):
    via(G,46.3,y);trace(G,.45,(47.645,y),(46.3,y))
for y in (12.6,17.4):
    yy=13.2 if y<15 else 16.8;via(V,49.45,yy);trace(V,.2,(47.645,y),(48.235,y),(48.835,yy),(49.45,yy))
for y in (11.5,18.5):
    n=V if y==11.5 else G;via(n,16,y);trace(n,.75,(13.78,y),(16,y))
trace(V,.75,(16,11.5),(41.3,11.5),(43,13.2),(49.45,13.2),(49.85,13.2),(50.55,13.9),(50.55,16.1),(49.85,16.8),(49.45,16.8),layer=p.B_Cu)
trace(V,.55,(41.3,11.5),(41.3,15),layer=p.B_Cu)
for x,y in [(44.3,16.85),(49.3,14.15),(17,18.5)]: via(G,x,y)
for layer in [p.In1_Cu,p.In2_Cu]:
    z=p.ZONE(b);z.SetLayer(layer);z.SetNet(nets[G]);z.SetLocalClearance(mm(.23));z.SetMinThickness(mm(.2));z.SetPadConnection(p.ZONE_CONNECTION_FULL)
    poly=z.Outline();poly.NewOutline()
    for x,y in [(7.3,.55),(47.7,.55),(47.7,6.8),(54.45,6.8),(54.45,23.2),(47.7,23.2),(47.7,29.45),(7.3,29.45),(7.3,23.2),(.55,23.2),(.55,6.8),(7.3,6.8)]:poly.Append(mm(x),mm(y))
    b.Add(z)
board=Path(project+'.kicad_pcb')
p.SaveBoard(str(board),b)
stack='''(stackup
    (layer "F.SilkS" (type "Top Silk Screen"))
    (layer "F.Paste" (type "Top Solder Paste"))
    (layer "F.Mask" (type "Top Solder Mask") (color "Green") (thickness 0.01))
    (layer "F.Cu" (type "copper") (thickness 0.035))
    (layer "dielectric 1" (type "prepreg") (thickness 0.16) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
    (layer "In1.Cu" (type "copper") (thickness 0.018))
    (layer "dielectric 2" (type "core") (thickness 1.174) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
    (layer "In2.Cu" (type "copper") (thickness 0.018))
    (layer "dielectric 3" (type "prepreg") (thickness 0.16) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
    (layer "B.Cu" (type "copper") (thickness 0.035))
    (layer "B.Mask" (type "Bottom Solder Mask") (color "Green") (thickness 0.01))
    (layer "B.Paste" (type "Bottom Solder Paste"))
    (layer "B.SilkS" (type "Bottom Silk Screen"))
    (dielectric_constraints yes))'''
board.write_text(board.read_text().replace('(setup','(setup\n'+stack,1))
