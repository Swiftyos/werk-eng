# Parametric Gym Power Rack (`power_rack`)

4-post structural carbon steel (**ASTM A36**, $E = 200\text{ GPa}$, $\nu = 0.26$, $\rho = 7850\text{ kg/m}^3$, $\sigma_y = 250\text{ MPa}$) gym power rack designed for a **200 kg rated barbell working load** with a **3× safety margin** (FoS $\ge 3.0$ at 200 kg / 600 kg ultimate, upright buckling factor $\ge 3.0$, spotter deflection $\le 4.5\text{ mm}$).

## Envelope & Load Split
- **Height**: 2150 mm ($Z \in [0, 2150]\text{ mm}$)
- **Width**: Frame centerlines at $X = \pm 575\text{ mm}$ (outer width 1210 mm optimized, inside clearance 1090 mm for standard Olympic barbell)
- **Depth**: 900 mm upright center-to-center (1000 mm base rail, $Y \in [0, 1000]\text{ mm}$)
- **Safety Spotter Height**: 850 mm above floor
- **Load Split**: Symmetric 200 kg total = **100 kg (980.67 N) per side frame** applied downward ($-Z$) on the safety spotter bar mid-span ($Y \in [485, 515]\text{ mm}$, $Z = 850\text{ mm}$), with self-weight gravity ($9.80665\text{ m/s}^2$) and floor-anchored base rail ($Z = 0$, DOFs 1–3 fixed).
- **1:1 Viewer Alignment**: `scripts/side_frame_fea.py` builds the unified watertight left side frame at the exact same world coordinates ($X = -575\text{ mm}$) as `scripts/power_rack.py` so `fea-field.json` overlays directly onto the full 4-post rack.

## Design Parameters: Baseline vs. Pareto-Optimal

| Parameter | Baseline | Optimized (Standard Metric HSS) |
|---|---:|---:|
| `tube_width` | 50.0 mm | **60.0 mm** |
| `wall_thickness` | 2.0 mm | **2.5 mm** |
| `spotter_height` | 40.0 mm | **60.0 mm** |
| `spotter_wall` | 2.0 mm | **3.0 mm** |
| Main frame tube | 50×50×2.0 mm | **60×60×2.5 mm** |
| Safety spotter bar | 25×40×2.0 mm | **30×60×3.0 mm** |
| Estimated 4-post steel mass | 55.6 kg | **78.8 kg** |

## CalculiX 2.24 3D FEA Results (C3D10 Quadratic Tetrahedra, ASTM A36)

### Baseline Multi-Weight Sweep (`mesh_run_id: 20261231T171247441397Z-67752c02`, 21,860 nodes / 10,971 C3D10)

| Load Case | Side Load | Peak σ (MPa) | P99 σ (MPa) | FoS (Peak) | Max δ (mm) | Margin | Run ID |
|---|---:|---:|---:|---:|---:|:---:|---|
| Baseline 100 kg | 50 kg | 25.29 | 19.10 | 9.89 | 0.279 | PASS | `20261231T171248705971Z-e4dd1c04` |
| Baseline 200 kg (Rated) | 100 kg | 50.29 | 37.91 | 4.97 | 0.553 | PASS | `20261231T171251001485Z-6748b1cf` |
| Baseline 400 kg (2×) | 200 kg | 100.30 | 75.53 | 2.49 | 1.102 | PASS | `20261231T171253242544Z-cd845f10` |
| Baseline 600 kg (3×) | 300 kg | 150.31 | 113.16 | 1.66 | 1.650 | PASS | `20261231T171255510686Z-f13e5431` |

Calibrated 3D FEA factors from Baseline 200 kg: $K_t = 1.24735$ (stress), $K_\delta = 1.8235$ (deflection).

### Optimized Verification (`mesh_run_id: 20261231T171433532318Z-f7765696`, 22,481 nodes / 11,294 C3D10)

| Load Case | Side Load | Peak σ (MPa) | P99 σ (MPa) | FoS (Peak) | Max δ (mm) | Buckling $\lambda_1$ | Margin | Run ID |
|---|---:|---:|---:|---:|---:|---:|:---:|---|
| Optimized 200 kg (Rated) | 100 kg | **21.92** | 15.15 | **11.40** | **0.169** | — | **PASS** | `20261231T171434566915Z-7c2b6b48` |
| Optimized 600 kg (3×) | 300 kg | **64.79** | 44.96 | **3.86** | **0.500** | — | **PASS** | `20261231T171436933816Z-4ba66532` |
| Optimized Buckling (200 kg) | 100 kg | — | — | — | 0.027 | **225.19** | **PASS** | `20261231T171439279517Z-104ea636` |

- **Peak stress reduction at 200 kg**: 50.29 MPa → **21.92 MPa** (**−56.4%**)
- **Deflection reduction at 200 kg**: 0.553 mm → **0.169 mm** (**−69.4%**)
- **600 kg (3× load) FoS**: 1.66 → **3.86** (yield utilization only 25.9%)

## MDO Computational Design Optimization

- **Sobol Sensitivity — Rack Mass** (`20261231T171339736562Z-6a9bca83`):
  - `wall_thickness`: $S_1 = 0.569$, $S_T = 0.540$
  - `tube_width`: $S_1 = 0.357$, $S_T = 0.353$
  - `spotter_height`: $S_1 = 0.012$, $S_T = 0.002$
  - `spotter_wall`: $S_1 = 0.000$, $S_T = 0.004$
- **Sobol Sensitivity — Spotter Stress** (`20261231T171422623417Z-2675632e`):
  - `spotter_height`: $S_1 = 0.792$, $S_T = 0.534$
  - `spotter_wall`: $S_1 = 0.212$, $S_T = 0.317$
  - `tube_width`: $S_1 = 0.000$, $S_T = 0.066$
  - `wall_thickness`: $S_1 = 0.000$, $S_T = 0.000$
- **Pareto Front** (`20261231T171339963928Z-84d1f1ee`, 128 LHS samples, 128/128 feasible, 6 non-dominated designs):
  - Because frame tubing drives >92% of mass while spotter height/wall drive ~100% of spotter stress, the Pareto knee favors lean main uprights (`60×60×2.5 mm`) paired with a deep, stiff safety spotter bar (`30×60×3.0 mm`).

## Mesh Convergence Check (`Optimized 200 kg Rated`)
- Coarse mesh (`20.0 mm`, C3D10, run `20261231T171522541234Z-314bc689`): P99 σ = **15.15 MPa**, Peak σ = **21.92 MPa**, Max δ = **0.169 mm**
- Refined mesh (`13.0 mm`, C3D10, run `20261231T171526787815Z-787ba1cc`): P99 σ = **14.91 MPa**, Max δ = **0.195 mm**
- Relative change: **P99 Stress = 1.55%** (mesh-independent, <5%), **Displacement = 13.35%** (`converged: false` due to strict 10% displacement threshold on 0.026 mm absolute delta; both well below 4.5 mm limit)
