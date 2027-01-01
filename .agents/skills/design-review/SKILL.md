---
name: design-review
description: Shared acceptance gate for engineering design, CAD, electronics, solver results, 3D Build previews and manufacturing handoff. Use before reporting completion or reusing a saved result.
---

# Shared design review

Apply this gate to the revision being delivered, not just the last successful build. Start by identifying the requested scope, source revision (including local edits), interfaces affected, requirements, tolerances and intended process. Set acceptance limits before testing. If a limit is unknown, record the measurement and leave acceptance open. Use the relevant specialist skill for the detailed procedure.

For aircraft, drone or VTOL work, start with `aircraft-design` for integration, `aircraft-aerodynamics` for CFD or GPU refinement, or `aircraft-flight-dynamics` for trim and control. On a scope change from appearance to function, reopen requirements and integration checks. A previously successful preview does not qualify as an installed system.

For cost-down, BOM reduction or easier fabrication and assembly, use `design-refinement` to compare options before changing the baseline.

## Shortest path to a working design

1. Trace one complete use case from input to output using real part data. Check frequency, conversion stages, bandwidth, power, clocks, firmware and host support before layout. Identify placeholders and missing service, environment or process decisions together. Ask once for consequential choices; continue independent checks.
2. Test the cheapest failure modes first. For paired KiCad files run `python3 .agents/skills/design-review/scripts/check_kicad.py path/to/board.kicad_pcb` from the workspace root. Exit 0: no reported findings, not release approval; 1: inspect grouped findings and retained JSON; 2: incomplete. Review ignored rules separately. Check fastener sections, mating envelopes and hand budgets before detailed solves.
3. Fix root causes in authoritative sources, regenerate dependent outputs together and rerun the failed checks first. Reuse only unchanged verified inputs. Recheck all six areas on the final revision. Never flatten warnings, relax requirements or replace a missing stage with a proxy to obtain a pass.

## Six checks

1. **Electrical correctness.** Compare exact part numbers and revisions with manufacturer drawings, symbols, exported pin nets, land patterns and assembly models. Check actual routed pairs and returns against the stackup. Require zero ERC/DRC errors, unconnected items and parity issues. Inspect warnings, exclusions and footprint deviations. Check harness mapping and ratings. Passing rules does not prove function.
2. **Mechanical correctness.** Measure the exported assembly in a common frame. Check board seating, asymmetric landmarks, component heights and moving interfaces. Sweep insertion, use and removal with tolerance extremes, tools, strain relief and cable bend radius. Distinguish intended contact from clashes. Record minimum gaps and limiting parts. Proxy envelopes support only conditional claims.
3. **Manufacturability and assembly.** Check process-specific wall, web, edge, hole, mask and tooling limits against supplier capabilities. Walk the build and service sequence, including fastener engagement, access and inspection. Identify unsupported dimensions or assembly steps before recommending fabrication.
4. **Simulation validity.** Check input freshness below, coordinate mapping, units, material sources, excitation/loads, restraints, convergence and a physical sanity check. Record assumptions, run IDs and margins against requirements. Revalidate affected downstream studies after revisions. A successful exit or plausible plot is insufficient.
5. **Visual quality.** Inspect the actual regenerated assembly, exploded view, connector close-ups and relevant drawings in 3D Build. Look for floating parts, exposed internals, rough openings, misaligned seams, clipped labels and stale overlays. Check fit and zoom in both themes for UI changes. Confirm apparent issues against geometry before changing hardware.
6. **Release readiness.** Match source, BOM, fabrication files, CAD, viewer assets and evidence to one revision. Separate verified calculations, nominal fit, tolerance analysis and physical tests. List unresolved assumptions and required bench or first-article checks. Do not authorize production or publish deliverables on the strength of this checklist.

## Result freshness

Before a solve, identify its actual dependencies, including source geometry AND solver-ready geometry, generator scripts, stackup, material data, electrical models, solver settings and upstream results. Include a file recording tool versions, command-line parameters and case conditions if not already captured. Use explicit file paths relative to the workspace root; do not include mutable logs. Check that the solver actually consumed these inputs. Add new dependencies to the next run; the checker cannot discover them.

Run the following from the workspace root. Substitute a unique, writable evidence path per case/run outside solver-managed outputs. Never overwrite an old baseline or snapshot today's files as evidence of a historical solve.

```sh
checker=.agents/skills/design-review/scripts/check_inputs.py
python3 "$checker" record "$manifest" "$geometry" "$materials" "$case" "$solver_script"
# Run the solver, then check again before interpreting or displaying saved results.
python3 "$checker" check "$manifest"
```

Run `check` after solving, after edits and before reusing results. Exit 0 means recorded file bytes match, not that the model is valid. Exit 1 means changed or missing inputs; exit 2 means unverifiable evidence. Treat a changed dependency set, missing baseline, mismatched result/run ID or unknown tool version as unverified even if files match. Mark affected results **stale** or **unverified** in the review, preserve prior evidence and rerun affected cases with new manifests before claiming current performance. The helper is invoked by the agent, not a viewer background service.

## Solver results in 3D Build

- Check what each solver actually consumes. Trace one edited input from the side panel through validation, command and raw output to the archived result, plot and model. Verify the run ID changes, unrelated settings survive, and a failed run cannot relabel old data. Test stale or tampered evidence. A changed label or animation is not a rerun.
- Use saved backend data only. Check units, coordinates, sample identity and masks against raw values. Show unsupported regions as missing. Distinguish measured, computed and assumed data, and separate isolated component results from installed behavior. Keep plots, editable inputs and rerun state in the results panel for this viewer. Do not synthesize whole-model fields from lumped outputs.
- Check the installed viewer, not only compiled assets. Confirm the correct project, guide, study tabs, plot cursors and error behavior. Separate command success, numerical agreement, physical validation and performance timing. When adding a study, inspect the study registry, expected counts, runner registration and tests together; do not bypass source validation.

## Decision and evidence

For each check record `area | status | requirement | measured result and units | evidence path/run ID | next action`. Use **pass**, **fail**, **unverified** or **not applicable** with a scope reason. A skipped applicable test is unverified, not a pass. Fix failures and repeat affected checks including downstream ones. Do not weaken criteria to get a pass.

Report the requested outcome first, then key evidence and blockers. A scoped fix or preview can be complete while hardware release remains on hold. Do not launch unrelated expensive solves for a UI-only change. For release, hold if any required item fails or lacks evidence; identify the next check needed to clear it.
