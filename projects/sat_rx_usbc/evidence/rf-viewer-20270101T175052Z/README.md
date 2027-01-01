# Rev C enclosed screen · tuning outside tolerance

Native eng-bench electromagnetics run 20270101T175116139317Z-1aa6cf9d. The requested viewer revision rev_20270101T172240658299Z_b88bd625 predated import of the on-disk Rev C spine. EngineeringService automatically synced it as rev_20270101T175116145532Z_27d2edf9. This run uses the selected sat_rx_enclosure.glb design, not the historical 115 mm board and metal tray. No retuning. The superseded EM run is not a baseline for performance comparisons.

Used the existing Rev C refined case with updated STEP provenance. The solver XML matched the prior refined mesh byte for byte; this does not validate omitted geometry. The 65 mm antenna board, probe x=41.2 mm, patch, lid z=24–28 mm and SDR envelope were checked against current sources. Rounded socket recess, cable, hardware, materials and ideal port limitations are documented in case.json. No claim for actual antenna, polarization, link budget, SNR or production readiness. Electrical, mechanical, manufacturing and assembly acceptance not reassessed.

15 input hashes matched after solve; staged case, solved XML, solver versions and run ID checked. Decay −73.47 dB after 41888 steps. Field 37 × 49 at 1694 MHz, integrated realized gain 0.43743 vs radiated/incident 0.43705. Power and impedance consistency checks passed. Viewer loaded this run in both themes. Numerical comparisons with fresh nominal and boundary runs not repeated.

Target S11 −15.33 dB passes ≤−10 dB; VSWR 1.413. Minimum −17.57 dB at 1700 MHz fails 1694 ±5 MHz. Review the launch and verify on hardware before tuning. Solver status succeeded, verification unverified.
