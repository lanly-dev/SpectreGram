# Demo video — build code (simple cut)

The code that built the 2:11 Kiroween submission video. Everything visual in
the story act is drawn in code — no generated imagery.

## Pipeline

1. **Story act** — `render_simple.py` draws every frame with Pillow
   (shelves, medal, the doubt scene, the checker window, the streaming cloud,
   the question scene) and writes `frames/f%05d.png`:

   ```
   python3 render_simple.py
   ffmpeg -framerate 30 -i frames/f%05d.png -c:v libx264 -crf 18 -pix_fmt yuv420p story_simple.mp4
   ```

   The file icons (a portrait document with a beamed double note and a label
   band, top corners removed) and the streaming cloud are drawn from
   reference images as vector shapes in `file_icon()` / `draw_cloud()`.
   The costume is a white ghost cloth (`ghost_sheet()`) draped over the
   cover icon.

2. **App act framing** — the app captures are reframed into a centered,
   rounded focus rectangle (1080×630 at offset 420,210, radius 24) on a dark
   backdrop with a soft shadow and border, using ffmpeg's `scale`/`pad`/
   `overlay` filters with a generated frame-overlay PNG (opaque backdrop,
   transparent rounded-rect window, border ring). The palette segment is a
   grid composed from this repo's own `docs/screenshots/` palette shots, and
   the haunt segment crossfades `hidden-msg.png` into `hidden-note.png` from
   the same folder.

3. **Assembly** — [Geneva](https://genevarender.com) renders the timeline in
   `demo_simple.json`: story act + app captures + narration + music, with
   word-timed captions from `words_sharp.json`:

   ```
   geneva validate demo_simple.json --probe
   geneva render demo_simple.json -o simple.mp4
   ```

## Notes

- Narration is text-to-speech; the wording is in `script.md`.
- The media assets the timeline references (`assets/*.mp4`, `assets/*.mp3`,
  `assets/music.wav`) are not committed — app captures and audio stay local.
  Only the code, the timeline, the caption timings, and the script are here.
- Total runtime 131.5 s, 1920×1080, 30 fps.
