"""Kestrel exterior concept. mm, +Y aft, Z up, wheel contact at zero."""
from math import sin, cos, pi, radians
from pathlib import Path
import cadquery as cq
import yaml
from pint import UnitRegistry
from cadquery.occ_impl.exporters.assembly import exportGLTF

ROOT = Path(__file__).resolve().parents[1]
V = cq.Vector
white, orange, graphite, black, alloy, glass = ('#F5F3EA', '#FF6015', '#39424D', '#161B23', '#B3BDC4', '#154B70')


def loft(wires, ruled=False):
    return cq.Solid.makeLoft(wires, ruled)


def section(origin, chord, normal, length, thick, camber=0):
    # Two spline edges with a closed trailing edge.
    edges = []
    for side in (1, -1):
        pts = []
        for i in range(31):
            t = (1-cos(i*pi/30))/2
            h = 5*thick*(.2969*t**.5-.126*t-.3516*t*t+.2843*t**3-.1036*t**4)
            pts.append(V(*origin)+V(*chord)*(length*t)+V(*normal)*(side*h+4*camber*t*(1-t)))
        edges.append(cq.Edge.makeSpline(pts))
    return cq.Wire.assembleEdges(edges)


def build(parameters, design=None):
    half, b, r, rise = [parameters[k].to('mm').magnitude for k in ('span','boom_offset','rotor_radius','tail_rise')]
    half /= 2
    if not (400 <= b <= 650 and b+400 < half <= 1500 and 150 <= r <= 260 and 250 <= rise <= 450):
        raise ValueError('Outside concept geometry range')
    a = cq.Assembly(name='Kestrel')

    def add(name, shape, color):
        if not shape.isValid() or len(shape.Solids()) != 1:
            raise ValueError(name)
        a.add(shape, name=name, color=cq.Color(color))

    def cyl(name, p, radius, length, color, axis=(0,0,1), bore=0):
        s = cq.Solid.makeCylinder(radius,length,p,axis)
        if bore:
            s = s.cut(cq.Solid.makeCylinder(bore,length,p,axis))
        add(name,s,color)

    def box(name, p, dims, fillet, color):
        add(name,cq.Workplane().box(*dims).edges().fillet(fillet).val().translate(p),color)

    def rotor(name, center, radius, angle, cruise=False):
        def pose(s):
            s = s.rotate((0,0,0),(0,0,1),angle)
            if cruise:
                s = s.rotate((0,0,0),(1,0,0),-90)
            return s.translate(center)
        for d in (-1,1):
            wires = []
            for t,w,sweep,twist in [(.035,12,0,25),(.22,26,0,21),(.55,30,2,13),(.89,19,7,8),(.96,14,9,6),(1,3,13,5)]:
                u = radians(twist)
                wires.append(section((d*t*radius,d*(sweep-w*cos(u)/2),-w*sin(u)/2), (0,d*cos(u),sin(u)),(0,-d*sin(u),cos(u)),w,4.5-3.5*t))
            for suffix, ws, color in [('blade',wires[:5],graphite),('flash',wires[4:],orange)]:
                add(f'{name}_{suffix}_{d}',pose(loft(ws)),color)
        add(name+'_hub',pose(cq.Solid.makeCylinder(14,18,(0,0,-9))),black)
        add(name+'_cap',pose(cq.Solid.makeCone(11,6,8,(0,0,9))),alloy)

    def wing(x, sign, z=375, tilt=0, scale=1):
        f = x/(half-53)
        return section((sign*x,-145+53*f,z+10*f),(0,1,0),(-sign*sin(tilt),0,cos(tilt)),(330-113*f)*scale,(48-22*f)*scale,6*scale)

    for side, k in [('port',-1),('starboard',1)]:
        stations = [0,61,b-23,b+23,half-200,half-188,half-53]
        for i,(x,y) in enumerate(zip(stations,stations[1:])):
            add(f'{side}_wing_{i}',loft([wing(x,k),wing(y,k)]),[graphite,white,graphite,white,orange,white][i])
        add(side+'_winglet',loft([wing(half-53,k),wing(half-25,k,382,.5,.96),wing(half-9,k,407,1.14,.79),wing(half-4,k,456,1.53,.29)]),orange)
        x = k*b
        cyl(side+'_boom',(x,-490,332),16,1550,graphite,(0,1,0),13.5)
        box(side+'_saddle',(x,-32,350),(46,133,34),9,graphite)
        box(side+'_tail_socket',(x,973,338),(50,192,50),15,graphite)
        def tail(t):
            return section((x*(1-t),875+55*t,346+rise*t),(0,1,0),(k*rise/(rise**2+b**2)**.5,0,b/(rise**2+b**2)**.5),188-48*t,25-8*t,1)
        for j,(u,v,col) in enumerate([(0,.055,graphite),(.055,.94,white),(.94,1,orange)]):
            add(f'{side}_tail_{j}',loft([tail(u),tail(v)]),col)
        for y, end in [(-455,'front'),(475,'rear')]:
            n = side+'_'+end
            box(n+'_pod',(x,y,332),(54,84,52),14,graphite)
            for tag,z,rad,h,col in [('base',358,24,8,black),('bell',366,22,24,orange),('rim',390,22,4,graphite),('shaft',394,7,9,alloy),('leg',56,10,250,alloy),('collar',281,15,25,black),('fork',32,13,29,graphite)]:
                cyl(n+'_'+tag,(x,y,z),rad,h,col,bore=8 if tag=='leg' else 0)
            rotor(n,(x,y,412),r,90+k*(6 if y<0 else -6))
            cyl(n+'_tyre',(x+k*14,y,31),31,17,black,(k,0,0),16)
            cyl(n+'_wheel',(x+k*13,y,31),16,19,alloy,(k,0,0))
            cyl(n+'_axle',(x,y,31),7,34,graphite,(k,0,0))
    box('tail_crown',(0,1000,346+rise),(37,144,24),10,orange)
    # Loft in transverse planes; split the removable dorsal hatch at a parting plane.
    def frame(y,w,h,z):
        return cq.Wire.makeEllipse(w,h,(0,y,z),(0,1,0),(1,0,0))
    rings = [(-684,2,2,271),(-664,32,33,274),(-592,66,67,278),(-489,84,84,281),(-290,96,94,284),(-100,96,91,287),(90,84,79,291),(232,54,51,296),(312,28,27,300)]
    add('nose_radome',loft([frame(*f) for f in rings[:3]]), '#D0CDC2')
    body = loft([frame(*f) for f in rings[2:]])
    hatch = cq.Workplane().box(120,312,100).edges('|Z').fillet(28).val().translate((0,-357,373))
    add('fuselage',body.cut(hatch),white)
    add('access_hatch',body.intersect(hatch).translate((0,0,2)),orange)
    box('hatch_latch',(0,-469,367),(40,12,7),3,graphite)
    cyl('beacon',(0,-44,402),10,7,'#D62B11')
    cyl('cruise_drive',(0,312,300),26,35,graphite,(0,1,0))
    cyl('cruise_adapter',(0,347,300),13,12,orange,(0,1,0))
    rotor('pusher',(0,368,300),211,34,True)
    cyl('camera_gimbal',(0,-532,154),27,63,graphite)
    box('camera',(0,-536,119),(116,82,86),19,graphite)
    for label,y,rad,h,col in [('barrel',-576,34,10,black),('trim',-586,30,4,orange),('optic',-590,25,5,glass),('iris',-595,15,2,'#092438')]:
        cyl(label,(-11,y,119),rad,h,col,(0,-1,0))
    cyl('indicator',(35,-577,120),4,2,orange,(0,-1,0))
    return a


if __name__ == '__main__':
    config = yaml.safe_load((ROOT/'spine.yaml').read_text())['root']['children'][0]
    units = UnitRegistry()
    model = build({k: units.Quantity(**{'value':v['value'],'units':v['unit']}) for k,v in config['parameters'].items()})
    out = ROOT/'artifacts'
    (out/'latest').mkdir(parents=True,exist_ok=True)
    model.export(str(out/'kestrel_vtol.step'))
    exportGLTF(model,str(out/'latest/kestrel_vtol.glb'),tolerance=.1,angularTolerance=.12)
    # OCCT writes numeric millimetres. glTF scene coordinates are metres.
    import json, struct
    path = out/'latest/kestrel_vtol.glb'
    data = path.read_bytes()
    end = 20 + struct.unpack_from('<I',data,12)[0]
    doc = json.loads(data[20:end])
    for idx in doc['scenes'][0]['nodes']:
        doc['nodes'][idx]['scale'] = [.001]*3
    chunk = json.dumps(doc,separators=(',',':')).encode()
    chunk += b' '*(-len(chunk)%4)
    body = struct.pack('<I4s',len(chunk),b'JSON') + chunk + data[end:]
    path.write_bytes(data[:8]+struct.pack('<I',12+len(body))+body)
    print(len(model.children),'parts')
