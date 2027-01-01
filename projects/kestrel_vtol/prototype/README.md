# Kestrel | 1:1 fit samples, not an integrated airframe

Print selected stations for external profile and seam checks. These are **solid envelopes**, not hollow skins. There is no space for avionics, no internal structure, retention, alignment keys, joint allowance or structural adhesive specification. Do not install motors, propellers or batteries, load the parts or fly them. Keep the body, wings, tail halves and crown on independent supports. The complete model is an overlay, not an achievable dry assembly.

## One STL per job

Use [schedule.csv](schedule.csv) with [stl/](stl/). One set = 24 source objects, 66 jobs, one copy of each listed file. Do not mirror. The adjacent GLB Build it guide uses whole IDs; its trays count visual components, not procurement lines. Only printable entries have files. Ignore any automatic whole-part bed preview.

- Import millimetres at 100%, retain pose (+Z up), centre XY and drop to bed. Mesh maxima across jobs: X 193.386, Y 188.804, Z 226 mm. On a clear 220 × 220 × 250 machine this leaves at least 13.30 mm on each horizontal side and 24 mm overhead before accessories. Check actual clips, purge line, skirt, support footprint and travel in the slicer. Do not shrink to fit.
- Try PLA, 0.4 mm nozzle, 0.2 mm layers, three perimeters and 8–12% infill as **trial settings**, not validated parameters. Preview continuous top closure and thin edges. Trial a 6 mm brim on tall narrow pieces; add local supports for winglet curls, rounded undersides and recess roofs as needed. Inspect every layer for islands, especially hatch-recess shoulders. Supports may scar datum faces. Sharp trailing edges approach zero thickness and will truncate at finite line width. Reject a sample for measurements where the relevant contour disappears.
- First print `port_wing_0_1_LE.stl` and `port_wing_0_1_TE.stl`. Cool, remove brim, mark ID, top and nose before pairing. Check the 61 mm width and 330 mm centre chord on a flat support. Record shrinkage, rocking, gaps and edge loss with the slicer profile; decide tolerances before continuing. Check filament and time estimates before the large barrels. Tape only for registration; support all spans independently.

| Jobs | Source and placement | Dry registration |
|---:|---|---|
| 48 | Wings including tips; flat Y=20 cut down on both LE and TE | Port −X, starboard +X. Pair front (LE) and back (TE) by strip number. Unrotate per schedule. Work from centre out, IDs 0–5 then winglet; strip numbering resets within each ID. |
| 5 | Radome and body; radome and barrel 1 aft face down, barrels 2–4 forward face down | +Y aft. Join at Y −592, −366, −140 and 86 mm; keep the dorsal recess up. |
| 2 | Hatch halves; flat undersides down | Match at Y −357. Compare over the recess; model floor offset 2 mm, no designed XY fit allowance. Never force insertion. |
| 10 | Tail halves; lower station down, chord along bed Y | Per side: tail 0, three slices of tail 1, tail 2. Station t goes from socket (0) to apex (1); +Z is aircraft up in CAD. |
| 1 | Crown; broad flat bottom down | Compare separately against either tip. No socket cut. |

To recover CAD coordinates from a raw STL vertex, add the three schedule origin components, then rotate around the specified positive axis through global zero by **negative** `degrees` (right-hand rule). This precedes slicer centring. Dimensions and origins are mm, volumes mm³. The GLB viewer instead displays [X,Z,−Y] in metres.

## Checks and holds

- **Pass — geometry export only.** CadQuery 2.8.0, absolute mesh tolerance 0.035 mm, angular 0.09 rad. Regenerate from workspace root: `backend/.venv/bin/python -B projects/kestrel_vtol/prototype/sections.py` (assertions enabled). The generator imports the CAD script without invoking its export entry point. Every section must be a valid single CAD solid; summed cut volumes must match each parent within 0.1%. Each binary STL is read back and checked for bounds ≤204 × 204 × 240 mm, nonzero triangle areas, unique directed edges with opposite mates and signed volume within 1% of CAD (largest observed difference 0.152% rounded up). SHA-256 per file in schedule; to check from this directory: `awk -F, 'NR>1 {print $16 "  stl/" $2}' schedule.csv | shasum -a 256 -c -`. These tests do not detect all self-intersections or qualify slicing.
- **Fail — unified physical fit.** Representative nominal CAD common volumes via `model.objects[a].obj.intersect(model.objects[b].obj).Volume()` in mm³, rounded: port_wing_0 / fuselage 142408; port_wing_2 / port_saddle 11221; port_boom / port_saddle 14527; port_tail_0 / port_tail_socket 68836; port_tail_2 / starboard_tail_2 3084; port_tail_2 / tail_crown 27286. These conflicts are in the source, not slicer errors. Redesign interfaces before attempting assembly. Hatch / body common volume 0 does not prove sliding clearance.
- **Unverified — process, visual and release.** No physical prints, tolerance stack, full collision sweep or interactive replay verified. Inspect guide focus and motion in 3D Build and measure first articles. No production release. Electrical and solver checks are outside this unpowered fit study.

Source fingerprints (SHA-256 relative to project; regenerate and recheck if changed):

```
e63741ecb9846beabc1c81b6925c147c401b3f079f05559377deec6f3099d261  scripts/kestrel.py
71f1e3c528864a1e2a3440280b25b28d0542d1a54ca811dcc07271ba0bec707b  spine.yaml
9ecb025b2f071bdce3329434e9e3332323d6b58baa31564367eece896827c1f9  artifacts/latest/kestrel_vtol.glb
```
