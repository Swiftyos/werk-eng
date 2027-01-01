# brief — REVIEW

Project / revision: Raspberry Pi 4 e-ink top cover / A
Date: 2027-01-01

## Sources and assumptions

Owner statements:
- Wants a simple Raspberry Pi 4 cover with an ink screen.
- Selected a top cover with the screen, rather than a full case or stand.
- Intends a small batch; exact quantity is not yet defined.

Assumptions, not verified facts:
- Indoor desktop use with a Raspberry Pi 4 Model B.
- An off-the-shelf e-ink HAT will be used. A generic 2.13-inch class display frames this concept only; it is not a dimensional basis for CAD.
- FDM 3D printing is available for the small batch.
- No custom PCB, driver software or display-content software is included in this revision.

## Mission and boundaries

Provide a removable open-side cover that holds an e-ink screen above a Raspberry Pi 4 while retaining access to the SD card, connectors and cooling airflow. The owner can lift the cover off for board service.

Exclusions: a sealed enclosure, custom electronics, software development, production certification and release for manufacture.

## Normal use and foreseeable misuse

Normal use: connect the Pi on a desktop, fit the cover over its supports, view the upward-facing screen, and remove the cover when board or SD-card access is needed.

Foreseeable misuse: operate the Pi with airflow obstructed, drop tools or conductive debris onto the exposed board, or lift the cover by its display cable. These are hazards to evaluate, not tested events.

## Options compared

| Option | Relative cost | Mass | Fabrication access | Service | Hazards and fit |
|---|---|---|---|---|---|
| A. Raised open-side printed top cover on corner supports | Low | Low | Straightforward FDM parts | Excellent access | Exposed board and cable strain need controls; display fit unknown |
| B. Full vented printed case with screen lid | Medium | Higher | More material and print time | Slower disassembly | Better board protection; more ventilation and connector-opening constraints |
| C. Buy or reuse a Pi case and add a separate screen bracket | Variable | Variable | Least new fabrication | Depends on donor case | Donor-case warranty, stability, cable routing and display compatibility are uncertain |

Any option that cannot fit the selected display without cable strain, forced board loading or blocked required access is a hard failure. No option has passed physical fit review.

## Decision and reversal

Select option A for the concept because the owner chose a top cover and a small batch. Reverse this choice if the exact display cannot fit safely, or if option C meets the need with lower total cost and effort.

## Largest unknown and cheapest safe experiment

The largest unknown is the exact display's mechanical envelope and cable/interface arrangement. The owner chooses the display model and revision because preference, price and availability are owner decisions. Engineering chooses an unpowered fit mock-up because it tests the largest unknown before committing to a full printed cover. No purchase is committed here.

After the display is selected, obtain its vendor dimension drawing and make a cardboard or minimal printed fit gauge for the HAT, header, cable and proposed cover envelope. Pass criterion: record all critical dimensions in millimetres and demonstrate positive clearance without forcing the Pi board, straining the cable or obstructing the SD card and connectors. Save the drawing source and mock-up measurements as evidence.

## Open questions and review

Blocking decision: exact e-ink display manufacturer, model, revision or product link.

Later inputs: Pi board revision, batch quantity, material and printer, screen orientation, and required port/SD access.

The owner selected the top-cover direction. This is REVIEW, not engineering acceptance or physical validation. Next skill: engineering-requirements after the display decision.
