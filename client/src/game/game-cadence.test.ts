// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
  CAR_VARIANTS,
  DEFAULT_TRACK_SLUG,
  gridSlot,
  resolveTrack,
  type PlayerSnapshot,
  type RaceEntrant,
  type RaceState,
} from "@racing/shared";
import { GridPacers } from "./grid-pacers";
import { Game } from "./game";
import { Net } from "../net";
import { Hud } from "../ui/hud";
import { Input } from "./input";
import { createCarMesh } from "./car";
import type { Sound } from "./sound";
import { SoundSettings } from "./sound-settings";

const linking = vi.hoisted(() => ({
  programs: [] as { isReady(): boolean }[],
  renderer: null as {
    render: ReturnType<typeof vi.fn>;
    setPixelRatio: ReturnType<typeof vi.fn>;
  } | null,
}));
vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal<typeof THREE>();
  return {
    ...actual,
    WebGLRenderer: class {
      domElement = document.createElement("canvas");
      shadowMap = {};
      private pixelRatio = 1;
      setPixelRatio = vi.fn((ratio: number) => {
        this.pixelRatio = ratio;
      });
      getPixelRatio() {
        return this.pixelRatio;
      }
      setSize() {}
      // No float render targets: races draw straight to the canvas, without the pipeline.
      extensions = { has: (name: string) => name !== "EXT_color_buffer_float" };
      compile() {}
      info = {
        get programs() {
          return linking.programs;
        },
        reset() {},
      };
      renderLists = { dispose() {} };
      render = vi.fn();
      forceContextLoss() {}
      dispose() {}
      constructor() {
        linking.renderer = this;
      }
    },
  };
});
vi.mock("./trackMesh", () => ({ buildTrack() {} }));
// Spied, not stubbed: the precompile builds a car of every Variant.
vi.mock("./car", async (importOriginal) => {
  const car = await importOriginal<typeof import("./car")>();
  return { ...car, createCarMesh: vi.fn(car.createCarMesh) };
});

let now = 0;
let frame: FrameRequestCallback | undefined;
let game: Game;
let carMesh: THREE.Group;

beforeEach(async () => {
  now = 0;
  frame = undefined;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  // jsdom has no 2D canvas for the precompiled name tag; the race starts regardless.
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("devicePixelRatio", 1);
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frame = callback;
    return ++id;
  });
  vi.stubGlobal("cancelAnimationFrame", (h: number) => {
    if (h === id) frame = undefined;
  });
  vi.spyOn(Net.prototype, "send").mockImplementation(() => {});
  const add = vi.spyOn(THREE.Scene.prototype, "add");
  game = new Game(document.body, new Net(), "local", "Test room", () => {});
  carMesh = add.mock.calls.flat().find((object) => object instanceof THREE.Group)! as THREE.Group;
  // The frame loop starts once the shaders are linked.
  await vi.waitFor(() => expect(frame).toBeDefined());
});
afterEach(() => {
  linking.programs = [];
  game?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function tick(milliseconds: number): void {
  now += milliseconds;
  const next = frame;
  frame = undefined;
  if (!next) throw new Error("No requested frame");
  next(now);
}
function throttle(): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW" }));
}
function respawn(): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyR" }));
}

describe("local car render cadence", () => {
  it.each([60, 90, 144, 165])("avoids alternating short and long movements at %i Hz", (fps) => {
    throttle();
    for (let i = 0; i < Math.ceil(fps / 2); i++) tick(1000 / fps);
    const previous = carMesh.position.clone();
    let velocity: THREE.Vector3 | undefined;
    for (let i = 0; i < Math.ceil(fps / 2); i++) {
      tick(1000 / fps);
      const nextVelocity = carMesh.position.clone().sub(previous).multiplyScalar(fps);
      // Engine acceleration is at most 65 m/s². Quantized poses create much
      // larger apparent acceleration as frames alternate physics step counts.
      if (velocity) expect(nextVelocity.distanceTo(velocity) * fps).toBeLessThan(80);
      velocity = nextVelocity;
      previous.copy(carMesh.position);
    }
  });

  it.each([false, true])("moves on every 144 Hz frame (respawn: %s)", (afterRespawn) => {
    throttle();
    for (let i = 0; i < 60; i++) tick(1000 / 144);
    if (afterRespawn) {
      respawn();
      for (let i = 0; i < 60; i++) tick(1000 / 144);
    }
    let frozenFrames = 0;
    const previous = carMesh.position.clone();
    for (let i = 0; i < 72; i++) {
      tick(1000 / 144);
      if (carMesh.position.distanceTo(previous) < 1e-9) frozenFrames++;
      previous.copy(carMesh.position);
    }
    expect(frozenFrames).toBe(0);
  });

  it("releases the owned fallback body once when the game world closes", () => {
    const body = carMesh.children.find((child) => child.userData.owned) as THREE.Mesh<
      THREE.BufferGeometry,
      THREE.Material
    >;
    const geometry = vi.spyOn(body.geometry, "dispose"),
      material = vi.spyOn(body.material, "dispose");
    game.dispose();
    expect(geometry).toHaveBeenCalledOnce();
    expect(material).toHaveBeenCalledOnce();
  });
  it("discards the stalled frame when Y respawns during input polling", () => {
    throttle();
    tick(0);
    tick(50);
    const speed = vi.spyOn(Hud.prototype, "setSpeed");
    vi.stubGlobal("navigator", {
      getGamepads: () => [
        {
          connected: true,
          mapping: "standard",
          axes: [],
          buttons: [{}, {}, {}, { pressed: true }],
        },
      ],
    });
    window.dispatchEvent(new Event("gamepadconnected"));
    tick(400);
    expect(sent("respawn")).toBe(1);
    expect(speed.mock.lastCall![0]).toBe(0);
    tick(50);
    expect(speed.mock.lastCall![0]).toBeGreaterThan(0);
    expect(sent("respawn")).toBe(1);
    game.dispose();
    expect(frame).toBeUndefined();
  });
  it("starts the respawn timeline at the keypress, discarding pre-respawn frame time", () => {
    throttle();
    tick(0); // First rAF anchors the frame clock.
    tick(1000 / 60);
    const beforeRespawn = carMesh.position.clone();
    respawn();
    const spawn = carMesh.position.clone();
    expect(beforeRespawn.distanceTo(spawn)).toBeGreaterThan(0);
    tick(1); // First frame after respawn re-anchors the clock at spawn.
    expect(carMesh.position.distanceTo(spawn)).toBe(0);
    const expectedDistance = beforeRespawn.distanceTo(spawn);
    now += 400; // A long frame before the keypress must not advance the new car.
    respawn();
    tick(0);
    tick(1000 / 60);
    expect(carMesh.position.distanceTo(spawn)).toBeCloseTo(expectedDistance, 10);
  });

  it("links every Variant's car once per renderer lifetime, not on every race entry", async () => {
    // Force a fresh renderer so this test observes first-time precompilation.
    document.querySelector("canvas")?.dispatchEvent(new Event("webglcontextlost"));
    game.dispose();
    vi.mocked(createCarMesh).mockClear();
    frame = undefined;
    game = new Game(document.body, new Net(), "local", "Test room", () => {});
    await vi.waitFor(() => expect(frame).toBeDefined());
    const compiled = vi
      .mocked(createCarMesh)
      .mock.calls.filter(([id]) => id === "compile")
      .map(([, , variant]) => variant);
    expect(compiled).toEqual(expect.arrayContaining([...CAR_VARIANTS]));

    // A second race reusing the same renderer skips rebuilding the 8-car template.
    vi.mocked(createCarMesh).mockClear();
    game.dispose();
    frame = undefined;
    game = new Game(document.body, new Net(), "local", "Test room", () => {});
    await vi.waitFor(() => expect(frame).toBeDefined());
    const recompiled = vi.mocked(createCarMesh).mock.calls.filter(([id]) => id === "compile");
    expect(recompiled).toHaveLength(0);
  });

  it("stops waiting for the shader link once the race is left", async () => {
    frame = undefined;
    const isReady = vi.fn(() => false);
    linking.programs = [{ isReady }];
    const early = new Game(document.body, new Net(), "early", "Test room", () => {});
    await vi.waitFor(() => expect(isReady).toHaveBeenCalled());
    early.dispose();
    const polls = isReady.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A poll after dispose() would read the disposed renderer's programs.
    expect(isReady).toHaveBeenCalledTimes(polls);
    expect(frame).toBeUndefined();
  });
});

describe("a race view that fails to start", () => {
  it.each([
    ["building the scene", () => vi.spyOn(THREE.Scene.prototype, "add")],
    ["attaching the controls", () => vi.spyOn(Input.prototype, "attach")],
  ])("leaves nothing behind when %s throws", (_step, spy) => {
    spy().mockImplementationOnce(() => {
      throw new Error("no WebGL");
    });
    const parent = document.createElement("div");
    expect(() => new Game(parent, new Net(), "failed", "Test room", () => {})).toThrow("no WebGL");
    // The Lobby the caller returns to must not sit under an invisible viewport or HUD.
    expect(parent.childElementCount).toBe(0);
  });
});

describe("race sound", () => {
  it("keeps the race running, silent, if the audio API throws mid-frame", async () => {
    game.dispose();
    frame = undefined;
    const race = {
      engines: 1,
      update: vi.fn(() => {
        throw new TypeError("The provided float value is non-finite.");
      }),
      dispose: vi.fn(),
    };
    const audio = { settings: new SoundSettings(), race: () => race, state: () => null };
    const added = vi.mocked(THREE.Scene.prototype.add).mock.calls.length;
    game = new Game(
      document.body,
      new Net(),
      "local",
      "Test room",
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      audio as unknown as Sound,
    );
    carMesh = vi
      .mocked(THREE.Scene.prototype.add)
      .mock.calls.slice(added)
      .flat()
      .find((object) => object instanceof THREE.Group)! as THREE.Group;
    await vi.waitFor(() => expect(frame).toBeDefined());
    throttle();
    const first = frame!;
    frame = undefined;
    now += 1000 / 60;
    first(now);
    expect(race.update).toHaveBeenCalledOnce();
    expect(race.dispose).toHaveBeenCalledOnce();
    // The frame loop carried on: it asked for the next frame, and the car still drives.
    expect(frame).toBeDefined();
    const position = carMesh.position.clone();
    for (let i = 0; i < 10; i++) tick(1000 / 60);
    expect(carMesh.position.distanceTo(position)).toBeGreaterThan(0);
    expect(race.update).toHaveBeenCalledOnce();
  });
});

describe("local lap timer", () => {
  it("ticks with the frames however late each snapshot carrying the lap start arrives", () => {
    const shown = vi.spyOn(Hud.prototype, "setCurrentLap");
    const me: PlayerSnapshot = {
      id: "local",
      name: "Racer",
      x: 0,
      y: 0,
      z: 0,
      rot: 0,
      speed: 0,
      laps: 0,
      lastLapMs: null,
      bestLapMs: null,
      // On the server's clock, which reads 50 s behind this one.
      lapStartT: -60_000,
      nextCheckpoint: 1,
      spawns: 0,
    };
    let seed = 3;
    const late = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return 10 + (seed / 2_147_483_648) * 40;
    };
    let broadcast = 0;
    let arrives = late();
    const lap: { at: number; ms: number }[] = [];
    for (let i = 0; i < 180; i++) {
      tick(1000 / 60);
      // Snapshots land between frames, 10-50 ms after the server's 50 ms tick.
      while (arrives <= now) {
        game.onMessage({ type: "snapshot", t: broadcast - 50_000, players: [me] });
        broadcast += 50;
        arrives = Math.max(arrives, broadcast + late());
      }
      if (i >= 30) lap.push({ at: now, ms: shown.mock.lastCall![0]! });
    }
    for (let i = 1; i < lap.length; i++) {
      const elapsed = lap[i].at - lap[i - 1].at;
      expect(lap[i].ms - lap[i - 1].ms).toBeGreaterThanOrEqual(0.95 * elapsed - 1e-9);
      expect(lap[i].ms - lap[i - 1].ms).toBeLessThanOrEqual(1.05 * elapsed + 1e-9);
    }
  });

  it("adds the lap's Checkpoint Penalties and flashes each new miss once", () => {
    const shown = vi.spyOn(Hud.prototype, "setCurrentLap");
    const flash = vi.spyOn(Hud.prototype, "flashCheckpointPenalty");
    const me: PlayerSnapshot = {
      id: "local",
      name: "Racer",
      x: 0,
      y: 0,
      z: 0,
      rot: 0,
      speed: 0,
      laps: 0,
      lastLapMs: null,
      bestLapMs: null,
      lapStartT: 0,
      lapPenaltyMs: 0,
      missedCheckpoints: 0,
      nextCheckpoint: 1,
      spawns: 0,
    };
    game.onMessage({ type: "snapshot", t: 0, players: [me] });
    tick(1000 / 60);
    const clean = shown.mock.lastCall![0]!;
    const penalized = { ...me, lapPenaltyMs: 2000, missedCheckpoints: 1 };
    for (let i = 0; i < 2; i++) game.onMessage({ type: "snapshot", t: 0, players: [penalized] });
    tick(1000 / 60);
    expect(shown.mock.lastCall![0]! - clean).toBeGreaterThanOrEqual(2000);
    expect(shown.mock.lastCall![0]! - clean).toBeLessThan(2100);
    expect(flash).toHaveBeenCalledExactlyOnceWith(2000);

    // A gate missed on the final stretch is charged and cleared as the lap completes.
    const nextLap = { ...me, lapStartT: 1, missedCheckpoints: 2 };
    game.onMessage({ type: "snapshot", t: 0, players: [nextLap] });
    expect(flash).toHaveBeenLastCalledWith(2000);
    expect(flash).toHaveBeenCalledTimes(2);
  });
});

function entrant(id: string, slot: number): RaceEntrant {
  return { id, name: id.toUpperCase(), slot, laps: 0, status: "racing" };
}
/** How many messages of `type` the Game has sent. */
function sent(type: string): number {
  return vi.mocked(Net.prototype.send).mock.calls.filter(([message]) => message.type === type)
    .length;
}

/** The car a Spectator's banner names; undefined while the banner is down. */
function spectated(): string | null | undefined {
  return document.querySelector(".spectator-banner.visible .spectator-target")?.textContent;
}

describe("races", () => {
  const race = (overrides: Partial<RaceState>): RaceState => ({
    format: "race",
    phase: "racing",
    laps: 3,
    goT: now,
    entrants: [entrant("other", 0)],
    ...overrides,
  });

  it("drops delayed seating after clear but seats the next grid sent before its race", async () => {
    const set = vi.spyOn(GridPacers.prototype, "set");
    game.onMessage({ type: "racePacers", pacers: [] });
    game.onMessage({ type: "race", race: race({}) });
    game.onMessage({ type: "race", race: null });
    await Promise.resolve();
    expect(set).not.toHaveBeenCalled();
    game.onMessage({ type: "racePacers", pacers: [] });
    game.onMessage({ type: "race", race: race({}) });
    await Promise.resolve();
    expect(set).toHaveBeenCalledOnce();
  });
  it("holds an entrant on its grid slot until GO, then lets it drive", () => {
    const goT = now + 3000;
    game.onMessage({
      type: "race",
      race: race({ phase: "countdown", goT, entrants: [entrant("other", 0), entrant("local", 1)] }),
    });
    const track = resolveTrack(DEFAULT_TRACK_SLUG);
    const { sample, offset } = gridSlot(track, 1);
    const { x, z, dirX, dirZ } = track.samples[sample];
    expect(carMesh.position.x).toBeCloseTo(x - dirZ * offset);
    expect(carMesh.position.z).toBeCloseTo(z + dirX * offset);
    const grid = carMesh.position.clone();
    throttle();
    respawn();
    while (now < goT - 20) tick(1000 / 60);
    expect(carMesh.position.distanceTo(grid)).toBe(0);
    // The server already put the car on the grid; neither it nor the driver respawns it.
    expect(sent("respawn")).toBe(0);
    for (let i = 0; i < 10; i++) tick(1000 / 60);
    expect(carMesh.position.distanceTo(grid)).toBeGreaterThan(0);
  });

  it("keeps a Spectator on whoever leads until they pick a car", () => {
    game.onMessage({ type: "race", race: race({ entrants: [entrant("a", 0), entrant("b", 1)] }) });
    tick(1000 / 60);
    expect(spectated()).toBe("A");
    game.onMessage({ type: "race", race: race({ entrants: [entrant("b", 1), entrant("a", 0)] }) });
    tick(1000 / 60);
    expect(spectated()).toBe("B");
  });

  it("puts a Spectator's car away, then drives it again from the spawn once the race is over", () => {
    game.onMessage({ type: "race", race: race({}) });
    tick(1000 / 60);
    expect(carMesh.visible).toBe(false);
    expect(document.querySelector(".spectator-banner.visible .spectator-target")?.textContent).toBe(
      "OTHER",
    );
    respawn();
    expect(sent("respawn")).toBe(0);
    game.onMessage({ type: "race", race: null });
    tick(1000 / 60);
    expect(carMesh.visible).toBe(true);
    expect(document.querySelector(".spectator-banner.visible")).toBeNull();
    expect(sent("respawn")).toBe(1);
  });
});

describe("high-refresh frame pacing", () => {
  it("engages 1:2 integer pacing on a juddering 120 Hz display before lowering pixel ratio", async () => {
    game.dispose();
    frame = undefined;
    vi.stubGlobal("devicePixelRatio", 1.5);
    const added = vi.mocked(THREE.Scene.prototype.add).mock.calls.length;
    game = new Game(document.body, new Net(), "local", "Test room", () => {});
    carMesh = vi
      .mocked(THREE.Scene.prototype.add)
      .mock.calls.slice(added)
      .flat()
      .find((object) => object instanceof THREE.Group)! as THREE.Group;
    await vi.waitFor(() => expect(frame).toBeDefined());
    const renderer = linking.renderer!;
    const initialSetRatioCalls = renderer.setPixelRatio.mock.calls.length;
    const speedUpdates = vi.spyOn(Hud.prototype, "setSpeed");

    throttle();
    // Simulate a 120 Hz ProMotion panel bouncing between 8.33 ms and 16.67 ms for ~3 s.
    for (let i = 0; now < 3000; i++) tick(i % 2 === 0 ? 1000 / 120 : 1000 / 60);

    // Pacing engaged before any adaptive pixel-ratio step, so DPR stayed untouched.
    expect(renderer.setPixelRatio.mock.calls.length).toBe(initialSetRatioCalls);

    // Now drive steady 120 Hz rAF ticks: exactly half render, skipped ticks do zero HUD/WebGL work.
    renderer.render.mockClear();
    speedUpdates.mockClear();
    const startPos = carMesh.position.clone();
    const renderPerTick: boolean[] = [];
    for (let i = 0; i < 12; i++) {
      const before = renderer.render.mock.calls.length;
      const beforeHud = speedUpdates.mock.calls.length;
      tick(1000 / 120);
      const rendered = renderer.render.mock.calls.length > before;
      renderPerTick.push(rendered);
      // Skipped ticks perform zero HUD work too.
      expect(speedUpdates.mock.calls.length - beforeHud).toBe(rendered ? 1 : 0);
      expect(frame).toBeDefined();
    }
    expect(renderPerTick.filter(Boolean)).toHaveLength(6);
    expect(renderPerTick).toEqual(
      renderPerTick[0]
        ? [true, false, true, false, true, false, true, false, true, false, true, false]
        : [false, true, false, true, false, true, false, true, false, true, false, true],
    );
    // Car still advances smoothly across skipped ticks.
    expect(carMesh.position.distanceTo(startPos)).toBeGreaterThan(0);

    // After visibility hide & restore, pacer resets phase cleanly and stays paced 1:2.
    try {
      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      now += 2000;
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      renderer.render.mockClear();
      const afterRestore: boolean[] = [];
      for (let i = 0; i < 4; i++) {
        const before = renderer.render.mock.calls.length;
        tick(1000 / 120);
        afterRestore.push(renderer.render.mock.calls.length > before);
      }
      expect(afterRestore).toEqual([false, true, false, true]);
    } finally {
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
    }
  });

  it("never skips frames on a 60 Hz display even under slow frames", () => {
    const renderer = linking.renderer!;
    // Establish 60 Hz refresh rate (30 frames at 16.67 ms), then drop to 33.3 ms.
    for (let i = 0; i < 30; i++) tick(1000 / 60);
    for (let i = 0; now < 4000; i++) tick(1000 / 30);

    renderer.render.mockClear();
    for (let i = 0; i < 10; i++) tick(1000 / 60);
    expect(renderer.render).toHaveBeenCalledTimes(10);
  });
});
