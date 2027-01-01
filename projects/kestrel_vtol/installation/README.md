# Kestrel • exposed installation / inert mockup only

Open `installation.glb` with adjacent `installation.glb.build.json`. Use `installation.step` for CAD in mm (+Y aft, Z up). From workspace root run `backend/.venv/bin/python -B projects/kestrel_vtol/installation/install.py` then `backend/.venv/bin/python -B projects/kestrel_vtol/installation/check.py`. The generator imports the exterior's motor and camera shapes at their native coordinates. Remaining structure is hidden, not hollowed. System details and terminals are dimensional concepts, not vendor parts or a purchasing BOM. The assumed pack is 94 × 240 × 85 mm; the orange bands index series groups, not actual cell construction.

## Interface map

- Nominal 12S 44.4 V (50.4 V at 4.2 V/cell). BAT → ISO main fuse/service break → BUS with six protected outputs (five drives + auxiliary). Positive red, return dark. Main connector has a keyed split shroud. ESCs 1–4: port front, port rear, starboard front, starboard rear. ESC 5: cruise. Separate PWM and reference per ESC; gold/blue/violet U/V/W to matching motor. Ground and reference bonds inside modules are not defined.
- BEC 12S → regulated 5 V → FC → RC receiver, GNSS and camera. TX/RX are crossed from FC, assuming independent serial links; camera control only, no video downlink. Short 3 mm links represent adjacent mating contacts, not cuttable jumpers. RF denotes one coax cable including shield to a center-fed vertical 2.4 GHz dipole (28.5 mm each side of 2 mm gap = 59 mm overall). Balun is an envelope, not a matching design.
- `schedule.csv` maps all pin IDs with **face-to-face CAD centerlines**, including ferrule depths. `harness.yaml` uses external ferrule exits for physical routing; lengths exclude internal termination depth. Neither provides cut lengths: add verified contact, breakout, bend and service allowances after selecting actual parts. All OD/AWG and bend profiles are assumptions.

## Review of generated revision

| Area | Status and requirement | Evidence / next action |
|---|---|---|
| Electrical | Unverified; no powered assembly | `check.py`: 56 scheduled links, 112 unique ports, zero issues in local physical router with modeled module obstacles. Not continuity or current verification. No PCB/schematic here, so no ERC/DRC. Obtain vendor pinouts, logic levels, isolation/grounding, battery management, precharge, DC interrupt and fuse ratings, hot wire/contact drop, ESC ripple, thermal and peak 5 V budgets before selecting hardware. |
| Geometry | Pass export checks only | STEP reimport valid, 295 solids, X ±544, Y −597…499, Z 76…403 mm; overall GLB bounds agree within 0.2 mm. `publish.py` positive-volume screen above 0.001 mm³ excludes ferrules; four overlaps: two 5.09 mm³ antenna roots within feed, imported camera/gimbal 18192.77 and camera/barrel 3282.36 mm³. Not production interfaces. |
| Fit & fabrication | Unverified; coupons only | Print flat in PETG: `tray.stl` ×1 (112 × 186 × 8 mm, 3 mm bed, four Ø3.6 holes on 96 × 172 mm centers); `comb.stl` ×4 (12 × 22 × 9.5 mm, 1.6 mm ribs). STL edges used twice, 5148 / 108 triangles. Outer lanes 5.4 mm vs 4.6 mm OD, center 4.4 mm vs 4.1 mm pair span. Gauge before reuse. No closing ties, fixtures, locks, fasteners or load paths proven. |
| Simulation | Unverified | No solver claims. Recheck installed balance, RF detuning and interference, cooling, vibration, structural loads and flight performance with actual masses. |
| Viewer | Pass loader only | `check.py`: authored 28 stages including prep, 134 named groups. 11 Build It tests passed. No visual replay, insertion or tool-access certification. |
| Release | Hold | Require shell cavities and pass-throughs, supports for all floating envelopes, wing/boom access, connector mating and tolerance sweeps, propeller clearance, gimbal motion/slack, strain relief, isolation, bench and first article checks. Do not connect a live pack. |
