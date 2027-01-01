---
name: robot-release
description: For robotics projects only. Audit the production technical data pack and manage engineering changes.
---
# 16. Audit the production technical data pack and manage engineering changes.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** All scoped artifacts, approvals, pilot.md, issues.csv, standards.csv and customer delivery rules.

## Procedure

1. Freeze candidate revision. Inventory editable sources, neutral exports, drawings, BOMs, supplier specs, CAM, fixtures, firmware, calibration, assembly, tests, risk file, compliance evidence, labels, manuals, service and packaging. Separate public from restricted supplier files; check redistribution rights.
2. Resolve every file and revision, hash actual files with SHA-256, reopen a clean copy and reproduce one build path from BOM to final inspection. Exclude manifest from its own hash list. Check unresolved issues, deviations, signatures and approvals against this exact baseline.
3. Prepare disposition for named engineering, safety/compliance, manufacturing and quality authorities. Only humans authorize production. For changes issue an ECO with reason, affected IDs, old/new revision, stock disposition, effective serial, retest scope and approvals. Preserve prior baseline.

**Robotics check:** Freeze compatible firmware, controller settings, joint limits, calibration records, robot description and approved recovery procedure with the mechanical revision.

## Save in the revision folder

- manifest.csv — part_or_doc,revision,path,sha256,owner,approval_ref
- release.md — Scope, exclusions, trace audit, reproducibility, outstanding blockers, approval references, effectivity and change log.

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Report BLOCKED or READY FOR HUMAN REVIEW only. Never sign, certify, publish or initiate production.

Record status and evidence in progress.csv. Hand the candidate to the designated human authority. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
