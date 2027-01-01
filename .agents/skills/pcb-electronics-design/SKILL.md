---
name: pcb-electronics-design
description: Design KiCad schematics, PCB layouts, wiring harnesses, and populated 3D PCB + enclosure assemblies in this repo with a mandatory zero-error KiCad ERC/DRC self-correction gate before presenting any design as finished. Use whenever creating, editing, routing, or verifying PCBs, schematics, or electronic assemblies.
---

# PCB & Electronics Design (KiCad + Zero-Error ERC/DRC Gate + Populated 3D Build)

Design, route, and verify KiCad schematics, multi-layer PCBs, wiring harnesses, and mechanical enclosures under `projects/<project_name>/`, fixing every KiCad ERC and DRC error as part of the design loop and exporting real populated 3D PCB models (with STEP components, copper traces, and silkscreen labels) so a broken or blank-slab board is never presented as finished.

Before routing, verify each conversion stage against the part data sheet (e.g. a demodulator is not an L-band tuner). Compare pin count, exposed pads, local pad coordinates, orientation and net functions against the exact orderable part. Compare actual trace widths to project rules independently of DRC. Check USB orientation and power in both directions of plug insertion. For SPICE compare AC magnitude, not signed real voltage, and balance source current against loads and quiescent current.

## First pass: eliminate expensive rework

1. List every board, cable and bought-in module. In parallel run the [KiCad preflight](../design-review/scripts/check_kicad.py) on each paired PCB, request missing mating drawings and calculate the DC budget. Reuse project checkers before writing new ones. From repo root, e.g. for sat_rx_usbc run backend/.venv/bin/python projects/sat_rx_usbc/scripts/power_check.py and backend/.venv/bin/python projects/sat_rx_usbc/scripts/check_sdr_fit.py. Inspect the summary status, not just exit codes.
2. Compute Rmax = allowed drop / peak sustained load. Subtract board, vias, joints, both rails of each mated interface and hot wire resistance. If fixed losses consume the budget, stop resizing wire. Rank losses and test one change at a time. Keep the original contact corner; lower limits require a qualified BOM or Kelvin tests, not a new default. Never divide contact resistance by pin count without checking sharing.
3. Check per-element values against both SPICE decks, not just their sum. Test minimum supply, all flips, steady load and load steps. Extend the plateau if needed for settling, retain peak limits and refine timestep. Distinguish wire-only, end-to-end DC and transient results.
4. Locate the module from the fully mated connector face and axes, not the case center. Before detailed CAD, check maximum shell, shoulder gap, insertion, lateral guides, compressed pads and far-end connector together. Perturb offsets in the exported STEP. Missing vendor dimensions? Return a measurement list and conditional fit, not a pass. Keep these quick checks runnable after each edit.

## Offline Terminology Reference

Use `references/pcb-terms.md` in this skill folder as the offline glossary of 64 standard PCB, stackup, routing, via, footprint, finish, signal-integrity, assembly, and DFM terms (with KiCad / DFM rules of thumb). Do not make web calls to look up PCB terminology.

## Project Layout

Every electronics project lives under `projects/<project_name>/`:

- `spine.yaml` — parametric source of truth (board dimensions, key electrical parameters, requirements, BOM).
- `electronics/<project_name>.kicad_sch` — KiCad schematic.
- `electronics/<project_name>.kicad_pcb` — KiCad PCB layout (`Edge.Cuts` outline, footprints, 3D `.step` models, copper pours, routed tracks, vias, keepouts, `F.SilkS` labels).
- `electronics/<project_name>.cir` (optional) — ngspice netlist for AC/DC/transient `circuit_sim` verification.
- `electronics/wiring.yaml` (optional) — external cable/harness definition verified by `wiring_harness`.
- `scripts/enclosure.py` (optional) — parametric CadQuery/SolidCraft mechanical enclosure sharing the exact PCB coordinate frame (`Z` up) and embedding the KiCad-exported populated 3D PCB `.glb`.
- `artifacts/latest/<project_name>.glb` — primary 3D Build viewer asset (enclosure + populated 3D PCB).

## Step 1: Author Schematic, PCB & Mechanical Co-Design

1. **Use the repo's EDA tools** (`engbench_eda_search_library`, `engbench_eda_get_footprint`, `engbench_eda_edit`, `engbench_eda_route`, `engbench_eda_inspect`, `engbench_eda_check_3d`, `engbench_build_electronics`) or direct KiCad S-expression scripts when building boards programmatically.
2. **Lock PCB and enclosure coordinates 1:1.**
   - Document board origin `(0, 0)` to `(PCB_W, PCB_H)`, thickness (`PCB_T`), standoff Z-height, mounting hole coordinates, and connector edge positions (USB-C, SMA, headers, LEDs).
   - Keep `electronics/*.kicad_pcb`, `scripts/enclosure.py`, and `spine.yaml` strictly synchronized whenever board dimensions, mounting holes, connector positions, or printed antenna dimensions change.
3. **Model real copper features on the PCB.**
   - Printed antennas, RF feedlines, shield cans, and keepout zones must be real copper/keepout primitives in `.kicad_pcb` (e.g. exact `F.Cu` patch pad, probe feed via, and `F.Cu` copper-pour keepout polygon) — never leave tiny placeholder footprints when the physical feature has real dimensions.

### Connector gate before routing

- Check the exact manufacturer part and revision against the drawing, library footprint, schematic and STEP. Compare physical pad numbers, pitch, plated slots, shield tabs, locating holes, board-edge line and model offsets. A matching name or a realistic STEP on generic pads is not evidence of a correct footprint.
- For reversible USB-C, map both orientations explicitly: VBUS and ground groups, A6/B6 D+, A7/B7 D−, distinct CC1/CC2 terminations appropriate to port role, SBU disposition and shield strategy. Check the exported netlist by pin. Keep the source spec, local libraries, schematic, PCB and harness mapping consistent. Recheck after regeneration; never fix only the rendered model.
- Do not relax rules or silently trim manufacturer lands to get green checks. Document any deviation and verify solderable area, paste, mask, drill tolerance and fabrication capability against the drawing. Flag unresolved deviations before release. Check data-pair return paths, impedance, skew and stubs separately; ERC/DRC, harness continuity and lumped SPICE do not prove USB compliance.

## Step 2: Mandatory Zero-Error KiCad ERC & DRC Gate

**Hard rule: Never present an electronics or PCB design as finished while KiCad ERC, KiCad DRC, or wiring harness errors exist.**

KiCad ERC and DRC are **agent-owned engineering checks**, not user-facing UI tabs. Run them, read every violation, fix the root cause in the schematic/PCB, and re-run until clean:

Run `python3 .agents/skills/design-review/scripts/check_kicad.py projects/NAME/electronics/NAME.kicad_pcb` from the repository root. Read both reports including warnings, exclusions, ignored rules and schematic parity. Require zero parity issues. Error-only checks and backend summaries cannot replace this step. If unsupported, inspect CLI capabilities and independently compare exported pin nets with board pad nets; mark missing checks unverified. Also run `wiring_harness` when applicable.

### Common ERC / DRC Fixes (Fix Directly, Do Not Ignore)

- **`power_pin_not_driven`**: Add `PWR_FLAG` symbols on power rails (`+5V`, `+3V3`, `GND`, `VBUS`) or ensure a power-output pin drives the net.
- **`pin_not_connected`**: Wire the pin or place an explicit `no_connect` flag on intentionally unused IC pins.
- **`duplicate_reference` / `unannotated`**: Assign unique sequential reference designators (`R1..Rn`, `C1..Cn`, `U1..Un`).
- **`unconnected_items` (DRC ratsnest)**: Route every net cleanly on `F.Cu`/`In1.Cu`/`In2.Cu`/`B.Cu` with proper via size (`>= 0.6 mm` pad, `>= 0.3 mm` drill) and `>= 0.20 mm` clearance.
- **`items_not_allowed` on antenna keepouts**: For microstrip patch antennas, keep the solid `GND` plane underneath on inner/bottom layers and restrict `ant_patch_keepout` to `F.Cu` `copperpour not_allowed` (allowing the patch's own pad and feed track).
- **`clearance` / `courtyard_overlap` / `solder_mask_bridge` / `drill_out_of_range`**: Separate colliding footprints, maintain `>= 0.1 mm` solder mask dams, use `0.6 mm / 0.3 mm` minimum through-hole vias, and keep copper `>= 0.5 mm` inside `Edge.Cuts`.

Loop until:
- **ERC errors = `0`**
- **DRC violations = `0`** and **unconnected items = `0`**
- **Wiring harness errors = `0`** (if applicable)

## Step 3: Populate the 3D CAD Assembly with Real KiCad 3D Models, Copper Traces & Silkscreen Labels

**Never ship a blank green CadQuery slab for a PCB.** Always populate the 3D CAD model with real KiCad component models, copper traces, pads, solder mask, and visible silkscreen reference labels:

1. **Place reference designators on `F.SilkS`.**
   - Ensure every footprint's `(property "Reference" ...)` sits on `(layer "F.SilkS")` (not `F.Fab`) so `U1`, `U2`, `R1`, `C1`, `J1`, `J2`, `ANT1`, etc. render as crisp white silkscreen text on the 3D PCB.
2. **Verify every footprint's 3D `.step` model path.**
   - Audit all `(model "${KICAD8_3DMODEL_DIR}/...")` entries against `/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels/` so every SMD/THT part resolves to a real `.step` model. Remove obsolete 3D model references on printed copper features (like microstrip patch antennas).
3. **Export the populated 3D PCB `.glb` via `kicad-cli`:**
   ```bash
   kicad-cli pcb export glb -o /tmp/pcb_full.glb \
     -D KICAD8_3DMODEL_DIR=/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels \
     -D KICAD9_3DMODEL_DIR=/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels \
     --include-tracks --include-pads --include-zones \
     --include-silkscreen --include-soldermask --subst-models \
     projects/<project_name>/electronics/<project_name>.kicad_pcb
   ```
4. **Embed the KiCad `.glb` directly into the enclosure `.glb` (`scripts/enclosure.py`).**
   - Merge the KiCad GLB (meshes, PBR materials, binary buffers, nodes) into the CadQuery enclosure GLB under a named `kicad_populated_pcb` wrapper node rather than extruding fake box stand-ins for the PCB, USB-C, or SMA connectors.
   - Measure the exported coordinate frame, units and board datum after composing all node transforms. For top-left, Y-down board coordinates and a bottom-left, Y-up shell, use (x − xmin, ymax − y) for shell features. Do not mirror a KiCad export twice. Verify two separated mounting axes and an asymmetric connector or LED against the shell.
   - In aligned millimetres, Z shift = standoff top − measured substrate underside. Exclude pins, solder and copper from the datum. Convert to metres only at the GLB boundary. On sat_rx_usbc the underside was at zero; adding half the 1.6 mm thickness created a false 0.8 mm gap. Measure each export rather than copying a fixed quaternion or offset.

### Cable mating gate before reporting fit

1. Inspect the populated mesh and STEP solids in the same frame. Locate the actual socket lip, contact tails and outward insertion axis, not just the bounding box. Verify the lip faces the opening, not the PCB interior. Check board seating, post axes, component height and lid clearance.
2. Sweep the specified mating plug through both shell halves to full engagement and back out. Include overmould, strain relief, bend radius and tool access. For USB-C check both flips, shell setback and whether the overmould bottoms out first. For SMA check square shoulder corners, threaded length, nut diameter, seat depth and rotation/wrench clearance. Keep intentional mating contact separate from unintended interference.
3. Record plug source or assumed dimensions, insertion depth, minimum gap, clash volume and tolerance stack. Test a known oversize envelope as a negative control. Zero intersection at one pose is insufficient. If the cable drawing or tolerances are unavailable, report nominal envelope clearance only, not verified mating. Recheck after changes and identify affected solver runs.

## Step 4: Verify 2D Circuit Exports & 3D Build Presentation

Before reporting completion to the user:

1. **Verify SVG exports** used by the 3D Build **Circuit** tab:
   ```bash
   kicad-cli sch export svg -o /tmp/sch_svg projects/<project_name>/electronics/<project_name>.kicad_sch
   kicad-cli pcb export svg -o /tmp/pcb.svg --layers F.Cu,B.Cu,F.SilkS,Edge.Cuts --page-size-mode 2 \
     projects/<project_name>/electronics/<project_name>.kicad_pcb
   ```
2. **Re-run `kicad-cli pcb drc`** after any silkscreen or 3D model edit to confirm `0 violations, 0 unconnected items`.
3. **Open in 3D Build** (`werk_mods` `open.viewer` with `filePath` and `projectPath`) and confirm the populated 3D PCB (with real 3D parts, copper traces, and white silkscreen labels), **Circuit** tab, **Circuit → SPICE**, **Wiring harness**, and **RF field** views all reflect the verified design.
4. Report the exact verified check results (`0 ERC errors`, `0 DRC errors`, `0 unconnected items`) in the final summary.

## Acceptance and shared review

Before work, read the [shared design review](../design-review/SKILL.md). Apply its six checks to the requested scope before reporting completion. For solver evidence, run its input freshness check before reuse; flag stale or unverified results.

- Record differential impedance target and stackup source, routed widths and spacing, pair skew, via transitions and return-path discontinuities against interface limits. Identify unverified signal-integrity claims separately from connectivity.
- Compare specified and third-party cables, including short shoulders, bulky grips and both orientations. Check strain relief, bend radius and neighbouring ports. Inspect front and oblique port views for oversized openings or visible PCB; repeat fit checks after cosmetic changes.
- For circuit studies, fingerprint the actual netlist, included device models, stimuli, solver options and source design. Recheck bias and relevant load or supply corners after electrical changes.
