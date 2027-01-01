# Kestrel whole-assembly wind tunnel, revision A

Decision: screen the fixed aircraft for pressure patterns and force trends. Not trim, powered flight or a flight load case. Use all 115 GLB solids, stagnant blades and open boundaries. Air kinematic viscosity 1.5e-5 m²/s. Expect positive mean drag, pressure excursions of order dynamic pressure, finite velocity and no empty-tunnel force. Check 100% part sampling, empty-flow speed error < 0.1%, net boundary flux imbalance < 2% of inlet, adjacent force-window change < 10% of resultant, coarse/fine and time-step changes < 10% of resultant before treating forces as resolved. Nonconverged output is exploratory only. Confirm with measured forces, wake and a boundary-layer-resolved mesh before using for engineering loads.

## 20 m/s, 1.225 kg/m³, +4° incidence, 0.16 s

| Cell | Δt | Steps | Mean drag N | Mean lift N | Flux imbalance | Force drift |
|---|---|---|---|---|---|---|
| 40 mm | 200 µs | 800 | 145.74 | 28.82 | 1.07% | 11.46% |
| 40 mm | 160 µs | 1000 | 150.82 | 32.68 | 0.17% | 8.01% |
| 32 mm | 160 µs | 1000 | 123.56 | 9.39 | 0.45% | 6.49% |

Mean forces over last quarter. Relative resultant differences normalized by refined result: time-step 4.14%, combined cell/time 23.81%, cell size alone at matched 160 µs time step 28.94%. Mesh criterion failed. The change in lift in particular precludes using the numbers for sizing. Empty tunnel passed. Grid 116 × 132 × 60, 3916 occupied cells. This is an impulsive start, not a steady-state solution. Fine raw evidence: ../evidence/20270101T180954371055Z/tunnel.npz. Reproduce coarse trials from workspace root with python3 projects/kestrel_vtol/studies/aero/aircraft.py 20 1.225 4 .04 .1 /tmp/grid.npz and repeat with .08 instead of .1 for the smaller timestep. The tunnel frame is +X aft along free stream, +Y port, +Z up; mean side force is positive port. Body incidence is applied before voxelization. Open boundaries on all sides. Smagorinsky coefficient 0.12. Pressure texture samples the nearest available adjacent fluid cell along the CAD normal within 2.1 cells. Grey indicates no matching sample. Final streamlines use trilinear velocity sampling, 0.42-cell integration steps, stopped at solid or near-zero speed. No fabricated wake or powered rotor flow.

## Metal comparison (same 20 m/s case)

On the Apple M2 Max, the macOS study uses the existing engbench-gpu Metal shaders with gpu.rs and metal.m. Other platforms use the Rust CPU path (default 32 mm). A Metal failure does not silently change the mesh or backend. Choose 16, 20, 24, 28 or 32 mm in the panel. The GPU accelerates the fluid solver, not geometry, thermal or control work. Decreasing cell width increases both cells and steps. The streamlines retain the same maximum physical trace length.

Acceptance: gpu.md. CPU vs Metal at 32 mm, 1,000 steps: 17.89 vs 2.03 s including compilation and readback, 20.49 vs 4.60 s including geometry and archive. Single sequential comparison, shader caches may be warm. Identical voxel mask and pressure locations. Relative L2 differences: mean force vector 0.000174%, pressure 0.00481%, final velocity 0.03175%. Empty tunnel passed. See ../evidence/metal-20270101T181437/{cpu,metal}.npz and corresponding logs. Run aircraft.py as above at .032 .1 with and without --metal.

| Cell | Δt | Steps | Drag N | Lift N | Flux imbalance | Drift | Evidence directory |
|---|---|---|---|---|---|---|---|
| 20 mm | 80 µs | 2000 | 83.37 | 54.32 | 0.34% | 5.19% | metal-20270101T181437-matched |
| 16 mm | 80 µs | 2000 | 69.37 | 97.85 | 0.054% | 5.19% | 20270101T181512171106Z |

16 mm: 228 × 264 × 120, 20,749 solid cells. 13.37 s solver, 22.29 s complete study driver. Matched time step uses lattice speed 0.08 on 20 mm vs 0.10 on 16 mm. Resultant vector difference 38.13% normalized by the finer result exceeds 10%. No independent 16 mm time-step study. Do not use forces for sizing. Refine thin surfaces and wake, verify duration and time step, and compare against physical data. This is not a powered-rotor model.
