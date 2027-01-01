---
name: robot-cam
description: For robotics projects only. Prepare offline CNC CAM, additive print jobs or outsourced fabrication packs.
---
# 12. Prepare offline CNC CAM, additive print jobs or outsourced fabrication packs.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** Reviewed drawings, route.csv, control-plan.csv, actual machine, material, controller, fixture and tool data.

## Procedure

1. Branch by process. For CNC in FreeCAD CAM verify model revision, stock, setup orientation, work zero, units, holder and clamp geometry, tools, stickout, clearances, operation order and controller-specific post. Source cutting parameters from shop and tool data, never defaults by guess.
2. For printing in PrusaSlicer check printer profile, material, nozzle, layer direction vs load, supports, shrink fit and first article coupon. For outsourced jobs use supplier format and record version. Keep editable job, setup sheet and generated output separate.
3. Simulate stock removal or inspect sliced layers. Independently check posted output for units, bounds, offsets, rapids, collisions and controller compatibility. Record what the simulator cannot check. Require operator review, controlled prove-out and first article inspection before repeats.

**Robotics check:** Trace critical joint bores, shaft seats and mounting patterns to setup datums and post-machining inspection.

## Save in the revision folder

- cam.csv — part_id,revision,process,machine,material,setup_sheet,source_job,post_or_profile,output,simulation,operator_review,proveout,first_article,status

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Offline package reviewed for a specific machine. Missing setup or post blocks machine code. Never upload, start equipment or authorize a run.

Record status and evidence in progress.csv. Next: robot-assembly after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
