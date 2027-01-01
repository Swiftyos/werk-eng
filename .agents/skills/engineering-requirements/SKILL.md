---
name: engineering-requirements
description: Write measurable product requirements and a verification matrix.
---
# 2. Write measurable product requirements and a verification matrix.

Read ../engineering-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** brief.md and owner decisions.

## Procedure

1. Give each requirement one stable REQ ID, source and shall statement. State conditions, limit, unit, tolerance and test method. Avoid words like fast or durable without numbers.
2. Cover function, loads, dimensions, duty and life, energy if applicable, environment, accessibility, safety, service, target cost at volume and end of life. Mark unconfirmed targets TBD.
3. Plan inspection, analysis, demonstration or test and identify equipment and acceptance rule before design. Example only: under a 100 N centre load on a 500 mm simply supported span, deflection ≤ 2 mm after 60 s.

## Save in the revision folder

- requirements.csv — id,source,shall,conditions,limit,unit,method,owner,status

Use matching templates in ../engineering-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Each need maps to a measurable requirement. Owner confirms limits; no unresolved critical target.

Record status and evidence in progress.csv. Next: engineering-standards after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
