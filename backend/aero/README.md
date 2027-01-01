# Shared stationary wind tunnel

A standalone analysis tool for **any closed, stationary assembly**. Uses the engineering toolkit's Rust D3Q19 shader generator with a uniform or nested Metal grid and a stationary interpolated wall. No project imports, viewer defaults or project writes. The viewer and existing solver adapters do not automatically use this command.

## Run from the repository root

Requires macOS with a Metal device, Clang/Foundation/Metal, Rust (`rustc`, `rustfmt`) and Python 3.11+. Use an isolated environment:

```sh
python3 -m venv /tmp/aero-venv
source /tmp/aero-venv/bin/activate
python -m pip install -r backend/aero/requirements.txt
python -m unittest discover -s backend/aero -v
runs=$(mktemp -d)
python backend/aero/tunnel.py benchmark "$runs/sphere"
```

For your own case, copy `backend/aero/sphere.json` to a project case file, add `"model": "assembly.glb"` (relative to that file) and **replace the physical inputs, grid and gates**. Use a fresh evidence folder. Example:

```sh
python backend/aero/tunnel.py path/to/case.json path/to/evidence/run-001
```

Exit 0: numerical screen passed. Exit 2 on completed but unresolved screens. Errors abort; read the error or incomplete status in `report.json`. Keep the input case, exact source model and complete evidence folder. The report hashes inputs before and after execution and records tool versions, the device and result hashes. Recheck hashes before reuse.

## Case contract

- Self-contained GLB or STL with closed solid shells. Scene transforms applied first, then `scale` metres per resulting unit. Use 1 for metre GLB, 0.001 for millimetre STL. No automatic up-axis rotation. Orient the assembly once in a right-handed tunnel frame: wind +X, +Y lateral, +Z up. Positive drag acts on the body along +X; moments follow the right-hand rule about `reference` (XYZ metres).
- `origin` is the lower XYZ domain corner, `size` its XYZ lengths, both in metres. Open boundaries. Choose adequate wake and blockage clearance, not just the three-cell minimum. `grids` lists at least three strictly decreasing spacings in metres. Domain lengths must span integer cells on each grid, X divisible by four. Budget at least 168 bytes per cell plus halos, links, geometry and host copies. Limit 50 million cells, subject to device working set.
- `speed` m/s, `rho` kg/m³, `nu` m²/s, `dt`, `duration`, `window` seconds. Use the same time step and duration on all grids. Durations round to steps. Keep speed × dt / dx ≤ 0.12 and 0 < nu × dt / dx² < 0.5. These are input guards, not stability guarantees. Smagorinsky coefficient 0.12. At most one million steps. Choose long enough for startup plus three statistically useful final windows; at least one transit must be discarded. The command runs to the specified budget, not until first apparent agreement.
- `absolute`: six positive dimensional tolerances [Fx,Fy,Fz,Mx,My,Mz] (N then N·m). `relative` and `flux_limit` are fractions. Each adjacent window and adjacent grid pair must pass **every** component: |difference| ≤ max(absolute, relative × |new|). Report sign reversals even below threshold; fail if either reversed magnitude exceeds the absolute threshold. Require positive mean drag for unpowered cases. The final net boundary volume flux divided by inlet flux must stay below the limit (use the ideal disk flow scale in hover, see [disks](disks.md)). This is a steady-mean screen, not an uncertainty bound. Inspect scatter and oscillations separately.

## Experimental evidence

Use the [measurement workflow](experiment.md) for six-axis aircraft balance tests and isolated rotor thrust and shaft torque, plus reproducible NASA and UIUC interpolation benchmarks. A numerical screen alone does not establish experimental agreement.

## Inspect before use

`report.json` includes per-node edge and volume audits, union bounds, grid occupancy, link coverage, mean loads, scatter and differences. `exterior.npz` is the reloaded triangle surface in metres. Coincident vertices are welded, duplicate and degenerate faces removed, normals oriented, and closed solids Boolean-unioned with Manifold. Nested shells are treated as solids, not intentional voids. Repair open edges, non-manifold seams and self-intersections at source. Topology tests do not prove freedom from self-intersections. Inspect sections, apertures, projected areas and thin features. Face centres in fluid are an alignment diagnostic, not an error count. Unrepresented isolated components and missing second fluid sites fail. Thin features within connected parts or gaps between fluid centres can still disappear.

`grid-N/loads.csv` stores every load sample. `solution.npz` stores the Z,Y,X mask, SI wind, gauge Cp, reference, origin, dx, dt, loads and link data. Ignore field values inside the mask. `links` gives fluid and solid XYZ indices; `cuts` stores the vector from reference to the wall in metres and fractional distance q from the fluid centre. `normals` are triangle normals. Direct triangle intersections avoid a full volumetric distance field. The Metal wall applies two-branch linear Bouzidi interpolation, using shifted populations, link momentum exchange and r × F. At each adjacent fluid site, the wall returns the outgoing minus interpolated incoming mass to the zero-velocity population before streaming. This preserves local mass without adding momentum. It is not a moving wall or a boundary-layer model.

The benchmark runs an empty tunnel and a 0.2 m diameter triangulated sphere at Re=100. It checks symmetry, compares fine-grid drag coefficient with Schiller–Naumann (10% screening tolerance), and checks 12, 16 and 20 cells per diameter with matched time step. Tests also exercise analytic cut distances, geometry rejection, force/moment translation and history wraparound. Passing is not proof of grid independence for another geometry. Check time-step, domain and duration sensitivity separately, then compare relevant physical measurements. No stall, trim or flight-readiness claims.

## Nested resolution (Metal)

Uniform is the default. To enable refinement add this to a case, adjusting distances and resource budget to the actual model:

```json
"refinement": {
  "levels": 3, "wake": 0.1, "check_uniform": true,
  "pilot": {"duration": 0.2, "threshold_m_s": 0.15}
}
```

- One to four total levels. `grids` and `dt` are finest spacing and time step. Each parent doubles both. At each spacing, X cells must be divisible by 4 × 2^(levels−1); Y, Z and number of steps by 2^(levels−1). The outer grid must have at least eight cells per dimension. A too-small domain is an error, not silently enlarged. The 50-million cell cap is combined across levels. A requested uniform control needs its own full budget.
- One rectangular block per level encloses the geometry, disk footprints and optional `wake` extension (metres along +X for the body and along each thrust-on-air axis). Additional `padding` in metres can move interfaces for sensitivity tests. Optional pilot instead of padding: run a disposable uniform coarsest grid, tag cells with absolute velocity departure above threshold, then restart with fixed nested blocks. The pilot must itself resolve the geometry and disks. Inspect `pilot.tags` for clipped tags and the saved pilot solution. No dynamic regridding, disjoint patches or guaranteed speedup. Compare total_seconds across repeated matched runs; updates exclude the pilot and transfer work.
- GPU halos interpolate old/predicted populations in space and time, with approximate non-equilibrium stress scaling. Each parent step takes two child steps. Volume averaging replaces covered populations. A per-exterior-cell flux correction accounts for the difference between outgoing/incoming parent and integrated fine mass and momentum. This is not a proof of global conservation with walls or open boundaries. Only the finest grid supplies loads. Compare moved interfaces, integrated momentum, flux and `restriction_error_m_s`.
- In each solution, unprefixed fields refer to the finest patch. `level1_wind`, `level1_origin`, `level1_dx` etc. give successive parents. Use the finest available samples and never add overlapping volumes. `check_uniform` adds a matched uniform run at the smallest spacing and gates against its loads. This is separate from comparing different spacings.

## Powered and independent studies

For powered flow add the [prescribed disks](disks.md) array. For an independent unpowered check use [OpenFOAM](foam.md). These are separate decisions: OpenFOAM rejects powered cases, and an unpowered pass cannot qualify a rotor wake. The benchmark command itself remains uniform and unpowered.
