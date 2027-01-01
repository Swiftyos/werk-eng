---
name: robot-standards
description: For robotics projects only. Determine applicable standards, free references, product hazards and review obligations.
---
# 3. Determine applicable standards, free references, product hazards and review obligations.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** brief.md, requirements.csv, intended markets, workplace vs consumer use, supply date and product category.

## Procedure

1. Read references.md beside the robot-process skill. Separate law, contract, consensus standard, guidance and internal convention. Verify scope, edition, amendments, effective date and exact clause from an authorized copy. Log unavailable text as BLOCKED, never infer clauses.
2. Review transport, assembly, setup, normal operation, faults, unexpected restart, servicing and disposal. Consider crush zones, tip-over, heat, battery faults, stored energy, remote motion and loss of control. Record affected people, severity, likelihood and rationale before and after controls.
3. Prefer elimination or redesign, then protective measures, then instructions. For each hazard add a control requirement and test; identify competent reviewer. Revisit after every change, incident or failed test.

**Robotics check:** Classify industrial, mobile, service or other robot use before choosing standards. Evaluate human access during teaching, recovery and maintenance.

## Save in the revision folder

- standards.csv — id,market,kind,document,edition,source_url,access_date,scope,clause,requirement_id,evidence,owner,status
- hazards.csv — id,mode,person,hazard,initial_risk,control,requirement_id,test_id,residual_risk,reviewer,status

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Qualified reviewer confirms applicability and safe scope for the next activity. Missing mandatory evidence blocks release; unresolved serious risk blocks affected physical work.

Record status and evidence in progress.csv. Next: robot-architecture after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
