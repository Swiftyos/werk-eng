# Rev B enclosed openEMS — standalone screening, not hardware validation

Cases generated fresh on 2027-01-01 from the Rev B working tree (280cce7 + edits). No other run's solution reused. From workspace root run python3 -B projects/sat_rx_usbc/evidence/rf-revb-20270101T161544Z/check.py to verify manifests, summary identity, XML, decay, point impedance, grid and numerical limits. Nonzero indicates failure or missing required evidence. Each command.txt gives preview and solve commands; use a new directory and new input manifest for repeats. No viewer or adapter results updated.

## Preflight and assumptions

- Current PCB and spec: 65×65×1.6 mm, two-layer, core 1.53 mm; patch 41.55 mm square centred (32.5,32.5), probe (41.2,32.5), shield land centre (44.7,32.5). Ground inset 0.55 mm. 50 Ω Z port spans 14.035 to 15.565 mm. Verify real feed independently: no probe PTH, antipad, finite copper loss, mask or braid solder geometry in field model.
- CadQuery STEP solid bounds read back (mm, Z up). Board Z14…15.6, visual copper overlay XY11.725…53.275, Z15.60…15.61; solver uses upper substrate face not overlay, 8.435 mm below lid. Tray and lid XY −14…212, −14…79, Z0…24 and 24…28. NESDR X96…166, Y22.5…42.5, Z5.5…19.5; SMA X76…96. Braid starts X43.7; jacket starts X46.7. PEC box proxy extends to SMA and bonds along its overlap with ground, unlike insulated cable. Unmodeled covers, cutouts, mounting hardware, pad details and USB cable can alter response. Nominal dry PC εr3 tanδ0.01 and FR4 εr4.3 tanδ0.02, not characterized material samples.
- PML_6, 1/3-edge rule, nominal 0.84 mm edge cells and 3 in core, refined 0.70 mm and 4; boundary-only 45 vs 30 mm clear air before PML. 1 MHz sampled sweep. Target S11 ≤ −10 dB at 1694 MHz and minimum within ±5 MHz. Numerical limits: ≤2 MHz resonance, ≤1 dB S11, ≤0.02 absolute efficiency, ≤0.25 dB each gain, energy ≤−70 dB. Peak and +Z are *realized* total gain at target, not interchangeable. No polarization, bare/enclosed difference or system SNR claim.

## Results — HOLD for convergence

| Case | Minimum MHz | Minimum dB | S11 at 1694 dB | VSWR | Efficiency | Peak dBi | +Z dBi |
|---|---:|---:|---:|---:|---:|---:|---:|
| nominal | 1697 | -22.27 | -19.81 | 1.23 | 0.3878 | 1.36 | -0.69 |
| refined | 1700 | -22.59 | -16.72 | 1.34 | 0.3853 | 1.23 | -0.87 |

Both completed runs satisfy target-frequency match and reached −70 dB decay. Refined minimum at 1700 MHz misses the ±5 MHz target by 1 MHz. Mesh shift 3 MHz and target S11 change 3.09 dB both fail. Efficiency, peak and +Z deltas 0.00243, 0.120 dB and 0.179 dB respectively pass. Pattern maximum at θ20°, φ180°, not +Z. Numerical spherical mean of realized linear gain agrees with radiated/incident within 0.00004 in each case. Do not release on these screens. Improve grid around launch/return, model actual braid contact, check finer mesh and boundary distance, characterize materials and verify enclosed VNA and radiation performance before link use.

Boundary case was stopped early because it could not reach decay under the wall-clock limit. No solution used. Finer (1.4×) preflight only. Both remain unverified.
