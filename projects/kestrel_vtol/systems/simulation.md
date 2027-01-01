# Kestrel systems S1 · DRAFT · concept screens only

Only dimensional requirements in ../spine.yaml; no supplied systems specification, part data, hazard cases, wiring or installed RF geometry. Models independent of CAD. Predicted nominal ESC supply 42–44 V; 5 V loads 4.8–5 V. Compare ngspice DC against high-voltage quadratic root (constant power converter), source current and load/loss balance within 1 mV, 1 mA, 0.01 W at each point. No time integration. Expect ~2.15 dBi PEC half-wave broadside gain (within 0.2 dB), ~94 dB free space loss at default (compare MHz/km formula within 0.01 dB); compare 21 vs 41 segments within 2 ohm complex impedance and 0.05 dB peak. Provisional screens only: 4.75 V minimum logic supply, −10 dB S11 and 10 dB link reserve. Not requirements or evidence of safe operation.

## Reproduction and evidence

Run python3 projects/kestrel_vtol/systems/run.py OUTPUT_DIR [BATTERY_V [ESC_A [FREQ_MHZ [RANGE_M]]]] with Python ≥3.10 (stdlib), ngspice 47 and nec2c 1.3.1 on PATH. Use a fresh existing absolute directory per run; filenames repeat. Evidence directories below have case.txt versions, power.cir, power.log, selected.dat, sweep.dat, band/coarse/fine.nec and corresponding .out/.log files, electronics.json and rf.json. Sibling *.inputs.json fingerprints include generator and decks. probe/ is parser development only.

Case | V/A each/MHz/m | ESC V | mesh ΔZ Ω / Δgain dB | S11 dB | reserve after 10 dB loss
---|---|---|---|---|---
nominal | 44.4/10/2440/500 | 43.025 | .776/.01 | −12.81 | 13.74 dB
low | 40/25/2400/2000 | 36.569 | .706/0 | −14.99 | 1.92 dB
high | 50.4/2/2480/10 | 50.121 | .922/0 | −10.27 | 47.40 dB

Simulation checks pass within numerical limits above; DC worst residual below 1 µW. At nominal broadside 2.15 dBi before mismatch, path loss 94.175 dB. Center-fed 1 V in free space, azimuth symmetry, horizon at θ=90°; ideal axial null can erase the link. Assumptions only: bandwidth 1 MHz, noise density −174 dBm/Hz, NF 6 dB, 10 dB required SNR. Validate receiver sensitivity, channel support, installed match and packet loss across orientations under interference. No installed field claim.

Electrical hardware unverified. Autopilot/GNSS/RX/camera 0.60/0.12/0.10/0.80 A sinks; fixed rail model explains invariant 4.871 V minimum. 5 mA buck bias. Low case predicts 392 W pack + trunk dissipation alone: resolve pack resistance, wire and fuse ratings and thermal limits before any powered test. Need real converter data and qualified load-step and undervoltage checks. Mechanical, assembly and visual checks not applicable to standalone circuit and wire calculations. Release held; no hardware qualification.
