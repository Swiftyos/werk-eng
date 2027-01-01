---
name: fea-simulation
description: Run CalculiX 2.24 structural, buckling, and impact-drop FEA simulations using the eng-bench FEA tools and visualize results in the 3D Build Simulation tab. Use whenever verifying strength, safety factor, deflection, buckling, or optimizing part dimensions under load.
---

# FEA Simulation (CalculiX 2.24 + 3D Build)

Run verified 3D finite-element simulations with **CalculiX 2.24** (`engbench_fea_preflight`, `engbench_fea_run`, `engbench_fea_sweep`, or `EngineeringService.fea_run` / `fea_sweep`) and publish clean, curated simulation tabs to the **3D Build** viewer.

## Step 1: Prepare a Single-Solid Watertight FEA Geometry

CalculiX structural solves require a connected, watertight solid for the load path being analyzed:

- For a single part, export its `.step` directly.
- For a multi-part assembly (e.g. a welded/bolted rack frame), create `scripts/<subassembly>_fea.py` that builds the analyzed load path (e.g. one side frame + spotter bar + J-cup) using `operation="join"` for outer shells followed by internal hollow bores with `operation="cut"`.
- **Coordinate lock:** Use the **exact same world X/Y/Z coordinates** as the full assembly `.glb` so the 3D Build Simulation mode overlays the stress/deflection mesh 1:1 over the ghosted CAD assembly.

## Step 2: Define Geometric Boundary Conditions & Loads

Use declarative `node_sets` selectors (`plane`, `box`, `cylinder`, `face_min`, `face_max`) so BCs survive remeshing and parameter sweeps:

```python
static_case = {
    "node_sets": {
        "FLOOR_ANCHOR": {"type": "plane", "axis": "z", "at": 0.0, "tolerance": 2.0},
        "LOAD_PAD": {"type": "box", "x": [-610.0, -540.0], "y": [440.0, 560.0], "z": [845.0, 855.0]},
    },
    "constraints": [
        {"node_set": "FLOOR_ANCHOR", "dofs": [1, 2, 3], "label": "Floor anchor"}
    ],
    "loads": [
        {"node_set": "LOAD_PAD", "mass_kg": 100.0, "label": "200 kg load (100 kg/side)"}
    ],
    "gravity": True,
}
```

### Dynamic Drop / Impact Load Conversion

For a free-fall drop of mass $m$ through height $h = z_{\text{start}} - z_{\text{impact}}$, compute the energy-balance Dynamic Load Factor (DLF) using the **series static deflection** $\delta_{\text{st}} = \delta_{\text{structure}} + \delta_{\text{impactor}} + \delta_{\text{contact}}$:

$$\text{DLF} = 1 + \sqrt{1 + \frac{2h}{\delta_{\text{st}}}}, \qquad F_{\text{impact}} = m g \cdot \text{DLF}$$

Pass the equivalent static impact load per side into `loads` and set an appropriate emergency impact `required_safety_factor` (e.g. `2.0`).

## Step 3: Preflight, Mesh, and Solve

- Run `engbench_fea_preflight` (or check `res["preflight"]`) to confirm:
  - `connected_components == 1`
  - Every `node_set` captures non-zero nodes at the intended centroid/bbox.
- **Mesh & element order:**
  - Use `element_order=1` (C3D4, `mesh_size_mm` ~ 12–20 mm) for fast, contiguous-node-ID sweeps and multi-feature thin-walled frames.
  - Use `element_order=2` (C3D10) for higher bending accuracy on clean single solids; if Gmsh/CalculiX falls back or reports non-contiguous node IDs (`node > nk`), switch to `element_order=1` with a finer `mesh_size_mm` and verify mesh convergence.
- Always pass `force_mesh=True` whenever the `.step` geometry changes.
- Use `engbench_fea_sweep` / `svc.fea_sweep(...)` when running multiple load cases on the same geometry so Gmsh meshes only once.

## Step 4: Evaluate Results & Close the Design Loop

Inspect `spatial_summary` from `fea-field.json`:

- **Stress & Margin:** Check `peak_stress_mpa`, `p99_stress_mpa`, `singularity_ratio` (`peak / p99`), `safety_factor`, `safety_factor_p99`, and `passed_margin` against `required_safety_factor`.
- **Deflection:** Check `max_displacement_mm` and `max_displacement_location_mm`.
- **Hotspots:** Use `top_hotspots` to identify whether the governing stress is at mid-span, a joint/fillet, or a load pad.
- **If `passed_margin` is `False`:** Increase section height/wall thickness or add gussets, re-export both `<subassembly>_fea.step` and the full assembly `.glb`/`.step`, re-run CalculiX with `force_mesh=True`, and update `spine.yaml` only once CalculiX confirms `safety_factor >= required_safety_factor`.

## Step 5: Keep 3D Build Simulation Tabs Clean

- Each completed run writes `runs/<run_id>/fea-field.json`, which **3D Build** renders automatically as a simulation tab to the right of **Build it** (with live **Strength used** vs **Deflection** 3D heatmaps, exaggerated bending, weak-point spotlight, force arrows, clamp hatching, and the docked **Results** HUD).
- Keep `projects/<project>/runs/` focused on the **2–3 most important user-facing load cases** (e.g. one per key load-bearing component or critical drop case). Move intermediate convergence/baseline scratch runs to `runs_archive/` so the viewer top bar stays clean.
