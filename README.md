# Werk Engineering Toolkit

**3D Build** is a full professional engineering toolkit for **n8n Werk**. It combines an AI-guided engineering lifecycle, specialist design and simulation tools, an eng-bench backend, and an interactive 3D viewer. Use it for mechanical products, electronics, robotics, aircraft, and mixed hardware projects, from the first brief through requirements, design, verification, manufacturing preparation, and release review.

The toolkit helps structure and perform engineering work; it does not replace engineering judgment or certify a design. Viewer previews, animations, and simulations are not physical validation. Review requirements, assumptions, evidence, and open issues before manufacture or release.

## What is included

| Area | Capabilities |
| --- | --- |
| Engineering lifecycle | Concept briefs, measurable requirements, standards and hazards, architecture, interfaces, sizing, design reviews, verification, pilot builds, and release records |
| Mechanical and robotics | Parametric CAD, assemblies and fit checks, DFM/DFA review and animated assembly guides |
| Electronics and wiring | KiCad schematics and PCBs, ERC/DRC checks, harness routing, clipping, slack, and motion studies |
| Simulation and analysis | Structural FEA, thermal and CFD studies, RF and antenna simulation, aircraft aerodynamics, flight dynamics, and powered-wake studies |
| 3D Build viewer | SolidCraft `.sc`, glTF/GLB, STEP, and `spine.yaml`; parts and feature history, supported parameter edits, STEP export, exploded and section views, finishes, wiring, and animated assembly guides |
| Product media | Blender renders, annotated and exploded views, product videos, and web-ready GIFs |

Specialist skills load only when needed. Every project keeps its own revisioned requirements, design files, evidence, and progress rather than relying on chat alone.

## Install

### Prerequisites

- n8n Werk with access to **Settings → Mods**.
- Node.js 22.21+ and npm.
- Git to clone or update the repository.
- Python 3, `uv`, and `pnpm` for the engineering backend. Individual adapters can have additional requirements; 3D Build reports platform exclusions and setup issues.

From a checkout of this repository:

```sh
npm ci
npm run install:mod
```

This builds the mod and copies it into the n8n Werk user mods folder. In Werk, open **Settings → Mods → Reload**, then open **3D Build** from the left rail.

To distribute or install an archive instead:

```sh
npm run pack
```

Install the generated `dist/3d-build.werkmod` through **Settings → Mods**.

### Set up the engineering backend

1. Open **3D Build** and check core readiness.
2. Install any missing prerequisites. Review the proposed commands before confirming.
3. Use **Installation options** for a dry run or individual tool groups, or choose **Install all tools** for the full toolkit.
4. Open **Tool inventory** to probe adapters, inspect pins and install options, and check for updates. Update only compatible tools; some apps, including Blender on Apple Silicon, must be quit before updating.
5. Open a model in the separate **3D Build** viewer. A custom backend path in **3D Build → Settings** must point to updated backend code after an upgrade.

## Create your first project

The fastest way is to let Werk guide the lifecycle. Open a workspace with this mod installed and send:

> Create revision A of an indoor wall-mounted temperature sensor in `projects/my_sensor/A`. Follow `engineering-start`. Start with the brief, measurable requirements, standards, and hazards. Ask me for missing operating constraints. Do not start fabrication or claim release readiness.

Then:

1. **Define the outcome.** Describe what the product must do, where it will operate, who it is for, expected quantity, constraints, and measurable success criteria.
2. **Create a revision folder.** The agent initializes `projects/my_sensor/A` with templates such as `brief.md`, `requirements.csv`, `hazards.csv`, `progress.csv`, CAD, BOM, test, and release records. Templates are starting points, not completed engineering.
3. **Complete the first phases.** Replace templates with project-specific content, record exact identifiers and units, and link claims to real evidence. Update `progress.csv` only when the required review evidence exists.
4. **Continue at the next gate.** Ask Werk to continue. It reads the current revision and loads the next appropriate specialist instead of restarting or skipping unresolved dependencies.
5. **Inspect and verify.** Open generated GLB or STEP files in **3D Build**. Run the planned analyses and tests, record results, and use `design-review` before reusing results, claiming completion, or handing off for manufacture.

To scaffold the same revision manually from the repository root:

```sh
python3 scripts/project/project.py init projects/my_sensor/A
python3 scripts/project/project.py check projects/my_sensor/A
```

Use a new revision directory such as `B` for the next revision; do not overwrite earlier evidence. `project.py check` validates handoff structure and finds the next incomplete phase. It does not establish engineering validity or authorize production.

Progress IDs are tracker labels, not skill names. Existing robotics revisions use the same checker. Aircraft and VTOL projects add `aircraft-design`.

## Feature reference

### Try it

**Mine · mapping network** is an original 96 × 144 m tunnel layout inspired by subterranean mapping challenges. In Simulation → Survey progress, explore three ground loops, five blind headings, six junctions and four excavated halls. From junction 02, rise to 18 m and fly east through the cyan-marked upper passage to the 42 m shaft at 03. Survey history is separate for each altitude band. The 18 m horizontal scan uses ideal pose and box intersections, not SLAM or the Gazebo simulator. Reset clears the trail. **Inspection drone course** has six over/under targets in two directions from the launch apron. Centre-height proximity counts a visit, not proof of obstacle clearance.

Open a model and choose **Try it**. **Simulation** opens the environment, motion and sensor settings. **Use suggested setup** restores the recommendation. Selection uses keywords in the task, model and project names, Kestrel rotor groups and model span, not an analysis of physical capabilities. W/S drive, A/D turn, Q/E strafe, R/F climb or descend. The movement button opens touch controls.

Agents can call the 3D Build mod RPC `open.viewer` with a payload like `{"filePath":"/absolute/path/to/model.glb","mode":"try","tryTask":"inspect an industrial site"}`. Optional `tryEnvironment` and `tryProfile` override the suggestion (IDs in `src/ui/try-world.ts` and `src/ui/try-motion.ts`). The user can still switch manually. These are interactive estimates: room details and distant scenery are not all collision or sensor geometry. Rotor animation is visual, not measured RPM or a thrust solver.

**Forces & mass** configures an assisted point-mass flight preview. **Move objects** switches control to loose crates or added cubes. Rigid contacts use box proxies, a shared friction setting and a 120 Hz step. The harbour trolley and hoist drive a kinematic spreader. Other scenery is fixed or decorative. Servo hinges use estimated inertia and user-entered limits; overload does not predict fracture. Surface wakes and waves are visual, not hull hydrodynamics. Default mass, thrust, drag, friction, material properties and sensor coefficients are not calibrated to the loaded model.

The outdoor renderer incorporates Aura-Lab code under `vendor/aura/LICENSE`. See `vendor/aura/rebuild.mjs` and `vendor/try-maps/CREDITS.md` for provenance.

### Shared aerodynamic studies

The [Metal wind tunnel](backend/aero/README.md) accepts GLB/STL assemblies on uniform or nested grids. It supports interpolated walls, [powered actuator disks](backend/aero/disks.md), six-component histories and grid screening. Use the [independent OpenFOAM workflow](backend/aero/foam.md) for unpowered comparisons. Use the [experimental comparison workflow](backend/aero/experiment.md) for measured aircraft and rotor loads. These are standalone backend commands, not viewer settings.

### Physical wiring

Open [the bench demo](projects/wiring_demo/bench.gltf) in the built mod, then choose **Wiring harness**. The demo is an illustrative envelope study, not production hardware. With Node dependencies installed, run `npm run build` and `cd backend && uv sync --all-packages`. Install the updated mod to use it in Werk; an existing custom backend override must also point to updated code. No WireViz dependency is required for 3D routing.

In the main CAD view, **Wires** toggles the live harness. Pick a visible wire or use the selector to highlight it, then **Solo** to hide the other runs. Section cuts clip the harness. Exploding the assembly hides the installed routes until you reassemble. This display uses the CAD scene, not the routing obstacle boxes, and does not perform mesh collision checks. Saved reports without a live source are opt-in snapshots.

Use Z-up millimetres in the assembly frame. For multi-model projects set `physical.cad_model` to the project-relative model path to prevent overlaying unrelated models. On a KiCad board, the exact matching `physical.imports[].pcb` path enables outline centering, Y reversal and removal of the import offset; define mating heights explicitly. A board with only an explicit `cad_model` uses already-centered CAD coordinates.

The viewer discovers [electronics/harness.yaml](projects/wiring_demo/electronics/harness.yaml) beside the model or in its project root. Existing electrical-only harnesses remain report-only. Pick two ports to connect them, select a wire to route it, or use **Install** for playback. Live edits rewrite YAML (including formatting and comments); use a version-controlled copy. The electrical report is a snapshot, not a live result. Run `wiring_harness` again after changes. See the [wiring skill](.agents/skills/wiring-design/SKILL.md) for schema, tools and limits.

### Native SolidCraft workbench

Open a ZIP-format .sc file with **3D Build**, or open a project and choose an SC entry from its model menu. A project-root native document ranks ahead of previews; archives rank behind current models. An explicit file always opens that file. Discovery skips managed runs; use the artifact link or file path for a run snapshot.

- **History** lists named parameters and native timeline features. Select a feature to highlight its first linked body, or use the body links. Pick the model to inspect a linked feature. **Parts** shows the engineering metadata. Displayed dimensions are measured from the metre-based GLB; native expressions retain the document's own units.
- Change one supported scalar, named expression or suppression flag and choose **Save edited copy**. SolidCraft saves, reopens, checks the edit, and tessellates before publishing a unique sibling. The viewer switches to the copy with the previous camera. **Export STEP** writes a unique sibling from the saved source, not unsaved fields. No write-back to the original, generator, spine, database, or run records. Use a working copy outside managed runs.
- Complex or ambiguous fields are read-only. Not a sketch editor or dependency solver: invalid expressions, failing features, unidentifiable meshes and empty exports can prevent a save. Only exact named body links and known native feature associations are available. Implicit multi-body targets may not link. Body IDs use unique native names (e.g. `body:Plate`), stable across dimension changes but not renames. Timeline IDs are document-local.
- Use exact body IDs, raw body names or `feature:2` for a single-body feature as part IDs in the nearest project.db (preferred) or spine.yaml. Conflicting matches remain unassigned. No inferred material, density-based weight, joint or solver overlay. Native files are not proof of a matching solver revision. Prior results stay unverified; rerun against verified inputs. Script-generated projects still use the explicit engineering build flow. Opening a native snapshot does not run the project build or change its sources.
- Visual rules in `<stem>.finishes.json` use the same names or prefixes, separate from materials. Exact rules override prefixes and project/embedded finishes. Reopen after changing metadata. A saved copy has its own stem; copy the sidecar under that stem to reuse external styling.

**Runtime:** tested on macOS with SolidCraft 0.76.0 at `/Applications/SolidCraft.app` and sandbox-exec. The isolated CLI uses fixed commands and a private temporary directory, not the backend Python SDK (which pins 0.80.x). No Python environment is required to open a design. Only regular native files up to 128 MiB are accepted. Save has a 25-second rebuild window and requires a writable directory with hard-link support. No external reference resolution. The three-entry, in-memory native cache shares in-flight builds and keys geometry and history by source bytes plus engine fingerprint. Project metadata is re-read on prepare. A sibling GLB is never used as the native source.

**Regression:** on Node 22.21+ run `npm ci`, `npm run build`, `npm run typecheck` and `node --test scripts/test-*.mjs`. The native test skips without the app. It works in temporary directories on a generated two-body model and a copy of the historical 91-feature rack, not the current assembly. None of these commands install or reload the mod.

### Visual finishes

Keep the engineering material in `metadata.material`. Add `metadata.finish` to a spine part or `extras.finish` to a glTF node to change appearance without changing density or simulation inputs. An explicit spine color tints the finish. Textures and transparent surfaces are preserved.

For multi-component exports, put a file named after the model (e.g. `pump.finishes.json` for `pump.glb`) beside the model or in the project root. Reopen the model after editing. Example:

```json
{"*": "satin-paint", "bolt_*": "zinc-plated", "shaft": "polished-chrome"}
```

The file next to the model wins. Exact part IDs beat the longest matching prefix, then `*`. File rules take priority over embedded finish metadata. With no recognized finish, the viewer uses the engineering material or original appearance. Inspect the result in Parts → expand a part → Visual finish.

Presets: `matte-powder-coat`, `satin-paint`, `gloss-paint`, `zinc-plated`, `polished-chrome`, `brushed-metal`, `black-oxide` and `textured-rubber`.

## Development

All host, sidecar, and UI source files live in `src/` (TypeScript) and compile into `dist/`:

```sh
npm install
npm run typecheck
npm run build
```
