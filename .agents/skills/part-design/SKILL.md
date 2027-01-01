---
name: part-design
description: Design parametric 3D mechanical parts and multi-part assemblies in this repo using SolidCraft headless, spine.yaml, and the 3D Build viewer. Use whenever creating, editing, or sizing mechanical CAD geometry, structural frames, brackets, or hardware assemblies.
---

# Part Design (SolidCraft + 3D Build)

Build parametric mechanical parts and multi-part assemblies so every component is cleanly separated in the **3D Build** part tree, structurally realistic, and aligned 1:1 with downstream FEA meshes.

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

3. **Keep a single canonical world coordinate frame (`Z` up, floor at `Z = 0`).**
   - Anchor floor-standing assemblies at `Z = 0` and document the X/Y centerlines explicitly (e.g. `X = ±frame_half_x`, `Y = yc = 500 mm`).
   - Any FEA sub-assembly script (`*_fea.py`) must use the **exact same X, Y, Z coordinates** as the full assembly so the 3D Build Simulation view overlays the FEA stress mesh 1:1 on top of the ghosted CAD model with zero offset.

4. **Parameterize via `pint` quantities.**
   - Accept `parameters` as a dict of `pint.Quantity` values matching `spine.yaml`, convert explicitly via `.to("mm").magnitude`, and validate positive dimensions and wall-thickness bounds (`2 * t < width`).

## Headless Build & Export Command

Run SolidCraft headless with the bundled backend venv:

```bash
backend/.venv/bin/python - <<'PY'
from pathlib import Path
from pint import UnitRegistry
import solidcraft, importlib.util

ureg = UnitRegistry()
Q = ureg.Quantity
proj = Path("projects/<project_name>")

spec = importlib.util.spec_from_file_location("cad", proj / "scripts/<project_name>.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

params = {
    # Match spine.yaml parameters
}

(proj / "artifacts" / "latest").mkdir(parents=True, exist_ok=True)
with solidcraft.headless() as design:
    mod.build(params, design)
    design.call("file.export", path=str(proj / "artifacts" / "latest" / "<project_name>.glb"))
    design.call("file.export", path=str(proj / "artifacts" / "<project_name>.step"))
PY
```

## Verification Checklist

- Confirm the exported `.glb` exists under `artifacts/latest/` and `.step` has the expected body count and overall bounding box (`X/Y/Z` min/max in mm).
- Confirm `spine.yaml` parameters match the exported geometry after any sizing change.
- Open or refresh the project in the **3D Build** viewer (`werk_panes` targeting `3d-build/viewer` with `path` / `projectPath` set to the project folder) so the user can inspect the parts directly.
