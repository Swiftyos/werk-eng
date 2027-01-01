---
name: robot-dfm
description: For robotics projects only. Review manufacturability, assembly access, yield and quality planning before CAM.
---
# 11. Review manufacturability, assembly access, yield and quality planning before CAM.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** drawings.csv, bom.csv, hazards.csv, volume and actual shop capabilities.

## Procedure

1. Choose route per part for prototype and production. Ask supplier for limits, tooling and inspection capability. Review stock, setups, internal radii, thin walls, distortion, support removal, grain/layer orientation, finish allowance and datum transfer where applicable.
2. Walk assembly in order. Check tool clearance, common fasteners, keyed connectors, fixture access, service replacement and error-proofing. Estimate cycle, setup, yield and cost; compare with targets.
3. Map each critical characteristic to operation, gauge, frequency, acceptance limit and failure reaction. Review failure modes with operator and quality owner. Route changes back to drawings and BOM.

**Robotics check:** Plan fixture access for bearing alignment, preload, backlash inspection and encoder indexing before closing each joint.

## Save in the revision folder

- route.csv — part_id,revision,op,process,setup,fixture,capability,cycle_time,owner,status
- control-plan.csv — feature_id,part_id,op,source_limit,method,gauge,frequency,reaction,owner

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Shop confirms feasibility and quality reviewer accepts the plan. No unmeasurable critical features.

Record status and evidence in progress.csv. Next: robot-cam after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
