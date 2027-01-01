# 3D Build (n8n Werk Mod)

Unified n8n Werk mod combining:

- **3D Build viewer** (`src/ui/viewer.html`): Interactive 3D CAD artifact tab for SolidCraft (`.sc`), glTF, GLB, STEP (`.step`/`.stp` via OpenCASCADE WASM), and `spine.yaml` materials with studio lighting, X-Ray, exploded view, section cuts, and saved views.
- **Backend setup** (`src/ui/panel.html`): Check the bundled eng-bench backend, probe adapters, compare tool versions and install dependencies. Engineering operations remain available through `mod:3d-build`.

## Try it

**Mine · mapping network** is an original 96 × 144 m tunnel layout inspired by subterranean mapping challenges. In Simulation → Survey progress, explore three ground loops, five blind headings, six junctions and four excavated halls. From junction 02, rise to 18 m and fly east through the cyan-marked upper passage to the 42 m shaft at 03. Survey history is separate for each altitude band. The 18 m horizontal scan uses ideal pose and box intersections, not SLAM or the Gazebo simulator. Reset clears the trail. **Inspection drone course** has six over/under targets in two directions from the launch apron. Centre-height proximity counts a visit, not proof of obstacle clearance.

Open a model and choose **Try it**. **Simulation** opens the environment, motion and sensor settings. **Use suggested setup** restores the recommendation. Selection uses keywords in the task, model and project names, Kestrel rotor groups and model span, not an analysis of physical capabilities. W/S drive, A/D turn, Q/E strafe, R/F climb or descend. The movement button opens touch controls.

Agents can call the 3D Build mod RPC `open.viewer` with a payload like `{"filePath":"/absolute/path/to/model.glb","mode":"try","tryTask":"inspect an industrial site"}`. Optional `tryEnvironment` and `tryProfile` override the suggestion (IDs in `src/ui/try-world.ts` and `src/ui/try-motion.ts`). The user can still switch manually. These are interactive estimates: room details and distant scenery are not all collision or sensor geometry. Rotor animation is visual, not measured RPM or a thrust solver.

**Forces & mass** configures an assisted point-mass flight preview. **Move objects** switches control to loose crates or added cubes. Rigid contacts use box proxies, a shared friction setting and a 120 Hz step. The harbour trolley and hoist drive a kinematic spreader. Other scenery is fixed or decorative. Servo hinges use estimated inertia and user-entered limits; overload does not predict fracture. Surface wakes and waves are visual, not hull hydrodynamics. Default mass, thrust, drag, friction, material properties and sensor coefficients are not calibrated to the loaded model.

The outdoor renderer incorporates Aura-Lab code under `vendor/aura/LICENSE`. See `vendor/aura/rebuild.mjs` and `vendor/try-maps/CREDITS.md` for provenance.

## Shared aerodynamic studies

The [Metal wind tunnel](backend/aero/README.md) accepts GLB/STL assemblies on uniform or nested grids. It supports interpolated walls, [powered actuator disks](backend/aero/disks.md), six-component histories and grid screening. Use the [independent OpenFOAM workflow](backend/aero/foam.md) for unpowered comparisons. Use the [experimental comparison workflow](backend/aero/experiment.md) for measured aircraft and rotor loads. These are standalone backend commands, not viewer settings.

## Physical wiring

Open [the bench demo](projects/wiring_demo/bench.gltf) in the built mod, then choose **Wiring harness**. The demo is an illustrative envelope study, not production hardware. With Node dependencies installed, run `npm run build` and `cd backend && uv sync --all-packages`. Install the updated mod to use it in Werk; an existing custom backend override must also point to updated code. No WireViz dependency is required for 3D routing.

In the main CAD view, **Wires** toggles the live harness. Pick a visible wire or use the selector to highlight it, then **Solo** to hide the other runs. Section cuts clip the harness. Exploding the assembly hides the installed routes until you reassemble. This display uses the CAD scene, not the routing obstacle boxes, and does not perform mesh collision checks. Saved reports without a live source are opt-in snapshots.

Use Z-up millimetres in the assembly frame. For multi-model projects set `physical.cad_model` to the project-relative model path to prevent overlaying unrelated models. On a KiCad board, the exact matching `physical.imports[].pcb` path enables outline centering, Y reversal and removal of the import offset; define mating heights explicitly. A board with only an explicit `cad_model` uses already-centered CAD coordinates.

The viewer discovers [electronics/harness.yaml](projects/wiring_demo/electronics/harness.yaml) beside the model or in its project root. Existing electrical-only harnesses remain report-only. Pick two ports to connect them, select a wire to route it, or use **Install** for playback. Live edits rewrite YAML (including formatting and comments); use a version-controlled copy. The electrical report is a snapshot, not a live result. Run `wiring_harness` again after changes. See the [wiring skill](.agents/skills/wiring-design/SKILL.md) for schema, tools and limits.

## Native SolidCraft workbench

Open a ZIP-format .sc file with **3D Build**, or open a project and choose an SC entry from its model menu. A project-root native document ranks ahead of previews; archives rank behind current models. An explicit file always opens that file. Discovery skips managed runs; use the artifact link or file path for a run snapshot.

- **History** lists named parameters and native timeline features. Select a feature to highlight its first linked body, or use the body links. Pick the model to inspect a linked feature. **Parts** shows the engineering metadata. Displayed dimensions are measured from the metre-based GLB; native expressions retain the document's own units.
- Change one supported scalar, named expression or suppression flag and choose **Save edited copy**. SolidCraft saves, reopens, checks the edit, and tessellates before publishing a unique sibling. The viewer switches to the copy with the previous camera. **Export STEP** writes a unique sibling from the saved source, not unsaved fields. No write-back to the original, generator, spine, database, or run records. Use a working copy outside managed runs.
- Complex or ambiguous fields are read-only. Not a sketch editor or dependency solver: invalid expressions, failing features, unidentifiable meshes and empty exports can prevent a save. Only exact named body links and known native feature associations are available. Implicit multi-body targets may not link. Body IDs use unique native names (e.g. `body:Plate`), stable across dimension changes but not renames. Timeline IDs are document-local.
- Use exact body IDs, raw body names or `feature:2` for a single-body feature as part IDs in the nearest project.db (preferred) or spine.yaml. Conflicting matches remain unassigned. No inferred material, density-based weight, joint or solver overlay. Native files are not proof of a matching solver revision. Prior results stay unverified; rerun against verified inputs. Script-generated projects still use the explicit engineering build flow. Opening a native snapshot does not run the project build or change its sources.
- Visual rules in `<stem>.finishes.json` use the same names or prefixes, separate from materials. Exact rules override prefixes and project/embedded finishes. Reopen after changing metadata. A saved copy has its own stem; copy the sidecar under that stem to reuse external styling.

**Runtime:** tested on macOS with SolidCraft 0.76.0 at `/Applications/SolidCraft.app` and sandbox-exec. The isolated CLI uses fixed commands and a private temporary directory, not the backend Python SDK (which pins 0.80.x). No Python environment is required to open a design. Only regular native files up to 128 MiB are accepted. Save has a 25-second rebuild window and requires a writable directory with hard-link support. No external reference resolution. The three-entry, in-memory native cache shares in-flight builds and keys geometry and history by source bytes plus engine fingerprint. Project metadata is re-read on prepare. A sibling GLB is never used as the native source.

**Regression:** on Node 22.21+ run `npm ci`, `npm run build`, `npm run typecheck` and `node --test scripts/test-*.mjs`. The native test skips without the app. It works in temporary directories on a generated two-body model and a copy of the historical 91-feature rack, not the current assembly. None of these commands install or reload the mod.

## Visual finishes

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

## Install into n8n Werk

### Option 1: Symlink for local development

```sh
npm run install:mod
```

(Or `npm run install:mod:copy` to copy instead of symlinking.)

### Option 2: Build a `.werkmod` archive

```sh
npm run pack
```

This creates `dist/3d-build.werkmod`, which can be installed directly in n8n Werk (**Settings → Mods**).

## First-time setup inside Werk

1. Open **3D Build** in the left rail.
2. Check core readiness. Install missing prerequisites (pnpm, uv and Python 3) before running **Install all tools**. Review the commands before confirming. **Installation options** includes a dry run and individual groups.
3. The **Tool inventory** probes the backend registry automatically. Expand a row for its adapter, pin and install or release options. **Check for updates** queries PyPI, Homebrew, GitHub and conda-forge without changing installed versions. 3D Build checks releases on backend startup and daily. Its badge counts installed tools with newer releases or installer pins. The Updates filter shows the same tools. An exclamation mark indicates a separate setup issue. Platform exclusions do not trigger warnings.
4. **Update all** asks once before applying compatible updates. Gmsh and its Python bindings share one upgrade when both use the backend environment. Quit Blender first on Apple Silicon Macs. The standalone app updater verifies the download and signature, tests it headlessly, and keeps the old app in a backup folder under `/Applications`.
5. Open the separate **3D Build** viewer from a thread to inspect a model.
