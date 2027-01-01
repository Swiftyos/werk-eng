# Rev C enclosed antenna screen • HOLD

openEMS FDTD and near-to-far transform, 1694 MHz, 1 MHz sweep spacing. All cases met −70 dB decay. Each case includes inputs, commands, XML, solver log and full openems-summary.json. From workspace root: python3 -B projects/sat_rx_usbc/evidence/rf-revc-20270101T165507Z/check.py (expected nonzero: refined resonance). Use fresh directories to repeat.

| Case | Minimum MHz | S11 at target dB | VSWR | Efficiency % | Peak realized dBi | +Z realized dBi |
|---|---:|---:|---:|---:|---:|---:|
| Nominal |1699|−16.15|1.37|44.92|2.39|2.37|
| Refined |1700|−15.33|1.41|45.04|2.37|2.35|
| Extended boundary |1699|−16.13|1.37|44.95|2.39|2.37|

All meet −10 dB. Refined minimum exceeds the 1689–1699 MHz window. Refinement 1 to 1.2 shifts minimum 1 MHz and match 0.811 dB. Boundary air 30 to 45 mm shifts minimum 0 MHz and match 0.0145 dB. Both comparisons pass all five numerical limits (see checks.txt). Integrated realized gain and radiated/incident ratio differ by under 0.0004.

Screen only: dry assumed PC and FR4, PEC patch and inset ground, ideal port and simplified bonded coax, module and USB board/connector envelopes. See case.json for omissions and mesh snapping. No external cable, full launch, measured materials, bare comparison, polarization, field measurements or current link inputs. Do not attribute differences from Rev B to a single design change. Verify launch and dimensions before tuning; check enclosed VNA and gain on hardware. Not promoted to a validated viewer result.
