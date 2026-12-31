---
name: solidcraft-cad-playbook
description: Standard playbook for SolidCraft parametric CAD parts and assemblies: typed Python SDK, compact command cheat-sheet, sketch-and-shell hollow enclosures, shared constants, AP242 Ed2 STEP exports, Boolean retry and name-collision guards, zero-interference assembly gates, and multi-angle visual inspection before FEA or BOM.
---

Follow this playbook whenever building or modifying SolidCraft CAD parts and assemblies in `eng_core`, via `engbench_cad_run_python`, or through `engbench_cad_call_tool` / `eng_cad_mcp_*`.

## Preferred agent workflow (ranked)

1. **Typed Python scripts (default):** Use `design.cmd.<namespace>.<command>(...)` inside `def build(parameters, design)` or `engbench_cad_run_python`. Python scripts cut token cost by 60-66% vs. raw MCP tool calls, support NumPy/SciPy math and Pint quantities directly, and enforce client-side unique-name and Boolean-retry guards.
2. **MCP `run_script` (TypeScript Code Mode):** When calling MCP directly without Python, batch multi-feature geometry + loops + inline `expect({volume_mm3, bodies, bbox})` checks in one `run_script` call with `steps: false, rollback_on_read_error: true`.
3. **MCP `batch` + Core 11 tools:** Keep sessions on the default 11 Core tools (never `--all-tools`); all 42 tools remain callable by name. Use `conjure_mode` when you want automatic isometric PNGs + rollback per step.

## Pre-bound `helpers` & exact parameter gotchas

Inside `engbench_cad_run_python`, `helpers` (`eng_core.cad_helpers`) is pre-bound alongside `design` and `parameters`:
- `helpers.screw_boss(design, target, [x, y, z], size="M3", height=12.0, fit="print")`
- `helpers.pcb_standoffs(design, target, [cx, cy], [dx, dy], base_z=..., height=..., size="M2.5")`
- `helpers.bolt_circle_points([cx, cy], diameter, count, start_angle_deg=0)`
- `helpers.loft_airfoil_blade(design, hub_origin=[x, y, z], stations=[...], body_name="blade_0")`
- `helpers.array_blades(design, "blade_0", origin=[x, y, z], axis=[1, 0, 0], count=7)`
- `helpers.insert_iso_fasteners(design, "socket_head_cap_screw", "M3", placements=[...], length=10, name="...")`
- Exact SolidCraft v0.78 parameter traps:
  - `sketch.create`: pass `plane={"origin": [x, y, z], "x_dir": [...], "y_dir": [...]}` (never top-level `origin=`).
  - `appearance.assign`: pass `bodies=["name1", ...]` (never `body="..."`, which only disambiguates `faces`).
  - `parts.insert`: omit `material` for default ISO steel (do not pass `material="A2"`).
  - For real vendor STEP models, call `engbench_parts_search` and `engbench_parts_import` (which auto-measures exact `bbox`, `size_mm`, and `principal_axis`).

## Compact command vocabulary cheat-sheet

Use these exact command IDs and typed `design.cmd.*` paths to avoid discovery calls:

- **Primitives & direct solids:**
  - `design.cmd.solid.box(length=..., width=..., height=..., corner=[x, y, z], body_name="...")`
  - `design.cmd.solid.cylinder(radius=..., height=..., position=[x, y, z], axis=[0, 0, 1], body_name="...")`
  - `design.cmd.solid.sphere(radius=..., center=[x, y, z], body_name="...")`
  - `design.cmd.solid.hole(position=[x, y, z], diameter=..., depth=..., direction=[0, 0, -1])`
  - `design.cmd.solid.combine(target="...", tools=["..."], operation="cut" | "join" | "intersect")`
- **2D Sketches & constraints (always check `dof == 0` before extruding):**
  - `design.cmd.sketch.create(plane="xy" | "xz" | "yz", offset=0, name="sk_outer")`
  - `design.cmd.sketch.rectangle.two_point(sketch="sk_outer", p1=[x1, y1], p2=[x2, y2])`
  - `design.cmd.sketch.circle.center_radius(sketch="sk_outer", center=[x, y], radius=r)`
  - `design.cmd.sketch.line(sketch="sk_outer", start=[x1, y1], end=[x2, y2])`
  - `design.cmd.sketch.solve(sketch="sk_outer")` -> verify `dof == 0`
- **Feature operations:**
  - `design.cmd.solid.extrude(sketch="sk_outer", distance=..., operation="new_body" | "join" | "cut", body_name="...")`
  - `design.cmd.solid.revolve(sketch="...", axis=..., angle=360, body_name="...")`
  - `design.cmd.solid.sweep(profile="...", path="...", body_name="...")`
  - `design.cmd.solid.loft(profiles=["...", "..."], body_name="...")`
  - `design.cmd.solid.fillet(edges=[[x, y, z], ...], radius=..., tangent_chain=False)`
  - `design.cmd.solid.chamfer(edges=[[x, y, z], ...], distance=...)`
  - `design.cmd.solid.shell(faces=[[x, y, z], ...], thickness=...)`
  - `design.cmd.solid.pattern_linear(...)` / `design.cmd.solid.pattern_circular(...)` / `design.cmd.solid.mirror(...)`
- **Assemblies & joints (always instance repeated parts; pass `quiet=True` on list/joint calls):**
  - `design.cmd.component.create(name="...")` / `design.cmd.occurrence.insert(...)` / `design.cmd.occurrence.ground(...)`
  - `design.cmd.joint.create(type="revolute" | "rigid" | "slider", ..., flip=True)`
  - `design.cmd.joint.list(quiet=True)` (avoid unfiltered `component.list` on large assemblies: 140 KB+ payload)
- **Verification & inspection:**
  - `design.measure(summary=True)` or `design.measure(body="...")`
  - `design.changes()` (compact `+`/`~`/`-` body diff)
  - `design.assert_closed()` and `design.assert_volume(expected_mm3, rel_tol=0.01)`
  - `design.body_topology(body="...")` / `design.inspect_design()`
  - `design.cmd.inspect.interference()` / `design.cmd.inspect.clearance()` / `design.cmd.inspect.undercuts()` / `design.cmd.inspect.draft()`
  - `design.check_parameters(cases=[...])` (sweeps parameter variants and rolls back)

## Critical beta traps and required guards

1. **Never ignore `Boolean retry` warnings:** SolidCraft emits `temporary coincident-face separation` or `tool displacement` warnings without raising an error, which can silently produce wrong geometry. Inspect `design.warnings` and verify `design.assert_volume(expected_mm3)` after every boolean/cut/shell.
2. **Never reuse body, sketch, or component names:** Duplicate sketch/feature names silently resolve to the first match, and duplicate `body_name`s are silently renamed. Keep `strict_names=True` (the default) and name every entity uniquely.
3. **Never start a dimensioned sketch point at `0`:** A horizontal/vertical dimension driven to or crossing `0` loses side sign in the sketch solver. Start dimensioned offsets at non-zero values and assert `dof == 0` via `sketch.solve`.
4. **Prevent reply bloat on assemblies:** Pass `quiet=True` on `joint.*` calls and avoid unfiltered `component.list` / `list_commands` calls. Use `design.find_commands(query, limit=15)` instead.
5. **Instance repeated components:** Define one component per unique part type and place occurrences/mirrors rather than building all bodies in root and transferring them. Ground the base occurrence before adding joints.
6. **Guard parameter bounds and pattern counts:** SolidCraft does not enforce parameter bounds on `parameters.change`, and pattern counts must be integers `1..10000`. Validate inputs in Python and run `design.check_parameters(...)` across min/nominal/max corners.

## Modeling rules

0. **Bind every part in `spine.yaml` and preserve immutable artifacts**
   - Declare each modeled part as a `kind: part` node in `spine.yaml` with `source: { script: "scripts/<part>.py", entrypoint: "build", length_unit: "mm" }` and explicit Pint-quantity parameters (`{ value: 80, unit: "mm" }`).
   - Implement `def build(parameters: dict[str, Quantity], design: Design) -> None:` using typed `design.cmd.*` calls (or `design.call(...)` / `design.batch(...)` / `design.run_script(...)`).
   - Run `cad_build` + `solver_geometry_check` for every baseline and variant; `cad_build` saves hashed AP242 Edition 2 `<node>.step`, native `<node>.sc`, and `<node>.glb` in `artifacts/<run_id>/` and atomically replaces `artifacts/latest/`. Never save custom files or measurement JSONs in `artifacts/latest/` — write them to `evidence/`.

1. **Import shared constants**
   - Read envelope bounds, `SPLIT_Z`, wall thickness, clearances, and mounting coordinates from the project's shared constants module. Never hardcode duplicated dimensions across parts.
   - Respect project-scoped `--allow-path` grants; keep scripts and outputs inside the project workspace.

2. **Sketch-and-shell hollow enclosures**
   - Never stop after extruding a solid outer block for an enclosure or housing.
   - Sequence: sketch outer profile -> extrude to parting height -> apply external fillets/chamfers -> shell/hollow from the open mating face (`SPLIT_Z`) to nominal wall thickness -> add internal alignment lips, screw bosses, standoffs, and connector cutouts.
   - Verify cavity clearance against internal PCB, battery, and mechanism bounding envelopes before moving on.

3. **Unmask and resolve every SolidCraft / SMLib / STEP diagnostic**
   - Inspect tool responses, `design.warnings`, and `solidcraft_runner` stderr/diagnostics on every build and assembly run.
   - Never ignore SMLib kernel warnings, `Boolean retry` notices, failed booleans, dropped STEP bodies, or silent shell failures. If a shell or boolean fails, simplify blend order (shell before tiny fillets, or use explicit inner-cavity boolean subtraction) and rebuild cleanly.
   - Confirm exported leaf and assembly STEP files declare AP242 headers (`AP242`).

4. **Run automated `geometry_check` defect gates before FEA or BOM**
   - Verify `interference_pair_count == 0` (0.0000 mm^3 static overlap across all leaf parts; flush mating faces within tolerance do not fail).
   - For articulated assemblies, configure `kinematic_sweeps` across `u = 0..1` and require `kinematic_sweep_interference_count == 0`.
   - Enable the shell/hollowness audit (`max_effective_wall_thickness` on enclosure nodes) and inspect `effective_wall_thickness` (`2 * volume / surface_area`) and `solid_fill_ratio` to confirm shelled parts are genuinely hollow rather than solid bricks.
   - If the product includes antennas or RF modules, configure `rf_keepout_zones` and require `rf_keepout_violation_count == 0`.

5. **Mandatory multi-angle visual inspection**
   - During interactive iteration, use `engbench_cad_session` (`action: "export_preview"`) or `engbench_cad_run_python(..., exportPreview: true)` to push a live GLB preview into the 3D Build viewer.
   - Before FEA, CAM, or BOM release, render a multi-angle inspection set (front isometric, rear isometric, top, and cutaway section along the parting plane) and visually inspect the rendered images for floating parts, blocked ports, inverted faces, missing cutouts, and misaligned seams.
