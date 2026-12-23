# Rendering

How a frame is made, and how to compare two builds. The code is in `client/src/game/`:
`pipeline.ts` (everything after the scene's own draw), `sunlight.ts` (shadows and the film
curve), `scene.ts` (light, probe, presets), `surfaces.ts`, `forest.ts` and `grass.ts`
(materials and vegetation).

## The frame

`renderWorld(bundle)` draws a race, replay or the intro; `GarageStage` drives the same
`Pipeline` indoors.

1. **Scene** into a half-float HDR target with a depth texture. The projection is shifted by
   a fraction of a pixel per frame.
2. **Air**, at half resolution, from depth: ambient occlusion, and how much of the view ray
   the sun reaches (shafts between the trees).
3. **Composite**: occlusion, screen-space reflections, height fog with sun scattering.
4. **Velocity** from depth: the camera's motion, or a car's own rigid motion for pixels inside
   its box. Scene children with `userData.actor` are cars.
5. **Temporal anti-aliasing**, then **motion blur** (off under
   `prefers-reduced-motion`), **bloom**, and the final pass (sharpen,
   AgX film curve and grade, dither).
6. **Name tags** (`LABEL_LAYER`) on top, never blurred.

A scene only has to provide ordinary three materials. Two alpha values of an opaque surface
have a meaning (`ALPHA_REFLECTIVE`, `ALPHA_OWN_HAZE`).

A picture that stands still needs `Pipeline.SETTLED` more frames to sharpen. Whatever stops
drawing (the intro, the garage) must draw those first.

## Light

- `installLight()` patches three's shader chunks once: the sun's shadow filter and
  `CustomToneMapping`. `sunlight.test.ts` fails when an upgrade of three moves the text.
- The **near** shadow map follows the car every frame. The **circuit** map (a black twin
  light) holds everything that stands still and is drawn once per world.
- The outdoor light probe is a photograph of the game's own sky, hills and firs, taken when a
  world opens. A stock outdoor HDRI would show another sun and other mountains in the paint.
- Above the low tier the garage, the track table and the thumbnails use a photographed workshop:
  `client/public/lighting/workshop.hdr`, Poly Haven's
  [Autoshop 01](https://polyhaven.com/a/autoshop_01) by Oliksiy Yakovlyev, CC0, reduced from
  1K to 512 × 256 with `client/scripts/shrink-hdr.mjs`.

## Quality tiers

|                 | High                     | Medium                              | Low                    |
| --------------- | ------------------------ | ----------------------------------- | ---------------------- |
| Pipeline        | all of it                | no reflections, motion blur         | none, direct to canvas |
| Shadows         | 2048 near + 4096 circuit | 1024 near, cars only + 4096 circuit | contact shade only     |
| World materials | physical, relief         | physical, relief                    | Lambert                |
| Firs            | boughs to 105 m, grass   | boughs to 45 m                      | unlit cards            |

Medium starts on integrated GPUs that share the system's memory, where reads per pixel decide
the frame time. It keeps the look with a lean version of the same passes (`LEAN` in
`pipeline.ts`, `leanSunlight` in `sunlight.ts`): what stands still is shaded by the circuit map
alone, temporal anti-aliasing works out motion itself, and bloom starts at a quarter of the
size. Measure medium on such a GPU before adding to it.

The low tier is for GPUs that struggle, so nothing here may add cost to it. A context without
`EXT_color_buffer_float` also draws directly. When a race runs slow, `AdaptiveResolution`
lowers the pixel ratio, then stops redrawing the near shadows, then lowers the tier.

## Comparing builds

`scripts/render-compare/capture.ts` films the real client in headless Chromium. `stage.js`
replaces the clocks, `Math.random` and the WebSocket, so the same race plays out frame by
frame on any build. It needs `ffmpeg`, and runs outside the agent sandbox.

```bash
npm run build && npm run preview -w client -- --port 5393
C="node --import tsx scripts/render-compare/capture.ts"
$C stills  --url http://127.0.0.1:5393 --name after --out ~/render-compare
$C video   --url http://127.0.0.1:5393 --name after --out ~/render-compare
$C scene   --url http://127.0.0.1:5393 --scene dusk --track stormhaven --at 4,9
$C measure --url http://127.0.0.1:5391 --url http://127.0.0.1:5393 --name before,after --tier high
```

`measure` alternates between the URLs and waits for the GPU after every frame, so its times
are CPU plus GPU work, not the display's refresh.
