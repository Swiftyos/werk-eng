# Werk · Motion Lab screenshot

- `shell.png`: actual Werk dark desktop renderer, 1920 × 1080, with a `#15171b` demo iframe.
- `shell-overlay.png`: same shell with the insert cut out, including the native rounded lower-right corner. Put this PNG **above** the viewer video on a 1920 × 1080 canvas.
- `insert.json`: top-left **(712, 76)**, size **1200 × 996** in physical pixels; right and bottom **(1912, 1072)** exclusive. The iframe is one pixel to the right of its divider. The alpha overlay preserves the 29 affected corner pixels. Don't crop the shell or stretch footage that has a different aspect ratio.

## Regenerate

From this repository, using Node 22+, Chrome, and the already-installed renderer dependencies in the sibling `../werk` checkout:

```sh
cd media/studio/shell
node bundle.mjs     # first run, or after renderer changes (~30 s)
node capture.mjs    # repeat after changing synthetic data in fixture.js
```

`bundle.mjs` builds the real `apps/desktop/src/renderer/index.html` entry and its React/Tailwind imports into this folder's ignored `.bundle/`. It uses the installed transitive Tiptap code-block package directly. It does not load Electron, the app's build config, or a host. The current renderer may produce non-fatal CSS `::highlight` warnings.

`capture.mjs` launches nonpersistent headless Chrome. Only the locally built renderer and its static assets are fulfilled at `https://studio.invalid`; all other requests are blocked. The entire host bridge, including the 3D Build panel and chat, is fictional (`fixture.js`). No actual project, profile, model, or mod is loaded. The only shell layout override is the capture-time width of the native right panel, normally capped at 640 px. Werk uses icon-only tabs here: the selected cube is 3D Build, also named in the chat.

The harness checks for the thread labels, visible messages, iframe dimensions, and an unobstructed insert. It uses a second white pass inside the placeholder to calculate the alpha mask. Read `insert.json` after a new renderer build in case Werk's layout has changed.
