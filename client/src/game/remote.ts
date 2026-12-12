import * as THREE from "three";
import { MAX_SPEED_MS, type PlayerSnapshot, type Variant } from "@racing/shared";
import { animateCar, createCarMesh, disposeCarMesh, resolveVariant } from "./car";
import type { CarObstacle } from "./car-collision";
import { interpolateHeading, type Pose } from "./pose-interpolation";

/** A remote car's reported state, at the server time it was current. */
interface Sample {
  t: number;
  /** Broadcast time of the snapshot that first carried it: unlike `t`, never the sender's say. */
  seen: number;
  x: number;
  z: number;
  rot: number;
  speed: number;
  spawns: number;
}
interface MutableCarObstacle {
  x: number;
  z: number;
  heading: number;
  speed: number;
  readonly side: 1 | -1;
}
interface RemoteCar {
  mesh: THREE.Group;
  variant: Variant;
  name: string;
  /** Distinct states in time order. */
  samples: Sample[];
  /** Speed as drawn this frame. */
  speed: number;
  /** Whether the local car collides with it this frame; see `obstacles()`. */
  solid: boolean;
  /** Reusable per-frame output records to avoid allocations in positions()/obstacles(). */
  position: RemotePosition;
  obstacle: MutableCarObstacle;
}
export interface RemotePosition {
  id: string;
  x: number;
  z: number;
  /** As drawn this frame, m/s. */
  speed: number;
}
/**
 * How far behind the server clock remote cars are drawn. The state after the
 * newest one held can be a send interval (50 ms) away, waits up to a broadcast
 * tick (50 ms) on the server, and carries a pose up to a render frame (17 ms)
 * older than its send; the rest absorbs network jitter and coarse timers. A
 * state later than that is briefly extrapolated, then held.
 */
export const INTERPOLATION_DELAY_MS = 150;
const SAMPLE_LIMIT = 30;
/** Floor on the span a remote car's motion is judged over: states can land a few ms, or one tick, apart. */
const MIN_SOLID_SPAN_MS = 50;
/**
 * Ceiling on it: an honest sender's next state is at most two ticks behind its
 * last, so a longer gap is silence (a pause, a stall, a hostile client waiting
 * to land a far hop), not time the car spent driving.
 */
const MAX_SOLID_SPAN_MS = 100;
/** Headroom over the Room's top speed before a remote car's motion reads as a teleport; two sends can share a tick. */
const SOLID_SPEED_TOLERANCE = 2.5;
/** How far past its newest state a car is extrapolated, as a fraction of the last span. */
const MAX_EXTRAPOLATION = 1.25;

/**
 * Keep samples in time order: a repeat replaces the newest (keeping when it
 * was first seen), and newer times supersede what they precede.
 */
function record(samples: Sample[], sample: Sample): void {
  while (samples.length > 0 && samples[samples.length - 1].t >= sample.t) {
    const superseded = samples.pop()!;
    if (superseded.t === sample.t) sample.seen = Math.min(sample.seen, superseded.seen);
  }
  samples.push(sample);
  if (samples.length > SAMPLE_LIMIT) samples.shift();
}

/** Buffer each remote car's states so it moves continuously between them. */
export class RemotePlayers {
  private readonly cars = new Map<string, RemoteCar>();
  private readonly present = new Set<string>();
  private readonly positionBuffer: RemotePosition[] = [];
  private readonly obstacleBuffer: CarObstacle[] = [];
  private racing: ReadonlySet<string> | null = null;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly myId: string,
    private readonly topSpeed = MAX_SPEED_MS.hard,
  ) {}

  /**
   * Take in a snapshot broadcast at server time `t`. Each player's state is
   * placed at its own time (`PlayerSnapshot.t`), or at `t` from a server that
   * does not send one.
   */
  onSnapshot(players: PlayerSnapshot[], t: number): void {
    this.present.clear();
    for (const player of players) {
      if (player.id === this.myId) continue;
      this.present.add(player.id);
      const { x, z, rot, speed, spawns } = player;
      record(this.car(player).samples, { t: player.t ?? t, seen: t, x, z, rot, speed, spawns });
    }
    for (const id of this.cars.keys()) {
      if (!this.present.has(id)) this.removeCar(id);
    }
  }

  /**
   * While a race exists, only the cars still racing in it are drawn and solid:
   * everyone else in the Room is a Spectator, with no car. Null draws everyone.
   */
  setRacing(ids: ReadonlySet<string> | null): void {
    this.racing = ids;
  }

  private drawn(id: string): boolean {
    return this.racing?.has(id) ?? true;
  }

  /** Draw every remote car as it was `INTERPOLATION_DELAY_MS` before `serverNow`. */
  update(dt: number, serverNow: number): void {
    const renderT = serverNow - INTERPOLATION_DELAY_MS;
    for (const [id, car] of this.cars) {
      const { mesh, samples } = car;
      const visible = this.drawn(id);
      mesh.visible = visible;
      if (!visible) {
        car.solid = false;
        continue;
      }
      // The last state at or before the render time and the one after it, or
      // the first two (clamped) or the last two (extrapolated).
      let index = samples.length - 1;
      while (index > 1 && samples[index - 1].t > renderT) index--;
      const before = samples[Math.max(index - 1, 0)];
      const after = samples[index];
      const span = after.t - before.t;
      // Judged over no longer than the server saw pass between the two states,
      // so a sender cannot stretch its timestamps to pass off a teleport as
      // motion, and never over more than two ticks of silence.
      const judged = Math.min(
        Math.max(Math.min(span, after.seen - before.seen), MIN_SOLID_SPAN_MS),
        MAX_SOLID_SPAN_MS,
      );
      const maxHop = (this.topSpeed * SOLID_SPEED_TOLERANCE * judged) / 1000;
      car.solid =
        before !== after &&
        before.spawns === after.spawns &&
        Math.hypot(after.x - before.x, after.z - before.z) <= maxHop;
      if (span <= 0 || before.spawns !== after.spawns) {
        // A respawn is a discontinuity, not a velocity to interpolate or
        // extrapolate: hold the old pose until it lands, then sit on spawn.
        const snap = renderT >= after.t ? after : before;
        mesh.position.set(snap.x, 0, snap.z);
        mesh.rotation.y = snap.rot;
        car.speed = snap.speed;
      } else {
        const amount = Math.min(Math.max((renderT - before.t) / span, 0), MAX_EXTRAPOLATION);
        mesh.position.set(
          before.x + (after.x - before.x) * amount,
          0,
          before.z + (after.z - before.z) * amount,
        );
        mesh.rotation.y = interpolateHeading(before.rot, after.rot, amount);
        car.speed = before.speed + (after.speed - before.speed) * amount;
      }
      animateCar(mesh, car.speed, 0, dt);
    }
  }

  /** Where each remote car is drawn this frame, after interpolation. */
  positions(): RemotePosition[] {
    this.positionBuffer.length = 0;
    for (const [id, car] of this.cars) {
      if (!this.drawn(id)) continue;
      car.position.x = car.mesh.position.x;
      car.position.z = car.mesh.position.z;
      car.position.speed = car.speed;
      this.positionBuffer.push(car.position);
    }
    return this.positionBuffer;
  }

  /** Where a remote car is drawn this frame, or null while it is not. */
  pose(id: string): Pose | null {
    const car = this.cars.get(id);
    if (!car || !this.drawn(id)) return null;
    const { position, rotation } = car.mesh;
    return { x: position.x, z: position.z, heading: rotation.y, speed: car.speed };
  }

  /**
   * Where each remote car is drawn this frame, for the local car to collide with.
   * Poses are reported by other clients and relayed unchecked, so a car is only
   * solid while its drawn motion is one a car could make in this Room: a
   * teleport — a respawn, a player just joining from the origin, or a forged
   * position — passes through instead of shoving the local car.
   */
  obstacles(): CarObstacle[] {
    this.obstacleBuffer.length = 0;
    for (const [id, car] of this.cars) {
      if (!car.solid || !this.drawn(id)) continue;
      car.obstacle.x = car.mesh.position.x;
      car.obstacle.z = car.mesh.position.z;
      car.obstacle.heading = car.mesh.rotation.y;
      car.obstacle.speed = car.speed;
      this.obstacleBuffer.push(car.obstacle);
    }
    return this.obstacleBuffer;
  }

  resolvedVariants(): Record<string, Variant> {
    return Object.fromEntries([...this.cars].map(([id, car]) => [id, car.variant]));
  }

  dispose(): void {
    for (const id of this.cars.keys()) this.removeCar(id);
  }

  /** The player's car, (re)built when it is new or its name or Variant changed; its states carry over. */
  private car(player: PlayerSnapshot): RemoteCar {
    const variant = resolveVariant(player.id, player.variant);
    const existing = this.cars.get(player.id);
    if (existing?.variant === variant && existing.name === player.name) return existing;
    if (existing) this.removeCar(player.id);
    const mesh = createCarMesh(player.id, player.name, variant);
    mesh.position.set(player.x, 0, player.z);
    mesh.rotation.y = player.rot;
    const car: RemoteCar = {
      mesh,
      variant,
      name: player.name,
      samples: existing?.samples ?? [],
      speed: player.speed,
      solid: false,
      position: { id: player.id, x: player.x, z: player.z, speed: player.speed },
      obstacle: {
        x: player.x,
        z: player.z,
        heading: player.rot,
        speed: player.speed,
        side: player.id < this.myId ? 1 : -1,
      },
    };
    this.cars.set(player.id, car);
    this.scene.add(mesh);
    return car;
  }

  private removeCar(id: string): void {
    const car = this.cars.get(id);
    if (!car) return;
    disposeCarMesh(car.mesh);
    this.scene.remove(car.mesh);
    this.cars.delete(id);
  }
}
