---
name: robot-pilot
description: For robotics projects only. Evaluate a limited pilot build and production process readiness.
---
# 15. Evaluate a limited pilot build and production process readiness.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** Reviewed candidate package, tests.csv, issues.csv, control-plan.csv and authorized pilot scope.

## Procedure

1. Agree pilot quantity, representative materials, tooling, operators, inspection plan and exit criteria with manufacturing and quality. Keep pilot authorization separate from volume release.
2. Collect first article report, completed travelers, lot traceability, cycle times, scrap, rework, supplier deviations and end-of-line results. Calculate first pass yield = units passing without rework / units entering. Report counts; small samples do not prove capability.
3. Compare actual costs and times to targets. Resolve deviations through change control, repeat affected inspections and tests. Check packaging, shipping, service spares, labeling and field-return handling.

**Robotics check:** Track calibration spread, backlash, joint friction, harness damage and end-of-line motion failures by serial number.

## Save in the revision folder

- pilot.md — Authorization reference, lot range, build configuration, evidence paths, yield arithmetic, cost, findings, corrective actions and disposition.

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Manufacturing and quality reviewers accept reproducibility and closure evidence. A prototype alone cannot pass.

Record status and evidence in progress.csv. Next: robot-release after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
