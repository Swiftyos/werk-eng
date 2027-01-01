---
name: engineering-architecture
description: Partition a product into functional subsystems, define interfaces and set engineering budgets.
---
# 4. Partition a product into functional subsystems, define interfaces and set engineering budgets.

Read ../engineering-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** requirements.csv, hazards.csv and brief.md.

## Procedure

1. Draw a labeled block diagram in the deliverable. Trace relevant loads, materials, energy, information and protective functions during use, storage, transport, failure and service.
2. Assign stable assembly and part numbers. For each mating pair specify mounting pattern, reference frame, clearances, electrical limits, pin numbering/view, protocol, timing, ownership and safe state as relevant.
3. Allocate relevant budgets, e.g. mass, envelope, pressure drop, heat, energy, tolerance and recurring cost. Sum in compatible units under explicit simultaneous load cases. Show remaining margin and sign of each overrun.

## Save in the revision folder

- architecture.md — Subsystem tree, state transitions, budgets, assumptions and decisions.
- interfaces.csv — id,side_a,side_b,type,limits,frame_or_pinout,safe_state,owner,revision,status

Use matching templates in ../engineering-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Each interface has two agreeing sides and an owner. Resolve negative margins before component selection.

Record status and evidence in progress.csv. Next: engineering-sizing after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
