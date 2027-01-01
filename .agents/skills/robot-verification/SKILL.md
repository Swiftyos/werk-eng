---
name: robot-verification
description: For robotics projects only. Plan and evaluate prototype, first article and validation tests with traceability.
---
# 14. Plan and evaluate prototype, first article and validation tests with traceability.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** requirements.csv, hazards.csv, control-plan.csv, assembly.md and actual configuration.

## Procedure

1. Write test ID, requirement and hazard links, configuration, sample rationale, calibrated equipment, uncertainty, conditions, limits, abort criteria and approved safe method before testing. Distinguish design verification from intended-user validation.
2. Request qualified human execution with required safeguards. Capture raw files, serials, measured values and anomalies. Compare against the predeclared rule including uncertainty. Mark missing data NOT RUN, ambiguous results INCONCLUSIVE, never PASS.
3. Log failures with containment, root cause, change revision and repeat/regression tests. Retain failed evidence. Trace each requirement and control forward to a result and each result back to its source.

**Robotics check:** Plan reviewed tests for positioning, repeatability, controlled stops, power interruption, sensor faults and recovery. Never assume simulation proves protective performance.

## Save in the revision folder

- tests.csv — test_id,requirement_id,hazard_id,serial,revision,method,conditions,sample,limit,uncertainty,abort,raw_path,actual,result,reviewer
- issues.csv — issue_id,test_id,containment,cause,change,retest,owner,status

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Critical tests and intended-use checks passed on representative units with signed evidence. No unresolved safety failures.

Record status and evidence in progress.csv. Next: robot-pilot after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
