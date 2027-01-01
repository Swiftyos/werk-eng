---
name: robot-architecture
description: For robotics projects only. Partition robotics hardware, define interfaces and set engineering budgets.
---
# 4. Partition robotics hardware, define interfaces and set engineering budgets.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** requirements.csv, hazards.csv and brief.md.

## Procedure

1. Draw a labeled block diagram in the deliverable. Trace power, motion, signals and protective functions through each state including startup and loss of power or communications.
2. Assign stable assembly and part numbers. For each mating pair specify mounting pattern, reference frame, clearances, electrical limits, pin numbering/view, protocol, timing, ownership and safe state as relevant.
3. Allocate mass, peak and average current, heat, latency and recurring cost. Sum in compatible units under explicit simultaneous load cases. Show remaining margin and sign of each overrun.

**Robotics check:** Map mechanical axes, frames, feedback loops, update rates, watchdogs and protective states independently of normal motion control.

## Save in the revision folder

- architecture.md — Subsystem tree, state transitions, budgets, assumptions and decisions.
- interfaces.csv — id,side_a,side_b,type,limits,frame_or_pinout,safe_state,owner,revision,status

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Each interface has two agreeing sides and an owner. Resolve negative margins before component selection.

Record status and evidence in progress.csv. Next: robot-sizing after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
