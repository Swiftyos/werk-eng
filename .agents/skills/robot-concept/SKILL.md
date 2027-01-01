---
name: robot-concept
description: For robotics projects only. Turn a robot idea into a concept brief and compare feasible designs.
---
# 1. Turn a robot idea into a concept brief and compare feasible designs.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** User request; ask for mission, people nearby, environment, constraints and intended quantity.

## Procedure

1. Describe one normal use cycle and one foreseeable misuse. Separate customer statements from guesses.
2. Compare at least two mechanisms and a buy/reuse option against cost, mass, fabrication access, service and hazards. Eliminate hard failures before scoring. Show the tradeoff that could reverse the choice.
3. Identify the cheapest safe experiment for the largest unknown. Record who chooses and why; do not commit purchases.

**Robotics check:** Compare reach or mobility, payload, autonomy and human proximity. Define who takes control after a fault.

## Save in the revision folder

- brief.md — Mission, boundaries, exclusions, options, decision, unknowns and experiment with pass criterion.

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Owner has chosen a feasible direction. If requirements conflict, present the conflict instead of silently dropping one.

Record status and evidence in progress.csv. Next: robot-requirements after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
