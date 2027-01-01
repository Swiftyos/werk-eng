---
name: fea-simulation
description: Run CalculiX 2.24 structural, buckling, and impact-drop FEA simulations using the eng-bench FEA tools and visualize results in the 3D Build Simulation tab. Use whenever verifying strength, safety factor, deflection, buckling, or optimizing part dimensions under load.
---

# FEA Simulation (CalculiX 2.24 + 3D Build)

Run verified 3D finite-element simulations with **CalculiX 2.24** (`engbench_fea_preflight`, `engbench_fea_run`, `engbench_fea_sweep`, or `EngineeringService.fea_run` / `fea_sweep`) and publish clean, curated simulation tabs to the **3D Build** viewer.

Before meshing, trace each applied load through real contacts to restraints. A floating screw or absent bearing surface is a geometry failure, not a reason to bond the assembly. Check reaction balance and compare a hand estimate before refinement.

## Fit and load-case gate

- For connectors and other moving interfaces, check unloaded insertion, seated clearance and removal in the assembled CAD first (see the PCB skill). Preserve these interfaces in the analysis model. Never fuse a detachable plug to a wall to make a single solid. If the workflow cannot model contact, use an explicitly justified component load case and state its limitations.
- For mating loads, use documented force, torque and cable lever arm, real supports and load paths. Check units, surface selections, reactions and local mesh convergence at cutouts. Compare **relative** displacement along the clearance direction with the worst-case available gap. A stress pass alone does not establish mateability.
- Tie each result to the source geometry revision, mesh, materials, constraints, loads and run ID. After a geometry or support change, reselect faces, remesh and rerun affected cases before reporting current margins. Otherwise label prior runs historical, even if still featured in the viewer.

## Step 1: Prepare a Single-Solid Watertight FEA Geometry

CalculiX structural solves require a connected, watertight solid for the load path being analyzed:

- **Preferred (zero duplicate scripts):** Pass `parts: ["part_a", "part_b", ...]` directly to `engbench_fea_run` / `engbench_fea_sweep` targeting the main assembly `.step`. Gmsh/OCCT filters those solids and boolean-fuses them into one watertight volume in their exact native world coordinates.
- **Fallback (simplified FEA sub-assembly):** When the full assembly has complex non-structural hardware (fasteners, plates) that shouldn't be meshed, create `scripts/<subassembly>_fea.py` using `operation="join"` for outer shells and `operation="cut"` for hollow bores in the **exact same world X/Y/Z coordinates** as the full assembly `.glb` so the 3D Build Simulation view overlays the stress mesh 1:1.

## Step 2: Select the Real Material & Define Boundary Conditions

- **Canonical material ID:** Always pass the real material ID from `backend/python/eng_core/src/eng_core/data/materials.yaml` (e.g. `astm-a500-b` for structural SHS/RHS steel tubing at 317 MPa yield, `astm-a36` for mild steel plate at 250 MPa yield) and keep it matched with `metadata.material` in `spine.yaml`.
- **Declarative `node_sets`:** Use `plane`, `box`, `cylinder`, `face_min`, `face_max` selectors so BCs survive remeshing and parameter sweeps.
- **Native drop/impact loads:** For free-fall impact cases, pass `drop_height_mm` (plus optional `impactor_stiffness_n_per_mm` and `contact_compliance_mm`) directly on the load entry in `static_case["loads"]`:

```python
"loads": [
    {
        "node_set": "SPOTTER_PAD",
        "mass_kg": 100.0,
        "drop_height_mm": 750.0,
        "impactor_stiffness_n_per_mm": 234.0,
        "contact_compliance_mm": 1.5,
    }
]
```

`engbench_fea_run` automatically runs a 1-pass static compliance solve to measure $\delta_{\text{structure}}$, computes the energy-balance Dynamic Load Factor $\text{DLF} = 1 + \sqrt{1 + 2h / \delta_{\text{st}}}$, and solves the equivalent impact load in one call.

## Step 3: Preflight, Mesh, and Solve

- Run `engbench_fea_preflight` (or check `res["preflight"]`) to confirm `connected_components == 1` and non-zero node counts on every `node_set`.
- **Mesh & element order:** Both `element_order=1` (C3D4, fast iteration) and `element_order=2` (C3D10, higher bending accuracy; automatic C3D10→C3D4 fallback now compacts node IDs contiguously `1..N`) are supported cleanly. Always pass `force_mesh=True` whenever the `.step` geometry changes.
- Use `engbench_fea_sweep` / `svc.fea_sweep(...)` for multiple load cases on the same geometry so Gmsh meshes only once.

## Step 4: Evaluate Results & Close the Design Loop

Inspect `spatial_summary` from `fea-field.json`:

- **Stress & Margin:** Check `peak_stress_mpa`, `p99_stress_mpa`, `singularity_ratio` (`peak / p99`), `safety_factor`, `safety_factor_p99`, and `passed_margin` against `required_safety_factor`.
- **Deflection & Hotspots:** Check `max_displacement_mm`, `max_displacement_location_mm`, and `top_hotspots`.
- **If `passed_margin` is `False`:** Increase section height/wall thickness or add gussets, re-export via `engbench_cad_build(..., saveToSpine=True)` once CalculiX confirms `safety_factor >= required_safety_factor`.

## Step 5: Curate Clean 3D Build Simulation Tabs

- Pass `featured=True` and a stable `case_key` (e.g. `"spotter-bar-200kg"`, `"barbell-drop-200kg"`, `"squat-hook-200kg"`) for the **2–3 primary user-facing load cases**, and `featured=False` for convergence, baseline, or scratch runs.
- **3D Build** automatically detects new `runs/*/fea-field.json` files via live auto-refresh, promotes only the latest `featured: true` run per `case_key` into the top bar, hot-swaps the active view when a case is re-run, and keeps non-featured/historical runs accessible in the `+` menu.

## Acceptance and shared review

Before work, read the [shared design review](../design-review/SKILL.md). Apply its six checks to the requested scope before reporting completion. For solver evidence, run its input freshness check before reuse; flag stale or unverified results.

- Check insertion, extraction, cable pull and lateral torque as separate applicable load cases. Include standoff, boss and fastener reactions. Compare reaction forces and moments against applied loads; investigate imbalance or rigid-body modes.
- Refine the mesh around apertures and load paths. Compare displacement and representative stress between successive meshes against a predefined criterion. Distinguish singular peaks from physical hot spots. Recheck clearances under load and report the limiting case.
