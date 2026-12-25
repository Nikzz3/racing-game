# Trailer

Renders the YouTube trailer (1080p60, 60 s) from the game itself: its circuits, cars, physics,
chase camera, HUD and engine synth. Everything it writes goes to `dist/`, which is gitignored.
Videos never go into the repository.

```bash
uv venv .venv && uv pip install --python .venv/bin/python numpy scipy soundfile pedalboard
node render.mjs log                       # camera and car motion, for the sound
npx tsx audio/engines.ts                  # engines, from the game's own sound model
.venv/bin/python audio/score.py           # original score, effects and mix
./produce.sh                              # every missing shot, then the HUD overlays
.venv/bin/python assemble.py              # dist/sunset-ridge-racing-trailer-1080p60.mp4
```

`node render.mjs stills --quality 0.35 --shots 13-overtake` previews a shot in seconds, and
`node render.mjs video --shots 13-overtake` renders it again. After changing a shot's cars or camera,
rerun `log` and the two audio steps.

- `src/shots.ts` is the shot list. Shots are cut to the score: 120 BPM, so a beat is 30 frames.
- `src/sim.ts` drives several cars at once through the real `CarPhysics`, holding choreographed gaps.
- `src/solid.ts` closes up the Hyper's body, which the game draws with holes: its mirrored panels are
  inside-out and its materials lost `doubleSided` in #196. Drop it once the game's asset is fixed.
- `src/film.ts` averages many sub-frames per frame, which gives motion blur, depth of field and
  antialiasing. `src/post.ts` blooms and grades the result.
