---
name: part-design
description: Design parametric 3D mechanical parts and multi-part assemblies in this repo using SolidCraft headless, spine.yaml, and the 3D Build viewer. Use whenever creating, editing, or sizing mechanical CAD geometry, structural frames, brackets, or hardware assemblies.
---

# Part Design (SolidCraft + 3D Build)

Build parametric mechanical parts and multi-part assemblies so every component is cleanly separated in the **3D Build** part tree, structurally realistic, and aligned 1:1 with downstream FEA meshes.

Before detailing the lid, section each fastening stack. Measure head bearing overlap, continuous clamp path, usable thread engagement excluding lead-in, tip clearance and tool access at tolerance extremes. Sweep plug shoulders as well as metal shells before freezing the bezel.

For aircraft or VTOL assemblies, use `aircraft-design` before freezing geometry. Record whether the requested output is a visual envelope or an integrated assembly. For the latter, section the structure around planned installations and check their shared coordinate frame, moving clearances and service paths. Assign manufacturing categories and stable IDs before splitting cosmetic geometry. Valid solids and matching export bounds do not prove mutual fit.

## Project Layout

Every mechanical project lives under `projects/<project_name>/`:

- `spine.yaml` — parametric source of truth (`parameters`, `requirements`, `source.script`, `entrypoint`).
- `scripts/<project_name>.py` — full multi-part assembly script (`build(parameters, design)`).
- `scripts/<subassembly>_fea.py` — single-solid watertight FEA sub-assembly script (only when running FEA on a multi-part assembly; must share the exact same world coordinates).
- `artifacts/latest/<project_name>.glb` — primary 3D Build viewer asset.
- `artifacts/<project_name>.step` — B-Rep CAD export for downstream CAD/CAM/FEA.

## Modeling Rules

1. **Create distinct named parts in assemblies.**
   - Use `operation="new"` with a descriptive `body_name` (e.g. `left_upright_front`, `left_spotter_bar`, `left_jcup_sleeve`, `olympic_bar_shaft`) for every separate physical component.
   - Never merge an entire assembly into one solid — 3D Build uses body names for the parts tree, selection, isolation, and exploded/BOM inspection.
   - When hollowing a tube or cutting holes in a specific part, always pass `operation="cut", targets=[body_name]` so the cut only affects that part.

2. **Model real structural sections, not solid blocks.**
   - Hollow square/rectangular structural steel tubes (`SHS`/`RHS`) must include their internal bore (`wall_thickness`, `spotter_wall`) so mass, moment of inertia, and FEA bending stresses are realistic.
   - Use solid cylinders/plates only where the real hardware is solid (e.g. Ø28 mm Olympic barbell shaft, gusset plates, J-cup brackets, pins).

3. **Design for Manufacturing (DFM): round holes, real fasteners, and repositionable hardware.**
   - **Round holes only:** Never cut square cutouts for adjustment, mounting, or pin holes — always use cylindrical drilled/laser-cut holes (`solid.cylinder` with `operation="cut"`) to avoid stress risers and match standard drill/punch tooling.
   - **Real mechanical fasteners at every bolted joint:** Model steel gusset/flange plates plus distinct bolt + washer + nut assemblies (e.g. M10/M12 through-bolts) at every structural tube-to-tube, crossmember, pull-up bar, and footplate joint rather than floating butt joints.
   - **Repositionable attachments:** Model adjustable accessories (J-cup squat hooks, safety spotter bars, dip handles) as **open-back 3-sided C-channel brackets** with separate **removable locking pins** engaging the upright hole pattern — never as closed single-piece sleeves that cannot be removed or repositioned.
   - **Explode-view fidelity (welded sub-assemblies & drilled clearance holes):** Join permanently welded features into a single body (e.g. a J-cup's C-channel + cradle + lip, a spotter bar + its end brackets, a crossmember + its end flanges, a base rail + its footplates) with a 1–2 mm overlap so Explode View never snaps welded brackets in half. Always cut matching round clearance holes (e.g. Ø13 mm for M12 bolts, Ø18 mm for Ø16 mm pins, Ø51 mm bores for Ø50 mm barbell sleeves) through every plate/tube a fastener or shaft passes through.

3. **Keep a single canonical world coordinate frame (`Z` up, floor at `Z = 0`).**
   - Anchor floor-standing assemblies at `Z = 0` and document the X/Y centerlines explicitly (e.g. `X = ±frame_half_x`, `Y = yc = 500 mm`).
   - Any FEA sub-assembly script (`*_fea.py`) must use the **exact same X, Y, Z coordinates** as the full assembly so the 3D Build Simulation view overlays the FEA stress mesh 1:1 on top of the ghosted CAD model with zero offset.

4. **Parameterize via `pint` quantities.**
   - Accept `parameters` as a dict of `pint.Quantity` values matching `spine.yaml`, convert explicitly via `.to("mm").magnitude`, and validate positive dimensions and wall-thickness bounds (`2 * t < width`).

5. **Declare real engineering materials under `metadata.material` in `spine.yaml`.**
   - Always assign a canonical ID from `backend/python/eng_core/src/eng_core/data/materials.yaml` under `metadata.material` (e.g. `astm-a500-b` for structural SHS/RHS steel tubing, `astm-a36` for structural plate/bar, `a2-70` for stainless fasteners).
   - Never put `material:` as a top-level sibling of `kind:` on a spine node — the spine schema requires it under `metadata:`. The **3D Build** viewer resolves `metadata.material` directly against `materials.yaml` so CAD, FEA, and UI display the exact same human-readable material name and density.

## Single-Call Build & Export

Prefer the built-in `engbench_cad_build` MCP tool (with optional `paramOverrides` and `saveToSpine: true`) or the CLI wrapper:

```bash
backend/.venv/bin/python -m eng_core.fea_cli cad-build --project projects/<project_name>
```

This reads `spine.yaml`, runs `scripts/<project_name>.py` under `solidcraft.headless()`, exports `artifacts/latest/<project_name>.glb` and `artifacts/<project_name>.step`, and optionally writes winning parameter overrides back to `spine.yaml`.

## PCB enclosure interfaces

For a populated assembly, follow the coordinate and cable-mating gates in the **pcb-electronics-design** skill before declaring fit. Derive the cutouts from transformed mating faces, not footprint origins or proxy solids. Rebuild both enclosure halves and the populated assembly, then measure the exported geometry. Flag affected RF or structural results for revalidation; a CAD rebuild does not rerun solvers.

## Verification Checklist

- Confirm the exported `.glb` exists under `artifacts/latest/` and `.step` has the expected body count, clean welded sub-assemblies (test Explode View mentally: no split brackets/flanges, clearance holes drilled for all bolts/pins), and expected bounding box (`X/Y/Z` in mm).
- Confirm `spine.yaml` parameters and `metadata.material` match the exported geometry and FEA material.
- Once open in **3D Build** (`3d-build/viewer`), exporting a new `artifacts/latest/*.glb` hot-reloads in place within ~2.5 s while preserving the user's camera angle. (If you edit the `3d-build` mod code itself, run `npm run install:mod:copy` and reload `3d-build` — n8n Werk requires a copied mod folder, not a symlink.)

## Acceptance and shared review

Before work, read the [shared design review](../design-review/SKILL.md). Apply its six checks to the requested scope before reporting completion. For solver evidence, run its input freshness check before reuse; flag stale or unverified results.

- Design the visible port and the cable clearance separately. Prefer a socket-shaped opening with consistent reveals, a finished rim and concealed internals. Use a recess or bezel only if the plug can fully seat. Check the lid seam, remaining wall and web thickness, corner radii, draft or print orientation against the chosen process.
- Inspect assembled and exploded exports plus a straight-on port close-up. Walk the actual insertion order, driver access, thread engagement, trapped hardware and service removal. Check tolerance extremes and a range of third-party grips, neck lengths and bend radii. Do not trade compatibility for appearance without flagging it.
