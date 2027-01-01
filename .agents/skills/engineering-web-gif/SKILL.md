---
name: engineering-web-gif
description: Turn a product video or CRT teaser into small looping website GIFs with a static JPEG fallback and byte budget.
---
# Website loops

Optional after engineering-video or standalone with a local video. Never overwrite the master. Use Python 3, Pillow and FFmpeg with palettegen and paletteuse. Run from the workspace root; replace sample paths with the actual revision paths.

1. Inspect the video with ffprobe and watch it. Choose one action with similar start and end poses and velocity. Prefer the clean master; CRT noise consumes a new palette budget on every frame. Avoid glitches, flashes, power-on/collapse and cropped disclosures. Confirm public-use rights. Do not invent an action by reversing irreversible motion.
2. Start with a 2 s segment, 360 px wide, 500 KiB maximum per GIF. For small cards try 240 px and 200 KiB. Use a unique output stem for each product/view. Width is a cap, not a target.

```sh
python3 .agents/skills/engineering-web-gif/scripts/web_gif.py media/clean.mp4 media/sweep.gif --start 1 --seconds 2 --width 360 --max-kib 500
```

3. The script tries progressively fewer colors, frames per second and pixels. It checks decoded duration, loop metadata and size, then saves a midpoint JPEG. If over budget, shorten the shot, reduce noise or simplify the background. Never quietly increase the limit. Consider muted MP4/WebM instead if GIF quality suffers.
4. Inspect the poster and watch three repeats at intended size. Check the seam, banding, text, flicker and whether the motion communicates the feature. If the poster is unclear, select a better frame from the master. Check total page bytes, not only individual files.
5. Deliver GIF, JPEG, descriptive alt text, source revision, timestamps, command, actual dimensions, duration, bytes and checks in media/notes.md. Flag anything not viewed. Don't edit or publish the website unless requested.

For integration, default to the JPEG, use an accessible Play/Stop button to swap GIF and poster, respect prefers-reduced-motion, set intrinsic width and height, and lazy-load offscreen media. Do not load both variants eagerly. Keep important text outside animation. For continuous automatic motion provide a pause/stop mechanism; avoid flashing content entirely. Check keyboard operation and mobile layout.
