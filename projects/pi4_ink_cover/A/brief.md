# brief — DRAFT

Project / revision: Raspberry Pi 4 e-ink top cover / A
Date: 2027-01-01

## Sources and assumptions

Owner statements:
- Wants a simple Raspberry Pi 4 cover with an ink screen.
- Selected a top cover with the screen, rather than a full case or stand.
- Changed the quantity decision to **1 cover** and confirmed a **€35 total target** including display, printed cover, fasteners and shipping to Spain.
- Confirmed the Waveshare 2.13inch e-Paper HAT+ SKU 27467 from BerryBase.
- Confirmed Spain as the display delivery country.
- On 2027-01-02 selected a **full ventilated box** with top, bottom and side walls plus port and microSD cutouts, superseding the open-side cover concept.

Assumptions, not verified facts:
- Indoor desktop use with a Raspberry Pi 4 Model B.
- The selected off-the-shelf display is the Waveshare 2.13inch e-Paper HAT+ SKU 27467; see display-research.md. Its actual unit dimensions and revision are not yet verified for CAD.
- FDM 3D printing is available for the small batch.
- No custom PCB, driver software or display-content software is included in this revision.

## Mission and boundaries

Provide a full ventilated enclosure with a bottom tray, side walls and a removable top cover that holds an e-ink screen above a Raspberry Pi 4. Port and microSD cutouts preserve access, and top/wall openings provide a proposed ≥3000 mm² non-display open-area budget. The owner can remove four fasteners and lift the top cover for service.

Exclusions: a sealed enclosure, custom electronics, software development, production certification and release for manufacture.

## Normal use and foreseeable misuse

Normal use: connect the Pi through the enclosure cutouts on a stable non-conductive desktop, view the upward-facing screen through the top window, and remove four fasteners plus the top cover when board or SD-card access is needed.

Foreseeable misuse: operate the Pi with airflow obstructed, drop tools or conductive debris onto the exposed board, or lift the cover by its display cable. These are hazards to evaluate, not tested events.

## Options compared

| Option | Relative cost | Mass | Fabrication access | Service | Hazards and fit |
|---|---|---|---|---|---|
| A. Full ventilated printed enclosure with base, walls and top cover | Higher than open cover | Higher | Straightforward FDM parts | Four-fastener top-cover removal | Port openings and cable strain need controls; display mounting and thermal performance unverified |
| B. Mostly closed printed case with screen lid | Medium | Higher | More material and print time | Slower disassembly | Better board protection; higher thermal and connector-access constraints |
| C. Buy or reuse a Pi case and add a separate screen bracket | Variable | Variable | Least new fabrication | Depends on donor case | Donor-case warranty, stability, cable routing and display compatibility are uncertain |

Any option that cannot fit the selected display without cable strain, forced board loading or blocked required access is a hard failure. No option has passed physical fit review.

## Decision and reversal

Select option A because the owner explicitly chose a full ventilated box with port cutouts on 2027-01-02. Reverse this choice if the display cannot be mounted safely, thermal performance fails, or option C meets the need with lower total cost and effort.

## Selected display and cheapest safe experiment

The owner confirmed the Waveshare 2.13inch e-Paper HAT+ SKU 27467 from BerryBase at €19.90 plus shipping, with 81 pieces listed available when checked. BerryBase published a €9.90 EU DHL rate for orders under €250, giving €29.80 delivered for one display to Spain before any checkout adjustments. See display-research.md for sources and alternatives. No purchase is committed here.

The largest remaining mechanical unknown is the actual HAT+ envelope, mounting pattern and connector keepouts. Engineering chooses an unpowered fit mock-up because it tests that unknown before committing to a full printed cover. After confirmation, obtain the controlled vendor drawing or actual unit and make a cardboard or minimal printed fit gauge. Pass criterion: record all critical dimensions in millimetres and demonstrate positive clearance without forcing the Pi board, straining the cable or obstructing the SD card and connectors. Save the drawing source and mock-up measurements as evidence.

## Open questions and review

No display-selection, quantity or requirements-target blocker remains. Formal engineering review is still REVIEW.

Later inputs: Pi board revision, material and printer, screen orientation, required port/SD access, and actual display dimensions/revision before CAD.

The owner selected the display and, on 2027-01-02, the full ventilated-box direction. This is DRAFT after a scope change, not engineering acceptance or physical validation. Next skill: engineering-requirements and architecture revalidation.
