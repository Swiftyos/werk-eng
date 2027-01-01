# Kestrel A · simulation review

Run `python3 projects/kestrel_vtol/studies/run.py` from the workspace root. The driver records dependencies before solving and checks them before replacing the GLB's `.studies.json`. For local reruns, after reviewing the checkout, register it once with `python3 projects/kestrel_vtol/studies/enable_viewer.py "$HOME/Library/Application Support/n8n Werk/mods/3d-build"` on macOS. The host runs only the registered checkout and checks source hashes. Each Run simulation runs all five studies (requires ngspice and nec2c on PATH; see ../systems/simulation.md for power and RF limits, aero/amr.md for the adaptive Metal run, and ../openfoam/simulation.md for the separate CPU comparison) with the latest saved settings plus the current panel edits. Failed jobs leave the last publication intact. The CLI without arguments restores defaults. Sliders inspect existing samples, not new simulations. Study outputs are independent, not a coupled flight model. The viewer checks hashes when preparing the model, not continuously.

Evidence: `evidence/20270101T181512171106Z/` contains the 21-input manifest, commands and results. The tunnel voxelizes the GLB; raw mask, pressure, velocity and force history are in tunnel.npz. The published results must match the archived bytes and manifest. This detects mismatches, not forgery. The thermal overlay maps a 1D equivalent conduction model to four stations; the ESC strap remains a separate numerical benchmark.

| Area | Status | Requirement and result | Evidence / next action |
|---|---|---|---|
| Electrical | unverified | 10 W loss assumed, not measured | measure drive loss at hover and transition |
| Mechanical | unverified | boom arm 520 mm from spine, inertia assumed | weigh components and measure CG, inertia and thrust response |
| Manufacturing | not applicable | solver and display tests only | no fabrication approval |
| Thermal numerics | pass | CalculiX 2.24, fixed 35 °C sink, 30 × 25 × 3 mm aluminum strap, 167 W/m/K. Fourier rise PL/kA predicts 23.9521 K at 10 W. 0–20 W sweep max nodal error 0.000048 K vs 0.001 K limit; 1 vs 12 elements peak difference 0 K at output precision | heat/run.py, heat/result.json; test real interfaces, airflow and duty cycle |
| Drive numerics | pass | CalculiX equivalent drive, 86.8599 °C at 10 W. Max network error 0.00005 K, heat imbalance 0.000008 W | heat/run.py; validate assumed cooling, shaft path and contacts |
| Whole-aircraft CFD | inconclusive | 115 parts, 16 mm Metal grid, 38.13% matched-time-step grid sensitivity exceeds 10% limit | aero/tunnel.md; refine geometry, boundaries, duration and powered rotors. Legacy isolated-wing results are offline only. |
| Control numerics | pass | 1° linear comparison error <1e-6°, 10° step refinement error <0.001° | control/simulation.md; replace assumptions before full vehicle and transition testing |
| Visual | pass | all 5 charts in 3 live tabs, text bounds checked in light and dark; 340 px report width checked on aero | GLB and adjacent studies sidecar; inline plots follow the selected solver sample. Air history scrubs force charts only. Pressure uses the final quarter, streamlines use final velocity. Drive temperatures are equivalent paths |
| Release | unverified | no vehicle requirements, flight envelope, hazard review or physical validation | hold flight and production |
