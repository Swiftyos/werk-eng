---
name: aircraft-design
description: Plan or resume aircraft, UAV, drone and VTOL design from a reference, CAD concept or flight-readiness request. Connect airframe, propulsion, avionics, wiring, RF, manufacture and validation before detailing geometry.
---

# Aircraft design and integration

Use as an aircraft overlay on the project's existing engineering process, not a second phase numbering system. For a narrow question jump to `aircraft-aerodynamics` or `aircraft-flight-dynamics`. Use `design-review` for evidence and release decisions.

## First ten minutes

1. Read the request, project spine, progress, current CAD/BOM, existing guides and last failed checks. State the decision: appearance, packaging, inert fit sample, simulation experiment, integrated prototype or readiness review. A reference image establishes appearance, **not** dimensions, mass or equipment. A rendering request does not require a full program.
2. On a scope change (especially “make it fly”), reopen requirements and hazards before extending the last successful demo. Ask together for material decisions: mission and payload, mass/size limits, hover and cruise durations, wind/altitude, reserve, hardware and frequency/region, fabrication process and printer envelope. Continue independent work. Label provisional values with source, range, affected decisions and replacement test. Never inherit another project's component ratings or acceptance thresholds.
3. For integrated work, copy `coverage.csv` into a **new** revision or merge missing rows into the existing register. Do not overwrite earlier evidence. Identify each decision, quantity and acceptance rule before solving. Give every applicable row a status, evidence and next check. Keep numerical checks distinct from hardware validation. Mark exclusions with a reason. A green solver exit must not turn the whole row green.

## Size and package before freezing the skin

- Establish one revision, units, datum, axes, stable part IDs and transformations across CAD, body, tunnel, inertial and viewer frames. Test a known length and asymmetric landmark. Reimport STEP and GLB. Check the total envelope and relative placements, not just individual valid solids.
- Make a mass and power ledger by part and mission segment. Include harness, fasteners, adhesives, avionics, payload and margin. Bound mass, CG and inertia, disk loading, thrust reserve at sagged voltage, wing loading, stall margin, energy including transition/landing reserve and heat rejection. Unknown propulsion maps or mass properties block performance claims. See `aircraft-flight-dynamics`.
- Lay out structure and packaging together: spars and joints, load paths to motor mounts and gear, hinged surfaces and actuators, removable pack, cooling and maintenance paths. Reserve cavities, connectors and ducts before skin lofts. Boolean section at each critical station. A transparent exterior or separate exploded harness is **not** a cavity.
- Run interference and tolerance sweeps in the same assembly: roots and tail seams, prop disks under deflection, ground clearance at pitch/roll, controls through full travel, hatch removal, battery insertion, plugs, strain relief, cable bends and service tools. Document exclusions and intentional contact pairs. Correct solids and rerun before claiming fit. Use `part-design` and `fea-simulation` for interfaces, hover/cruise/gust/landing loads, buckling, vibration and material/joint directionality as applicable.

## Trace the whole electrical path

Follow pack → isolation/protection → distribution → each ESC/motor and regulator → controller, sensors, actuators, GNSS, receiver and payload. Include returns, signal references, connectors, protocols, antenna feed and fail states. Use `pcb-electronics-design`, `wiring-design` and `rf-em-simulation` when applicable. For bought boards use exact envelopes and pinouts; do not invent internal PCB validation.

- Cross-check schematic nets, pin IDs, wiring schedule, CAD routes and solver branches. Derive resistance from actual length, conductor, temperature and contacts, or label lumped assumptions. Distinguish centerline, cut and service lengths. Check idle, simultaneous peak, sag, dropout, startup, heat, protection and failure cases. A DC sweep does not test transients; a thermal coupon does not establish vehicle cooling.
- Check installed antenna location, orientation and keepouts against conductive structure, wiring, motors and propellers. Separate isolated match/pattern and free-space link budget from installed detuning, interference, attitude nulls and measured packet loss. Feed actual losses back into thermal and endurance studies.

## Handoff

Use `build-it` to assign explicit categories early. Reconcile exterior and installation IDs against the BOM; do not count motors twice or buy cosmetic submeshes separately. Map segmented print jobs to original IDs. Inspect actual trays, assembly order, downloads and service access. Distinguish file generation, slicer checks, printed first article and integrated fit.

Use `aircraft-aerodynamics` for the force/moment data set, then `aircraft-flight-dynamics` for trim, control and envelope checks. Keep each model's applicability attached to its outputs. Propagate mass, layout, thermal, aerodynamic and controller changes through affected evidence. Report the earliest blocking interface, impact and next discriminating test. Hold release for unresolved loads, hazards, fit, hardware ratings or missing physical evidence. Never imply authority to energize or fly.

For a concrete failure analysis see `kestrel-review.md`. The example is historical, not a current qualification record.
