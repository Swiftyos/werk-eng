# Kestrel A | Exterior study

The reference has no scale. This revision assumes a 3 m span and represents only external shapes. The hatch, wing, pod and tail interfaces are overlapping envelopes, not mating surfaces. Do not estimate mass from solid volume. Strut alloy is illustrative only. No moving controls or internal equipment are defined.

From workspace root run `backend/.venv/bin/python projects/kestrel_vtol/scripts/kestrel.py` (standalone CadQuery driver reading spine.yaml, not SolidCraft CLI), then Blender 4.2.0 `-b -P projects/kestrel_vtol/media/render.py -- --preview` or omit --preview for final. Uses local engineering-render studio helper. Cycles 24 samples, 2160x1350, 90 mm at 29° elevation, -66° azimuth, studio view transform, satin color stand-ins. Reviewed preview and final for silhouette and cropping. Coordinates mm, +Y aft, Z up, X ±520 boom axes, floor Z=0.

Area | Status | Requirement | Result | Evidence | Next
---|---|---|---|---|---
Electrical | not applicable | exterior only | no electronics | scripts/kestrel.py | select hardware later
Mechanical | pass | nominal span ≤3000 mm, valid individual solids | 2999.8 × 1762.2 × 723 mm, 115 valid | artifacts/kestrel_vtol.step | engineer interfaces
Motion | unverified | dynamic limits unknown | mesh wing Y -145 to 185 mm; front/rear axes -455/+475 mm minus 235.45 mm swept radius leaves 74.55/54.55 mm longitudinal separation. Pusher height 300 minus 211.50 radius leaves 88.50 mm level ground clearance | media/studio.blend mesh vertices | allow for tilt, flex and gear compression
Manufacture | unverified | no process | no fastening or tolerance design | scripts/kestrel.py | detail structure and service access
Simulation | not applicable | visual scope | no solves | none | size propulsion, verify CG, loads and transition stability
Visual | pass | assembled reference silhouette | 115 imported meshes, full aircraft in frame | media/Kestrel.png | exploded fit review deferred until joints defined
Release | unverified | concept only | no flight or build approval | spine.yaml | engineering and test required
