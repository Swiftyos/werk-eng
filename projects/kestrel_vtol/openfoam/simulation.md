# Kestrel A – independent whole-airframe OpenFOAM screen

**Inconclusive for loads.** Both steady runs finished. Grid sensitivity exceeds the predeclared 10% limit. Values below are final-iteration **pressure components only**, not total forces or flight loads. See plan.md and replay.md. No mass, trim or performance requirement was supplied.

| ID / location | minimum cell | cells | pressure lift N | pressure drag N | flux imbalance % | initial p residual at 120 | mesh / solve time s |
|---|---:|---:|---:|---:|---:|---:|---:|
| OF04 here |12.5 mm|328360|57.014|44.011|0.00000197|0.0000723|16.23 / 14|
| OF05 coarse/ |25 mm|223407|71.220|51.509|0.0000330|0.001737|10.52 / 10|

Refinement changed lift −19.95% and drag −14.56% relative to coarse. Both checkMesh OK, but both report shared airframe patch edges. Both pass 0.1% flow balance and velocity residual limits; coarse fails p <0.001. OF04 pressure forces changed <0.02% from step 100 to 120, not a substitute for successive 20-step means (unavailable). Finite-wing scale 74.57 N at 4°, AR 11, S=0.82 m², q=245 Pa; OF04 −23.5%, within broad expected range but not a validation. Observed drag is particularly sensitive to stair-stepped surfaces. No powered wake, unsteady effects or thermal equation (isothermal incompressible flow).

Local source revision identified by of04.json / of05.json, including untracked files. Actual GLB SHA256 9ecb025b2f071bdce3329434e9e3332323d6b58baa31564367eece896827c1f9. Baked all scene transforms, (X,−Z,Y) m gives span/aft/up. Span 2.99969 m. All stationary parts including blades supplied to snappyHexMesh; not all features resolved. After collapsed/duplicate facet removal, 333354 triangles, zero illegal, 613 edges incident on >2 faces (surfaceCheck.log). Not a watertight Boolean union. Thin blades, gaps, trailing edges and boundary layers unresolved.

Domain x ±4, y −4…8, z −3.5…4.5 m. Front/bottom fixed U=(0,19.951281,1.395129) m/s (20 m/s +4°), k=0.06, omega=15 assumed, top/rear zero gauge p, symmetric sides, stationary no-slip walls. Air nu=1.5e−5 m²/s. SimpleFoam RANS SST wall functions, first-order upwind, 120 SIMPLE iterations, six MPI ranks, 200 mm background, 50 mm wake box, static local surface refinement, no snapping or layers. Time entries are iterations. Mesh times from snappy; solve wall clock excludes installation, partitioning and checks.

Evidence per directory: system/, 0/, constant/, processor*/{20…120}/, mesh.log, check.log, split.log, solve.log, pressure.txt. integrate.py integrates 1.225 p_kinematic Sf from wall owners over outward fluid face area vectors; sums measured inlet/outlet phi. Vector area closure <1e−9 m² and prescribed inlet integral checked. post04.json and post05.json record postprocessing inputs after solves, before archived pressure tables. OF04 recorded decomposed mesh before solve. OF05 generated its mesh in-run from recorded inputs. See replay.md for package issues and fresh-copy procedure.

Area | status | requirement / evidence | next
---|---|---|---
Simulation | fail | sensitivity, residuals and missing diagnostics above | manifold union, conformal layered mesh, more grids, complete shear and pressure histories, wind tunnel balance
Mechanical | unverified | GLB dimensions checked; thin-part fidelity not established | inspect actual blade and wing sections on volume mesh
Electrical / manufacturing / visual | not applicable | no hardware or UI changes | outside CFD scope
Release | unverified | no force validation | hold loads and flight decisions
