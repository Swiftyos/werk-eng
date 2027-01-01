# Rev C shared review · 2027-01-01 · HOLD

This supersedes Rev B below. The captive lead and split grommet were removed. Two boards connect through the SDR: the antenna feeds its SMA input and the internal USB-A plug mates to J2 on the new USB board. J1 is the exterior USB-C socket.

| Area | Status | Evidence, result and next action |
|---|---|---|
| Electrical | Pass (KiCad only) | Full severity ERC/DRC/parity and opens zero on both boards. See usb_interface/REVIEW.md. Verify footprint deviations, signal integrity, attach current and streaming. J2 is an internal captive connection only, not a user-facing downstream port. |
| Mechanical | Unverified | artifacts/latest/sat_rx_enclosure.step valid, 119 solids. No positive intersections above 0.00001 mm³ between mechanical parts and board solids. 4.2 mm lip setback. 13×7 and 15×9 mm centered grip boxes with 1 mm shoulder setback clear by 0.25 mm. Test tolerances, engagement, retention, tool access and assembly order. SDR, SMA and USB-A plug are provisional envelopes. |
| Manufacturing | Unverified | Check 0.55 mm local bezel, threaded insert fits, 4 x M2.5×5 interface screws, laminate, mask and slots. Separate usb_dust_cover.step is a concept, not a tested seal. No IP rating. |
| Simulation | Conditional DC only | power-20270101T165309573443Z/summary.json: 33 DC points, 4 logical flips. 196 mΩ gives 98 mV at 500 mA. See qualification below. [Rev C enclosed openEMS](rf-revc-20270101T165507Z/README.md): mesh and boundary comparisons pass, refined match −15.33 dB at 1694 MHz, resonance 1700 MHz fails ±5 MHz. Proxy launch and enclosure only. Hardware and SNR unverified. |
| Visual | Pass (inspection scope) | Inspected 50% explode (visual only, not assembly order), recessed socket and two populated KiCad exports. sat_rx_service.glb intentionally hides lid, lid fasteners, top pads and solder mask to show artwork; gold colour means copper visualization, not exposed finish. Use sat_rx_enclosure.glb for assembled geometry. |
| Release | Fail | Pending real receiver dimensions, cable and hardware qualification, environmental testing and closed RF and power margins. Do not fabricate from this review. |

### Rev C recheck: qualifying the hardware

- Retain 0.50 m USB 2.0 data lead; change 22 to 18 AWG equivalent power and return. At 60 °C the wire solver gives 23.62 mΩ loop. Require ≤26 mΩ wire plus ≤40 mΩ total Type-C contacts and terminations (10 mΩ per rail per end, aggregate). J2 ≤60 mΩ loop, PCB ≤70 mΩ including joints. These are procurement and test limits, not guaranteed component values. Four-wire measure under load, both ends flipped, hot and worn, excluding shield paths. Check the heavier cable grip and bend. No qualified cable selected.
- Original 155 mV; new wire with previous contacts still 138 mV. Only the specified low-resistance path passes DC, with 2 mV margin. Minimum DC 4.652 V. Extended pulse plateau for settling; 5/10 ns steps agree at 4.593 V minimum and 611 mA peak (assumed RLC). Not evidence of transient compliance. Verify actual inrush and host limits. All 12 power inputs matched. Incomplete diagnostic runs are not acceptance evidence.
- Run backend/.venv/bin/python projects/sat_rx_usbc/scripts/check_sdr_fit.py. The 70×20×14 mm proxy touches capture pads and SMA seat. 0.25 mm lateral clearance; ±0.30 mm shift overlaps tray by 11.65 mm³. A 12.1×4.6 mm gauge inserted 0.1 mm into J2 clears by 0.101 mm centered, touches at +0.30 mm Z. Not a full plug sweep. No connector-inclusive drawing found on [Nooelec SKU 100701](https://www.nooelec.com/store/nesdr-smart-sdr.html). Measure v5 body, fully seated J2 gap (assumed 3 mm), axis offsets, SMA shoulder and pad compression before freezing guides.

## Historical Rev B shared review · 2027-01-01 · HOLD

Working tree based on 280cce7, including local edits. Supersedes the original 115 mm placeholder board. See spine.yaml for acceptance criteria and electronics/study-selection.json for retired overlays. Standalone screens are not approved viewer results. Earlier candidate fingerprints are historical after geometry edits.

| Area | Status | Requirement and measurement | Evidence | Action |
|---|---|---|---|---|
| Electrical | Pass (PCB rules only) | Zero ERC, DRC, parity, unconnected findings, including warnings. 65 mm square passive board, 41.55 mm patch. Probe X41.2 and shield X44.7, Y32.5 mm. Active USB and RF conversion moved into the module. Custom USB trace checks no longer apply. | kicad-revb/*.json, electronics/sat_rx_spec.yaml | Inspect ignored library/courtyard checks, test continuity and isolation. Verify real adapter, tuner and Mac streaming. |
| Mechanical | Unverified | Valid 46-solid STEP, zero positive-volume intersections above 0.000001 mm³. M3×6 nominal insert engagement 4 mm at lid, 4.4 mm PCB, head seats 2 mm thick at lid. | artifacts/latest/sat_rx_enclosure.step and scripts/enclosure.py | Verify insert supplier hole, tolerance and torque, board stack, cable pull, assembly tool sweep and actual connector lengths. |
| Manufacturing | Unverified | Proposed machined UV-stabilized PC tray, 3 mm floor, 4 mm lid. Foam compression 2 to 1.5 mm nominal. | scripts/enclosure.py | Specify grade, cutter radii (including square entry corners), gasket joint, grommet compression/retention, feed termination and production controls. No IP claim. |
| Simulation | Fail | S11 at 1694 MHz −19.81/−16.72 dB passes −10. Mesh shift 3 MHz and 3.09 dB exceeds 2 MHz and 1 dB; refined resonance 1700 MHz outside ±5. Output SNR ≥8 dB unverified. Assumed USB loop 80 mV drop at 500 mA, transient peak 562 mA. | rf-revb-20270101T161544Z/README.md, power-20270101T160555683835Z/summary.json | Model real launch and return, refine, complete boundary and paired bare case, measure material, VNA, gain, module NF, SNR and current. No FEA or thermal qualification. |
| Visual | Pass (nominal exterior only) | 3D Build assembled, exploded and cable close-up. Solid conceals PCB, Transparent deliberately reveals internals. | artifacts/latest/sat_rx_enclosure.glb | Replace module, plug, seal and cable envelopes before detailed sign-off. |
| Release | Fail | No full supplier BOM, validated link, environmental or physical test evidence. | requirements.yaml | Hold procurement and fabrication approval. |

## Assembly trial required

Candidate [Nooelec NESDR SMArt v5 SKU 100701](https://www.nooelec.com/store/nesdr-smart-sdr.html) is specified for tuning through 1750 MHz. Confirm exact dimensions, current, usable bandwidth and [Mac driver support](https://www.nooelec.com/store/qs). Case body 226 × 93 × 28 mm excluding screw projection and captive lead. Module envelope 70 × 20 × 14 mm is an assumption. External USB-C host plug is beyond the cut cable in CAD. No external SMA test port or LED aperture.

Trial sequence: fit 12 inserts and lower pads, pass intact adapter through entry before fitting split seal, solder coax and check isolation, mate SMA and USB-A outside tray, lower module and board together, secure four PCB screws and saddle, check strain relief and service access. Seat gasket and top pads, progressively tighten eight lid screws to validated torque. Verify seals, cable removal, sheltered exposure and temperature before field use. Reverse for service. No physical trial yet.
