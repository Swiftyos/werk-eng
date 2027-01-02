# 3D Build in n8n Werk · Workbench cut

Master: `../3D-Build-Werk-Workbench.mp4`. 30 s including titles, 1920 × 1080 at 24 fps, stereo score at 48 kHz. `edit.py` assembles 16 clips plus the end card. The titles, cursor, enlarged keystrokes and telemetry are editorial graphics, not features of the product.

The Werk desktop renderer and local 3D Build viewer were filmed in isolated Chromium contexts. Only intercepted, allowlisted assets were served. The demo uses synthetic threads, assistant replies, tool activity, workshop inventory and assembly guides. No live Werk profile, chat history, workspace recording or external services. The named project examples were explicitly selected for this demo. `studies.mjs` checks saved study freshness and strips identifying paths. These are visualizations of saved simulations, not hardware tests or new on-camera solves.

- 00:00 Kestrel VTOL. Airflow at 20 m/s, then the drive heat study. Exploratory, stationary blades, no powered wake. The thermal plot is a reduced model.
- 00:05.5 Power rack. One-side spotter case, 100 kg equivalent per side of a nominal 200 kg case. Displacement exaggerated. Not a load rating.
- 00:09 SAT RX USB-C. Enclosure, Circuit tab showing PCB artwork only, then the saved 1.694 GHz RF field. No stale SPICE output. The negative link margin is a simulated result.
- 00:12.5 Build it. Furnished bench, electronics drawer, header selection, Pico W insertion, then Husky wheel and top rail steps. Demo guides only. Pico W geometry from KiCad's Module.3dshapes/RaspberryPi_Pico_W_AddedHeaders_H2.54mm.step with editorial finishes. Clearpath Husky visual meshes from pybullet_data, see `../studio/credits.txt` for notices and terms. No endorsement implied.
- 00:19 Try it. Native device mode, heading set to 90° before recording. The camera is locked to the warehouse. W is pressed on frame 12 and released on frame 86 of the take. Translation is driven by Try it, not by a camera orbit or animated model position. The recording harness uses the native manual wheel joints to illustrate rolling based on distance and wheel radius. This is not a tire dynamics simulation. Speed is taken from the HUD; distance is the change in the simulated longitudinal coordinate. `aisle-trace.json` records all 108 frames. `floor` measures the bottom of the model relative to the stage; the viewer's `gap` explicitly excludes floor clearance.
- 00:23.5 Try it. Kestrel in UAV demo mode, R held on frames 12–56. Height is from the native HUD. `lift-trace.json` records the demonstration, not measured flight data or an assessment of flight performance.
- 00:28 End card and musical resolve.

To reassemble from the local captures, run `python3 score.py` and `python3 edit.py` here for the soundtrack and proof, then `python3 edit.py export` with a free output name. The exporter refuses to overwrite a master. Capture sources are `../studio/shell/action.mjs` and `film.py` (wind, loads, receiver, bench, pins, build, aisle, lift). The soundtrack and sound cues are synthesized by `score.py`.

## Steady cut

`../3D-Build-Werk-Steady.mp4` uses the same timeline, demonstrations, audio and limitations. The entire desktop stays at 1:1 scale. The first 14 shots are new fixed-distance captures with no UI zooms. The drive and lift keep their existing control takes. Key simulation values appear beneath the demo chat.

Run `python3 film.py --steady wind loads receiver bench build` to refresh the 14 shots. Then `python3 edit.py --steady` generates the proof sheet and `python3 edit.py --steady export` writes the separate movie when the output name is free.

## Native controls cut

`../3D-Build-Werk-Native.mp4` retains the steady cut and replaces 19–28 s with fresh isolated captures of Try it. No added key banner, key outline or duplicate telemetry. The actual Drive controls pad highlights W (Forward) and R (Up) on keyboard input. The local capture checks the rendered active buttons against the simulator input set and the intended hold on every frame. No installed Werk or mod check imagery is used. The same model, study and simulation limitations apply.

After `npm run build` at the repo root, run `python3 film.py --native aisle lift` here to capture to `shots/native/`, then `python3 edit.py --native export` with a free output name. Earlier masters remain separate.
