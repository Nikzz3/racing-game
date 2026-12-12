import { describe, expect, it, vi } from "vitest";
import { browserGamepads, GamepadPoller, readGamepads, Rumble, type GamepadList } from "./gamepad";

interface PadState {
  mapping?: GamepadMappingType;
  axes?: number[];
  /** Button index → analog value; at least 0.5 counts as pressed. */
  buttons?: Record<number, number>;
  connected?: boolean;
  playEffect?: GamepadHapticActuator["playEffect"] | null;
}

function pad({
  mapping = "standard",
  axes = [0, 0, 0, 0],
  buttons = {},
  connected = true,
  playEffect,
}: PadState = {}) {
  const list = Array.from({ length: 17 }, (_, index) => {
    const value = buttons[index] ?? 0;
    return { pressed: value >= 0.5, touched: value > 0, value };
  });
  return {
    axes,
    buttons: list,
    connected,
    mapping,
    vibrationActuator:
      playEffect === null
        ? null
        : { playEffect: playEffect ?? vi.fn(() => Promise.resolve("complete")) },
  } as unknown as Gamepad;
}

const RT = 7;
const LT = 6;

describe("readGamepads", () => {
  it("reads nothing without a connected pad", () => {
    expect(readGamepads([])).toBeNull();
    expect(readGamepads([null, null])).toBeNull();
    expect(readGamepads([pad({ connected: false, buttons: { [RT]: 1 } })])).toBeNull();
  });

  it("ignores a pad the browser can't map to the standard layout", () => {
    // Its button 3 may be anything, and must not respawn the car.
    const raw = pad({ mapping: "", axes: [-1, 0], buttons: { 3: 1, [RT]: 1 } });
    expect(readGamepads([raw])).toBeNull();
    expect(readGamepads([raw, pad({ buttons: { [LT]: 1 } })])).toEqual({
      throttle: 0,
      brake: 1,
      steer: 0,
      respawn: false,
    });
  });

  it("is neutral with a pad at rest", () => {
    expect(readGamepads([pad()])).toEqual({ throttle: 0, brake: 0, steer: 0, respawn: false });
  });

  it("reads the triggers as analog pedals", () => {
    const reading = readGamepads([pad({ buttons: { [RT]: 0.525, [LT]: 1 } })]);
    expect(reading?.throttle).toBeCloseTo(0.5);
    expect(reading?.brake).toBe(1);
  });

  it("ignores a trigger resting slightly pressed, so the car still coasts", () => {
    expect(readGamepads([pad({ buttons: { [RT]: 0.04, [LT]: 0.05 } })])).toMatchObject({
      throttle: 0,
      brake: 0,
    });
  });

  it("steers left-positive from the stick, past a dead zone it rescales out of", () => {
    expect(readGamepads([pad({ axes: [-1, 0] })])?.steer).toBe(1);
    expect(readGamepads([pad({ axes: [1, 0] })])?.steer).toBe(-1);
    expect(readGamepads([pad({ axes: [0.1, 0] })])?.steer).toBe(0);
    expect(readGamepads([pad({ axes: [-0.575, 0] })])?.steer).toBeCloseTo(0.5);
  });

  it("drives with the face buttons and the d-pad too", () => {
    expect(readGamepads([pad({ buttons: { 0: 1, 14: 1 } })])).toEqual({
      throttle: 1,
      brake: 0,
      steer: 1,
      respawn: false,
    });
    expect(readGamepads([pad({ buttons: { 2: 1, 15: 1 } })])).toMatchObject({
      brake: 1,
      steer: -1,
    });
  });

  it("respawns on Y", () => {
    expect(readGamepads([pad({ buttons: { 3: 1 } })])?.respawn).toBe(true);
  });

  it("adds pads together without passing full lock", () => {
    const reading = readGamepads([
      pad({ axes: [-1, 0], buttons: { [RT]: 0.3 } }),
      null,
      pad({ buttons: { 14: 1, [RT]: 1 } }),
    ]);
    expect(reading).toMatchObject({ throttle: 1, steer: 1 });
  });

  it("reuses a caller-provided output object when given", () => {
    const out = { throttle: 0, brake: 0, steer: 0, respawn: false };
    const result = readGamepads([pad({ buttons: { [RT]: 1 } })], out);
    expect(result).toBe(out);
    expect(out.throttle).toBe(1);
    expect(readGamepads([], out)).toBeNull();
  });
});

describe("GamepadPoller", () => {
  it("skips polling when 0 pads are connected and shares one snapshot per frame when connected", () => {
    const listeners = new Map<string, Set<() => void>>();
    const fakeWindow = {
      addEventListener: (type: string, fn: () => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    vi.stubGlobal("window", fakeWindow);
    try {
      let current: GamepadList = [];
      const source = vi.fn(() => current);
      const poller = new GamepadPoller(source);
      poller.attach();
      // Initial check ran once.
      expect(source).toHaveBeenCalledTimes(1);

      // With 0 connected pads, per-frame reads never invoke source().
      for (let i = 0; i < 10; i++) {
        poller.beginFrame();
        expect(poller.read()).toEqual([]);
      }
      expect(source).toHaveBeenCalledTimes(1);

      // Connecting a pad enables polling; multiple reads in one frame share 1 snapshot.
      const connectedPad = pad({ buttons: { [RT]: 1 } });
      current = [connectedPad];
      listeners.get("gamepadconnected")?.forEach((fn) => fn());
      source.mockClear();
      poller.beginFrame();
      const first = poller.read();
      const second = poller.read();
      expect(first).toBe(second);
      expect(source).toHaveBeenCalledTimes(1);

      // Next frame refreshes snapshot once.
      poller.beginFrame();
      poller.read();
      expect(source).toHaveBeenCalledTimes(2);

      // Disconnecting stops polling again.
      current = [];
      listeners.get("gamepaddisconnected")?.forEach((fn) => fn());
      source.mockClear();
      poller.beginFrame();
      expect(poller.read()).toEqual([]);
      expect(source).not.toHaveBeenCalled();

      poller.detach();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

function rumbling(pads: GamepadList): Rumble {
  return new Rumble(() => pads);
}

describe("Rumble", () => {
  it("jolts every pad that can rumble on a hit, harder for a harder hit", () => {
    const playEffect = vi.fn(() => Promise.resolve("complete" as const));
    const rumble = rumbling([pad({ playEffect }), pad({ playEffect: null }), null]);
    rumble.impact(0.2, 0);
    rumble.impact(1, 1000);
    expect(playEffect).toHaveBeenCalledTimes(2);
    const [soft, hard] = playEffect.mock.calls.map(
      (call) => (call as unknown as [string, GamepadEffectParameters])[1],
    );
    expect(playEffect.mock.calls[0]).toContain("dual-rumble");
    expect(hard.strongMagnitude!).toBeGreaterThan(soft.strongMagnitude!);
    expect(hard.duration!).toBeGreaterThan(soft.duration!);
    expect(hard.strongMagnitude).toBeLessThanOrEqual(1);
  });

  it("leaves a pad it doesn't read alone", () => {
    const playEffect = vi.fn(() => Promise.resolve("complete" as const));
    rumbling([pad({ mapping: "", playEffect })]).impact(1, 0);
    expect(playEffect).not.toHaveBeenCalled();
  });

  it("ignores a hit of nothing", () => {
    const playEffect = vi.fn(() => Promise.resolve("complete" as const));
    rumbling([pad({ playEffect })]).impact(0, 0);
    expect(playEffect).not.toHaveBeenCalled();
  });

  it("renews the off-road buzz before it runs out, not every frame", () => {
    const playEffect = vi.fn(() => Promise.resolve("complete" as const));
    const rumble = rumbling([pad({ playEffect })]);
    for (let now = 0; now < 300; now += 16) rumble.surface(0.5, now);
    expect(playEffect).toHaveBeenCalledTimes(3);
    rumble.surface(0, 400);
    expect(playEffect).toHaveBeenCalledTimes(3);
  });

  it("lets a hit's jolt finish before the off-road buzz resumes", () => {
    const playEffect = vi.fn(() => Promise.resolve("complete" as const));
    const rumble = rumbling([pad({ playEffect })]);
    rumble.impact(1, 0);
    rumble.surface(1, 100);
    expect(playEffect).toHaveBeenCalledTimes(1);
    rumble.surface(1, 300);
    expect(playEffect).toHaveBeenCalledTimes(2);
  });

  it("never lets a broken actuator stop the race", () => {
    const throwing = vi.fn(() => {
      throw new TypeError("Unsupported effect");
    });
    // An actuator without playEffect at all.
    const partial = Object.defineProperty(pad(), "vibrationActuator", { value: {} });
    const rumble = rumbling([pad({ playEffect: throwing }), partial]);
    expect(() => rumble.impact(1, 0)).not.toThrow();
    expect(() => rumble.surface(1, 1000)).not.toThrow();
    expect(throwing).toHaveBeenCalledTimes(2);
  });

  it("swallows a refused effect", async () => {
    const playEffect = vi.fn(() => Promise.reject(new Error("busy")));
    rumbling([pad({ playEffect })]).impact(1, 0);
    await Promise.resolve();
    expect(playEffect).toHaveBeenCalledOnce();
  });
});

describe("browserGamepads", () => {
  it("reads no pads where the browser refuses the Gamepad API", () => {
    const getGamepads = vi.fn(() => {
      throw new DOMException("Not allowed", "SecurityError");
    });
    vi.stubGlobal("navigator", { getGamepads });
    try {
      expect(browserGamepads()).toEqual([]);
      expect(getGamepads).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
