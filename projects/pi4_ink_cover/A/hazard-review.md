# Scoped hazard review — REVIEW

Project / revision: Raspberry Pi 4 e-ink top cover / A
Date: 2027-01-01
Evidence: standards.csv, hazards.csv, tests.csv, evidence/supplier/supplier-drawings.md

## Scope and activity boundary

Personal, non-commercial, indoor desktop use by an adult owner. One full ventilated printed enclosure with top, bottom and side walls for a Raspberry Pi 4 Model B and Waveshare 2.13inch e-Paper HAT+ SKU 27467. No battery, added radio, actuator, remote motion or stored mechanical energy is intended.

Transport, unpowered assembly and setup, normal-use concepts, foreseeable faults, servicing and disposal were reviewed. This review permits only **offline DRAFT CAD and later unpowered inspection planning**. It does not authorize purchasing, printing, power-on, commercial supply or release.

Legal/market applicability and Spanish transposition are outside this scoped review. No CE or other compliance claim is made. A qualified electrical/mechanical reviewer is **UNASSIGNED** and must confirm the controls, thermal acceptance and safe scope before powered or physical work.

## Internal risk convention

These are engineering estimates, not measured incident data or an ISO 12100 assessment.

- Severity: S1 = no personal injury or minor equipment effect; S2 = minor reversible injury or damage; S3 = serious injury, short/fire potential or major damage; S4 = fatal or multiple serious harm.
- Likelihood: L1 = rare; L2 = unlikely; L3 = possible; L4 = likely.
- High or Critical residual risk blocks the affected physical activity. Lower residual risk still requires the linked inspection or test before the activity changes.

Controls follow elimination or redesign first, then protective measures, then instructions. Every register row links to requirement and test IDs. No test has been run.

## Principal findings

- Forced or offset GPIO assembly, conductive debris and incorrect power can create short/fire hazards. Powered work remains blocked until the unpowered fit, continuity and supply inspections pass.
- Ventilation is a design control, not proof of thermal safety. The full box has a proposed ≥3000 mm² non-display open-area budget. TEST-005 is BLOCKED until opening area is verified and a qualified reviewer sets the workload and temperature acceptance.
- The HAT+ battery header is present even though no battery is intended. REQ-014 proposes zero connected batteries; any battery use requires a new revision and qualified review.
- Display glass, folded FPC and ESD require handling controls from the Waveshare and Raspberry Pi supplier documents.
- The cover must remain insulating, open on four sides, stable on a flat non-conductive surface and free of sharp edges or conductive fastener paths.

## Scoped negative findings and open interfaces

No machinery crush zone, remote motion, loss of motion control or stored mechanical energy exists in the proposed design. This is a scoped design finding, not a reviewed NA approval.

Radio performance is an open functional interface, not accepted by this safety review. The HAT+ mounting pattern and assembled height also remain unverified; see IF-003, IF-004 and IF-007 and the supplier register.

## Change 2027-01-02 — full ventilated enclosure

The owner selected a full box with port cutouts. HAZ-005 and REQ-005 now use a measurable open-area budget instead of four open sides. Port openings may reduce protection against conductive debris, so HAZ-004 remains open until inspection. The previous display-panel collisions are being addressed by moving cover fasteners out of the panel footprint and ending locator stacks below the panel.

## Review result and CAD boundary

The scoped register is saved as **REVIEW**, with no human approval claimed. Offline CAD may use the controls as design inputs and must remain DRAFT with exceptions visible. Final fit, fabrication, powered verification and release remain blocked until the responsible reviewer and missing evidence are resolved.
