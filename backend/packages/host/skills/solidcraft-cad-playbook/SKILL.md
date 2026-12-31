---
name: solidcraft-cad-playbook
description: Standard playbook for SolidCraft parametric CAD parts and assemblies: sketch-and-shell hollow enclosures, shared constants, AP242 STEP exports, unmasked SMLib/STEP warning checks, zero-interference assembly gates, and multi-angle visual inspection before FEA or BOM.
---

Follow this playbook whenever building or modifying SolidCraft CAD parts and assemblies in `eng_core` or through `eng_cad_mcp_*`.

## Modeling rules

0. **Bind every part in `spine.yaml` and preserve immutable artifacts**
   - Declare each modeled part as a `kind: part` node in `spine.yaml` with `source: { script: "scripts/<part>.py", entrypoint: "build", length_unit: "mm" }` and explicit Pint-quantity parameters (`{ value: 80, unit: "mm" }`).
   - Implement `def build(parameters: dict[str, Quantity], design: Design) -> None:` calling `design.call("<solidcraft.command>", ...)` (e.g. `solid.box`, `solid.hole`).
   - Run `cad_build` + `solver_geometry_check` for every baseline and variant; `cad_build` saves hashed `<node>.step` and native `<node>.sc` in `artifacts/<run_id>/` and atomically replaces `artifacts/latest/`. Never save custom files or measurement JSONs in `artifacts/latest/` — write them to `evidence/`.

1. **Import shared constants**
   - Read envelope bounds, `SPLIT_Z`, wall thickness, clearances, and mounting coordinates from the project's shared constants module. Never hardcode duplicated dimensions across parts.
   - Respect project-scoped `--allow-path` grants; keep scripts and outputs inside the project workspace.

2. **Sketch-and-shell hollow enclosures**
   - Never stop after extruding a solid outer block for an enclosure or housing.
   - Sequence: sketch outer profile -> extrude to parting height -> apply external fillets/chamfers -> shell/hollow from the open mating face (`SPLIT_Z`) to nominal wall thickness -> add internal alignment lips, screw bosses, standoffs, and connector cutouts.
   - Verify cavity clearance against internal PCB, battery, and mechanism bounding envelopes before moving on.

3. **Unmask and resolve every SolidCraft / SMLib / STEP diagnostic**
   - Inspect tool responses and `solidcraft_runner` stderr/diagnostics on every build and assembly run.
   - Never ignore SMLib kernel warnings, failed booleans, dropped STEP bodies, or silent shell failures. If a shell or boolean fails, simplify blend order (shell before tiny fillets, or use explicit inner-cavity boolean subtraction) and rebuild cleanly.
   - Confirm exported leaf and assembly STEP files declare AP242 headers (`AP242`).

4. **Run automated `geometry_check` defect gates before FEA or BOM**
   - Verify `interference_pair_count == 0` (0.0000 mm³ static overlap across all leaf parts; flush mating faces within tolerance do not fail).
   - For articulated assemblies, configure `kinematic_sweeps` across `u = 0..1` and require `kinematic_sweep_interference_count == 0`.
   - Enable the shell/hollowness audit (`max_effective_wall_thickness` on enclosure nodes) and inspect `effective_wall_thickness` (`2 * volume / surface_area`) and `solid_fill_ratio` to confirm shelled parts are genuinely hollow rather than solid bricks.
   - If the product includes antennas or RF modules, configure `rf_keepout_zones` and require `rf_keepout_violation_count == 0`.

5. **Mandatory multi-angle visual inspection**
   - Render a multi-angle inspection set (`modeling` adapter with `mode: "milestone"`: front isometric, rear isometric, top, and cutaway section along the parting plane) and visually inspect the rendered images before proceeding to FEA, CAM, or BOM release.
   - Check for floating parts, blocked ports, inverted faces, missing cutouts, and misaligned seams.
