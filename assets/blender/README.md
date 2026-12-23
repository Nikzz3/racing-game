# Blender asset library

`sunset-ridge.blend` is the editable source. The game loads the full collection export at
`client/public/models/rework/sunset-ridge.glb`. Edit and save the source in Blender, then run `export-library.py` in Blender
(see its console invocation) to batch static car details by material and export.
The helper reloads the saved source after exporting, preserving editable components.
A manual glTF Binary export also works, but produces more car draw calls. Export the active scene with collection
hierarchy, including hidden objects, and exclude cameras and lights.

After every export, run `npm run optimize:glb -w client` before committing the GLB. The
script (`client/scripts/optimize-glb.mjs`) rewrites the file in place. Apart from the
simplification below, the output renders the same as the export:

- Any `nature:` model over 6,000 triangles is simplified to about 3,000 with
  meshoptimizer. The race scatters 220 trees, drawn in both the color and shadow passes,
  and `tree_default`, `tree_detailed`, and `tree_oak` were 12,684 triangles each; the two
  pines are about 3,700 and stay as exported. The trees keep their silhouettes and flat
  shading, but the canopies lose their small raised leaf clusters. The preview dioramas
  share the oak's meshes, so their trees are simplified too. The simplified models are far
  below the threshold, so a second run leaves them alone.
- The two cars over 50,000 triangles (`car:race`, `car:race-future`) are simplified to about
  a quarter, moving the coachwork by at most 5 mm.
- Opaque materials become single-sided, so a panel that faces inwards is a hole in the car.
  On those two cars the script looks at the body from all around, flips panels that show
  only their back (Blender's mirrored halves can be inside-out) and gives a second face to
  sheets seen from both sides. `asset-library.test.ts` fails if any car still shows a culled
  panel. The Hyper's shell is hollow, so the script also puts a dark `car_core` mesh inside
  it; translucent Pacers hide that mesh.
- The 16-bit normal-map PNGs become 8-bit PNGs. Browsers decode textures to 8 bits per
  channel before WebGL upload, so what reaches the GPU stays the same. Other PNGs are
  recompressed losslessly, and JPEGs are not touched.
- UV sets on surfaces whose material has no texture are dropped, because nothing reads
  them. Vertex colors and normals stay.
- Identical vertex buffers, index buffers, meshes, and images are stored once. Materials
  keep their names, because the game looks some of them up by name.
- Geometry is compressed with `EXT_meshopt_compression` in lossless mode (no quantization
  and no filters). Decoded positions, normals, UVs, and indices come out bit-identical;
  the only change is that meshopt may rotate the vertex order inside a triangle, which
  keeps its winding. `client/src/game/models.ts` registers three's `MeshoptDecoder`.

The script can be run again safely: a second run produces a byte-identical file. It warns
about any mesh with more than 100,000 vertices, which usually means a modifier was
applied or left at too high a level in Blender. Pass input and output paths to write
somewhere else: `npm run optimize:glb -w client -- in.glb out.glb`.

Use View > Local View > Toggle Local View to return from an isolated asset to the
complete workshop.

The library contains eight cars, five trees, three rocks, grass, two flowers, a barrier,
a cone, a start gate, a grandstand, and the Sunset Ridge and Stormhaven circuits. Newer
circuits live in their own files (see [Tracks](#tracks)). Cars include separate wheel
pivots, tire tread, spokes, brake discs and calipers, grilles, lights, mirrors, cabin
details, exhausts, and accessories for each variant.
Side mirrors and window frames are part of the authored vehicle bodies.

The `preview:sunset-ridge` and `preview:stormhaven` collections contain exact circuit
copies on beveled terrain bases with their own trees for the track carousel. The
runtime centers and scales these collections for the showroom. Gameplay continues
to use the original `track:` collections in world coordinates.

The environment detail pass was made through Blender's UI. Rocks have weathered
surfaces, tree canopies have raised leaf clusters, trunks and branches have bark
relief, and curb edges have small bevels. Preview trees are separate from the
gameplay tree collections.

The `environment:garage` collection is the persistent lobby workshop. It contains
a worn concrete floor and painted plaster walls, beveled steel framing, ceiling panels and
strip fixtures, a slatted roller shutter, fitted tool cabinets and handles, a
workbench, spare tires, bay markings, and wall lettering. These were modeled and
given materials through Blender's visible interface. The eight bays are five metres
apart, centered along X from -17.5 to 17.5. The floor is at Z = 0 in Blender and
Y = 0 in the game. Keep this collection separate
from the staged asset library and preserve its name when exporting.

The floor and walls have separate packed 1K color, roughness, and normal maps.
Floor UVs repeat every three metres with normal strength 0.45; wall UVs repeat
every two metres with normal strength 0.30. These surfaces do not share the
circuit's coarse gravel material.

Workshop details include perforated tool panels with wrenches and screwdrivers,
a bench vice, wheeled drawer carts, coiled air hoses, wall conduit, tire racks,
oil cans, drums, labelled parts cartons, a framed workshop poster, and numbered bay boards. A dark lower
wall band, skirting, and narrow concrete slab joints give the room a visible
construction scale. The layout draws on [LISTA workshop references](https://workshop-equipment.lista.com/en/project-examples/).
Racks and tool panels use scanned scuffed blue steel at a 2.5-metre repeat;
the roller door uses weathered painted shutter maps at a two-metre repeat.

The lobby adds runtime lighting and reflections to the exported room. Its canvas
stays behind all three menu screens. All eight cars stay parked in their bays;
left/right navigation moves the camera to the selected car, and dragging orbits
the camera. Circuit selection hides the cars while keeping the room visible.
Rendering stops when the camera settles and pauses when the lobby or browser tab
is hidden. Reduced-motion mode changes the view immediately.

Both circuit previews now use `leafy_grass`, and the gameplay and preview shoulders
use `gravel_concrete`. These materials contain 1K color, roughness, and normal maps,
packed into the Blender source and embedded in the GLB. The grass has a green
multiply tint; normal strength is 0.35 on both surfaces. Shoulder UVs repeat across
the circuit instead of stretching one image over its full length. The game's ground
reuses the exported grass material with a four-metre texture repeat.

The CC0 textures are from Poly Haven:

- [Leafy Grass](https://polyhaven.com/a/leafy_grass), by Charlotte Baglioni.
- [Gravel Concrete](https://polyhaven.com/a/gravel_concrete), photographed by
  Charlotte Baglioni and processed by Dario Barresi.
- [Concrete Floor Worn 001](https://polyhaven.com/a/concrete_floor_worn_001),
  photographed by Dimitrios Savva and processed by Rico Cilliers.
- [Painted Plaster Wall](https://polyhaven.com/a/painted_plaster_wall), by Amal Kumar.
- [Blue Metal Plate](https://polyhaven.com/a/blue_metal_plate), by Rob Tuytel.
- [Painted Metal Shutter](https://polyhaven.com/a/painted_metal_shutter), photographed
  by Charlotte Baglioni, baked by Dario Barresi, and processed by Rico Cilliers.

Material assignment, shader edits, UV projection, packing, saving, and GLB exports
were performed through Blender's visible interface. Export with UVs, normals,
materials, applied modifiers, and full collection hierarchy enabled. Tangents can
remain disabled; Three.js derives them for the normal maps.

Collection names are the runtime keys, such as `car:race`, `nature:tree_oak`, and
`track:stormhaven`. Preserve those names and the four `wheel_front_left`,
`wheel_front_right`, `wheel_rear_left`, and `wheel_rear_right` object names. glTF uses
Y up and Z forward. The loader removes the cars' workshop staging offsets and scales
each car to 4.2 meters long. Track geometry stays in the shared circuit coordinates.

The first asset pass was generated by a script that has since been removed.
Subsequent car cabin, body mesh, and foliage edits were made directly in Blender
through computer use, then saved and exported through Blender's UI. The saved
`.blend` file is the source of truth; no asset-generation script is needed to build
or run the game.

The asset integration test parses the exported GLBs, checks every car's tire contact
and wheel pivots, and raycasts every road against the shared driving surface.

## Tracks

Each Track's source is `shared/src/tracks/<slug>.json`: name, description, checkpoint
layout (a number of evenly spaced gates, or `"control-points"`) and the control points
of its closed Catmull-Rom centerline, in game metres (x east, z south on the lobby map).
The game and the Python RL port both read it (ADR-0015). The `/new-track` skill walks
the whole workflow; the tools are:

| Command | What it does |
| --- | --- |
| `npm run track:sketch -- <slug> <layout.json>` | Writes the JSON from straights and arcs (format in `scripts/sketch_track.py`). Two straights are left open and solved so the loop closes; points come out evenly spaced, which the uniform spline needs to hold each arc's radius. |
| `npm run track:new -- <slug> "<Name>"` | Creates `tracks/<slug>.blend` with a `centerline` curve seeded from the JSON (or a default loop), then builds it. Refuses to overwrite; delete the `.blend` to reseed from a new sketch. |
| `npm run track:export -- <slug>` | Rebuilds from the curve, saves, writes the JSON and `client/public/models/tracks/<slug>.glb`. |
| `npm run track:check -- <slug>` | Hard rules, design targets, and a drive report with `map.png` and `speed.png` in `track-reports/<slug>/` (gitignored). Works before the Track is registered. |
| `npm run test:e2e -- specs/track-start.spec.ts` | Once registered: in the real client and server, every Track's lap timer starts at the line and its checkpoints count. |

These need Blender 5.2 (`BLENDER` overrides the macOS default path). Run headless
Blender outside any sandbox that blocks Metal, or it crashes on GPU detection.

In Blender, the design is the `centerline` object in the `design` collection: move its
points in Edit Mode, keeping them roughly evenly spaced (about 25 m; bunched points kink
the spline), then run `track_tools.py` from the Text editor to rebuild the road. Its
custom properties `track_name`, `description` and `checkpoints` are exported to the JSON,
so edit them there rather than in the JSON. Everything else in the file is generated:
`track:<slug>` holds the asphalt, gravel shoulders (UVs repeat every 4 m), edge lines,
alternating curbs, centre dashes and the checkered start line at sample 0;
`preview:<slug>` reuses those meshes on a beveled grass island with eight giant pines
for the lobby carousel. Barriers, grandstands, the start gate and roadside scenery are
placed by the game at runtime.

A track `.blend` links its materials and the preview pines from `sunset-ridge.blend`,
so it stays a few hundred KB. Its GLB is exported without textures; `models.ts` loads it
for every Track the library lacks and swaps in the library's textured materials by name.
A new textured material therefore belongs in the library, exported with it. Track GLBs
skip `optimize:glb`, whose untextured-UV pruning would strip the shoulder UVs.

## Reference-based vehicle fleet

The eight bodies are adapted from separately authored CC-BY 4.0 meshes through Blender MCP.
Research and first-party photographic references are in
[`docs/research/vehicle-design-references.md`](../../docs/research/vehicle-design-references.md).
[Player-facing credits](../../client/public/credits.html) ship with the game; original
license notices are in `licenses/`. Manufacturer photographs are references only.

| Collection | Body source and construction |
| --- | --- |
| `car:race` | Car Concept by Eric Chadwick / DGG: wide, low coupe; hood vent, detailed interior, supported rear wing |
| `car:race-future` | SportsCar by Yasutoshi Mori: mid-engine hypercar, concave flanks, deep ducts, projector lamps, detailed brakes |
| `car:sedan-sports` | Comrade1280 coupe: classic long hood, short trunk, four circular headlamp reflectors, low cabin |
| `car:hatchback-sports` | Comrade1280 hatchback: short bonnet, taller five-door cabin, near-vertical rear |
| `car:suv` | Comrade1280 offroad: short two-door 4×4, upright screen, arch cladding and rear spare |
| `car:taxi` | Comrade1280 sedan: long three-box form, rectangular lamps, chrome grille, checker belt and roof sign |
| `car:police` | Comrade1280 SUV: long utility body, layered vertical lamps, roof lightbar and fitted push bar |
| `car:van` | Comrade1280 minivan: long cabin, sliding doors, roof rails and short inclined bonnet |

Each car has its own authored body topology, wheel openings, UVs, window boundaries,
lamp housings and trim. Six road cars use packed color/metallic/roughness textures;
the performance cars have modeled interiors, brakes and separate body panels.
The source retains editable components and game-quality modifiers. The export batches
static surfaces by materials and each wheel independently, preserving lamp and bodywork
metadata. All variants remain below 100,000 triangles. The runtime uses the authored
`tire_radius` on the wheel pivot for rolling animation.

Cars face Blender -Y, with four identity-rotation wheel pivots named `wheel_front_left`,
`wheel_front_right`, `wheel_rear_left`, and `wheel_rear_right`. The loader normalizes
length to 4.2 m. This pass changes artwork, not vehicle handling or collision dimensions.
Tests inspect body proportions, both front lamps, wheel contact, pivot placement,
texture signatures and geometry budgets. Review the actual exported materials in the
browser after re-exporting; Blender's material preview handles transmission differently.

Windows use reflective tinted PBR glass; lamp covers can use alpha transparency.
Do not enable transmission/refraction on vehicle materials: one refractive car causes
Three.js to render the entire race scene again into a transmission buffer. The asset
tests guard this constraint. In the review scene, disabling transmission reduced the
hypercar from 200 to 102 draw calls without changing its geometry.
