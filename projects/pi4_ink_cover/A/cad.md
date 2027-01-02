# cad — REVIEW

Project / revision: Raspberry Pi 4 e-ink full enclosure / A
Date: 2027-01-02
Status: Full ventilated-box computational draft. Export round-trips and the interference screen pass. Physical fit, supplier tolerances, thermal performance and RF behavior are not validated; fabrication and power-on remain on hold.

## Sources and assumptions

- Controlled documents and hashes: evidence/supplier/supplier-drawings.md.
- Pi reference: RP-008343-DS-1 plus evidence/supplier/pi4-digitized-envelopes.json and pi4-digitization.md. Eleven connector/module envelopes were digitized from the controlled raster. Maximum mounting-hole residual is **0.1364 mm**; estimated raster uncertainty is **±0.2 mm**.
- No official Pi 4 STEP model was found. Raspberry Pi’s forum warns that some user-contributed models have scaling errors, so no third-party model was substituted. The digitized envelopes are **not a full supplier CAD model**. Unlabeled package heights are assumptions.
- HAT+ reference: SKU 27467 outline 65 × 30.5 mm and R3.5; raw panel specification revision 4.0. HAT+ mounting, assembled height and retainer interface remain unverified.
- FPC bend radius = 2.0 mm and display alignment allowance = 0 are explicit visual assumptions. Inserts are representative annuli, not selected threaded parts.
- Coordinate frame: Pi supplier top-view lower-left; X toward USB/Ethernet, Y toward GPIO, Z up. Desk top Z = 0; Pi PCB bottom Z = 2.5; units are millimetres.

## Assembly and native files

The assembly has **37 bodies**: 21 desk/Pi/HAT+/display reference bodies, one base, one top cover, six spacers/locators, four bolts and four inserts.

- Parametric source: spine.yaml and scripts/pi4_ink_cover_box.py.
- Pi digitization source: scripts/digitize_pi4_reference.py and evidence/supplier/pi4-digitized-envelopes.json.
- Viewer asset: artifacts/latest/pi4_ink_cover.glb, SHA-256 `be20b79a5bc84da7eb52ea6b5b374eaf1080050b9fca1db75ae24998ef8d6429`.
- Top-assembly STEP: artifacts/pi4_ink_cover.step, SHA-256 `1f56d34e68847b03c0da2212c82178ad0eb4ca84c736eb046ba70a4ec08d75c1`.
- CAD script SHA-256: `84ccea2b4bb309cceabc3b6c51923c662c97fd40162e3215a71422a09a9f84cf`.
- Spine SHA-256: `af18b3d5fb755b0c26658bc384743f7fe7167e4a07881b1cd8b9f1dcdc73986b`.
- Digitized Pi evidence SHA-256: `98054425af34aa50a8de6fed03032f9a5d116d92cadc63edade9639fb06a12f1`.
- Per-part STEP files and native .sc export: **NOT RUN**.

## Enclosure and mounting concept

- Outer plan: **100 × 70 mm**. Floor: Z = 0–2.5 mm. One-piece wall ring: Z = 2.45–20.5 mm, 5 mm nominal wall thickness. Removable top cover: Z = 20.5–22.9 mm.
- Front connector opening: **54 × 15 mm, R1**. Right connector opening: **48 × 15 mm, R2**. Additional rounded vents are in the front, back, left and top faces.
- Display window at zero alignment allowance: **50.55 × 25.7046 mm**, provisional until the actual panel position and tolerance are measured.
- Non-display open area: **3840.47 mm²**, exceeding the proposed 3000 mm² target by **840.47 mm²**. This is a geometry budget, not thermal validation.
- Four cover-removal fasteners: two bottom Pi bolts at (3.5, 3.5) and (61.5, 3.5) into base inserts, plus two wall bolts at (60, 60) and (80, 60) into wall-ring inserts.
- Top Pi/HAT locators terminate at **Z = 15.0 mm**, below the assumed display bottom Z = 17.9 mm. No cover bolt crosses the display footprint. Wall-bolt holes are cut after filleting; their rims are covered by washers and inserts.

## Fit and geometry checks

| Check | Result | Status |
|---|---|---|
| Outer plan | 100 × 70 mm | Pass against REQ-008 |
| Cover top | Z = 22.9 mm; limit Z = 48.5 mm | Pass against REQ-008 |
| Display-to-cover nominal gap | 1.6 mm | Pass only at assumed stack |
| Pi-connector-to-cover nominal gap | 2.0 mm | Pass only at assumed stack |
| Non-display open area | 3840.47 mm² | Pass against proposed REQ-005; thermal test open |
| Cover-removal fasteners | 4 | Pass against REQ-013 |
| Top locator top | Z = 15.0 mm | Below assumed panel; physical interface open |
| Accessible edge fillet | 0.6 mm modeled | Independent radius measurement NOT RUN |
| PETG geometry | 46,171.99 mm³; 58.64 g at 1.27 g/cm³ | Estimate for 8 printed bodies; not a costed BOM |

## Interference result

scripts/check_pi4_interferences.py matched all 37 STEP solids to their named GLB bodies and evaluated **61 overlapping-bounding-box pairs**. Seven intentional mating overlaps were recorded: GPIO header/socket, nested battery/component reference envelopes, FPC/connector, and four bolt/insert thread representations. **Unintended collisions: 0. Intersection errors: 0. Result: PASS.**

Evidence: evidence/cad/interferences.json. Earlier failed reports are preserved as evidence/cad/interferences-initial.json and interferences-full-box-initial.json. The previous display-panel collisions are cleared computationally; actual HAT+/panel dimensions and tolerances still require physical confirmation.

## Export and visual checks

- Tooling: SolidCraft 0.80.0, eng_core cad-build CLI, CadQuery 2.8.0.
- Build command: `backend/.venv/bin/python -m eng_core.fea_cli cad-build --project projects/pi4_ink_cover/A` — exit 0.
- scripts/verify_pi4_cad.py — GLB has 37 named mesh bodies; original STEP and independent round-trip each contain 37 valid solids. Cover measures 100.0000002 × 70.0000002 × 4.0000002 mm. Report: evidence/cad/verification.json.
- Live 3D Build inspection covered front and right exterior port openings, 99% exploded base/cover, isolated calibrated electronics, and front HAT+/FPC close-ups. No unintended floating geometry was observed beyond intended contacts and reference envelopes.
- Independent fillet-radius measurement and per-part STEP exports: **NOT RUN**.

## Open issues and next action

- **ISS-001 — IN REVIEW:** computational panel collisions are cleared, but the actual HAT+/panel mounting pattern and tolerances remain unverified.
- **ISS-002 — OPEN:** the Pi reference is calibrated raster digitization, not full supplier CAD. Unlabeled heights, connector cable bends, antenna keepout and manufacturing tolerances remain open.
- Insert thread/pull-out ratings, material allowables, RF interface IF-007 and thermal TEST-005 remain unresolved. TEST-005 is BLOCKED until a qualified reviewer sets workload and temperature acceptance.

Next action: measure the physical Pi, HAT+, display retainer and representative cables; obtain a qualified review; then run TEST-003 and the affected thermal/RF checks. Rebuild and rerun both CAD scripts after any input change. Do not fabricate or power the assembly on the current evidence.

Review gate: rebuild, round-trip and computational interference checks pass. Physical interface and fit review is incomplete, so this revision is **REVIEW**, not ACCEPTED.
