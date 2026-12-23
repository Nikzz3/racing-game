import * as THREE from "three";
import type { ReplayFrame, Variant } from "@racing/shared";
import { animateCar, createCarMesh, disposeMaterials, labelSprite, resolveVariant } from "./car";
import type { E2ePacerState } from "./e2e-seam";
import { interpolatePose, type Pose } from "./pose-interpolation";

const PACER_OPACITY = 0.35;

/** Null before playback starts and once the recording has ended. */
export function pacerPoseAt(
  frames: ReplayFrame[],
  startMs: number | null,
  nowMs: number,
): Pose | null {
  if (!frames.length || startMs === null) return null;
  const elapsed = nowMs - startMs;
  if (elapsed < 0 || elapsed > frames[frames.length - 1][0]) return null;
  return interpolatePose(frames, elapsed);
}

/** Negative when the driver reached the checkpoint before the Pacer. */
export function pacerDelta(
  pacerCrossingTimes: (number | null)[],
  cpIndex: number,
  driverLapTimeMs: number,
): number | null {
  const t = pacerCrossingTimes[cpIndex];
  return t == null ? null : driverLapTimeMs - t;
}

/** One translucent, non-colliding car in the Room's scene, driven by recorded frames. */
export class PacerOverlay {
  private mesh: THREE.Group;
  private frames: ReplayFrame[] = [];
  private startMs: number | null = null;
  private variant: Variant;
  private drawn: Pose | null = null;

  constructor(
    private readonly scene: THREE.Scene,
    readonly driverName: string,
  ) {
    this.variant = resolveVariant(driverName);
    this.mesh = this.buildMesh();
  }

  private buildMesh(): THREE.Group {
    const mesh = createPacerMesh(this.driverName, this.variant, "REPLAY");
    mesh.visible = false;
    this.scene.add(mesh);
    return mesh;
  }

  /** Playback stays hidden until restart(). The recorded Variant wins; absent
   * (legacy laps) falls back to hashing the driver's name, like the ReplayViewer. */
  setFrames(frames: ReplayFrame[], variant?: Variant): void {
    this.frames = frames;
    this.startMs = null;
    const resolved = resolveVariant(this.driverName, variant);
    if (resolved !== this.variant) {
      this.removeMesh();
      this.variant = resolved;
      this.mesh = this.buildMesh();
    }
    this.mesh.visible = false;
  }

  /** The hidden car, for linking its shaders before it first appears. */
  get model(): THREE.Object3D {
    return this.mesh;
  }

  resolvedVariant(): Variant {
    return this.variant;
  }

  /** `nowMs` is the rAF timestamp, so the Pacer's t=0 is the local lap clock's t=0. */
  restart(nowMs: number): void {
    if (this.frames.length) this.startMs = nowMs;
  }

  isPlaying(): boolean {
    return this.startMs !== null;
  }

  state(): E2ePacerState {
    // The least-translucent car material governs whether the whole car reads
    // as translucent; the badge Sprite is not part of the car.
    let opacity = 0;
    this.mesh.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      for (const m of [obj.material].flat())
        if (m.colorWrite) opacity = Math.max(opacity, m.opacity);
    });
    return {
      frameCount: this.frames.length,
      playing: this.isPlaying(),
      visible: this.mesh.visible,
      opacity,
    };
  }

  /** Where the Pacer is drawn this frame; null while it is hidden. */
  get pose(): Readonly<Pose> | null {
    return this.drawn;
  }

  onRespawn(): void {
    this.startMs = null;
    this.mesh.visible = false;
    this.drawn = null;
  }

  update(nowMs: number, dt: number): void {
    const pose = pacerPoseAt(this.frames, this.startMs, nowMs);
    this.drawn = pose;
    this.mesh.visible = pose !== null;
    if (!pose) return;
    this.mesh.position.set(pose.x, 0, pose.z);
    this.mesh.rotation.y = pose.heading;
    animateCar(this.mesh, pose.speed, 0, dt);
  }

  private removeMesh(): void {
    this.scene.remove(this.mesh);
    disposePacerMesh(this.mesh);
  }

  dispose(): void {
    this.removeMesh();
    this.frames = [];
    this.startMs = null;
  }
}

// Shared ghosted materials cached by source material so multiple pacers never
// clone materials per instance or trigger shader recompiles mid-race.
const ghostMaterials = new WeakMap<THREE.Material, THREE.Material>();

// The Pacer keeps its car's real colours and reads as a ghost purely through
// translucency, so it never looks like a differently painted opponent.
function ghosted(m: THREE.Material, shared: boolean): THREE.Material {
  if (shared) {
    const cached = ghostMaterials.get(m);
    if (cached) return cached;
  }
  const cloned = m.clone();
  cloned.transparent = true;
  cloned.opacity = PACER_OPACITY;
  cloned.depthWrite = false;
  cloned.side = THREE.FrontSide;
  if (shared) ghostMaterials.set(m, cloned);
  return cloned;
}

/** Drawn first, invisibly: only the outside of the ghost then shows, never the parts inside it.
 * It also gives the ghost depth, so its motion is its own and not that of the road behind. */
const shell = new THREE.MeshBasicMaterial({ colorWrite: false, transparent: true });

/** A Pacer's translucent car with `badge` floating above it; release it with disposePacerMesh. */
export function createPacerMesh(driverName: string, variant: Variant, badge: string): THREE.Group {
  const group = createCarMesh(driverName, undefined, variant, {
    contactShadow: false,
    numberPlate: false,
  });
  const shells: [THREE.Mesh, THREE.Mesh][] = [];
  group.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    // Blocks the view through a solid car's shell; in a ghost it would show as a dark box.
    if (obj.userData.car_core) obj.visible = false;
    const shared = !obj.userData.owned;
    obj.material = Array.isArray(obj.material)
      ? obj.material.map((m) => ghosted(m, shared))
      : ghosted(obj.material, shared);
    obj.castShadow = false;
    obj.receiveShadow = false;
    if (!obj.visible) return;
    const outer = new THREE.Mesh(obj.geometry, shell);
    outer.renderOrder = 1;
    obj.renderOrder = 2;
    shells.push([obj, outer]);
  });
  for (const [part, outer] of shells) part.add(outer);
  const groups: THREE.Group[] = [];
  group.traverse((obj) => {
    if (obj instanceof THREE.Group) groups.push(obj);
  });
  group.userData.ghost = groups;
  group.add(
    labelSprite(badge.slice(0, 14), {
      background: "rgba(20, 20, 30, 0.6)",
      radius: 12,
      font: "bold 28px sans-serif",
      color: "#ffffff",
      y: 2.6,
    }),
  );
  return group;
}

/**
 * Draw one Pacer after the other, the farthest first: a shell hides what is behind it, so
 * drawing every shell first would make a Pacer vanish behind the next one. three sorts by the
 * innermost Group before anything else, hence every Group of the car takes its place.
 */
export function orderPacers(scene: THREE.Scene, eye: THREE.Vector3): void {
  const ghosts = scene.children.filter((child) => child.visible && child.userData.ghost);
  const away = (ghost: THREE.Object3D) => ghost.position.distanceToSquared(eye);
  ghosts.sort((a, b) => away(b) - away(a));
  ghosts.forEach((ghost, index) => {
    for (const group of ghost.userData.ghost as THREE.Group[]) group.renderOrder = index + 1;
  });
}

// Library pacer materials are shared in `ghostMaterials` and never disposed per pacer.
// Only the fallback car's owned geometry/material and the badge Sprite belong to this instance.
export function disposePacerMesh(mesh: THREE.Group): void {
  mesh.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      if (obj.userData.owned) {
        obj.geometry.dispose();
        disposeMaterials(obj.material);
      }
    } else if (obj instanceof THREE.Sprite) {
      obj.material.map?.dispose();
      obj.material.dispose();
    }
  });
}
