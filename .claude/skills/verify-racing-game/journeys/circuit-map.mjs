// features/circuit-map.md — the HUD's circuit map on every Track, at desktop and phone size,
// while a bot laps each circuit so its marker visits the whole line.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { env, journey } from "../scripts/harness.mjs";
import { joinRoom, openLobby, standings, uid } from "./lib.mjs";

const TRACK_DIR = join(env.repo, "shared/src/tracks");
const TRACKS = readdirSync(TRACK_DIR).map((file) =>
  JSON.parse(readFileSync(join(TRACK_DIR, file), "utf8")),
);
const id = uid();
const roomName = (track) => `Map ${track.id} ${id}`;
/** A lap counts as covered once the marker has been in each of this many equal stretches of it. */
const STRETCHES = 32;
/** How far a lapping car strays from the centreline: the road is 7 m either side. */
const ROAD_METRES = 8;

async function leave(page) {
  await page.getByRole("button", { name: "Leave race" }).click();
  await page.locator(".lobby-deck").waitFor();
}

await journey("circuit-map", async (j) => {
  /** Join the Track's Room and picture the HUD, and the map alone, at each viewport. */
  async function visit(player, page, track, viewports) {
    await joinRoom(page, { playerName: `${player} ${id}`, roomName: roomName(track) });
    await j.expect(standings(page)).toContainText(player, { timeout: 60_000 });
    await j.expect(page.locator(".race-viewport > canvas")).toHaveCSS("opacity", "1");
    await j.expect(page.locator(".hud-map-remote")).toHaveCount(1);
    for (const [name, width, height] of viewports) {
      await page.setViewportSize({ width, height });
      await j.shot(player, `${track.id}-${name}`);
      const path = join(env.evidenceDir, `${track.id}-${name}-map.png`);
      await page.locator(".hud-map").screenshot({ path });
    }
  }

  await j.step("a bot laps every Track in a Room of its own", async () => {
    for (const track of TRACKS) {
      const flags = `--track ${track.id} --mode drive --laps 99 --timeout 1800`.split(" ");
      await j
        .bot(track.id, ["--name", `Lapper ${id}`, "--create", roomName(track), ...flags])
        .until("joined");
    }
  });

  // One player at a time: two Rooms rendering at once starve software WebGL.
  const desk = await j.player("desk");
  await openLobby(desk);
  for (const track of TRACKS)
    await j.step(`${track.name}: the map at desktop size`, async () => {
      await visit("desk", desk, track, [["desktop", 1280, 720]]);
      await leave(desk);
    });
  await desk.context().close();

  const phone = await j.player("phone", {
    viewport: { width: 390, height: 844 },
    contextOptions: { hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  });
  await openLobby(phone);
  for (const track of TRACKS) {
    await j.step(`${track.name}: the map at phone size`, () =>
      visit("phone", phone, track, [
        ["phone-landscape", 844, 390],
        ["phone-portrait", 390, 844],
      ]),
    );
    await j.step(`${track.name}: the bot's marker follows the line for a whole lap`, async () => {
      const trace = await phone.evaluate(traceLap, [STRETCHES, ROAD_METRES]);
      j.json(`trace-${track.id}`, trace);
      j.expect(trace.stretches).toBe(STRETCHES);
      j.expect(trace.outside, "frames with the marker outside the map").toBe(0);
      j.expect(trace.farthestPx).toBeLessThanOrEqual(trace.roadPx + 1);
    });
    await leave(phone);
  }
});

/** In the page: watch the other driver's marker every frame until it has been all round the line. */
async function traceLap([stretches, roadMetres]) {
  const line = document.querySelector(".hud-map path:last-of-type");
  const toScreen = line.getScreenCTM();
  const points = line
    .getAttribute("d")
    .split("Z")[0]
    .match(/-?[\d.]+,-?[\d.]+/g)
    .map((point) => new DOMPoint(...point.split(",").map(Number)).matrixTransform(toScreen));
  const plot = document.querySelector(".hud-map-plot").getBoundingClientRect();
  const visited = new Set();
  const trace = { frames: 0, outside: 0, farthestPx: 0, roadPx: roadMetres * toScreen.a };
  const deadline = performance.now() + 180_000;
  while (visited.size < stretches && performance.now() < deadline) {
    await new Promise(requestAnimationFrame);
    const dot = document.querySelector(".hud-map-remote").getBoundingClientRect();
    const x = dot.x + dot.width / 2;
    const y = dot.y + dot.height / 2;
    const distances = points.map((point) => Math.hypot(point.x - x, point.y - y));
    const nearest = Math.min(...distances);
    visited.add(Math.floor((distances.indexOf(nearest) * stretches) / points.length));
    trace.frames++;
    trace.farthestPx = Math.max(trace.farthestPx, nearest);
    const inside =
      dot.left >= plot.left &&
      dot.right <= plot.right &&
      dot.top >= plot.top &&
      dot.bottom <= plot.bottom;
    if (!inside) trace.outside++;
  }
  return { ...trace, stretches: visited.size };
}
