---
name: engineering-start
description: Required first step when starting, resuming or taking over any hardware, mechanical, electronics, robotics or aircraft project. Identify the current phase and load only the skills needed next.
---

# Engineering entry point

1. Identify the project, requested outcome and revision. Look for existing files before creating anything. On resume, read the latest handoff, spine.yaml, progress.csv and relevant evidence where available. Continue at the first unresolved dependency for the requested scope. Recheck affected work if inputs changed. Never reset progress.
2. For new work, establish purpose, operating conditions, constraints, quantity and success criteria. Ask only for missing decisions that block the next step.
3. Preserve the existing phase system. For a new lifecycle use `robot-process` for robotics, otherwise `engineering-process`. Follow its phase map for requirements, hazards, architecture, sizing, drawings, BOM, manufacturing, verification and release. Add `aircraft-design` for aircraft, drones and VTOL integration, not a second lifecycle. For a focused task, check prerequisites and go straight to its specialist.

## Load only when needed

Prefer workspace specialists for execution while keeping phase deliverables:

- Mechanical CAD and fit: `part-design`.
- Boards and schematics: `pcb-electronics-design`. Physical harnesses: `wiring-design`.
- Strength, deflection or buckling: `fea-simulation`. Antennas and links: `rf-em-simulation`.
- Airflow and loads: `aircraft-aerodynamics`. Trim, control and flight readiness: `aircraft-flight-dynamics`.
- Cost and assembly simplification before edits: `design-refinement`.
- Animated assembly guides: `build-it`. Viewer previews: `prototype`.
- Requested product media: `engineering-render`, `engineering-video` or `engineering-web-gif`.

Load the selected skill before acting. Use `design-review` before reusing results, claiming completion or handing off for manufacture. Report revision, checks, open issues and the next skill and action. Never treat a preview as validation.
