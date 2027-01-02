"""Half-domain Ku reflector screen. Local optical coordinates, mm; PEC X symmetry."""
import json
import math
import sys
from pathlib import Path
import numpy as np
import CSXCAD
from openEMS import openEMS

root = Path(__file__).resolve().parents[1]
out = Path(sys.argv[1]).resolve()
mode = sys.argv[2]
h = float(sys.argv[3])
geo = json.loads((root/'evidence/cad_D/inspection.json').read_text())['interface_mm']
f, off, radius, thick, horn = [geo[k] for k in ('f','offset','radius','thick','horn_r')]
freq = 11.35e9
solver = openEMS(NrTS=int(8000/h), EndCriteria=1e-5)
solver.SetBoundaryCond(['PEC']+['PML_8']*5)
solver.SetGaussExcite(freq, 3e9)
cs = CSXCAD.ContinuousStructure()
solver.SetCSX(cs)
grid = cs.GetGrid()
grid.SetDeltaUnit(1e-3)
lo = np.floor(np.array([0,-140,-60])/h).astype(int)
hi = np.ceil(np.array([660,1320,990])/h).astype(int)
for i in range(3):
    grid.AddLine(i, np.arange(lo[i],hi[i]+1)*h)
pec = cs.AddMetal('offset_shell')
# Constant-x ribbons: x-normal polygons use Y,Z. 12 mm chords, <0.011 mm sag.
for i in range(math.ceil(radius/h)):
    x = i*h
    half = math.sqrt(radius**2-x**2)
    y = np.linspace(off-half,off+half,math.ceil(2*half/12)+1)
    z = (y*y+x*x)/(4*f)
    pec.AddLinPoly(np.array([np.r_[y,y[::-1]],np.r_[z,z[::-1]-thick]]), 'x', x-h*.5, h)
# Y-normal profile uses Z,X. Revolve around local Z, then tip and translate.
feed = cs.AddMetal('horn_and_backshort')
a = math.atan2(off, f-off**2/(4*f))
body = feed.AddRotPoly(np.array([[0,34,82,82,74,74,34,0],[horn,20,20,0,0,10,10,horn-2]],float),
                       'y',0,'z',[0,2*math.pi])
t = body.GetTransform()
t.RotateAxis('x',a,deg=False)
t.Translate([0,0,f])
assert np.allclose(t.Transform([0,0,34]),[0,-34*math.sin(a),f+34*math.cos(a)])
# Ideal balanced X dipole inside throat. Half of 50 ohm full differential load.
y0,z0 = [round(v/h)*h for v in (-65*math.sin(a), f+65*math.cos(a))]
feed.AddBox([h,y0,z0],[round(5/h)*h,y0,z0],priority=8)
port = solver.AddLumpedPort(1,25,[0,y0,z0],[h,y0,z0],'x',excite=1,priority=10)
start,stop = (lo+[0,13,13])*h,(hi-13)*h
nf = solver.CreateNF2FFBox(start=start,stop=stop,frequency=[freq],directions=[False]+[True]*5,mirror=[1,0,0,0,0,0])
xml = out/'model.xml'
if mode=='prepare':
    assert not xml.exists()
    cs.Write2XML(str(xml))
    print('grid',hi-lo+1,'cells',np.prod(hi-lo),'probe',y0,z0)
elif mode=='solve':
    cs.Write2XML(str(out/'actual.xml'))
    assert xml.read_bytes()==(out/'actual.xml').read_bytes()
    solver.Run(str(out),numThreads=8)
elif mode=='extract':
    port.CalcPort(str(out),np.array([freq]))
    theta = np.arange(-4,4.01,.25)
    phi = np.array([0.,90.])
    ff = nf.CalcNF2FF(str(out),freq,theta,phi,center=[0,0,f*.001],read_cached=False)
    field = np.asarray(ff.E_norm[0])
    assert field.shape==(len(theta),len(phi)) and np.all(np.isfinite(field))
    relative = 20*np.log10(field/field.max())
    result = dict(frequency_hz=freq,theta_deg=theta.tolist(),phi_deg=phi.tolist(),
                  relative_db=relative.tolist(),peak_cut_deg=theta[relative.argmax(axis=0)].tolist(),
                  probe_s11_db=float(20*np.log10(abs(port.uf_ref[0]/port.uf_inc[0]))),
                  half_accepted_W=float(port.P_acc[0]),nf_radiated_W=float(ff.Prad[0]))
    print({k:v for k,v in result.items() if k not in ('theta_deg','relative_db')})
    (out/'cuts.json').write_text(json.dumps(result,indent=2,allow_nan=False))
else:
    raise ValueError(mode)
