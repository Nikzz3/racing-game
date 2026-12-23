# Circuit map

In a Room the HUD draws the Track from above, bottom-left, with a marker for every car. The whole circuit is visible with a small margin whatever its size, the line and markers are equally thick on every Track, and each car's marker sits on the line where that car is on the road.

## Sub-features

- `map-fit` shows the whole Track inside the map, clear of its name and of the other HUD panels, at desktop and phone size.
- `map-markers` keeps a lapping car's marker on the line and inside the map all the way round, outermost corners included.

## How to get to it (user POV)

- Enter any Room on the Track, from Race Setup, the Daily banner or `Drive now`. The map is bottom-left on desktop, above the race actions on a portrait phone, and beside the steering slider on a landscape phone.

## Driving it with verify.sh

Preconditions:

- The slot is up and healthy. No database state is needed.

Journey: `scripts/verify.sh run circuit-map` (about 3 to 4 minutes, real build). It covers every file in `shared/src/tracks/`, so a new Track is included without editing it. A `drive` bot laps each Track in its own Room, and one player at a time joins those Rooms.

- **Desktop** (`map-fit`). `desk` (1280×720) joins each Room (`joinRoom`). Proof: `<track>-desktop.png` and the map alone in `<track>-desktop-map.png`. Look at them: the whole line shows, and nothing covers it.
- **Phone** (`map-fit`). `phone` (touch) joins each Room at 844×390 and 390×844. Proof: `<track>-phone-landscape.png`, `<track>-phone-portrait.png` and their `-map.png` crops.
- **A whole lap** (`map-markers`). On the portrait phone, the bot's `.hud-map-remote` is compared with the drawn line every frame until it has been all round. Result: no frame has the marker outside `.hud-map-plot`, and it never strays further from the line than the road is wide. Proof: `trace-<track>.json`.

## Gotchas

- A landscape phone under 540 px wide has no room for the map and hides it.
- `e2e/specs/track-start.spec.ts` checks every point of every Track in CI. This journey adds the pictures and a car really driving the lap.
