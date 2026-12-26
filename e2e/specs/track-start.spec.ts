import type { Page } from "@playwright/test";
import { TRACKS } from "@racing/shared";
import { CheckpointTracker, runRacingLineLap } from "../../client/src/game/harness";
import { expect, test } from "../fixtures/game-seam";
import { createRoom } from "../fixtures/lobby";

/** Gates the car drives past after the start line before the check. */
const GATES_PAST_START = 2;

/** Racing-line inputs from the grid until the car has passed the start line and two more gates. */
function inputsThroughStart(track: (typeof TRACKS)[number]) {
  const run = runRacingLineLap({ track })!;
  const tracker = new CheckpointTracker(track.checkpoints);
  const end = run.trajectory.findIndex(
    ({ x, z }, step) => (tracker.update(x, z, step), tracker.next > GATES_PAST_START),
  );
  // Half a second more so the last position reaches the server.
  return run.inputs.slice(0, end + 30);
}

/**
 * A marker put anywhere on the lap is drawn on the circuit map's line and wholly inside the map.
 * The line is placed by the SVG's viewBox and the markers by CSS, so only a browser can compare them.
 */
async function expectMarkersOnLine(page: Page, expected: number) {
  const { farthest, outside, points } = await page.locator(".hud-map").evaluate((map) => {
    const line = map.querySelector<SVGPathElement>("path:last-of-type")!;
    const toScreen = line.getScreenCTM()!;
    const plot = map.querySelector(".hud-map-plot")!;
    const bounds = plot.getBoundingClientRect();
    const marker = map.querySelector(".hud-map-driver")!.cloneNode() as HTMLElement;
    plot.append(marker);
    const result = { farthest: 0, outside: 0, points: 0 };
    for (const [, px, pz] of line
      .getAttribute("d")!
      .split("Z")[0]
      .matchAll(/(-?[\d.]+)[,\s]+(-?[\d.]+)/g)) {
      result.points++;
      const x = Number(px),
        z = Number(pz);
      marker.style.setProperty("--x", String(x));
      marker.style.setProperty("--z", String(z));
      const box = marker.getBoundingClientRect();
      const at = new DOMPoint(x, z).matrixTransform(toScreen);
      const off = Math.hypot(box.x + box.width / 2 - at.x, box.y + box.height / 2 - at.y);
      result.farthest = Math.max(result.farthest, off);
      if (
        box.left < bounds.left ||
        box.right > bounds.right ||
        box.top < bounds.top ||
        box.bottom > bounds.bottom
      )
        result.outside++;
    }
    marker.remove();
    return result;
  });
  expect(points).toBeGreaterThan(0);
  expect(points).toBe(expected);
  expect(farthest, "pixels between a marker and the line").toBeLessThan(0.5);
  expect(outside, "markers past the edge of the map").toBe(0);
}

// Every Track through the real client and server: crossing the start line starts the
// lap timer and the server counts the Checkpoints after it, and the circuit map fits. A new Track the server does
// not know, or whose gates miss the road, fails here before a player finds it.
for (const track of TRACKS) {
  test(`${track.name} starts the lap timer at the line and counts its checkpoints`, async ({
    game,
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Select car", exact: true }).click();
    await page.locator(`.track-card[data-track="${track.id}"]`).click();
    await createRoom(page, { playerName: "starter", roomName: `start-${track.id}` });
    await page.waitForFunction(() => window.__game !== undefined);

    await expectMarkersOnLine(page, track.samples.length);
    await game.driveInputs(inputsThroughStart(track));

    await expect.poll(() => game.state().then((s) => s.lap.active)).toBe(true);
    await expect.poll(() => game.state().then((s) => s.checkpoint)).toBe(GATES_PAST_START + 1);
  });
}
