---
name: robot-sizing
description: For robotics projects only. Size robot actuators, drives, power and structural loads before detailed design.
---
# 5. Size robot actuators, drives, power and structural loads before detailed design.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** architecture.md, interfaces.csv, requirements.csv and traceable vendor curves.

## Procedure

1. List load cases including link self-weight, acceleration, braking and credible jams. Draw the free body and define axes. Use SI internally. For a horizontal point load only, torque = m g r; 1 kg at 0.30 m gives about 2.94 N m before link weight or dynamics.
2. For a reduction G = motor speed/output speed, check motor speed = G × output speed and motoring torque ≈ load torque/(G × efficiency). Include inertia and losses separately without double counting. Compare peak duration and RMS duty against actual speed/thermal ratings, not stall torque.
3. Build a power and energy balance at voltage extremes, including conversion losses, inrush, regeneration, wire limits and derating. Document source, uncertainty and chosen margin for every limit. Independently check units and a bounding case.

**Robotics check:** Check holding and backdrive loads on loss of power and reflected inertia across joint configurations.

## Save in the revision folder

- sizing.md — REQ IDs, load cases, equations, numeric substitutions, source links, component candidates, rated vs demanded values, margins and model limits.

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Worst credible cases fit ratings or return to architecture. Missing curves are unknowns, not passes.

Record status and evidence in progress.csv. Next: robot-cad after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
