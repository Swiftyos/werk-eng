# PCB & Electronics Terminology Reference (64 Terms)

Offline glossary of accurate PCB, stackup, routing, footprint, finish, signal-integrity, assembly, and DFM terminology with KiCad / DFM rules of thumb.

## 01. Board & Stackup

1. **FR-4 substrate** (`εr ≈ 4.4`, `t = 1.60 mm ±10%`) — The stiff sheet of woven glass fibre and resin that forms the body of most circuit boards.
2. **Copper weight (1 oz / 2 oz)** (`1 oz = 35 µm`, `2 oz = 70 µm`) — How thick the copper on the board is, named by how much one square foot of it weighs.
3. **Core** (`Cu clad L2/L3`, rigid core) — A rigid, fully hardened sheet of board material that already has copper bonded onto it.
4. **Prepreg** (B-stage resin) — A soft, uncured sheet of resin-soaked glass fibre that glues layers together when the board is pressed and heated.
5. **Layer stackup** (e.g. `L1 SIG / L2 GND / L3 PWR / L4 SIG`) — The ordered sandwich of copper layers and insulating layers that makes up the board.
6. **Board outline (`Edge.Cuts`)** (closed loop, `≥ 0.3 mm` Cu clearance) — The line that sets the physical edge and shape of the finished board.
7. **Keep-out zone** — A marked area where copper pours, tracks, vias, or parts are not allowed.
8. **Mounting hole** (e.g. `Ø3.2 mm` for M3, NPTH + `1 mm` clearance) — A hole used to screw or bolt the board into a case or onto spacers.

## 02. Traces & Routing

9. **Trace (track)** — A thin copper line on the board that carries electricity from one pad to another.
10. **Trace width** (`~0.2 mm` signal, `≥ 1.0 mm` for `1 A+` power) — How wide a copper line is, which decides how much current it can carry without heating up.
11. **Net** (e.g. `+3V3`, `GND`, `USB_DP`) — One electrical connection: every pad and trace that must be joined together belongs to the same net.
12. **Differential pair** (e.g. USB `D+ / D−`, `Zdiff = 90 Ω`) — Two traces routed side by side that carry equal and opposite signals, used for fast links such as USB.
13. **Length matching (meander)** (`L1 = L2`, `gap ≥ 3W`) — Adding gentle zig-zags to a shorter trace so two traces end up the same length and their signals arrive together.
14. **45° mitre corner** (`45° ✓`, avoid sharp `90° ✗`) — A corner where a trace turns in two gentle 45-degree steps instead of one sharp 90-degree bend.
15. **Copper pour (zone)** (e.g. `GND` zone + `0.2 mm` clearance) — A large filled area of copper, often connected to ground, that covers unused space on a layer.
16. **Neckdown** (`W1 → W2 → W1`) — Briefly narrowing a wide trace so it can squeeze between closely spaced pads.

## 03. Vias & Holes

17. **Through-hole via** (standard `0.3 mm` drill / `0.6 mm` pad, `L1 → L4`) — A small copper-lined hole drilled all the way through the board to carry a trace from one layer to another.
18. **Blind via** (`L1 → L2`, partial depth) — A via that starts on an outer layer and stops at an inner layer without going all the way through.
19. **Buried via** (`L2 ↔ L3`, internal only) — A via hidden inside the board that connects inner layers only and cannot be seen from outside.
20. **Microvia** (laser-drilled, `Ø ≤ 0.15 mm`) — A tiny laser-drilled via, usually linking two neighbouring layers under fine-pitch chips.
21. **Via-in-pad (VIPPO)** (filled & capped) — Placing a via directly inside a component pad to save space on crowded boards.
22. **Thermal via** (e.g. `3×3` array under exposed pad `EPAD → GND`) — A group of vias under a hot chip that carries heat down into an inner or bottom copper plane.
23. **Stitching via** (`GND` via fence, spacing `≤ λ/20`) — Extra ground vias placed across the board to tie top and bottom ground pours firmly together.
24. **Castellated hole** (half-plated edge) — A plated half-hole cut along the board edge so a small module can be soldered flat onto another board.

## 04. Pads, Footprints & Packages

25. **SMD pad** (IPC-7351 land on `F.Cu`/`B.Cu`) — A flat patch of exposed metal on the board surface where a surface-mount part is soldered.
26. **Through-hole pad (PTH)** (`Øhole = pin + 0.25 mm`) — A copper ring around a plated hole that a component leg passes through before being soldered.
27. **Annular ring** (`AR = (D − d) / 2`, `min AR ≥ 0.15 mm`) — The width of the copper ring left around a drilled hole on a pad or via.
28. **Thermal relief** (4-spoke relief) — Narrow copper spokes joining a pad to a large pour so the pour does not wick away soldering heat.
29. **Footprint** (1:1 pin mapping to schematic symbol) — The exact pattern of pads, holes, and silkscreen outlines drawn on the board for one specific physical part.
30. **Pitch** (`e`, centre-to-centre) — The centre-to-centre distance between neighbouring pins or pads on a component.
31. **Courtyard (`F.CrtYd`)** (`body + 0.25 mm`, no overlap) — The invisible clearance box around a footprint showing the space needed to place and rework the part.
32. **Pin 1 indicator** (dot, bevel, or notch) — A dot, chamfer, or notch on the board and chip showing which way round the part must be fitted.

## 05. Solder Mask, Silkscreen & Finishes

33. **Solder mask (`F.Mask` / `B.Mask`)** — The coloured protective coating (usually green) that covers copper traces and leaves only pads open for solder.
34. **Solder mask dam** (`dam ≥ 0.1 mm`) — The thin strip of solder mask left between two close pads to stop molten solder bridging across them.
35. **SMD vs NSMD pad** — Two ways to define a pad's size: Solder-Mask-Defined (mask overlaps copper) or Non-Solder-Mask-Defined (copper sits inside a wider mask opening).
36. **Silkscreen (`F.SilkS` / `B.SilkS`)** (`H ≥ 0.8 mm`, `W = 0.15 mm`) — The ink layer printed on top of the board for labels, outlines, polarity marks, and version numbers.
37. **Reference designator** (`R1`, `C4`, `U2`, `J1`, `ANT1`) — The short code printed beside each part linking the board back to the schematic and BOM.
38. **HASL finish** (Sn / Pb-free, slightly domed) — A budget surface finish where exposed pads are dipped in molten solder and blown level with hot air.
39. **ENIG finish** (flat `Au / Ni / Cu`, coplanar for QFN/BGA) — A thin layer of gold over nickel on every pad, giving a completely flat, easy-to-solder surface.
40. **Solder paste stencil (`F.Paste`)** (`~90%` pad area, `0.12 mm` stainless steel) — A thin stainless-steel sheet with laser-cut openings used to squeegee solder paste onto SMD pads before reflow.

## 06. Power, Ground & Signal Integrity

41. **Ground plane** — A continuous copper layer connected to `0 V` that gives every signal a quiet, low-resistance reference.
42. **Power plane** — A dedicated copper layer or wide island that distributes supply voltages such as `3.3 V` and `5 V` across the board.
43. **Decoupling capacitor** (e.g. `100 nF` right at IC `VDD` pin) — A small capacitor placed right next to a chip's power pin to supply sudden bursts of current and keep voltage steady.
44. **Return path** — The route current takes back to its source; at high speed it hugs the ground copper directly underneath the signal trace.
45. **Controlled impedance** (e.g. `Z0 = 50 Ω` RF, `Zdiff = 90 Ω` USB) — Sizing a trace's width and height above ground so fast signals travel without bouncing back as reflections.
46. **Crosstalk** (`keep ≥ 3W` spacing) — Unwanted signal leaking from one trace into a neighbouring trace because they run too close together.
47. **Pull-up / pull-down resistor** (e.g. `10 kΩ` to `+3V3` or `GND`) — A resistor tying a signal line gently to power or ground so it sits at a known level when nothing is driving it.
48. **Ferrite bead** — A small passive part that blocks high-frequency electrical noise while letting steady DC power pass through.

## 07. Assembly, Testing & Panelisation

49. **Fiducial mark** (`Ø1.0 mm` bare Cu / `Ø2.0 mm` mask opening) — A small bare copper circle with a clear mask ring that assembly machines use as an optical alignment target.
50. **Test point** (`TP1`) — An exposed pad or small loop added on purpose so you can probe a signal or power rail with a multimeter or scope.
51. **Pogo-pin pad** (`Ø1.2 mm` ENIG pad) — A flat, bare test pad on the bottom of a board meant to be contacted by spring-loaded pins in a test jig.
52. **BOM & pick-and-place (CPL)** (`Ref | Val | X, Y, Rot`) — The shopping list of every part (BOM) and the coordinate file (CPL) telling the assembly machine where and how to place each one.
53. **Reflow soldering** (`~245 °C` peak profile) — Heating a pasted and populated board through a controlled temperature profile so all SMD joints melt and solidify together.
54. **Panelisation** — Arranging several copies of a board inside one larger frame with rails so factories can assemble and test them efficiently.
55. **V-score** (`30°` V-groove, `1/3` depth per side) — Straight V-shaped grooves cut partway into the top and bottom of a panel so rectangular boards snap cleanly apart.
56. **Mouse bites (breakaway tab)** (e.g. `5 × Ø0.5 mm` drills) — Small tabs perforated with a row of tiny drill holes that hold odd-shaped boards inside a panel until snapped out.

## 08. Rules & DFM

57. **Clearance** (`≥ 0.2 mm` low-voltage air gap) — The shortest straight-line distance through air between two conductive parts on different nets.
58. **Creepage** (surface path / milled slot) — The shortest distance measured along the board surface between two conductors — crucial for high-voltage safety.
59. **DRC (Design Rule Check)** — The automated check in your PCB tool that catches shorts, tiny gaps, missing connections, and factory-limit errors.
60. **Gerber files** (RS-274X layer set + `.drl` drill files) — The standard set of 2D layer files (copper, mask, silkscreen, outline, plus drill files) sent to the factory to build your board.
61. **Tombstoning** — An assembly fault where one end of a tiny chip resistor or capacitor melts first and pulls the part upright like a gravestone.
62. **Solder bridge** — An accidental blob of solder joining two neighbouring pins or pads together, creating a short circuit.
63. **Acid trap** (avoid `< 90°` acute inner trace angles) — A sharp inner corner where traces meet at an acute angle, which can trap etching chemical and chew into the copper.
64. **Teardrop** — A smooth flared taper added where a narrow trace meets a pad or via to strengthen the joint against drill drift.
