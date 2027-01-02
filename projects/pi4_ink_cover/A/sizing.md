# sizing — DRAFT

Project / revision: Raspberry Pi 4 e-ink top cover / A
Date: 2027-01-01
Evidence: architecture.md, interfaces.csv, requirements.csv, evidence/supplier/supplier-drawings.md

## Boundary and limiting cases

The system boundary is the Pi 4, selected HAT+/display stack, full printed base and walls, removable top cover and retainer, locators, inserts and fasteners on a stable non-conductive desk. Limiting cases are GPIO misalignment, display-window tolerance stack, 5 N handling load, blocked ventilation, incorrect power/battery connection and cover effect on wireless performance. Unknown ratings are not passes.

## Envelope and mounting calculations

- Pi plan: **85 × 56 mm**. Maximum cover plan: **100 × 70 mm**.
- Total geometric margin: `100 − 85 = 15 mm` in X and `70 − 56 = 14 mm` in Y. If centered, this is 7.5 mm and 7.0 mm per side before tolerances. This is not a completed tolerance allocation.
- Highest Pi connector stack in RP-008343-DS-1: **Z = 16.0 mm**. REQ-008 therefore gives `Zcover,max = 16.0 + 30 = 46.0 mm` from the Pi PCB reference. The HAT+ assembled height is unknown, so vertical margin is **UNKNOWN**.
- Interpreted Pi mounting-hole centers from the controlled drawing offsets: `(3.5, 3.5), (61.5, 3.5), (3.5, 52.5), (61.5, 52.5)` mm. The current product brief shows approximate Ø2.7 mm holes. Both coordinates and diameter require physical-board confirmation before final export.

## Display-window tolerance stack

Active area: **48.55 × 23.7046 mm**. Required clearance: **1.0 mm per side**. Let `a` be the unverified alignment allowance in millimetres.

`Wwindow = 48.55 + 2 × (1.0 + a) = 50.55 + 2a`
`Hwindow = 23.7046 + 2 × (1.0 + a) = 25.7046 + 2a`

At `a = 0`, the mathematical minimum is **50.55 × 25.7046 mm**; this is not a released opening. The raw panel outline is 59.2 × 29.2 mm, so a retainer overlapping the panel has nominal border overlap of **4.325 mm in X** and **1.7477 mm in Y** at `a = 0`. If `a > 1.7477 mm`, the opening exceeds the raw-panel height and this retainer concept fails unless redesigned. Actual FPC/panel position and alignment tolerance must be measured.

## Handling load and material candidates

- Demand: **5 N** downward at display center for **60 s** at **23 ±2 °C**, with **≤0.5 mm** permanent deformation (REQ-007).
- Raw panel mass: **3.2 ±0.5 g**. Using `g = 9.81 m/s²`, its weight range is approximately **0.0265–0.0363 N**. The 5 N test is much larger than panel weight alone, but cover, retainer and HAT+ masses are unknown; no system safety margin is claimed.
- **PETG cover:** candidate only. Traceable density, temperature rating and printer limits are not yet recorded. Bending, buckling, fatigue and creep checks are **NOT RUN**.
- **M2.5 fasteners:** candidate only because the Pi brief shows approximate Ø2.7 mm holes and the unconfirmed uHAT reference shows 2.75 ±0.05 mm. Final hole pattern, engagement, bearing area and strength are **UNVERIFIED**.
- Physical checks: TEST-003 for fit/continuity and TEST-006 for load/removal. No FEA or physical test result is claimed.

## Power and thermal checks

Raw panel typical refresh power is **10.5 mW** at **3.3 V**. The bounding current calculation is `I = P/V = 0.0105 / 3.3 = 0.00318 A ≈ 3.18 mA`. This excludes the driver HAT, RTC, Pi and peripherals; total demand and supply margin are **UNMEASURED**. Use the Pi brief’s external **5 V/3 A or 5.1 V/3 A minimum** supply and no GPIO back-power (REQ-016).

The owner’s 15–30 °C ambient range sits inside the suppliers’ 0–50 °C range: **15 K** lower margin and **20 K** upper margin. This is only an ambient-rating comparison. Cover thermal performance is **NOT RUN**, and TEST-005 remains BLOCKED until workload and board/SoC temperature acceptance are set by a qualified reviewer.

## Cost bounding case

Display €19.90 + EU shipping €9.90 = **€29.80**. REQ-012 allows €35, leaving **€5.20** for printed cover material and fasteners. No costed BOM exists, so cost acceptance is **UNVERIFIED**.

## Full-box ventilation and mounting change — 2027-01-02

Rounded-opening area is calculated as `A = w × h − (4 − π) × r²`. The current top and wall openings total **3840.5 mm²** excluding the display window, giving **840.5 mm²** nominal margin above the proposed 3000 mm² target. Connector openings count toward this total because they also admit airflow; cable occupancy and physical obstruction are not modeled. This is a geometry budget, not thermal validation.

The full-box mounting concept uses two bottom Pi through-bolts into base inserts and two outer wall bolts into wall-ring inserts. Two printed locator stacks align the top Pi/HAT holes and terminate below the display panel, avoiding the previous panel penetrations. Inserts are representative geometry only; thread engagement, pull-out strength and print tolerances are **UNVERIFIED**. The larger full-box material volume puts the remaining **€5.20** printed-part budget at risk; a costed BOM is required.

## PETG geometry estimate

The eight cover/base/spacer bodies total **46,171.99 mm³**, or **58.64 g** at the generic PETG density of 1.27 g/cm³. This excludes print infill, supports, inserts and fasteners and is not a costed BOM. The full-box material increase still puts the remaining **€5.20** printed-part budget at risk.

## Review result

The envelope and window equations provide a bounded starting point for a parametric layout. Missing HAT+ stack dimensions, material ratings, tolerances, thermal acceptance and RF performance remain unknowns, not passes. This sizing record is **DRAFT** and supports only an offline DRAFT CAD layout.
