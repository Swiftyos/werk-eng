# Rev A enclosed RF screening — HOLD

Standalone openEMS, not an adapter run, viewer overlay or measurement. Run family rf-20270101T160646Z. From workspace root: python3 projects/sat_rx_usbc/evidence/rf-20270101T160646Z-decay/compare.py (expected exit 1 for nonconvergence). In each evidence folder see case.json, command.txt, manifest.json, preflight/openems_fdtd/model.xml and solve/solver.log. The native solver changes directory; summaries are under solve/openems_fdtd/openems-summary.json. No release or automatic link-budget use.

| Suffix | End energy dB | S11 minimum MHz / dB | S11 at 1694 MHz dB | VSWR | radiation efficiency | peak / +Z realized dBi |
|---|---:|---:|---:|---:|---:|---:|
| -decay | −71.77 | 1608 / −8.22 | −0.83 | 20.86 | 42.94% | −5.32 / −5.92 |
| -fine | −70.26 | 1637 / −8.82 | −1.68 | 10.35 | 43.54% | −2.62 / −3.24 |
| -air | −72.15 | 1608 / −8.75 | −0.79 | 22.05 | 40.27% | −5.78 / −6.26 |

Unsuffixed 18k-step trial rejected: cap before decay and non-passive sweep. Three longer runs passed power, grid and decay checks but all miss −10 dB at target and ±5 MHz resonance. 1.5× refinement shifts the S11 minimum 29 MHz (limit 2) and boresight 2.68 dB (limit 0.25). Increasing MUR padding 40→60 mm changes efficiency −0.02675 (absolute limit 0.02) and boresight −0.338 dB. Do not infer final tuning dimensions, gain or enclosure detuning.

Preflight confirmed feed +7 mm X relative to patch centre, ground inset 0.55 mm at Z14.035, patch at Z15.565, 8.435 mm model gap to lid, floating tuner to +X, mm Z-up. Housing from brief only. See case limits: omitted launch details, apertures and cables, nominal unverified dry plastics and laminate. No verified link inputs, polarization, usable tuner bandwidth or NF supplied here. Need noise + 8 dB at same input plane. Next: reconcile rebuilt CAD, model actual feed/return, improve edge mesh and boundaries, rerun paired bare/enclosed cases then test assembled hardware. Electrical implementation, mechanical fit, manufacturing and visual review outside screening scope. Release held.
