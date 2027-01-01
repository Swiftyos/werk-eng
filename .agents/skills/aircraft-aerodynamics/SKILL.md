---
name: aircraft-aerodynamics
description: Plan, run or review aircraft aerodynamic studies, whole-airframe CFD, LBM, Metal GPU acceleration, mesh refinement, powered wakes and OpenFOAM comparisons. Use before displaying loads or transferring coefficients to flight dynamics.
---

# Aircraft aerodynamics

## Choose the claim first

| Decision | Minimum useful model | Cannot establish |
|---|---|---|
| Wing trend | Lifting line or VLM within attached-flow limits | Whole-vehicle drag, stall, powered lift |
| Fixed-airframe flow | Complete wetted geometry, explicit propeller state, resolved force and moment histories | Powered transition or propwash with frozen blades |
| Rotor interaction | Measured thrust/torque maps and calibrated disk, line or moving-blade treatment appropriate to the question | Blade loads from a uniform disk |
| Trim and handling | Validated force **and moment** tables over the operating envelope with uncertainty | Stability from a single incidence or pressure image |

Read `aircraft-design` for vehicle scope and `design-review` for freshness. Specify configuration, objective, expected range, independent check and tolerances **before** solving. Mark a reduced model as a benchmark, not completion of a broader request.

## Case card and preflight

1. Record geometry hash, included/excluded IDs, units, incidence and sideslip convention, axes and signs, reference point, CG, area S, span b, chord c, wind speed, density, viscosity, Reynolds and Mach numbers, turbulence, roughness and moving surfaces. Rotate the geometry or wind once, not both. Record which force is on the vehicle versus on the fluid.
2. Reimport the input actually meshed. Inspect normals, seams, self-intersections, coincident edges, internal solids, gaps and thickness. Compare projected areas, bounds, sections and orientation with CAD. Verify masking/patch IDs and resolution across leading/trailing edges, tips, controls and blades. Sampling every part is not the same as resolving it.
3. Estimate q = ρV²/2, lift scale qSCL and weight requirement separately; record moment scales qSb and qSc. Use a rotor reference in hover, not q at zero wind. State domain dimensions, blockage, inflow, outlet, ground, wall treatment and wake extent. Vary domain size independently of cell size.
4. Run empty tunnel and a known benchmark. Check uniform velocity, zero spurious loading, symmetry where appropriate, units and force signs. For LBM verify physical-to-lattice scaling, viscosity, lattice Mach and stability after each change to Δx or Δt. For wall models check wall spacing and achieved y+ against model requirements.

## Establish numerical credibility

- Save histories of each force and moment, residuals, conservation, extrema, physical duration, flow-through times and averaging windows. Reject startup transients. Compare successive windows; use sufficient cycles and uncertainty for unsteady cases. Residuals or a low exterior flux error alone are insufficient.
- Separate mesh, time step, domain and duration studies. Prefer three systematic resolutions for convergence claims. Match physical case, averaging interval and time step where feasible. If linked, run a separate temporal comparison and label confounding. For each component record signed values, absolute differences and relative changes with named denominator. Use predeclared dimensional tolerances near zero. Flag sign reversals even if the resultant passes. Do not use extrapolation on non-asymptotic results without justification.
- Distinguish solver execution, implementation parity, numerical convergence and physical validation. Any missing stage limits the claim. Keep failed cases and explanations. Before transfer to `aircraft-flight-dynamics`, provide body-axis forces and moments or coefficients, reference dimensions and point, applicable states, uncertainty and interpolation limits. Never fill missing derivatives with zero silently.

## GPU and refinement checks

1. Compare CPU and GPU on the same uniform mask, precision, inputs, steps and sampling. Record device, kernel, compiler, field differences, force histories and sample positions. Time compilation, voxelization, pilot, solve, transfers, postprocessing and full rerun separately. Repeat comparable cold/warm runs. Fewer cells or updates is not measured acceleration.
2. Name the actual method: geometry-local, solution-tagged fixed patch, or dynamic regridding. Save tags, thresholds, padding, offsets, spacing, update interval and subcycling. Inspect wake coverage and boundary separation. Check that a physical change affects tags where expected. Preserve origin and cell-center alignment across levels.
3. Verify internal faces do not receive tunnel boundary conditions. Test all faces with uniform flow and a perturbation crossing the interface. Check interpolation in time and space, fine-to-parent restriction, mass and momentum leakage and reflected waves. Count covered volume and forces once. Test a patch shift and compare with uniform fine at matched conditions. Report absence of conservative correction. For dynamic remeshing test conservation on creation and removal.
4. In the viewer use the finest valid field per location. Respect masks, units, frame, out-of-bounds cells and sample time. A streamline from a final snapshot is not a particle trajectory. Distinguish near-wall samples, surface pressure and panel loading. Show missing data as missing.

## Independent OpenFOAM check

Identify distribution, version, executable and runtime first. Inspect `projects/kestrel_vtol/openfoam/replay.md` for a local example, not a universal recipe. Use a new case folder. Inspect surface topology, patch coverage, refinement, boundary layers and `checkMesh`; verify turbulence model and boundary conditions. Monitor inlet/outlet balance and loads, not residuals alone. Verify the force function actually wrote complete results. For incompressible kinematic pressure convert to Pa with density exactly once. Check normals, pressure reference, viscous traction and moment origin. If only pressure is integrated, label **pressure only** and compare with the same term, not total momentum-exchange drag. Match steady versus unsteady averaging and stationary versus powered state or report non-equivalence. A second solver is not experimental validation.

## Experimental comparisons

Follow `backend/aero/experiment.md` for held-out measurements. Freeze test IDs, geometry, operating conditions, measurement and numerical uncertainty bounds and dimensional limits before scoring. Use `experiment.py` on a passing tunnel archive or independent rotor map; verify the original balance data, axes and moment origin. Missing physical evidence stays unverified. NASA CRM and UIUC benchmarks test interpolation, not the project's airframe or wake. Never use prescribed rotor loads as independent measurements.

## Local entry points

For new stationary GLB/STL projects on macOS, read `backend/aero/README.md` first. Use `python backend/aero/tunnel.py benchmark <fresh-dir>` for the sphere/empty checks and `python backend/aero/tunnel.py <case.json> <fresh-evidence-dir>` for the project. Supply project-specific axes, physical inputs, reference, three or more matched grids and six dimensional tolerances. Inspect exterior geometry and report hashes. A screen pass is not physical validation or evidence that the viewer ran this backend.

- For refinement, use `refinement.levels` (1–4), inspect pilot tags and patch margins, request `check_uniform` when resources allow and rerun with shifted interfaces. Nested 2:1 blocks are fixed after setup, not dynamic regridding. Inspect errors and covered regions on every level.
- For independent **unpowered** comparisons, follow `backend/aero/foam.md`. Run `python backend/aero/foam.py <tunnel-archive> <fresh-dir> --model laminar` or select `sst` with a justified closure. Check all force and moment components, layer and y+ evidence. Never treat `prepared` as a solve.
- For prescribed rotor wakes follow `backend/aero/disks.md`. Use sourced `disks` maps, remove driven blades, check axis, spin, projected inflow and torque and review both wall and total loads. Hover requires `speed: 0` and explicit `startup` seconds. A fixed operating point does not feed the simulated local inflow back into the rotor map.

Kestrel only: inspect `projects/kestrel_vtol/studies/aero/{aircraft.py,whole.py,amr.md,tunnel.md}`. From the workspace root use a fresh output directory. Example for Apple Metal:

```sh
out=$(mktemp -d)
case_py=projects/kestrel_vtol/studies/aero/aircraft.py
python3 "$case_py" 20 1.225 4 .016 .1 "$out/uniform.npz" --metal
python3 "$case_py" 20 1.225 4 .016 .1 "$out/patch.npz" --metal --amr
```

Arguments are m/s, kg/m³, degrees, metres, lattice speed and output. Omit both flags for uniform CPU. The pilot selects a fixed 2:1 patch, not continuous regridding. This pair tests refinement agreement, not grid independence. Avoid `studies/run.py` for isolated experiments: it republishes all panels and defaults without arguments. Archive raw data, scripts, manifests, case card and decisions in the project's evidence directory before citing a run.
