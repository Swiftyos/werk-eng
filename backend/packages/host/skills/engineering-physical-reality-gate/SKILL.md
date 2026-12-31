---
name: engineering-physical-reality-gate
description: Run Gate 0 physical reality checks before CAD or PCB layout: silhouette envelope, principal parting plane, subsystem mass/power/RF budgets, workshop.yaml capabilities, skeleton-first kinematics, and shared coordinate constants. Use at the start of any physical product or hardware engineering project before writing part scripts.
---

Complete Gate 0 before creating detailed solid CAD or PCB geometry. Fixing architecture and datums upfront prevents downstream interferences, unprintable walls, detached moving parts, and detuned antennas.

## Gate 0 checklist (complete in order)

1. **Validate `workshop.yaml` first**
   - Author or select the project's portable `workshop.yaml` and run `eng_validate_workshop` before designing parts.
   - Pull build volume, minimum wall thickness, minimum feature/nozzle/tool diameter, overhang limits, clearance tolerances, and PCB fab limits from `workshop.yaml` rather than guessing.

2. **Freeze silhouette, datum, and parting plane**
   - Declare overall envelope bounds (`X × Y × Z`), principal datum origin, wall thickness target, and principal parting plane (e.g. `SPLIT_Z`) in `spine.yaml` root parameters.
   - Partition the product into recursive child nodes (`assembly` / `part`) with explicit Pint-compatible quantities (`{value, unit}`).

3. **Set subsystem budgets in `spine.yaml`**
   - Allocate explicit mass, volume, power, thermal, and RF link-margin budgets per subsystem, with measurable requirements attached to the owning node (not dumped on root unless assembly-wide).
   - Keep `unverified` as the default until an adapter run produces hashed evidence in `runs/`.

4. **Create a single shared coordinate-constants module**
   - Put shared mechanical, electronics, and RF datums in one project-owned module (e.g. `scripts/constants.py`) imported by every CAD script, PCB layout script, and simulation script:
     - Envelope dimensions, `SPLIT_Z`, nominal wall thickness, and mating clearance.
     - Mounting boss coordinates, fastener diameters, and board outline vertices.
     - Connector apertures, display/sensor windows, and antenna keep-out boxes.
   - Never duplicate magic coordinates across separate CAD and KiCad files.

5. **Design kinematics and interfaces skeleton-first**
   - Define pivot axes, joint centers, travel limits, and kinematic parent-child transforms before modeling outer skins.
   - Always attach moving parts as children of their moving parent node (inheriting the parent transform) instead of positioning moving children in hardcoded world coordinates.
   - Plan a kinematic-sweep interference check across the full travel range (`u = 0..1`) in `geometry_check`.

6. **Reserve RF and antenna architecture early**
   - Define antenna placement, ground-plane reference, coaxial/microstrip feed path, and 3D RF keep-out volumes before closing the mechanical enclosure.
   - Keep batteries, shields, fasteners, and conductive housings out of the antenna near-field keep-out box, and register those boxes in `geometry_check` (`rf_keepout_zones`).
