# 3D Build (n8n Werk Mod)

Unified n8n Werk mod combining:

- **3D Build viewer** (`src/ui/viewer.html`): Interactive 3D CAD artifact tab for glTF, GLB, STEP (`.step`/`.stp` via OpenCASCADE WASM), and `spine.yaml` materials with studio lighting, X-Ray, exploded view, section cuts, and saved views.
- **Engineering Toolkit workbench** (`src/ui/panel.html`): Full-page rail view, Project Pulse sidebar panel, read-only agent tools (`mod:3d-build`), and a bundled `eng-bench` backend (`backend/`).
- **In-Werk Settings & Adapter Setup**: A dedicated **Settings** tab inside the workbench to install JS/Python backend dependencies (`pnpm install`, `uv sync --all-packages`), install pinned engineering adapters (`dfm`, `solvers`, or `all`), probe all 22 adapters, and configure project roots directly from n8n Werk.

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
