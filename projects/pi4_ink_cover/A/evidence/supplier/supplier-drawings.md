# Controlled supplier inputs — revision A

Checked: 2027-01-01
Scope: Raspberry Pi 4 Model B and Waveshare 2.13inch e-Paper HAT+ SKU 27467. Native downloads are in this folder. Derived PNG/JPG views are inspection aids, not independent dimensional evidence.

## Document register

| Input | Controlled identity and integrity | What it supports | Limits and open evidence |
|---|---|---|---|
| Raspberry Pi 4 mechanical drawing | Document **RP-008343-DS-1**; PDF created 2019-05-20; served file last modified 2025-10-06; 1 page; SHA-256 `a5c88057563016631ebca26666fd672614fc9aaa1c59128a541612c7798e9809`. Source: https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-mechanical-drawing.pdf | Board 85 × 56 mm, R3 corners, 58 × 49 mm mounting pattern with 3.5 mm offsets, connector locations and Z heights including Z = 16.0 mm for the tall connector stacks | Image-only PDF; inspected as `pi4-mechanical-drawing.png`. Confirm the physical board revision and tolerances before final fit. |
| Raspberry Pi 4 Model B Product Brief | **Published October 2026**; 7 pages; SHA-256 `7e18898418a47cdbab2f6184ae93fbe6e4943c45475cecbe1db8eb11d32f4328`. Source: https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-product-brief.pdf | 5 V DC USB-C input, minimum 3 A; 0–50 °C operating range; ventilation, stable non-conductive surface, conductive-contact, moisture and ESD warnings | Printed page 3 explicitly calls dimensions approximate/reference only and not for production data. It does not replace RP-008343-DS-1 or a physical fit check. |
| Waveshare HAT+ product page and outline | SKU **27467**, BerryBase WS-27467; web evidence accessed 2027-01-01; outline JPG SHA-256 `f0d36afa10652e7d56900041d25bb338dd1f4a79fd77f8f699039b56124f5307`. Sources: https://www.waveshare.com/2.13inch-e-paper-hat-plus.htm and https://www.waveshare.com/img/devkit/LCD/2.13inch-e-Paper-HAT-Plus/2.13inch-e-Paper-HAT-plus-details-size.jpg | Driver board 65 × 30.5 mm, R3.5 corners; display size 48.55 × 23.70 mm; three visible mounting holes | No controlled hole diameter, hole spacing, component height, assembled stack height or FPC bend radius. The side view is not scaled dimensional evidence. |
| Waveshare HAT+ schematics | Original PDF created 2024-04-12, SHA-256 `0cafa238fe91a33243ed0a9968c61d2c0354c0482b9fdc348160ca757f68a6ed`; V2 PDF created 2024-12-04, SHA-256 `ebececdf15bfdf325bfd291fa41bad1f047273c0ab52889f13410b3b0fb564b9`. Linked from https://www.waveshare.com/wiki/2.13inch_e-Paper_HAT+ | Electrical interface and identification of two published schematic versions | Both are electrical schematics, not mechanical drawings. The revision supplied to the owner is unknown and must be identified before electrical verification. |
| Waveshare raw EPD specification | **Revision 4.0**, dated 2023-03-17; 35 pages; SHA-256 `3e76e37836a76d093e7e8a5aa11d6fd6e55b1c31bf4ca2c9b4f81494865a3c41`. Source: https://files.waveshare.com/upload/4/4e/2.13inch_e-Paper_V4_Specification.pdf | Raw panel outline 59.2 × 29.2 × 1.0 mm, active area 48.55 × 23.7046 mm, mass 3.2 ±0.5 g, stiffener 6.00 ±0.5 mm, glass/ESD/handling warnings | Raw panel only. It does not define the populated HAT+, folded FPC, retainer or assembled height. |
| Raspberry Pi Micro-HAT mechanical specification | 2018 drawing at repository commit `348dbf88d870bf50d6b4f23dbe2b64d60363f23c`; SHA-256 `8516a35fb9f7e68f5a3688c8702416a5d6af3b78139f0d386bd74be39a923482`. Source: https://github.com/raspberrypi/hats/blob/348dbf88d870bf50d6b4f23dbe2b64d60363f23c/uhat-board-mechanical.pdf | Reference pattern: 65 × 30 or 65 × 30.5 mm, R3, minimum three holes, 58 × 23 mm pattern, holes 2.75 ±0.05 mm | **Not confirmed applicable to SKU 27467.** Waveshare publishes R3.5 rather than R3. Do not use this pattern as verified HAT+ geometry. |

## Open controlled-input gaps

1. Actual HAT+ hardware/schematic revision and assembled height, including GPIO header, raw panel, FPC fold, retainer and standoffs.
2. HAT+ mounting-hole diameter, coordinates, tolerances and display-retainer interface.
3. Physical Pi board revision, connector keepouts and manufacturing tolerances.
4. Pi wireless-antenna keepout and the effect of the printed cover and HAT+ stack on radio performance.

Until these are closed, only an offline parametric **DRAFT layout** is permitted. Final fit, fabrication, powered tests and production release remain blocked.

## Calibrated Pi raster envelopes — 2027-01-02

Evidence: pi4-digitized-envelopes.json and pi4-digitization.md. Eleven connector/module envelopes were digitized from RP-008343-DS-1 at origin pixel (310, 542), scale 12.10 × 12.16 px/mm. Maximum mounting-hole residual is **0.1364 mm**; estimated raster uncertainty is **±0.2 mm**. Unlabeled package heights are assumptions. These are not a full supplier CAD model, and cable bends, antenna keepout and manufacturing tolerances remain open.
