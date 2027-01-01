---
name: robot-drawings
description: For robotics projects only. Prepare manufacturing blueprints, detail drawings and exploded assembly drawings.
---
# 9. Prepare manufacturing blueprints, detail drawings and exploded assembly drawings.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** cad.md, interfaces.csv, standards.csv, supplier process limits and assembly tree.

## Procedure

1. Select one agreed drawing convention. Set projection symbol, units, scale, sheet, part ID, revision, material, treatment, finish and tolerance basis. Flag dimensions controlled by model vs drawing. Never mix ISO and ASME defaults silently.
2. In FreeCAD TechDraw add orthogonal, section and detail views. Dimension functional features from inspectable datums. Specify hole and thread depths, fits, edge conditions and critical tolerances with measurement method. Avoid redundant closed chains. Check limits against mating parts.
3. Create exploded and installed assembly views, numbered balloons keyed to BOM items, orientation, fastener and locking notes. Export vector PDFs plus STEP and any required 1:1 DXF profiles. Reopen, check title blocks, scale, linework, fonts, missing dimensions and readable print size.

**Robotics check:** Show joint zero, positive direction, hard-stop alignment, cable routing and calibration references. Distinguish service pose from operating pose.

## Save in the revision folder

- drawings.csv — drawing_id,part_id,revision,sheet,convention,native_path,pdf_path,model_path,critical_features,inspection_method,reviewer,status

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** A second person can make and inspect each part without guessing. Reconcile all balloons after BOM creation.

Record status and evidence in progress.csv. Next: robot-bom after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
