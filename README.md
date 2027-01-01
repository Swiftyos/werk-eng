# 3D Build (n8n Werk Mod)

Unified n8n Werk mod combining:

- **3D Build viewer** (`src/ui/viewer.html`): Interactive 3D CAD artifact tab for SolidCraft (`.sc`), glTF, GLB, STEP (`.step`/`.stp` via OpenCASCADE WASM), and `spine.yaml` materials with studio lighting, X-Ray, exploded view, section cuts, and saved views.
- **Engineering Toolkit workbench** (`src/ui/panel.html`): Full-page rail view, Project Pulse sidebar panel, read-only agent tools (`mod:3d-build`), and a bundled `eng-bench` backend (`backend/`).
- **In-Werk Settings & Adapter Setup**: A dedicated **Settings** tab inside the workbench to install JS/Python backend dependencies (`pnpm install`, `uv sync --all-packages`), install pinned engineering adapters (`dfm`, `solvers`, or `all`), probe all 22 adapters, and configure project roots directly from n8n Werk.

## Physical wiring

Open [the bench demo](projects/wiring_demo/bench.gltf) in the built mod, then choose **Wiring harness**. The demo is an illustrative envelope study, not production hardware. With Node dependencies installed, run `npm run build` and `cd backend && uv sync --all-packages`. Install the updated mod to use it in Werk; an existing custom backend override must also point to updated code. No WireViz dependency is required for 3D routing.

In the main CAD view, **Wires** toggles the live harness. Pick a visible wire or use the selector to highlight it, then **Solo** to hide the other runs. Section cuts clip the harness. Exploding the assembly hides the installed routes until you reassemble. This display uses the CAD scene, not the routing obstacle boxes, and does not perform mesh collision checks. Saved reports without a live source are opt-in snapshots.

Use Z-up millimetres in the assembly frame. For multi-model projects set `physical.cad_model` to the project-relative model path to prevent overlaying unrelated models. On a KiCad board, the exact matching `physical.imports[].pcb` path enables outline centering, Y reversal and removal of the import offset; define mating heights explicitly. A board with only an explicit `cad_model` uses already-centered CAD coordinates.

The viewer discovers [electronics/harness.yaml](projects/wiring_demo/electronics/harness.yaml) beside the model or in its project root. Existing electrical-only harnesses remain report-only. Pick two ports to connect them, select a wire to route it, or use **Install** for playback. Live edits rewrite YAML (including formatting and comments); use a version-controlled copy. The electrical report is a snapshot, not a live result. Run `wiring_harness` again after changes. See the [wiring skill](.agents/skills/wiring-design/SKILL.md) for schema, tools and limits.

## Native SolidCraft workbench

Open a ZIP-format .sc file with **3D Build**, or open a project and choose an SC entry from its model menu. The toolkit's Artifacts tab also opens recorded native files. A project-root native document ranks ahead of previews; archives rank behind current models. An explicit file always opens that file. Discovery skips managed runs; use the artifact link or file path for a run snapshot.

- **History** lists named parameters and native timeline features. Select a feature to highlight its first linked body, or use the body links. Pick the model to inspect a linked feature. **Parts** shows the engineering metadata. Displayed dimensions are measured from the metre-based GLB; native expressions retain the document's own units.
- Change one supported scalar, named expression or suppression flag and choose **Save edited copy**. SolidCraft saves, reopens, checks the edit, and tessellates before publishing a unique sibling. The viewer switches to the copy with the previous camera. **Export STEP** writes a unique sibling from the saved source, not unsaved fields. No write-back to the original, generator, spine, database, or run records. Use a working copy outside managed runs.
- Complex or ambiguous fields are read-only. Not a sketch editor or dependency solver: invalid expressions, failing features, unidentifiable meshes and empty exports can prevent a save. Only exact named body links and known native feature associations are available. Implicit multi-body targets may not link. Body IDs use unique native names (e.g. `body:Plate`), stable across dimension changes but not renames. Timeline IDs are document-local.
- Use exact body IDs, raw body names or `feature:2` for a single-body feature as part IDs in the nearest project.db (preferred) or spine.yaml. Conflicting matches remain unassigned. No inferred material, density-based weight, joint or solver overlay. Native files are not proof of a matching solver revision. Prior results stay unverified; rerun against verified inputs. Script-generated projects still use the explicit engineering build flow. Opening a native snapshot does not run the project build or change its sources.
- Visual rules in `<stem>.finishes.json` use the same names or prefixes, separate from materials. Exact rules override prefixes and project/embedded finishes. Reopen after changing metadata. A saved copy has its own stem; copy the sidecar under that stem to reuse external styling.

**Runtime:** tested on macOS with SolidCraft 0.76.0 at `/Applications/SolidCraft.app` and sandbox-exec. The isolated CLI uses fixed commands and a private temporary directory, not the backend Python SDK (which pins 0.78.x). No Python environment is required to open a design. Only regular native files up to 128 MiB are accepted. Save has a 25-second rebuild window and requires a writable directory with hard-link support. No external reference resolution. The three-entry, in-memory native cache shares in-flight builds and keys geometry and history by source bytes plus engine fingerprint. Project metadata is re-read on prepare. A sibling GLB is never used as the native source.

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
2. Open the **Settings** tab in the workbench sidebar.
3. Click **Run Full Setup** (or run **Install JS deps**, **Sync Python**, and **Install all adapters** individually).
4. Once the loopback bridge shows **Bridge ready**, select a project or click **3D Build** to inspect assemblies in the 3D viewer.
