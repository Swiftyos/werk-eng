# cad — BLOCKED

Project / revision: Raspberry Pi 4 e-ink top cover / A
Date: 2027-01-01
Status: Offline DRAFT geometry builds and round-trips, but the fastening concept has four unresolved display-panel collisions. Not fit-validated, not released for fabrication or power-on.

## Sources and assumptions

- Controlled inputs and hashes: evidence/supplier/supplier-drawings.md.
- Pi geometry: RP-008343-DS-1. HAT+ outline: SKU 27467, 65 × 30.5 mm and R3.5. Raw panel: Waveshare specification revision 4.0.
- The Raspberry Pi uHAT pattern is reference only and is not confirmed for this HAT+. No unverified panel holes were cut to make the interference disappear.
- Coordinate frame: Pi supplier top-view lower-left; X toward USB/Ethernet, Y toward GPIO, Z up. Desk top Z = 0; Pi PCB bottom Z = 2.5. Units are millimetres.
- Reference bodies are envelopes, not vendor CAD. HAT+ bottom Z = 11.0 and display bottom Z = 17.9 are assumptions. FPC bend radius = 2.0 mm is a visual assumption. Display alignment allowance = 0 is provisional, not a tolerance analysis.
- PETG is the candidate cover/spacer material. Reference-body material metadata is for visualization only and is not engineering material evidence.

## Part and assembly register

| ID | Revision | Role and source | Export status |
|---|---|---|---|
| pi4_ink_cover_assembly | A | 25-body assembly; spine.yaml and scripts/pi4_ink_cover.py | artifacts/latest/pi4_ink_cover.glb and artifacts/pi4_ink_cover.step |
| P-100_cover | A | Ventilated cover with integrated display retainer; temporary construction body P-110_retainer is joined into P-100 | Included in top assembly; per-part STEP NOT RUN |
| P-120_spacer_1…6 | A | Two full-height and four lower/upper printed support bodies | Included in top assembly; per-part STEP NOT RUN |
| P-130_bolt_1…4 | A | Four distinct M2.5 shank/head/washer/nut assemblies | Included in top assembly; per-part STEP NOT RUN |
| P-000, P-001, P-002, P-003 bodies | A | Desk, Pi, HAT+, raw panel, active area and FPC reference envelopes | Included for layout only; not supplier CAD |

Top-assembly integrity at this build:
- GLB SHA-256: `5af0acb3a1025172cb7b82b8465f3779db594f75d53c3404b2c223d2378bcc6a`
- STEP SHA-256: `ea34c890e9bb6eb9581d3682871a2e4f88baaf6e999040049c4350871cb5616b`
- Script SHA-256: `25861ae76c9e46d33f29b64398413ce953f59b86cdede41f59f92fdf7259395f`
- Spine SHA-256: `7996e5ba234bf8cb63bd1f00d5bf8feac0ef4c17f6391c9ebd911a3b75e0ec26`

## Fit and joint stack

Four M2.5 through-bolt stacks use 2.85 mm cover/spacer clearance holes, approximate 2.7 mm Pi holes and provisional 2.75 mm HAT+ holes. Bottom stacks use full-height spacers. Top stacks use lower and upper spacers; the upper spacers now end at the retainer face Z = 18.9 rather than passing through the retainer. Washers are Ø6 mm and the fastener tip clears the desk by 0.5 mm.

The intended clamp path is cover → washer → spacers → HAT+ → lower spacers → Pi → washer → nut. **This path is not valid yet:** the top spacers and bolts also intersect the raw display panel. Actual panel/retainer holes or a redesigned non-penetrating top support are required.

| Check | Result | Status |
|---|---|---|
| Cover plan | 100 × 70 mm | Pass against REQ-008 |
| Cover top | Z = 22.9 mm; limit Z = 48.5 mm | Pass against REQ-008 |
| Display-to-cover nominal gap | 1.6 mm | Pass only at assumed stack |
| Pi-connector-to-cover nominal gap | 2.0 mm | Pass only at assumed stack |
| Display window at zero alignment allowance | 50.55 × 25.7046 mm | Provisional; not released |
| Spacer wall | 1.575 mm | Nominal pass; strength NOT RUN |
| Cover-removal fastener count | 4 | Pass against REQ-013 |
| Fastener tip clearance | 0.5 mm | Nominal pass |
| Accessible edge fillet | 0.6 mm modeled | Independent radius measurement NOT RUN |
| Mass | Viewer estimate about 15 g | NOT ACCEPTED: reference materials and total mass budget are unverified |

## Collision results

Scripts/check_pi4_interferences.py matched all 25 STEP solids to their named GLB bodies and evaluated 27 overlapping-bounding-box pairs. Intentional mating overlaps are GPIO header/socket (645.16 mm³), nested battery/component reference envelopes (24.0 mm³), and FPC/connector (2.9079 mm³).

Four unintended collisions remain:

| Pair | Intersection |
|---|---:|
| P-003_display_panel / P-120_spacer_5 | 11.8484 mm³ |
| P-003_display_panel / P-120_spacer_6 | 11.8484 mm³ |
| P-003_display_panel / P-130_bolt_3 | 3.8933 mm³ |
| P-003_display_panel / P-130_bolt_4 | 3.8933 mm³ |

Evidence: evidence/cad/interferences.json. The initial failed report is preserved as evidence/cad/interferences-initial.json. Correcting the wireless keepout and upper-spacer termination removed the other collisions; the four panel penetrations remain open as **ISS-001**. Result: **FAIL / BLOCKED**.

## Export and visual checks

- Tooling: SolidCraft 0.80.0, eng_core cad-build CLI, CadQuery 2.8.0.
- Build command: `backend/.venv/bin/python -m eng_core.fea_cli cad-build --project projects/pi4_ink_cover/A` — exit 0.
- scripts/verify_pi4_cad.py — GLB has 25 named mesh bodies; original STEP and independent round-trip each contain 25 valid solids. Cover measures 100.0000002 × 70.0000002 × 4.0000002 mm in STEP. Report: evidence/cad/verification.json.
- Live 3D Build inspection covered assembled, 99% exploded, isolated electronics, front HAT+ and FPC close-up views. Reference keepouts were hidden only in the viewer, not deleted from exports. The smooth FPC visual bend is readable; its radius remains an assumption.
- Per-part STEP exports and independent fillet-radius measurement: **NOT RUN**.

## Open issues and next action

ISS-001 blocks fit and fabrication. Required evidence: actual HAT+ and raw-panel mounting-hole coordinates, diameters and tolerances; retainer interface; assembled stack height; FPC bend radius; Pi board revision and connector tolerances. RF keepout, material allowables and thermal acceptance also remain open.

Next action: obtain those measurements or a controlled vendor drawing, revise the top retainer/support concept, then rebuild and rerun scripts/verify_pi4_cad.py, scripts/check_pi4_interferences.py and TEST-003. Do not fabricate or power the assembly.

Review gate: rebuild and round-trip checks pass, but interface, fit and collision review has **not** passed. This revision is **BLOCKED**, not ACCEPTED.
