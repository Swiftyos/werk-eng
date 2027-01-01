---
name: rf-em-simulation
description: Run real full-wave 3D FDTD electromagnetic simulations with openEMS (including mechanical enclosures for dielectric loading and shielding), retune antennas to target frequency, run RF cascade/link-budget analysis, and visualize the simulated 3D radiation pattern in the 3D Build RF field tab. Use whenever simulating antennas, RF absorption, radome detuning, S11/VSWR, or RF link budgets.
---

# RF & Full-Wave EM Simulation (openEMS 3D FDTD + RF Network + 3D Build)

Run physically accurate full-wave 3D electromagnetic simulations with **openEMS + CSXCAD + NF2FF** and receiver cascade / link-budget analyses with **`rf_network`**, then stream the real simulated 3D radiation pattern into the **3D Build** viewer's **RF field** tab.

Before FDTD, reconcile required SNR and sensitivity using the same bandwidth, noise, polarization, losses and antenna gain. Check tuner coverage and receiver bandwidth. Reject clipped efficiency, nonphysical power balance or directivity labelled as gain. Derive realized gain from directivity, radiation efficiency and mismatch exactly once; compare grid peak and link input at the same frequency and direction.

## Core Rules

1. **Never fabricate or hardcode analytical radiation lobes.**
   - The 3D Build **RF field** tab only renders real simulated `farfield_3d` grids produced by `openEMS` (`runs/*/stage/openems-summary.json`).
   - Do not substitute closed-form formulas (e.g. `cos^n(theta)` spheres or Balanis cavity approximations) in place of a solver run.

2. **Model the real mechanical enclosure, not just a bare PCB.**
   - Bare-board simulations miss two first-order effects: **radome dielectric detuning/absorption** (often `-50` to `-150 MHz` shift and loss from ASA/PC/ABS lids) and **metal housing cavity/shielding effects** (back-lobe suppression and asymmetric beam tilt).
   - Pull exact dimensions, Z-offsets, wall thicknesses, standoffs, and connector apertures directly from `projects/<project_name>/scripts/enclosure.py`.
   - Model conductive trays/shields with `csx.AddMetal(...)` and plastic radomes/housings with `csx.AddMaterial(..., epsilon=er, kappa=2*pi*f0*EPS0*er*tan_d)`.

3. **Coordinate convention (`Z` up).**
   - Both `openEMS` and the **3D Build** viewport are **Z-up** (`+Z` is skyward boresight out of a horizontal PCB).
   - Anchor the simulated far-field pattern on the top face (`+Z`) of the antenna element.

## Geometry and result validity gate

- Before meshing, follow the PCB skill's coordinate and connector checks. Compare the **actual solver geometry** against the rebuilt assembly in one frame and unit system. Check a section through the feed, board stack, air gap and lid, plus an asymmetric landmark to catch reflections. Verify port axis, reference plane, polarization and far-field axes against the exported orientation.
- Check that meshing preserves relevant gaps, apertures, recesses and metal. Record omitted connectors, shields and attached cables, why they were omitted and whether that limits the claim. Do not call a simplified housing an exact assembly simulation. Refine locally and compare resonance, S11 and gain before attributing shifts to tuning.
- Record the run ID, solver version, geometry/input revision or hashes, materials, mesh, boundaries and excitation. When board placement, feed, lid, connector or cable geometry changes, compare inputs, update the model and rerun affected cases before claiming current performance. Refresh dependent link budgets. If not rerun, mark previous results historical and state what remains unverified. A new GLB or a working RF tab does not update a solve.

## Step 1: Write `projects/<project_name>/scripts/openems_patch_sim.py`

Run via the `electromagnetics` adapter (`EngineeringService.run("electromagnetics", parameters={"script": "scripts/openems_patch_sim.py"})`), which invokes `openems-python` and records immutable run provenance under `projects/<project_name>/runs/<run_id>/`.

### Critical openEMS + NF2FF Implementation Details

- **Mesh & Boundaries**:
  - Set `mesh.SetDeltaUnit(1e-3)` for mm coordinates, `max_res = C0 / (f0 + fc) / unit / 12.0` (or `/ 14.0`), and `fdtd.SetBoundaryCond(["MUR"] * 6)` with `>= 30 mm` air padding around the enclosure.
- **Explicit NF2FF Box**:
  - Always pass explicit `start` and `stop` coordinates to `fdtd.CreateNF2FFBox(start=..., stop=...)` so the recording box fully encloses the entire PCB + enclosure while staying inside the air region (away from the `MUR` boundary).
- **`CalcNF2FF` Angle Units — DEGREES, NOT RADIANS**:
  - `nf2ff.CalcNF2FF(sim_path, f_res_hz, theta_deg, phi_deg, center=[cx*unit, cy*unit, cz*unit])` internally calls `np.deg2rad(theta)` and `np.deg2rad(phi)`.
  - **Always pass `theta_deg = np.linspace(0.0, 180.0, 37)` and `phi_deg = np.linspace(0.0, 360.0, 49)` in DEGREES** (passing radians collapses the evaluation to a `3.14°` cone!).
  - Pass `center` in **meters** (`* 1e-3`).
- **Required `openems-summary.json` Schema**:
  Write `openems-summary.json` in `Path.cwd()` (the adapter's `stage/` directory) containing:
  - Top-level metrics indexed by `ElectromagneticsAdapter`: `resonant_frequency_ghz`, `s11_min_db`, `vswr_min`, `bandwidth_10db_mhz`, `directivity_dbi`, `front_to_back_db`, `radiation_efficiency`, `peak_gain_dbi`, `enclosure_modeled`, `enclosure_materials`.
  - `farfield_3d` object consumed directly by **3D Build** (`src/kicad-pcb-glb.ts` -> `src/ui/viewer-app.ts`):
    ```json
    "farfield_3d": {
      "solver": "openEMS 3D FDTD (Enclosed)",
      "enclosure_modeled": true,
      "frequency_ghz": 1.695,
      "peak_gain_dbi": 6.2,
      "directivity_dbi": 6.93,
      "front_to_back_db": 19.89,
      "s11_min_db": -14.13,
      "vswr_min": 1.49,
      "radiation_efficiency": 0.72,
      "theta_deg": [0.0, 5.0, "..."],
      "phi_deg": [0.0, 7.5, "..."],
      "gain_dbi": [[4.69, "..."]]
    }
    ```

## Step 2: Closed-Loop Antenna Retuning (When Off-Target)

If the enclosed simulation shows the resonant frequency shifted away from `f_target` or `S11 > -10 dB`:

1. Estimate the scaled radiator length `L_new = L_old * (f_res / f_target)` and scale the 50 Ω probe feed offset proportionally (`~0.25 * L_new` from patch center).
2. Run a fast 3-point sweep around `L_new` in `openEMS` (with the full enclosure present) and interpolate linearly to hit `f_target` within `±5 MHz` and `S11 <= -10 dB` (`VSWR <= 2.0`).
3. **Sync all four artifacts in lockstep** once tuned:
   - `projects/<project_name>/scripts/openems_patch_sim.py` (re-run official `EngineeringService.run("electromagnetics")`)
   - `projects/<project_name>/scripts/enclosure.py` (update 3D antenna copper part and rebuild `artifacts/latest/*.glb` + `.step`)
   - `projects/<project_name>/electronics/<project_name>.kicad_pcb` (update `ANT1` `F.Cu` pad size, probe feed via, silkscreen outline, and keepout polygon; re-verify `0 DRC errors`)
   - `projects/<project_name>/spine.yaml` (update antenna parameters/description)

## Step 3: Pair with `rf_network` Cascade & Link Budget

Run `EngineeringService.run("rf_network")` for the receiver chain (antenna gain, LNA, SAW filter, SDR frontend, noise figure, cascade gain, SFDR, free-space path loss, and link margin).

The **3D Build** viewer automatically merges `electromagnetics` + `rf_network` into a single **RF field** tab showing:
- The real simulated 3D FDTD radiation lobe + E-plane (yellow) and H-plane (cyan) principal cuts anchored on the antenna in 3D space.
- The bottom-right HUD with simulated FDTD directivity, S11/VSWR, frequency, and `rf_network` link-budget metrics.

## Step 4: Verify Before Reporting

- Confirm the `electromagnetics` run succeeded and `runs/<run_id>/stage/openems-summary.json` has a non-flat `farfield_3d.gain_dbi` grid (verify boresight vs horizon vs back-lobe values are physically distinct).
- Confirm `f_res` is on target, `S11 <= -10 dB`, and all CAD / PCB / `spine.yaml` files match the simulated dimensions.
- Reopen the project in **3D Build** and verify the **RF field** tab displays the verified run ID for this revision.

## Acceptance and shared review

Before work, read the [shared design review](../design-review/SKILL.md). Apply its six checks to the requested scope before reporting completion. For solver evidence, run its input freshness check before reuse; flag stale or unverified results.

- Verify permittivity, loss tangent and conductivity at the operating frequency against material data. Bound uncertain properties rather than assuming nominal plastic or an ideal conductor gives final performance.
- For enclosure claims, compare bare and enclosed runs with the same feed, power normalization, reference plane and frequency grid. Record changes in resonance, S11, efficiency and realized gain. Check finer meshes, domain boundaries and field decay against defined convergence limits; do not infer detuning from unmatched cases.
