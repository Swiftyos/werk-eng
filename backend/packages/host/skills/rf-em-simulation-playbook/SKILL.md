---
name: rf-em-simulation-playbook
description: Standard playbook for RF, antenna, and electromagnetics verification using rf_network, antenna_analysis (NEC2), and electromagnetics (openEMS): link budget and receiver cascade, free-space radiation, enclosure/PCB detuning, and mechanical RF keep-out gates.
---

Follow this playbook whenever a project includes wireless transmitters, receivers, antennas, RF shields, or EMI-sensitive enclosures.

## Three-tier RF / EM verification workflow

1. **Tier 1 — System & link budget gate (`rf_network`, native Python)**
   - Run at Gate 0 before freezing mechanical or PCB dimensions.
   - Compute Friis free-space / path-loss link budget, EIRP, received power, receiver cascade (gain, noise figure, sensitivity, IIP3), SNR, and link margin across operating frequency and range.
   - Validate Touchstone S-parameter blocks (`S11` return loss, `S21` insertion loss) for matching networks, filters, and switches.
   - Record quantitative pass/fail requirements on the RF subsystem node in `spine.yaml`.

2. **Tier 2 — Antenna radiation & matching (`antenna_analysis`, NEC2)**
   - Model the radiating element geometry and ground reference in NEC2 to evaluate resonant frequency, feedpoint impedance (`R + jX`), `VSWR`, return loss (`S11` in dB), peak gain (`dBi`), radiation efficiency, and azimuth/elevation patterns.
   - Verify feedpoint impedance is tunable to `50 Ω` with realistic lumped component values (`pi`/`T` network) and sufficient fractional bandwidth across the target band.

3. **Tier 3 — 3D enclosure & PCB detuning (`electromagnetics`, openEMS FDTD)**
   - Simulate the antenna together with the real PCB ground plane, dielectric enclosure walls, nearby battery/shield cans, and conductive fasteners.
   - Quantify frequency detuning (`Δf`), loaded `S11` degradation, radiation-pattern nulls, and near-field coupling/shielding effectiveness.
   - Iterate antenna keep-out clearance, wall dielectric thickness, or matching network values until loaded `S11` and link margin meet `spine.yaml` requirements.

## Cross-domain co-verification

- Register every antenna keep-out bounding volume in `geometry_check` (`rf_keepout_zones`, allowing only the antenna element itself) so mechanical or battery edits fail automatically on intrusion.
- Inspect Blender multi-angle and cutaway renders (`modeling` adapter with `mode: "milestone"` or `mode: "cutaway"`) through the antenna region to confirm physical clearance, connector routing, and absence of unintended metallic overlap.
- Never claim wireless range or regulatory compliance from free-space calculations alone when conductive parts sit within `lambda / 4` of the radiator; back it with openEMS detuning evidence in `runs/`.
