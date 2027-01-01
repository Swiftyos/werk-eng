---
name: robot-bom
description: For robotics projects only. Create a hierarchical engineering BOM, production BOM and costed procurement list.
---
# 10. Create a hierarchical engineering BOM, production BOM and costed procurement list.

Read ../robot-process/SKILL.md first. Use one project and revision. For a standalone request, check the actual prerequisites rather than assuming earlier phases passed.

**Inputs:** Assembly tree, drawings.csv, CAD quantities, electronics.md if applicable, vendor quotes and batch size.

## Procedure

1. Keep one row per parent/item/variant. Match part IDs, revisions, assembly balloons and populated board references. Include hardware, harnesses, finishes, labels, consumables, packing and test accessories. Separate make, buy, phantom and do-not-fit items.
2. Expand from top quantity through each parent, multiplying along each path and summing shared parts. Example: 3 robots × 2 wheels × 4 screws = 24 screws before spares. Reject cycles, missing children, duplicate items and unit conflicts. Do not count purchased assemblies and their internal parts twice.
3. Separate engineering quantities from production losses, stock, minimums and pack rounding. Record MPN, approved alternates, supplier, quote date, currency and lead time. Calculate lot cost and cost per good unit including labor, testing, scrap, freight and tooling separately. Never treat unknown cost as zero.

**Robotics check:** Match actuator, reducer, encoder, brake and harness variants to each axis. Include mating connectors and calibration fixtures.

## Save in the revision folder

- bom.csv — parent,item,part_id,revision,description,variant,make_buy,qty_per,unit,refs,drawing_or_spec
- buy.csv — part_id,revision,mpn,alternate,supplier,quote_date,currency,unit_cost,required,stock,allowance,moq,pack,order_qty,extended_cost,lead_time,status

Use matching templates in ../robot-process/templates/. Link native files and raw evidence, not just screenshots. If a tool is unavailable, save the plan and mark the affected check NOT RUN.

**Review gate:** Reconcile one build manually to CAD, PCB and drawings. Resolve unapproved substitutions and sourcing gaps before release. No ordering.

Record status and evidence in progress.csv. Next: robot-dfm after review. If blocked, name the missing decision or evidence and ask one specific question. Never claim a human approval.
