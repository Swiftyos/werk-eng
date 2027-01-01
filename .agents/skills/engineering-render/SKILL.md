---
name: engineering-render
description: Set up photoreal product renders in Blender (Cycles) from CAD or mesh files, with studio softbox lighting, physically based materials, cutaway views and readable labels. Use whenever the user wants a render, product shot, hero image, cutaway, exploded or annotated view of a part or device, or says a render looks fake, flat, CG, low quality or has unreadable labels, even if they do not say "product render".
---

# Blender product renders

Drive Blender headless from a script, so every render is repeatable after a
design change.

```sh
/Applications/Blender.app/Contents/MacOS/Blender --background --python-exit-code 1 --python render.py -- --preview
```

## Inputs and scope

Optional branch after engineering-cad. Read the revision's cad.md, assembly tree and intended view. For standalone work record the supplied model and units. Keep a separate render copy under media/; never modify engineering geometry. Confirm permission for any third-party parts or confidential internals before preparing public views. Use Blender 4.2 or compatible and Pillow 10.1+ for annotations. The command above runs a **project driver you write**, not a bundled render.py. Use blender on PATH on Linux. Resolve scripts/ relative to this SKILL.md.

## Workflow

1. Export each part separately, in its assembled position (STL with a fine
   tolerance). STL is unitless: set import scale explicitly, check a known dimension, axes and origin against CAD. Prefer glTF when available for hierarchy. Keep part IDs; one object per material. For exploded views record transform offsets from assembled poses, not changes to part geometry.
2. Import into a clean scene without default lights. Only weld coincident vertices within one part below the smallest feature tolerance. Check normals and sharp edges; shade smooth by angle. Use an unparented perspective camera.
3. Use single-user mesh data (apply replaces material slots), linear RGB colors and documented finishes, then call the studio setup in `scripts/studio.py`.
4. Render a small preview and **look at the image** before the full render.
   Change one group of things at a time: lighting, then materials, then framing.
5. Render final at 2000 px wide or more. Run long renders in the background
   with a time limit, and check the result before sending it.

```python
import sys; sys.path.insert(0, "<this skill>/scripts")
import studio
floor = studio.studio(scene, subject_objects, camera_object, preview="--preview" in sys.argv)
studio.apply(obj, "pla", (0.85, 0.17, 0.012))
```

## What makes it look real

Roughly in order of effect:

- **Contrast from one key light.** A large rectangular softbox to one side, with
  a dim environment. A bright HDRI or many lights removes shadows and looks flat.
- **Something for gloss and metal to reflect.** Strip lights for edge
  highlights, plus an overhead card that is invisible to diffuse rays.
- **Bounce light.** A pale matte surface shows shadows and colour bleed. Glossy
  or dark wood hides both. Procedural wood grain easily reads as motion blur.
- **Per-material physics.** Metals: metallic 1, real base colour. Plastics:
  metallic 0, real IOR, a little subsurface for light-coloured PLA or nylon.
- **Imperfect roughness.** Faint noise in roughness stops reflections looking
  computed.
- **Edges.** Nothing real is perfectly sharp. Round edges in CAD if the part will
  be made that way, otherwise use a Bevel modifier.
- **Camera.** 85-100 mm lens, 25-40 degrees elevation, sharp focus by default. Enable mild depth of field only for beauty shots. Heavy blur makes it look like a miniature.

## Pitfalls seen in practice

- Merging CAD triangles into quads, then bevelling, dents curved surfaces. Skip
  both on parts that already have rounded edges.
- 3D text inside the scene becomes unreadable and collides with parts. Project
  anchor points to the image and draw labels afterwards with
  `scripts/annotate.py`, placing them in empty margin.
- Check that leader lines do not cross labels or hide what they point near.
- Hand-modelled stand-ins (electronics, internals) must be labelled as concept
  art, so nobody mistakes them for the real design.
- Judge "photoreal" honestly. Primitive geometry limits it more than settings do.

## Review and handoff

Save the driver, .blend with resolved dependencies, preview, final PNG and optional clean/annotated pair. Export anchors with studio.project and JSON; run ordinary Python: `python3 scripts/annotate.py render.png anchors.json labels.json annotated.png`. Inspect all warnings, visibility and callouts against the BOM. Never substitute these images for engineering-drawings.

Record source revision, Blender version, material assumptions, camera, resolution, color transform, samples and actual preview checks in media/notes.md. Block delivery on clipped features, missing parts or unmarked stand-ins. Next: engineering-video if motion is requested.
