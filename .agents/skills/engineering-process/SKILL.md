---
name: engineering-process
description: Guide a small AI through a physical product or hardware project from idea to production review, or resume at the next incomplete phase.
---
# General engineering process

Start here for a new design or a handoff. Work on one phase at a time. The numbered order is a default, not permission to fabricate. For a focused task load the relevant sibling SKILL.md directly and check its inputs. Do not load all skills at once.

## Choose the route

Use this family for mechanical parts, furniture, fixtures, enclosures, tools, instruments, electronics and mixed hardware. For robots use robot-process instead. Keep the original route for existing progress.csv files; never mix phase prefixes. Shared media skills work on either route. Do not impose motors, electronics, software, motion or simulation on a passive design.

- Passive example: for a shelving bracket, define load, wall interface and allowable deflection. Check strength, fasteners, finish, tolerances and inspection. Propose electronics as NA with rationale; follow the review rule below.
- Electronic example: for a sensor box, check board keepouts, power, heat, ingress, connector access and mounting. Include electronics and consider outsourced fabrication instead of internal CNC.
- For a single task use just the matching phase with its inputs. For a full lifecycle mark scope explicitly; a one-off prototype is not production approval. Treat discipline-specific steps as conditional. If a prior phase is reviewed NA, cite that rationale in dependent work instead of inventing its files. For a real empty register (e.g. zero issues), document a scoped negative finding, reviewer and evidence; never fabricate an event.

## Start or resume

1. Identify project, revision, goal and current files. Read the actual progress.csv and evidence first. If absent, ask what the product must do, where, for whom and at what volume. Never invent market or risk class.
2. For a new baseline run from workspace root:    `python3 .agents/skills/engineering-process/project.py init hardware/example/A` (replace example/A). This creates empty templates, not results. For an existing folder, copy only missing templates; never overwrite prior evidence. Keep job files under the revision directory, not in the skill folders. Use a private location for confidential designs; don't put them on a served website.
3. Run `python3 .agents/skills/engineering-process/project.py check hardware/example/A` to find the next phase. Read the corresponding sibling, e.g. .agents/skills/engineering-cad/SKILL.md. Read references.md for standards. Use a preliminary BOM during CAD, then reconcile after drawings. Plan tests with requirements. Revisit safety at each gate.
4. Copy exact identifiers across records. Example chain (illustrative only): REQ-004 → HAZ-002 → ASM-010 / P-014 rev A → drawing D-014 → OP-020 → TEST-009 → raw file for serial S001. Use relative paths, explicit units, date, tool/version and source revision. One row per link if many-to-many.
5. Complete the procedure, inspect saved outputs and record the phase in progress.csv. Never use placeholders as facts. Distinguish measured, calculated, vendor-rated, assumed and unknown. Do not invent files, citations, approvals, machine settings or test results. No tool? Write a precise execution and inspection plan; report NOT RUN.
6. Use DRAFT, BLOCKED or REVIEW. Only record ACCEPTED from a real named reviewer with dated evidence covering the gate. NA needs a reviewed rationale (e.g. passive mechanism, no PCB). Do not skip requirements, risk or release. For ACCEPTED/NA use a local review record path in evidence. To avoid deadlock, acceptance is scoped to the next step: e.g. CAM may be accepted for offline review before operator prove-out; record deferred actions and close them before production. Release acceptance means dossier review only.
7. For any changed input, identify affected dependencies, reopen them as DRAFT and repeat checks. Fork a new revision for a frozen baseline. Never advance physical operations on unresolved safety issues. No purchasing, powering, machine operation, certification or production authorization. Escalate to qualified people. A file checker cannot establish safety.

## Route

| Step | Skill | Files |
|---|---|---|
| 1 | engineering-concept | brief.md |
| 2 | engineering-requirements | requirements.csv |
| 3 | engineering-standards | standards.csv, hazards.csv |
| 4 | engineering-architecture | architecture.md, interfaces.csv |
| 5 | engineering-sizing | sizing.md |
| 6 | engineering-cad | cad.md |
| 7 | engineering-electronics | electronics.md, wiring.csv |
| 8 | engineering-simulation | simulation.md |
| 9 | engineering-drawings | drawings.csv |
| 10 | engineering-bom | bom.csv, buy.csv |
| 11 | engineering-dfm | route.csv, control-plan.csv |
| 12 | engineering-cam | cam.csv |
| 13 | engineering-assembly | assembly.md, traveler.csv |
| 14 | engineering-verification | tests.csv, issues.csv |
| 15 | engineering-pilot | pilot.md |
| 16 | engineering-release | manifest.csv, release.md |

## Optional product media after CAD

Use only when requested. Start at any step with suitable inputs. This branch is not a fabrication gate and is not tracked by project.py. Keep media/notes.md with the source revision, paths, assumptions, settings, review results and next action. Recheck after CAD or motion changes.

- M1 engineering-render: CAD or mesh → studio PNG, annotated or exploded view.
- M2 engineering-video: render scene or existing footage → clean motion master and optional CRT teaser.
- M3 engineering-web-gif: selected video segment → size-limited looping GIF and static JPEG.

Mark concepts clearly. Check rights and confidentiality before distribution. Media is not engineering evidence. Never publish automatically.

## End every turn with a handoff

Phase and revision / files actually saved / checks run and outcomes / missing evidence or decision / next skill and one next action. Stop at the first unresolved gate. If only planning was requested, provide the plan without claiming completion.
