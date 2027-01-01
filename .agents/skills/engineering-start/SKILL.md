---
name: engineering-start
description: Required first step when starting, resuming or taking over any hardware, mechanical, electronics, robotics or aircraft project. Identify the current phase and load only the skills needed next.
---

# Engineering entry point

1. Identify the project, requested outcome and revision. Look for existing files before creating anything. On resume, read the latest handoff, spine.yaml, progress.csv and relevant evidence where available. Continue at the first unresolved dependency for the requested scope. Recheck affected work if inputs changed. Never reset progress.
2. For new work, establish purpose, operating conditions, constraints, quantity and success criteria. Ask only for missing decisions that block the next step.
3. Use `projects/<name>/` for new 3D Build work. For a full revision, use `python3 scripts/project/project.py init projects/<name>/A` from the toolkit root only for a new folder. Use `check` instead of `init` to resume a tracked revision. Progress IDs are record labels, not skills. For focused tasks, check prerequisites and go directly to the specialist. For robotics, check link frames, actuator loads, travel limits and safe stop behavior. For aircraft, drones and VTOL, load `aircraft-design`.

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
