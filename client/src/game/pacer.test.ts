// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from "vitest";
import * as THREE from "three";
import { TRACKS, recordedLapTimes, pacerCheckpointTimes, type ReplayFrame } from "@racing/shared";

vi.mock("./car", async (importOriginal) => {
  const original = await importOriginal<typeof import("./car")>();
  return { ...original, createCarMesh: vi.fn(), animateCar: vi.fn() };
});

import { createCarMesh, resolveVariant } from "./car";
import {
  createPacerMesh,
  disposePacerMesh,
  orderPacers,
  pacerPoseAt,
  pacerDelta,
  PacerOverlay,
} from "./pacer";

const frames: ReplayFrame[] = [
  [0, 0, 0, 0, 0],
  [100, 10, 20, 1, 5],
  [200, 30, 40, 2, 10],
];

describe("pacerPoseAt", () => {
  it("returns null when frames are empty", () => {
    expect(pacerPoseAt([], 0, 100)).toBeNull();
  });

  it("returns null when startMs is null", () => {
    expect(pacerPoseAt(frames, null, 100)).toBeNull();
  });

  it("returns null when nowMs is before startMs (negative elapsed)", () => {
    expect(pacerPoseAt(frames, 500, 400)).toBeNull();
  });

  it("returns null when elapsed exceeds the last frame time (recording ended)", () => {
    expect(pacerPoseAt(frames, 0, 201)).toBeNull();
  });

  it("returns the first, last and interpolated poses relative to startMs", () => {
    expect(pacerPoseAt(frames, 1000, 1000)).toEqual({ x: 0, z: 0, heading: 0, speed: 0 });
    expect(pacerPoseAt(frames, 0, 200)).toMatchObject({ x: 30, z: 40, speed: 10 });
    expect(pacerPoseAt(frames, 0, 150)).toMatchObject({ x: 20, z: 30, speed: 7.5 });
    expect(pacerPoseAt(frames, 1000, 1100)).toMatchObject({ x: 10, z: 20 });
  });
});

describe.each(TRACKS)("live Pacer deltas on $name", (track) => {
  it.each([-9, 9])("keeps intermediate splits from a %i m start", (offset) => {
    const [line, ...rest] = track.checkpoints;
    const lap: ReplayFrame[] = [line, ...rest, line].map(({ x, z }, i) => [5000 * i, x, z, 0, 0]);
    lap[0][1] += line.dirX * 0.1 - offset * line.dirZ;
    lap[0][2] += line.dirZ * 0.1 + offset * line.dirX;
    const times = recordedLapTimes(lap, track);
    expect(times[0]).toBe(0);
    for (let i = 1; i < times.length; i++) {
      expect(pacerDelta(times, i, 5000 * i + 1000)).toBeGreaterThanOrEqual(1000);
      expect(pacerDelta(times, i, 5000 * i - 2000)).toBeLessThan(0);
    }
    lap[0][0] = 100;
    expect(recordedLapTimes(lap, track)).toEqual(pacerCheckpointTimes(lap, track.checkpoints));
  });
});

describe("pacerCheckpointTimes", () => {
  it("counts a frame exactly on the live gate radius", () => {
    expect(pacerCheckpointTimes([[0, 8, 0, 0, 0]], [{ x: 0, z: 0 }])).toEqual([0]);
  });
  it("returns an array of nulls when frames are empty", () => {
    const cps = [
      { x: 0, z: 0 },
      { x: 50, z: 0 },
    ];
    expect(pacerCheckpointTimes([], cps)).toEqual([null, null]);
  });

  it("returns null for a checkpoint the Pacer never reaches within the radius", () => {
    const straightFrames: ReplayFrame[] = [
      [0, 0, 0, 0, 5],
      [1000, 10, 0, 0, 5],
    ];
    const times = pacerCheckpointTimes(straightFrames, [{ x: 200, z: 0 }]);
    expect(times).toEqual([null]);
  });

  it("returns the first frame's time when the scan starts inside the radius", () => {
    const f: ReplayFrame[] = [
      [0, 0, 0, 0, 5],
      [100, 20, 0, 0, 5],
    ];
    const times = pacerCheckpointTimes(f, [{ x: 0, z: 0 }]);
    expect(times[0]).toBe(0);
  });

  it("interpolates the entry time when the Pacer crosses the radius boundary between frames", () => {
    // (-20,0) → (4,0) over 200 ms enters the default radius 8 at x=-8: half way.
    const f: ReplayFrame[] = [
      [0, -20, 0, 0, 5],
      [200, 4, 0, 0, 5],
    ];
    const times = pacerCheckpointTimes(f, [{ x: 0, z: 0 }]);
    expect(times[0]).not.toBeNull();
    expect(times[0]!).toBeCloseTo(100, 0);
  });

  it("returns monotonically non-decreasing times for checkpoints in lap order", () => {
    const f: ReplayFrame[] = [
      [0, 0, 0, 0, 5],
      [500, 50, 0, 0, 5],
      [1000, 100, 0, 0, 5],
    ];
    const cps = [
      { x: 0, z: 0 },
      { x: 50, z: 0 },
      { x: 100, z: 0 },
    ];
    const times = pacerCheckpointTimes(f, cps);

    const nonNull = times.filter((t): t is number => t !== null);
    expect(nonNull).toHaveLength(3);
    for (let i = 1; i < nonNull.length; i++) {
      expect(nonNull[i]).toBeGreaterThanOrEqual(nonNull[i - 1]);
    }
  });

  it("scans forward only: a checkpoint reached before the previous one is never found", () => {
    const f: ReplayFrame[] = [
      [0, 0, 0, 0, 5],
      [500, 100, 0, 0, 5],
      [1000, 200, 0, 0, 5],
    ];
    const cps = [
      { x: 100, z: 0 },
      { x: 0, z: 0 },
    ];
    // Enters radius 8 around x=100 at x=92: 92% of the first segment.
    expect(pacerCheckpointTimes(f, cps)).toEqual([460, null]);
  });

  it("takes the raw frame time when the scan resumes on a frame already inside the next radius", () => {
    // Both checkpoints contain frame 1; the second scan starts there and must
    // not interpolate back from frame 0.
    const f: ReplayFrame[] = [
      [0, -50, 0, 0, 5],
      [500, 0, 0, 0, 5],
    ];
    const cps = [
      { x: 0, z: 0 },
      { x: 3, z: 0 },
    ];
    expect(pacerCheckpointTimes(f, cps)).toEqual([expect.any(Number), 500]);
  });
});

describe("pacerDelta", () => {
  const pacerTimes: (number | null)[] = [0, 500, 1000, null];

  it("is negative when the driver is ahead, positive when behind", () => {
    expect(pacerDelta(pacerTimes, 1, 400)).toBe(-100);
    expect(pacerDelta(pacerTimes, 1, 600)).toBe(100);
    expect(pacerDelta(pacerTimes, 1, 500)).toBe(0);
  });

  it("is null when the Pacer never crossed that checkpoint or the index is out of range", () => {
    expect(pacerDelta(pacerTimes, 3, 1000)).toBeNull();
    expect(pacerDelta(pacerTimes, -1, 1000)).toBeNull();
    expect(pacerDelta(pacerTimes, 99, 1000)).toBeNull();
  });
});

/** A car with distinctly non-default paint, so "keeps its colour" is a real assertion. */
const CAR_PAINT = 0xc0392b;

function makeCarGroup(): THREE.Group {
  const g = new THREE.Group();
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshLambertMaterial({ color: CAR_PAINT }),
  );
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  g.add(mesh);
  return g;
}

function makeScene() {
  return { add: vi.fn(), remove: vi.fn() } as unknown as THREE.Scene;
}

function mockCarMeshAndCanvas(): void {
  vi.mocked(createCarMesh).mockReset();
  vi.mocked(createCarMesh).mockImplementation(() => makeCarGroup());
  // jsdom has no 2D canvas; the REPLAY badge only needs a context that
  // swallows its draw calls.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillStyle: "",
    font: "",
    textAlign: "",
    textBaseline: "",
    beginPath: () => {},
    roundRect: () => {},
    fill: () => {},
    fillText: () => {},
  } as never);
}

describe("PacerOverlay Variant", () => {
  const FRAMES: ReplayFrame[] = [
    [0, 0, 0, 0, 0],
    [1000, 5, 5, 0, 10],
  ];

  // resolveVariant("Ava") is "suv", so a recorded "taxi" genuinely differs
  // from the fallback these tests compare against.
  const DRIVER = "Ava";

  beforeEach(mockCarMeshAndCanvas);

  it("rebuilds the mesh from the recorded Variant when frames arrive", () => {
    const overlay = new PacerOverlay(makeScene(), DRIVER);
    overlay.setFrames(FRAMES, "taxi");
    expect(createCarMesh).toHaveBeenLastCalledWith(DRIVER, undefined, "taxi", {
      contactShadow: false,
      numberPlate: false,
    });
    expect(overlay.resolvedVariant()).toBe("taxi");
  });

  it("an absent recorded Variant falls back to the driver-name hash (legacy laps)", () => {
    const overlay = new PacerOverlay(makeScene(), DRIVER);
    overlay.setFrames(FRAMES);
    expect(overlay.resolvedVariant()).toBe(resolveVariant(DRIVER));
    expect(createCarMesh).toHaveBeenCalledTimes(1);
    expect(createCarMesh).toHaveBeenCalledWith(DRIVER, undefined, resolveVariant(DRIVER), {
      contactShadow: false,
      numberPlate: false,
    });
  });

  it("keeps the Pacer styling on a Variant rebuild: translucency, original colour, FrontSide, no shadows, badge", () => {
    const scene = makeScene();
    const overlay = new PacerOverlay(scene, DRIVER);
    overlay.setFrames(FRAMES, "taxi");
    const added = vi.mocked(scene.add).mock.calls;
    const mesh = added[added.length - 1][0] as THREE.Group;

    let material: THREE.MeshLambertMaterial | null = null;
    let hasBadge = false;
    let castsShadows = false;
    mesh.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        // The invisible shell that hides the ghost's far side shows no paint of its own.
        if ((obj.material as THREE.Material).colorWrite)
          material = obj.material as THREE.MeshLambertMaterial;
        castsShadows = castsShadows || obj.castShadow || obj.receiveShadow;
      } else if (obj instanceof THREE.Sprite) {
        hasBadge = true;
      }
    });

    expect(material).not.toBeNull();
    expect(material!.transparent).toBe(true);
    expect(material!.opacity).toBe(0.35);
    expect(material!.side).toBe(THREE.FrontSide);
    // No tint: the ghost keeps the car's own paint.
    expect(material!.color.getHex()).toBe(CAR_PAINT);
    expect(castsShadows).toBe(false);
    expect(hasBadge).toBe(true);
    expect(overlay.resolvedVariant()).toBe("taxi");
  });

  it("shares cached ghost materials across pacers and preserves them on rebuild while disposing the badge", () => {
    const sharedSource = new THREE.MeshLambertMaterial({
      color: CAR_PAINT,
      side: THREE.DoubleSide,
    });
    vi.mocked(createCarMesh).mockImplementation(() =>
      new THREE.Group().add(new THREE.Mesh(new THREE.BoxGeometry(), sharedSource)),
    );
    const scene = makeScene();
    const firstOverlay = new PacerOverlay(scene, DRIVER);
    const secondOverlay = new PacerOverlay(scene, DRIVER);
    const first = vi.mocked(scene.add).mock.calls[0][0] as THREE.Group;
    const second = vi.mocked(scene.add).mock.calls[1][0] as THREE.Group;
    const firstMesh = first.children.find((c) => c instanceof THREE.Mesh) as THREE.Mesh;
    const secondMesh = second.children.find((c) => c instanceof THREE.Mesh) as THREE.Mesh;
    expect(firstMesh.material).toBe(secondMesh.material);
    expect((firstMesh.material as THREE.Material).side).toBe(THREE.FrontSide);

    const disposeGhost = vi.spyOn(firstMesh.material as THREE.Material, "dispose");
    const badge = first.children.find((c) => c instanceof THREE.Sprite) as THREE.Sprite;
    const disposeBadge = vi.spyOn(badge.material, "dispose");

    firstOverlay.setFrames(FRAMES, "taxi");
    expect(scene.remove).toHaveBeenCalledWith(first);
    expect(disposeGhost).not.toHaveBeenCalled();
    expect(disposeBadge).toHaveBeenCalledOnce();
    secondOverlay.dispose();
  });

  it("hides the core that makes a hollow car solid", () => {
    vi.mocked(createCarMesh).mockImplementation(() => {
      const core = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
      core.userData.car_core = true;
      return new THREE.Group().add(core, new THREE.Mesh());
    });
    const car = createPacerMesh(DRIVER, "race-future", "REPLAY");
    expect(car.children.slice(0, 2).map((part) => part.visible)).toEqual([false, true]);
  });

  it("re-arming with the unchanged Variant does not rebuild the mesh", () => {
    const overlay = new PacerOverlay(makeScene(), DRIVER);
    overlay.setFrames(FRAMES, "taxi");
    overlay.setFrames(FRAMES, "taxi");
    expect(createCarMesh).toHaveBeenCalledTimes(2);
  });
});

describe("orderPacers", () => {
  beforeEach(mockCarMeshAndCanvas);

  it("draws whole Pacers from far to near, so none vanishes behind another", () => {
    // A real car nests its body in a Group, and three sorts by the innermost one.
    vi.mocked(createCarMesh).mockImplementation(() => new THREE.Group().add(makeCarGroup()));
    const scene = new THREE.Scene();
    const near = createPacerMesh("Near", "taxi", "Near");
    const far = createPacerMesh("Far", "van", "Far");
    near.position.z = 5;
    far.position.z = 20;
    scene.add(near, far);
    const eye = new THREE.Vector3();
    orderPacers(scene, eye);
    expect(far.renderOrder).toBeLessThan(near.renderOrder);
    orderPacers(scene, eye.set(0, 0, 30));
    expect(near.renderOrder).toBeLessThan(far.renderOrder);
    for (const ghost of [near, far]) expect(ghost.children[0].renderOrder).toBe(ghost.renderOrder);
  });
});

describe("PacerOverlay.state", () => {
  beforeEach(mockCarMeshAndCanvas);

  function createOverlay(): PacerOverlay {
    return new PacerOverlay(makeScene(), "Ava");
  }

  it("reports no frames, not playing, and hidden before frames arrive", () => {
    expect(createOverlay().state()).toMatchObject({
      frameCount: 0,
      playing: false,
      visible: false,
    });
  });

  it("reports the loaded frame count while still hidden (pre start-line)", () => {
    const overlay = createOverlay();
    overlay.setFrames(frames);
    expect(overlay.state()).toMatchObject({ frameCount: 3, playing: false, visible: false });
  });

  it("reports playing and visible once restarted and updated mid-recording", () => {
    const overlay = createOverlay();
    overlay.setFrames(frames);
    overlay.restart(1000);
    overlay.update(1100, 1 / 60);
    expect(overlay.state()).toMatchObject({ playing: true, visible: true });
  });

  it("reports a translucent car: opacity strictly between 0 and 1", () => {
    const { opacity } = createOverlay().state();
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(1);
  });

  it("reports not playing and hidden again after a Respawn", () => {
    const overlay = createOverlay();
    overlay.setFrames(frames);
    overlay.restart(1000);
    overlay.update(1100, 1 / 60);
    overlay.onRespawn();
    expect(overlay.state()).toMatchObject({ playing: false, visible: false });
  });
});

describe("disposePacerMesh", () => {
  it("releases the fallback car's own geometry along with the cloned materials", () => {
    const geometry = new THREE.BoxGeometry();
    const material = new THREE.MeshStandardMaterial();
    const body = new THREE.Mesh(geometry, material);
    body.userData.owned = true;
    const released: string[] = [];
    geometry.addEventListener("dispose", () => released.push("geometry"));
    material.addEventListener("dispose", () => released.push("material"));
    disposePacerMesh(new THREE.Group().add(body));
    expect(released.sort()).toEqual(["geometry", "material"]);
  });
});
