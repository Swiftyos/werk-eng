# Independent OpenFOAM screen for an archived tunnel run

From the repository root, use the same Python 3.11+ environment as [the tunnel](README.md), plus Docker with a shared writable output parent. No local OpenFOAM, GPU, project, or viewer needed. The serial solver uses the digest-pinned multiarch `opencfd/openfoam-run:2312` image; Docker may download it. Each container mounts only its fresh case and runs offline. Do not substitute Debian v1912: different dictionaries and function-object stream behavior can invalidate these measurements.

```sh
# Set archive to an existing completed tunnel evidence directory.
archive=/path/to/sphere
runs=$(mktemp -d)
python backend/aero/foam.py "$archive" "$runs/decks" --model laminar --prepare
python backend/aero/foam.py "$archive" "$runs/comparison" --model laminar --iterations 300 --window 40
python -m unittest discover -s backend/aero -p 'test_foam*.py' -v
```

Choose `laminar` for the Re=100 sphere, or `sst` for a fully turbulent low-y+ k-omega SST hypothesis (1% inlet intensity, length 7% of longest object extent, zero wall k, omegaWallFunction, nutLowReWallFunction). Neither models transition. Only stationary unpowered cases; a nonempty `case.disks` is an error. Use a new output path each time. `--prepare` generates dictionaries and surfaces only. Default budget: 400 SIMPLE iterations and windows of 50, **not physical seconds**. Plan at least four windows. Mesh cost depends on geometry, not just grid count. Inspect prepared cases and budget Docker memory and disk before solving.

## Inputs and interpretation

- Trust or independently authenticate the archived `report.json`; pin a known digest with `--report-sha256 HEX`. The command checks `exterior.npz` and each `grid-N/loads.csv` against that report, recomputes the tunnel means and records/verifies SHA256 of consumed files, implementation and generated inputs. It does not need the original model or regenerate the tunnel, verify unrelated fields, or certify that archive against today's CAD. Preserve the full output, especially `report.json` and its hashed files. Verify hashes again before reuse.
- The same metre exterior, XYZ frame, +X wind, physical domain, density, viscosity and moment centre are used for each fresh mesh. Background counts are ceil(size/(4 dx)), minimum six; duplicate backgrounds rejected. Two levels of surface refinement target nominal tunnel dx before snapping, one level in a fixed body/wake box. The resulting unstructured meshes are **not** voxel-identical. Three relative prism layers requested, expansion 1.2, last thickness 0.3 of local cell. Inspect `surface.log`, `mesh.log`, `check.log` and extracted `wall.stl`; shell counts and aggregate area/volume cannot prove local feature or gap resolution.
- Steady incompressible `simpleFoam` uses fixed inlet velocity, zero gauge outlet pressure, four separate planar symmetry sides and no-slip body. Separate patches prevent side warping during mesh motion. The full domain is solved, without internal symmetry constraints. Use local 2:1 balancing (`nCellsBetweenLevels 1`): wider transition padding produced asymmetric cell placement and biased transverse loads on a symmetric sphere, even with implicit feature snapping disabled. Inspect transitions and wake resolution for each new geometry. Symmetry is not the tunnel's open far field. Compare steady iteration plateaus against late transient means only where a stationary solution is credible. Boundary, closure, discretization and averaging differences confound attribution. No unsteady, powered or physical validation claim.
- In `grid-N/postProcessing/loads/0/{force,moment}.dat`, each iteration contains XYZ total, pressure and viscous loads **on the body** (N and N·m, right-handed). OpenFOAM `forces` applies `rhoInf` to kinematic quantities; do not multiply again. The command checks sample continuity, origin, finiteness and decomposition, and compares **total** only. Inspect `solve.log`, `postProcessing/{inletFlow,outletFlow,wallUnits}` and final fields for residuals, signed fluxes and achieved y+. `version.log` records the actual executable build.

## Decisions

- Surface closure and self-intersection checks, snapping, layer evidence, single-region `Mesh OK`, closed body patch and complete histories required. Failures abort with nonzero exit; inspect partial evidence. A successful process alone is not convergence.
- Per-grid `passed` needs mean layers 2.7–3, watertight consistently oriented extracted wall with matched component count and ≤5% aggregate area and signed-volume error (fluid normals reversed), final maximum y+ ≤1, and positive mean drag. In the last window all initial equation residuals must be ≤1e-4 and |inlet+outlet|/|inlet| ≤ archived `flux_limit`. This strict y+ screen also applies to laminar runs as a resolution diagnostic.
- Each adjacent pair of the last three iteration windows, each adjacent grid pair and **each** same-index tunnel-vs-OpenFOAM pair must pass all six components using the archived `absolute`, `relative` and sign rules in `tunnel.compare`. Denominator: later, finer, or OpenFOAM respectively. See `drift`, `comparisons`, `versus_tunnel`, `window_means` and `total_std`. Examine scatter, component reversals and sensitivity to domain, duration and wall spacing separately.
- Exit 0 for `prepared` (no solve) or `screen_pass` (requires upstream `screen_pass` too). Exit 2 for completed `unresolved` or CLI usage errors. Do not interpret a failed or incomplete run as passing. This command writes no project or viewer state.
