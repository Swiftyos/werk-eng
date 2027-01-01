# Internal NESDR USB 2.0 interface • rev A • integration only

## Coordinate contract (measurements.txt)
KiCad PCB origin is upper left, X right, Y down, mm. STEP uses (x, −y, z); GLB uses (x, z, y) / 1000 metres. Map STEP into a bottom-left, Y-up housing with (X, 30+Y, Z) in mm. GLB into that housing is (1000X, 30−1000Z, 1000Y). Add seat height to Z; do not center the PCB in thickness. Board body Z 0…1.530; nominal copper stack −0.035…1.565 (1.60 total), mask −0.050…1.580. Use substrate underside Z=0 as datum; allow mask thickness in actual seat tolerances. Full STEP/converted GLB bounds (−0.235,−30,−1.995)…(55,0,9.375). J2 tabs require space below the board. M2.5 NPTH Ø2.8 at (4/51, 3.5/26.5).

- J1 axis +X, flush lip (55,−15,3.345); width 8.94, lip height 3.16. Component bounds (47.22,−19.47,0.665)…(55,−10.53,4.925). Full shell height 3.31. Board edge matches KiCad footprint. See GCT [USB4105 drawing B4](https://gct.co/files/drawings/usb4105.pdf), gold flash, 0.95 stake.
- J2 axis −X, lip (−0.235,−15,5.750); component bounds (−0.235,−22.565,−1.995)…(15.125,−7.435,9.375). Inner mouth (12.5 × 5.12) centered on same axis. Actual NESDR engagement depth, orientation and overmould envelope need physical checks. No plug included.

## Engineering review

| Area | Status | Requirement / result | Evidence / next step |
|---|---|---|---|
| Electrical connectivity | pass | KiCad 10.0.9 all reported severities: 0 ERC, 0 DRC, 0 opens, 0 parity. | erc.json, drc.json, usb_interface.net. No exclusions. Default ignored checks listed in reports: single global label, four-way junction, SPICE model, footprint filters, courtyards absent, via endpoint centering, tuning profile, component vs pad type. No external wiring harness in this scope. |
| Electrical performance | unverified | USB2 nominal 90 Ω differential. Proposed 4-layer FR4 0.160 mm outer dielectrics, εr 4.2 assumed. Main pair 0.25 mm width/0.20 gap F.Cu, local 0.20 escapes. D− on top, compensated; D+ changes layers twice to cross with ~3.9 mm B.Cu. Solid In1/In2 ground references with nearby stitching at transitions. U1 pad fan-out, contact branches, layer changes and D− compensation interrupt coupling. | measurements.txt: A D−/D+ 41.544/41.187 mm; B 42.044/41.953 mm, geometric skew 0.357/0.091 mm incl. 1.6 mm per via. Alternate pad branches ~1–2 mm. Confirm vendor stackup, field solve and TDR, USB HS eye and enumeration both flips. |
| Mechanical | pass (nominal board only) | STEP 162 solids; front lip and hole axes measured. Tested intersection of >2 mm-tall connector solids with substrate: 0 mm³. | measure.py; test standoffs, M2.5 head/tool, cable sweep both flips and NESDR fit in final assembly separately. |
| Manufacturing | unverified | See footprint notes below. 0.2 mm track/clearance, 0.3/0.6 vias; tented, no via-in-pad intended. | Require supplier signoff on slot plating, mask registration, drill tolerances, stencil, TE and ST package drawings. Inspect seating and shield joints on first article. |
| Simulation | not applicable | Board design and static checks only. | No SI, thermal or transient validation claimed. |
| Visual | unverified | Exported board/schematic SVG and checked coordinate data; GLB includes five model nodes plus pads, traces, inner copper zones, mask, silk and board. | Review actual rendered Circuit/3D Build views in integrated project; no viewer session available here. |
| Release | unverified | Hold for above gates. | Internal captive receiver only, not an external C-to-A adapter or hub. Verify inrush, 5 V load/current advertisement compliance, brownout, USB traffic, surge/ESD, EMI, temperature, insertion and mechanical retention. |

## Pin mapping and variations
Both A4/A9/B4/B9 feed J2.1 and U1.5 directly; both ground pairs, both shells, J2.4 and U1.2 share GND. A6/B6→U1.3/4→J2.3 D+; A7/B7→U1.1/6→J2.2 D−. A5 and B5 independently see 5.1 kΩ ±1% to ground. A8/B8 SBU explicitly NC. U1 protects data and clamps VBUS, not CC. No PD, no load switch or overcurrent protection, no CC monitoring; never feed power from J2. Receiver must respect host power budget. U1 placement ~9 mm inward from J1 lands. No stand-alone USB compliance claim.

Interface.pretty is derived from installed KiCad 10.0.9 libraries. J1 local G20 moves only the four stacked ground pads 0.020 mm farther from locating bores (local Y −3.680→−3.700), preserving 0.60 × 1.15 lands, paste and mask, to address the original 0.1944 mm pad-to-hole clearance against the 0.20 mm minimum. GCT shows 2.60 mm peg offset vs KiCad 2.605 mm. Treat ±0.05 drawing tolerance as a tolerance, not vendor approval for this variation. Two 0.65 locating holes, 0.60 × 1.7 and 0.60 × 1.4 plated slot pairs on 8.64 mm centers, 0.50 mm signal pitch. J2 local Edge omits only three off-board silk strokes: unchanged 1.25 × 3 SMT lands at ±1 and ±3.5, Ø2.3 plated anchors at ±6.57 mm. Manufacturer TE drawing not independently confirmed. Connector STEP models unchanged. NPTH derived from 2.7 mm KiCad M2.5 footprint with 2.8 drill/diameter. Exact models in usb_interface.kicad_pcb and MPNs in usb_interface-bom.csv. Use KiCad library license terms for redistributed library elements.

## Rebuild (from this folder, KiCad 10.0.9 macOS)
```sh
K=/Applications/KiCad/KiCad.app/Contents
export PATH="$K/MacOS:$PATH" KICAD10_3DMODEL_DIR="$K/SharedSupport/3dmodels" KICAD10_SYMBOL_DIR="$K/SharedSupport/symbols" KICAD10_FOOTPRINT_DIR="$K/SharedSupport/footprints"
"$K/Frameworks/Python.framework/Versions/Current/bin/python3" generate.py
kicad-cli pcb drc --refill-zones --save-board --all-track-errors --schematic-parity --severity-all -o /dev/stdout usb_interface.kicad_pcb
python3 ../../../.agents/skills/design-review/scripts/check_kicad.py usb_interface.kicad_pcb
# Stop for any findings. Update the local erc.json and drc.json from the reported evidence folder.
for ext in step glb; do kicad-cli pcb export "$ext" -f --include-tracks --include-pads --include-zones --include-inner-copper --include-silkscreen --include-soldermask --subst-models -o "usb_interface.$ext" usb_interface.kicad_pcb; done
kicad-cli sch export svg -o . usb_interface.kicad_sch
kicad-cli pcb export svg -o usb_interface-board.svg --layers F.Cu,B.Cu,F.SilkS,Edge.Cuts --page-size-mode 2 usb_interface.kicad_pcb
for i in *.svg; do rsvg-convert --width 1050 -b white "$i" > "$i.png"; done
../../../backend/.venv/bin/python measure.py > measurements.txt
```
