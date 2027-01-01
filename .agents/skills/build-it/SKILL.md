---
name: build-it
description: Author, validate and inspect version 1 .build.json sidecars for animated assembly guides in 3D Build, including trays, tools, preparation and shopping lists.
---

# Build It guides

Read the model, supporting drawings/BOM and any existing sidecar first. Inspect the loaded viewer's part IDs, final centers, sizes and units; use exact IDs, not display labels. Save strict JSON next to the model at `<full model path>.build.json` (e.g. `lamp.glb.build.json`). No sidecar means illustrative bottom-up placement only. Do not substitute guesses for verified operations, quantities or safety limits.

```json
{
  "version": 1,
  "parts": [
    {"id":"base", "label":"Plate", "category":"printable", "process":"Print", "material":"PLA"},
    {"id":"pin", "category":"hardware", "process":"Buy", "quantity":2, "notes":"One spare"},
    {"id":"cap", "category":"fabricated", "process":"CNC"}
  ],
  "supplies": ["Cleaning cloth"],
  "tools": ["Calipers"],
  "prep": [{"title":"Prepare plate", "instruction":"Check hole diameter against the drawing.", "show":["base"]}],
  "steps": [
    {
      "title":"Seat pin and cap", "instruction":"Seat the pin, then lower and turn the cap.",
      "warning":"Stop if either part binds.", "duration":5, "mode":"sequence",
      "actions":[
        {"type":"insert", "part":"pin", "offsets":[[2,8,0],[0,8,0],[0,0,0]]},
        {"type":"rotate", "part":"cap", "from":[0,4,0], "axis":[0,1,0], "degrees":90}
      ]
    },
    {
      "section":"Checks", "title":"Inspect rim", "instruction":"Check that the rim sits flush.",
      "actions":[{"type":"inspect", "part":"cap", "start":0.1, "end":0.9, "toolPath":[[-1,0,0],[1,0,0]]}]
    }
  ]
}
```

## Schema v1

- Require numeric `version: 1` and nonempty `steps`. Optional `parts` overrides per ID as above; quantity is a positive integer (default 1), not a geometry multiplier. Category groups trays; process describes the operation. `supplies`, `tools` are unique string lists. `initial` lists IDs visible before optional `prep` steps; default none.
- Each step requires `title`, `instruction`. Optional `section`, `warning`, `tools`, `duration` (0.1–3600 seconds; default 3), `show`, `hide`, `focus` (ID lists). Visibility persists. Actions reveal their targets; remove hides its target **next** step. Focus defaults to animated and newly shown IDs. Omit `actions` for text-only checks.
- `actions`: nonempty list, one track per part per step. `mode` defaults to `parallel`; `sequence` splits time equally. Explicit paired `start` and `end` override slots (0 ≤ start < end ≤ 1). Use separate steps to repeat a part. Optional `highlight` boolean.
- Each action requires `part` and `type`: `insert`/`move` approach from above, `rotate` starts at 90°, `fasten` at 720° with driver, `remove` departs upwards. `glue`, `print`, `cut`, `route`, `inspect` cue glue, nozzle, cutter, probe, probe respectively. Override `tool` with one of those five cue names or `false`. `toolPath` requires a cue; points are relative to the **final part center**, independent of motion. Cues are illustrative, not machine instructions.
- World XYZ, Y up, model units. `from` is a starting translation relative to the final pose; `remove` instead accepts departure `to`. Alternatively give `offsets` (≥2 XYZ triples ending at zero, or starting at zero for remove). Nonzero `axis` defaults to +Y. `degrees` is the signed **starting** rotation about the part's own center, returning to zero.

## Inventory before animation

For a mixed assembly reconcile every exact ID with the BOM. Assign `category` explicitly on known `parts` entries: `electronics` (including bought boards, motors and sensors), `hardware` (standard mechanical items), `fabricated` (machined, cut or custom harness), `printable` (verified print candidates), or `purchased` (other bought items). These are the only accepted spellings. Do not use “Buy” as a category, or claim a procurement decision from name inference. Leave unknown category absent, record unresolved classification in notes and inspect the compiled group. Check the Parts tab, trays, shopping list and CSV for misclassification and duplicates across subassemblies. Multiple visual meshes may represent one purchased unit; list that relationship rather than ordering every mesh.

## Printing

Use a dedicated step with one action: `{"type":"print","part":"bottom_shell"}`. Name its section “Make the bottom shell”. The viewer isolates the part on an FDM bed, traces its mesh contours and reveals 36 illustrative layers. Timing defaults to 14 seconds. Do not add motion or tool overrides to a print step. Printing does not install the part; explicitly insert it later. The visual bed is scaled to the model and is not a machine capacity check or G-code. Missing guides use material-based previews including PETG. Compare saved revision materials to the project spine; disclose mismatches instead of silently changing hardware.

A printable category alone does not create a print action. Do not animate an oversized parent as one printable job. For segmented jobs provide an ID → filenames/quantities schedule, scale, orientation, measured bed bounds including clearance, and intended registration. Inspect each actual STL for closure, degeneracy and scale. Check the real printer and slicer before claiming printability. Distinguish solid fit coupons, functional parts and load-bearing components. Report files generated separately from parts physically printed.

## Validate and inspect

Run `npm run test:build-it`. For self-contained geometry GLBs, use Node 22.15+ and `node backend/build-it/inspect.mjs model.glb --parts` to get exact IDs, centers and sizes, then `node backend/build-it/inspect.mjs model.glb` to compile its sidecar (or pass another JSON path instead of --parts). Coordinates are [CAD X, CAD Z, −CAD Y] in scene units, often metres. Use the viewer for textured or converted models. Re-enter Build it to reload edits. For the actual sidecar call `compileGuide(modelParts, JSON.parse(sidecarText))` from `dist/build-it/index.js` with viewer records `{id,label?,center,size}`. Fix reported field paths, unknown IDs, conflicting visibility or timing; never silently replace invalid input with fallback. Confirm `generated === false`. Inspect `steps` snapshots, replay and scrub each boundary in 3D Build, checking approach, removal, tool contact, focus and clearance. Compare tray counts and shopping text with the BOM. Record unverified tolerances, hazards and physical checks separately; animation is not fit or safety validation.

For a worked example, run `node backend/build-it/inspect.mjs projects/sat_rx_usbc/artifacts/latest/sat_rx_enclosure.glb backend/build-it/examples/sat_rx_enclosure.glb.build.json`. This example illustrates printing the shell and closing the enclosure, not hardware release. Keep files under 1 MiB, 2,000 steps and 500,000 total visible part references.
