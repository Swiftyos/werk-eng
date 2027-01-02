# architecture — DRAFT

Project / revision: Raspberry Pi 4 e-ink top cover / A
Date: 2027-01-01
Evidence: requirements.csv, hazards.csv, interfaces.csv, sizing.md, evidence/supplier/supplier-drawings.md

## Subsystem tree and functional flows

```text
5 V/3 A or 5.1 V/3 A USB-C supply
        │ power only; no GPIO back-power in revision A
        ▼
P-001 Raspberry Pi 4 Model B ──40-pin GPIO/SPI──▶ P-002 Waveshare HAT+ SKU 27467
        │                                               │ folded FPC
        │                                               ▼
        │                                      integrated raw 2.13-inch EPD
        │
Stable flat non-conductive desk ──▶ P-001 mounting interface
        │
        └──▶ P-100 ventilated insulating cover with integrated display retainer
                         │
                         ├──▶ P-120 corner supports
                         │
                         └──▶ P-002 display stack
                         │
                         └──▶ P-130 fasteners (≤4 total)

Protective functions: insulation, ventilated base and walls, rounded edges, stable placement,
zero battery, no conductive fastener path, no adhesive and power-off service.
```

- **P-001:** customer-supplied Raspberry Pi 4 Model B; reference assembly, not designed here.
- **P-002:** selected Waveshare HAT+ with integrated raw display; exact hardware revision and stack height unverified.
- **P-100:** planned ventilated top cover with an integrated display window/retainer; no adhesive and no separate retainer body.
- **P-200:** planned one-piece bottom tray and wall ring with port/ventilation cutouts.
- **P-250:** planned representative heat-set insert bodies for the base and wall fastener joints.
- **P-120:** planned corner-support set.
- **P-130:** planned fastener set, maximum four fasteners to remove the cover.

## State transitions

`S0 offline DRAFT CAD → S1 incoming unpowered inspection → S2 unpowered fit/continuity → S3 qualified review → S4 powered verification → S5 normal operation → S6 power-off service/disposal`.

Current state is **S0**. S2 requires TEST-003/004/007/008. S3 requires a responsible qualified reviewer. S4 requires thermal acceptance and TEST-005 plus the other affected tests. No transition is claimed complete.

## Allocated budgets

| Budget | Allocation | Remaining margin and sign |
|---|---|---|
| Plan envelope | ≤100 × 70 mm against Pi 85 × 56 mm | +15 mm in X and +14 mm in Y total before cover tolerances; not yet allocated |
| Vertical envelope | ≤30 mm above highest Pi component; Pi drawing maximum Z = 16 mm | Cover top ≤Z = 46 mm from Pi PCB reference; HAT+ stack height unknown, so vertical margin **UNKNOWN** |
| Recurring cost | ≤€35 including display, printed cover, fasteners and shipping | €35 − €29.80 = **+€5.20** for printed cover and fasteners; BOM not yet verified |
| Power | External 5 V/3 A or 5.1 V/3 A minimum; no GPIO back-power | Full Pi/HAT+ demand unmeasured; margin **UNKNOWN** |
| Mass | No total mass target set | PETG geometry estimate 58.64 g for 8 printed bodies; total assembly margin **UNKNOWN** |
| Ambient | Owner 15–30 °C within supplier 0–50 °C range | +15 K at lower limit and +20 K at upper limit; powered thermal margin **UNKNOWN** |
| Ventilation | Proposed ≥3000 mm² non-display open area across top and walls | Calculated nominal area and physical margin **NOT VERIFIED** |
| Mechanical clearance | ≥1.0 mm except intentional supports | HAT+ mounting and alignment tolerances unknown; worst-case margin **UNKNOWN** |
| Wireless | Non-conductive cover and antenna keepout required | No numeric link budget or acceptance threshold; **UNRESOLVED** |

## Decisions and assumptions

- Origin: Pi PCB lower-left in the supplier top view; X toward USB/Ethernet, Y toward the GPIO header, Z upward from the PCB reference. Units are millimetres unless stated otherwise.
- Revision A uses no battery and no GPIO back-powering. The external supply is disconnected for assembly and service.
- PETG is a candidate insulating FDM material, not a selected or rated material yet.
- The full enclosure uses a one-piece base and wall ring plus a removable top cover, with no adhesive. Four fasteners remove the top cover; insert type and thread engagement are not frozen.
- IF-003, IF-004, IF-007 and IF-009 block final fit. They do not prevent a parametric layout with explicit exceptions.

## Change 2027-01-02 — full ventilated enclosure

The owner replaced the open-side cover with a full box. The base and wall ring are one printed body; the top cover remains removable with four fasteners. Two bottom Pi bolts clamp into base inserts, two outer wall bolts clamp the cover to the wall ring, and two printed locator stacks align the top Pi/HAT holes without passing through the display panel. The proposed non-display open-area target is ≥3000 mm². All affected interfaces and hazards are reopened for review.

## Review

Every interface has two named sides and an owner in interfaces.csv. Supplier agreement, physical measurements and owner acceptance are not complete. This is **DRAFT**, not architecture approval.
