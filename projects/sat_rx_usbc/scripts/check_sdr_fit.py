"""Rev C STEP screening only. Not proof of NESDR engagement or tolerances."""
from pathlib import Path
import hashlib
import cadquery as cq

path = Path(__file__).resolve().parents[1] / 'artifacts/latest/sat_rx_enclosure.step'
assembly = cq.importers.importStep(str(path)).val()
parts = list(assembly)
assert assembly.isValid() and len(parts) == 52, 'Review changed assembly order'
body, plug, tray, usb = (parts[i] for i in (1, 2, 48, 51))
b = body.BoundingBox()
assert abs(b.xmax - 166) < .001 and abs(usb.BoundingBox().xmin - 169) < .001
print('STEP sha256:', hashlib.sha256(path.read_bytes()).hexdigest())
print('Proxy XYZ mm:', b.xlen, b.ylen, b.zlen)
for index, item in enumerate(parts):
    if index not in (1, 2):
        for part in (body, plug):
            if part.distance(item) < .001:
                assert sum(s.Volume() for s in part.intersect(item).Solids()) < 1e-5, index
print('No proxy collisions. Tray clearance mm:', body.distance(tray))
for y in (-.3, 0, .3):
    print('Y offset mm, tray overlap mm³:', y, body.translate((0,y,0)).intersect(tray).Volume())
for dz in (0, .3):
    lip = cq.Workplane().box(.1,12.1,4.6).translate((169.05,32.5,12.5+dz)).val()
    print('Z offset mm, mouth gauge clearance mm:', dz, lip.distance(usb))
