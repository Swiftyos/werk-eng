---
name: kicad-4layer-pcb-playbook
description: Standard playbook for 4-layer KiCad PCB design and electromechanical co-design: signal/GND/power/signal stackup, shared CAD outline and mounting datums, 50-ohm RF feedlines, antenna copper keep-outs, ERC/DRC gates, and STEP 3D mechanical verification.
---

Follow this playbook whenever creating or updating schematics, PCB layouts, and fabrication outputs in KiCad.

## 4-layer stackup baseline

- **F.Cu (Layer 1)**: primary components, high-speed signals, and controlled-impedance RF microstrip traces.
- **In1.Cu (Layer 2)**: unbroken solid `GND` reference plane directly beneath `F.Cu` (avoid splitting under RF or high-speed traces).
- **In2.Cu (Layer 3)**: regulated power planes/pours (`3V3`, `5V`, `VBAT`) plus secondary `GND` fill.
- **B.Cu (Layer 4)**: secondary components, low-speed routing, test points, and `GND` pour stitched to `In1.Cu`.

## Mechanical co-design rules

1. **Drive board geometry from shared constants**
   - Generate `Edge.Cuts`, mounting hole centers/diameters, keep-out zones, and edge connector origins from the same project coordinate constants used by the CAD scripts.
   - Match connector protrusion heights and component max Z-heights to the enclosure's internal cavity clearance.

2. **RF and antenna layout discipline**
   - Compute `50 Ω` microstrip trace width on `F.Cu` over `In1.Cu` using the exact dielectric thickness and `Er` from the fab capabilities in `workshop.yaml`.
   - Surround RF feedlines with stitched `GND` via fences (`<= lambda / 10` spacing).
   - Clear copper on **all four layers** inside the antenna keep-out area specified by the antenna model, and place a `pi` or `T` matching network right at the antenna feedpoint.
   - Mirror the 3D antenna keep-out volume into `geometry_check` (`rf_keepout_zones`) so mechanical parts cannot intrude later.

3. **Verification before release**
   - Run schematic ERC with zero unresolved errors.
   - Run PCB DRC against `workshop.yaml` trace/space, drill, annular ring, and silkscreen capabilities with zero errors and zero unrouted nets.
   - Export a 3D STEP model of the populated PCB, assemble it into the mechanical CAD model, and verify zero interference (`interference_pair_count == 0`) plus cutaway visual inspection before generating Gerbers, drill files, BOM, and pick-and-place outputs.
