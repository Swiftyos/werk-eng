---
name: design-refinement
description: Refine hardware by eliminating whole manufacturing processes before optimising individual parts, cost and assembly effort. Rank DFM/DFA alternatives for the project's quantity and workshop without editing the design.
---

# Design refinement

Run on request, or before detailing a selected concept when simplification is a goal. This is an advisory comparison, not permission to change sources, buy, build or release. Work in chat and a temporary directory unless asked to save a report. No viewer changes.

## Set the comparison

1. Identify project, revision including edits, and scope. Read existing project decisions, requirements, hazards, BOM, purchasing records, drawings, process route and build guide where present. Use `design-review` for evidence and applicable discipline checks. Flag stale or conflicting inputs. Keep performance, safety, interfaces, inspection and service requirements fixed.
2. Reuse this project's settings, never another project's. Ask together for consequential gaps: build quantity, shop/tools and skills, permitted outsourcing, priority (cost, ease or BOM), budget, currency and labour valuation. Offer one-off, batch or custom quantities. Use zero labour rate only for an explicit cash-only comparison; still show time. Record constraints and assumptions with the result. If unknown, present conditional scenarios or qualitative findings, not invented precision.
3. Flatten one assembly variant. Multiply nested quantities, consolidate by verified interchangeable part/spec and revision, retain source IDs and references. Exclude DNP, integral features, suppressed variants and duplicate representations. Don't count both a purchased assembly and its contents. Separate installed pieces from spares, stock and packs. Reconcile `.build.json` against actual sources: animation durations are not work times. Keep bulk stock, consumables and outside services in separate process fees if not countable pieces.

## Look for whole processes to remove first

Before counting screws, map each subsystem from purchased inputs to finished assembly. Identify each distinct manufacturing route the project must arrange, who performs it, the parts keeping it necessary, setup/tooling, skills, supplier minimums, lead time, inspection and rework. Highlight processes used by just one part or subassembly.

1. For each high-burden route, ask what would remove the need for it. Compare a standard purchased module, integrating the feature into an existing process, changing the architecture or using prefinished stock. Include at least one credible process-removal option alongside incremental improvements, or explain why none qualifies.
2. Count a process as eliminated only when its last required operation disappears across the scope. Outsourcing the same custom job transfers it, not eliminates it. Buying a standard module can remove a custom build from project scope; include incoming checks, adaptation, vendor dependency and qualification. Name any new processes and any remaining shared work.
3. Example: replacing a custom USB board may remove custom component assembly, but not PCB fabrication if an antenna board still needs it. Confirm connector fit, power, protection and streaming before treating the replacement as viable. Retain system tests even when a supplier tests a module.
4. Compare one-time engineering, fixtures and qualification separately from recurring work. Show the batch trade-off at the requested volume. Never infer cheaper, faster or safer from fewer processes alone.

## Find changes

Walk procurement, fabrication, assembly, inspection and repair in order. Identify the dominant cost lines and the hardest operations with specific part or step IDs. Compare keeping the baseline with at least two distinct options when credible. Use a low-disruption change as a control against the process-level alternatives.

- Standardize fastener lengths, drives, connector families, stock thickness or component values only after checking engagement, bottoming, access, ratings, tolerance, footprint and approved substitutes.
- Compare common or reversible parts, tabs and locating features, one-sided access, fewer fixtures, fewer setups, mistake-proof connections and simpler inspection. Check tool paths, insertion sequence and replacement access.
- Compare making, buying, outsourcing and integration. Include tooling, shipping, scrap, support removal, finishing, rework and test where material. Check shop-specific limits, lead time and single-source risk. Fewer pieces can increase print failure cost, repair time or tolerance risk.
- State the mechanism and downside for each change. Reject known violations; hold unresolved critical constraints out of the ranking. Never remove protective features, margin or tests to improve a score. Compare combined changes as a fresh option, never add overlapping savings.

## Calculate

Use `example.json` as a schema, not as project data. Prepare a temporary JSON from the reconciled records. Keep a source/assumption ledger in the review keyed by part and operation. Run from the workspace root:

```sh
python3 .agents/skills/design-refinement/scripts/compare.py /path/to/review.json
```

- `units` is positive batch size. `budget` optional, batch total. One currency. `catalog` keys are canonical parts. `price` per piece at applicable order tier, `stock` available pieces (default 0), `pack` order multiple and `moq` minimum pieces (default 1 each). Order only positive shortages, round up after MOQ. Stock has zero incremental cash cost. Reprice when order tiers change.
- `baseline.parts` counts per assembly, whole pieces. `operations` maps IDs to tool/skill requirements matching `available`, hands-on setup minutes once per batch, minutes per unit, `special` for difficult or high-risk operations (define consistently), and `fee` for additional batch cost excluding labour and catalog lines. Use explicit zero for no fee. Include equipment time as fees if appropriate. Do not double-charge outsourced labour. For uncertain time, use documented ranges and run both ends or stay qualitative.
- Tag every operation with `process`: a stable manufacturing family name shared across all parts and options, or explicit null for non-manufacturing work such as sorting or qualification. Keep those tasks in time and cost. Do not split a family by vendor, part ID or step. For older inputs without tags, process counts are unknown and ease uses the previous criteria. Never claim a process saving from incomplete coverage.
- Options independently override baseline quantities (0 removes) and replace entire named operations (`null` removes). `blocked_by` inherits unless replaced with the full remaining list; justify clearing each constraint. Tool availability and budget are rechecked. Omitted or null price on an order or fee leaves cost unknown. Never compare partial totals as savings.
- `cost` sorts by batch cost, minutes, unique parts then pieces. `bom` sorts by unique parts, pieces, cost then minutes. `ease` sorts by fewest distinct manufacturing processes first, then special operation count, positive setups, minutes, unique parts then cost. These are ordered comparisons, not weighted scores. Exact ties are ties. Incomplete eligible costs disable cost ranking or remove the cost tie-breaker. A blocked baseline remains a reference only. Check order math manually on the largest driver. Rerun credible quantity or price bounds when the winner could flip; update fees and quotes for each run.

## Return a decision

Lead with the best supported option, including keep-as-is or no clear winner. Give the scope, quantity, shop, currency, priority and exclusions. First show processes removed, transferred, introduced and retained, and the resulting change in equipment, suppliers and verification. Flag the best process-saving option even when the chosen cost or BOM priority favours another. Show baseline and ranked alternatives side by side: unique items / pieces per unit, order lines, batch and per-unit cost, savings, labour minutes, setups, difficult operations and required tools. Separate blocked alternatives and why. Distinguish quoted, calculated, estimated and missing values. Cite source paths, identifiers and dates.

For each recommendation name the exact proposed substitution or operation change, trade-off, confidence and next verification against an acceptance limit. Identify affected drawings, BOM lines and tests to reopen if selected. Do not claim fit, savings or production readiness from arithmetic alone. Stop before implementation and ask which change to pursue if needed.
