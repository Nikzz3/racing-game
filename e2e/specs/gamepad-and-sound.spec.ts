import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/game-seam";
import { createRoom, openRaceSettings } from "../fixtures/lobby";

/** What the fake pad records, and the controls a test moves on it. */
interface PadControls {
  /** Left stick, -1 (left) to 1 (right). */
  steer?: number;
  /** Right trigger, 0 to 1. */
  throttle?: number;
  /** Left trigger, 0 to 1. */
  brake?: number;
  /** Y / Triangle. */
  respawn?: boolean;
}

/** One effect the pad was asked to play: its type and its two motors' strengths. */
interface Rumble {
  type: string;
  strong: number;
  weak: number;
}

declare global {
  interface Window {
    __pad?: { set(controls: PadControls): void; rumbles: Rumble[] };
  }
}

/**
 * Stands in for a standard-mapping gamepad: no real pad exists in CI, and Chromium only
 * lists one after a physical button press. Its haptic actuator records every effect.
 */
function installFakePad(): void {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 }));
  const axes = [0, 0, 0, 0];
  const rumbles: { type: string; strong: number; weak: number }[] = [];
  const pad = {
    id: "Fake standard pad",
    index: 0,
    connected: true,
    mapping: "standard",
    timestamp: 0,
    axes,
    buttons,
    vibrationActuator: {
      playEffect(type: string, params: { strongMagnitude?: number; weakMagnitude?: number } = {}) {
        rumbles.push({
          type,
          strong: params.strongMagnitude ?? 0,
          weak: params.weakMagnitude ?? 0,
        });
        return Promise.resolve("complete");
      },
      reset: () => Promise.resolve("complete"),
    },
  };
  const press = (index: number, value: number) => {
    buttons[index] = { pressed: value > 0.5, touched: value > 0, value };
  };
  window.__pad = {
    set({ steer = 0, throttle = 0, brake = 0, respawn = false }) {
      axes[0] = steer;
      press(7, throttle);
      press(6, brake);
      press(3, respawn ? 1 : 0);
      pad.timestamp++;
    },
    rumbles,
  };
  Object.defineProperty(navigator, "getGamepads", { value: () => [pad, null, null, null] });
}

function setPad(page: Page, controls: PadControls): Promise<void> {
  return page.evaluate((next) => window.__pad!.set(next), controls);
}

// CI renders at a few frames per second, and the physics clock caps catch-up per frame,
// so simulated seconds pass several times slower than real ones.
const slow = { timeout: 60_000 };

test("drives with an analog gamepad, rumbles off the road and respawns from the pad", async ({
  page,
  game,
}) => {
  await page.addInitScript(installFakePad);
  await game.createRace({ playerName: "Pad Driver", roomName: "Pad Session" });
  const speed = async () => (await game.state()).speed;
  const heading = async () => (await game.state()).heading;
  const start = await game.state();

  // Half the right trigger drives the car straight ahead.
  await setPad(page, { throttle: 0.5 });
  await expect.poll(speed, slow).toBeGreaterThan(start.speed + 8);
  expect(await heading()).toBeCloseTo(start.heading, 6);

  // Full left stick with full throttle turns left (a growing heading), and the tight
  // circle soon leaves the road, where the pad buzzes: a light rumble led by the weak
  // (high-frequency) motor, unlike a hit's jolt, which leads with the strong one.
  const beforeTurn = await game.state();
  await setPad(page, { throttle: 1, steer: -1 });
  await expect.poll(heading, slow).toBeGreaterThan(beforeTurn.heading + 0.4);
  await expect(page.locator(".offtrack-warn")).toHaveClass(/\bvisible\b/, slow);
  const buzzes = () =>
    page.evaluate(
      () =>
        window.__pad!.rumbles.filter((r) => r.type === "dual-rumble" && r.weak > r.strong).length,
    );
  await expect.poll(buzzes, slow).toBeGreaterThan(0);

  // Y respawns the car on the grid, standing still.
  await setPad(page, { respawn: true });
  await expect
    .poll(async () => {
      const { position } = await game.state();
      return Math.hypot(position.x - start.position.x, position.z - start.position.z);
    }, slow)
    .toBeLessThan(1);
  await setPad(page, {});
  expect(Math.abs(await speed())).toBeLessThan(1);
});

test("plays the race at the Lobby's volume and mutes from the HUD or the M key", async ({
  page,
  game,
}) => {
  await page.goto("/");
  await openRaceSettings(page);
  const volume = page.getByRole("slider", { name: "Volume" });
  const mute = page.getByRole("button", { name: "Mute", exact: true });
  await expect(volume).toBeVisible();
  await volume.fill("40");
  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  await createRoom(page, { playerName: "Listener", roomName: "Sound Session" });
  await page.waitForFunction(() => window.__game !== undefined);
  const sound = async () => (await game.state()).sound;

  // Muted in the Lobby, the AudioContext stays suspended to avoid idle WebAudio DSP work.
  await expect.poll(sound).toMatchObject({ context: "suspended", engines: 1, gain: 0 });
  // The master gain glides to each new level, so polls wait for it to settle there.
  const gain = async () => (await sound())?.gain ?? Number.NaN;
  const hudMute = page.getByRole("button", { name: "Mute", exact: true });
  await expect(hudMute).toHaveAttribute("aria-pressed", "true");

  await page.keyboard.press("m");
  await expect(hudMute).toHaveAttribute("aria-pressed", "false");
  // Unmuting resumes the AudioContext and glides to 40%^2 = 0.16.
  await expect.poll(() => sound().then((s) => s?.context)).toBe("running");
  await expect.poll(gain).toBeCloseTo(0.16, 3);

  await hudMute.click();
  await expect(hudMute).toHaveAttribute("aria-pressed", "true");
  // A suspended context is silent. It keeps the gain the fade had reached by then, which is
  // not quite 0 when the audio clock lags behind the timer that suspends it.
  await expect.poll(() => sound().then((s) => s?.context)).toBe("suspended");
  expect(await gain()).toBeLessThan(0.04);

  // Both choices persist like the other Lobby choices.
  await page.reload();
  await openRaceSettings(page);
  await expect(volume).toHaveValue("40");
  await expect(mute).toHaveAttribute("aria-pressed", "true");
});
