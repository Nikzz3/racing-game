import {
  BARRIER_OFFSET,
  BRAKE_DECEL,
  DEFAULT_DIFFICULTY,
  DRAG,
  type Difficulty,
  MAX_SPEED_MS,
  nearestCenterline,
  ROAD_HALF_WIDTH,
  STEER_RATE,
  steeringGrip,
  type TrackSample,
} from "@racing/shared";
import { carContact, type CarContact, type CarObstacle } from "./car-collision";
import type { CarInput } from "./input";
import { lerpPose, type Pose } from "./pose-interpolation";

interface SurfaceTuning {
  maxSpeed: number;
  engineAccel: number;
  grassMaxSpeed: number;
  grassFriction: number;
}

// Keep these values and the integration order aligned with the trained policy.
// Top speeds also govern the server's lap plausibility validation.
const TUNING: Record<Difficulty, SurfaceTuning> = {
  easy: {
    maxSpeed: MAX_SPEED_MS.easy,
    engineAccel: 38,
    grassMaxSpeed: 24,
    grassFriction: 1.5,
  },
  medium: {
    maxSpeed: MAX_SPEED_MS.medium,
    engineAccel: 65,
    grassMaxSpeed: 9,
    grassFriction: 6,
  },
  hard: {
    maxSpeed: MAX_SPEED_MS.hard,
    engineAccel: 80,
    grassMaxSpeed: 5,
    grassFriction: 10,
  },
};

/** Peak road speed, limited by the cap or the point where drag matches the engine. */
export function topSpeed(difficulty: Difficulty): number {
  const { maxSpeed, engineAccel } = TUNING[difficulty];
  return Math.min(maxSpeed, Math.sqrt(engineAccel / DRAG));
}

const REVERSE_MAX_SPEED = 14;
const COAST_DECEL = 5;
const GRASS_DECEL = 110;
const WALL_DIST = ROAD_HALF_WIDTH + BARRIER_OFFSET - 1.2;
/** Bounciness of car-to-car hits: 0 kills the closing speed, 1 is a perfect bounce. */
const CAR_RESTITUTION = 0.3;

/** Shared by every `advance` without other cars, so a solo car allocates nothing per frame. */
const NO_OBSTACLES: readonly CarObstacle[] = [];

/** Render frames accumulate time; the simulation always consumes fixed steps. */
export const PHYSICS_STEP = 1 / 120;
export const MAX_STEPS_PER_FRAME = 8;
/** Retain ordinary frame hitches, but discard time beyond this backlog. */
export const MAX_ACCUMULATED_TIME = 0.12;

export class CarPhysics {
  x = 0;
  z = 0;
  heading = 0;
  speed = 0;
  onTrack = true;
  centerIndex = 0;

  private touchingWall = false;
  /** The hardest hit since `takeImpact()` last read it; see there. */
  private impact = 0;
  private stepAccumulator = 0;
  private readonly previousPose: Pose = { x: 0, z: 0, heading: 0, speed: 0 };
  private readonly renderPose: Pose = { x: 0, z: 0, heading: 0, speed: 0 };
  private readonly contact: CarContact = { nx: 0, nz: 0, depth: 0 };
  private readonly tuning: SurfaceTuning;
  readonly topSpeed: number;
  /** The centerline sample nearest (x, z), kept because a step's surface check
   * usually asks about the position the previous step's barrier check left. */
  private readonly nearest = { x: Number.NaN, z: Number.NaN, index: 0, dist: 0 };

  constructor(
    difficulty: Difficulty = DEFAULT_DIFFICULTY,
    private readonly samples: TrackSample[],
  ) {
    this.tuning = TUNING[difficulty];
    this.topSpeed = topSpeed(difficulty);
  }

  spawnAtSample(index: number, lateralOffset: number): void {
    const sample = this.samples[index];
    this.x = sample.x + -sample.dirZ * lateralOffset;
    this.z = sample.z + sample.dirX * lateralOffset;
    this.heading = Math.atan2(sample.dirX, sample.dirZ);
    this.speed = 0;
    this.centerIndex = index;
    this.nearest.x = Number.NaN;
    this.stepAccumulator = 0;
    this.touchingWall = false;
    this.impact = 0;
    this.onTrack = Math.abs(lateralOffset) <= ROAD_HALF_WIDTH + 0.6;
    this.rememberPose();
  }

  /** Discard any unsimulated backlog (e.g. after returning from a hidden tab). */
  resetAccumulator(): void {
    this.stepAccumulator = 0;
    this.rememberPose();
  }

  private rememberPose(): void {
    this.previousPose.x = this.x;
    this.previousPose.z = this.z;
    this.previousPose.heading = this.heading;
    this.previousPose.speed = this.speed;
  }

  /** Seconds of frame time not yet simulated: the physical state trails the latest frame by this. */
  get backlog(): number {
    return this.stepAccumulator;
  }

  /**
   * The hardest hit since the last call, in m/s: the speed a barrier took off, or the
   * impulse of a collision with another car. 0 when nothing was hit.
   */
  takeImpact(): number {
    const impact = this.impact;
    this.impact = 0;
    return impact;
  }

  /**
   * Render one fixed step behind simulation, smoothly between completed steps.
   * The returned object is reused; network and lap logic must use physical state.
   */
  getRenderPose(): Readonly<Pose> {
    const amount = Math.min(1, this.stepAccumulator / PHYSICS_STEP);
    return lerpPose(this.previousPose, this, amount, this.renderPose);
  }

  /**
   * Pass the raw frame delta so ordinary stalls catch up to the lap clock.
   * `obstacles` are the other players' cars as drawn this frame; Pacers never collide.
   */
  advance(
    elapsed: number,
    input: CarInput,
    obstacles: readonly CarObstacle[] = NO_OBSTACLES,
  ): void {
    if (!Number.isFinite(elapsed) || elapsed < 0) return;
    this.stepAccumulator = Math.min(this.stepAccumulator + elapsed, MAX_ACCUMULATED_TIME);
    for (
      let steps = 0;
      steps < MAX_STEPS_PER_FRAME && this.stepAccumulator >= PHYSICS_STEP;
      steps++
    ) {
      this.update(PHYSICS_STEP, input);
      this.collide(obstacles);
      this.stepAccumulator -= PHYSICS_STEP;
    }
  }

  /** Direct integration is reserved for fixed-dt simulation and training callers. */
  update(dt: number, input: CarInput): void {
    this.rememberPose();
    this.applyPedals(dt, input);
    this.applySurface(dt);
    this.move(dt, input.steer);
    this.resolveBarrier();
  }

  private applyPedals(dt: number, input: CarInput): void {
    if (input.throttle > 0) this.speed += this.tuning.engineAccel * input.throttle * dt;
    if (input.brake > 0) this.speed -= BRAKE_DECEL * input.brake * dt;
    if (input.throttle === 0 && input.brake === 0) {
      this.speed = approachRest(this.speed, COAST_DECEL * dt);
    }
    this.speed -= this.speed * Math.abs(this.speed) * DRAG * dt;
  }

  private nearestCenterline(): Readonly<{ index: number; dist: number }> {
    const nearest = this.nearest;
    if (nearest.x !== this.x || nearest.z !== this.z) {
      nearestCenterline(this.x, this.z, this.samples, this.centerIndex, nearest);
      nearest.x = this.x;
      nearest.z = this.z;
    }
    return nearest;
  }

  private applySurface(dt: number): void {
    const nearest = this.nearestCenterline();
    this.onTrack = nearest.dist <= ROAD_HALF_WIDTH + 0.6;
    const limit = this.onTrack ? this.tuning.maxSpeed : this.tuning.grassMaxSpeed;
    if (this.speed > limit) this.speed = Math.max(limit, this.speed - GRASS_DECEL * dt);
    if (!this.onTrack && this.speed !== 0) {
      this.speed = approachRest(this.speed, this.tuning.grassFriction * dt);
    }
    if (this.speed < -REVERSE_MAX_SPEED) this.speed = -REVERSE_MAX_SPEED;
  }

  private move(dt: number, steer: number): void {
    const grip = steeringGrip(this.speed);
    this.heading += steer * STEER_RATE * grip * Math.sign(this.speed || 1) * dt;
    this.x += Math.sin(this.heading) * this.speed * dt;
    this.z += Math.cos(this.heading) * this.speed * dt;
  }

  /**
   * Each client only moves its own car (ADR-0008): this car leaves the overlap and
   * takes its half of an equal-mass impulse, and the other player's client
   * resolves their car against this one as it draws it. Only the component along
   * the heading survives, since the model has no sideways velocity; a side-on
   * shove still moves the car through the positional push.
   */
  private collide(obstacles: readonly CarObstacle[]): void {
    let hit = false;
    for (let i = 0; i < obstacles.length; i++) {
      const other = obstacles[i];
      const contact = carContact(this, other, this.contact);
      if (!contact) continue;
      hit = true;
      const { nx, nz, depth } = contact;
      this.x += nx * depth;
      this.z += nz * depth;
      const forwardX = Math.sin(this.heading);
      const forwardZ = Math.cos(this.heading);
      // The other car's speed is reported by its client; never trust it past this Room's limits.
      const otherSpeed = this.limitSpeed(other.speed);
      const closing =
        (forwardX * this.speed - Math.sin(other.heading) * otherSpeed) * nx +
        (forwardZ * this.speed - Math.cos(other.heading) * otherSpeed) * nz;
      if (closing >= 0) continue;
      const impulse = (-(1 + CAR_RESTITUTION) / 2) * closing;
      this.speed += impulse * (forwardX * nx + forwardZ * nz);
      this.impact = Math.max(this.impact, impulse);
    }
    if (!hit) return;
    // A shove must never outrun the Room's top speed, or the lap reads as implausible.
    this.speed = this.limitSpeed(this.speed);
    this.resolveBarrier();
  }

  private limitSpeed(speed: number): number {
    return Math.min(Math.max(speed, -REVERSE_MAX_SPEED), this.tuning.maxSpeed);
  }

  private resolveBarrier(): void {
    const nearest = this.nearestCenterline();
    this.centerIndex = nearest.index;
    if (nearest.dist > WALL_DIST) {
      const sample = this.samples[nearest.index];
      const inverseDistance = 1 / nearest.dist;
      this.x = sample.x + (this.x - sample.x) * inverseDistance * WALL_DIST;
      this.z = sample.z + (this.z - sample.z) * inverseDistance * WALL_DIST;
      if (!this.touchingWall) {
        this.impact = Math.max(this.impact, Math.abs(this.speed) * 0.55);
        this.speed *= 0.45;
        this.touchingWall = true;
      }
    } else if (nearest.dist < WALL_DIST - 0.5) {
      this.touchingWall = false;
    }
  }
}

function approachRest(speed: number, deceleration: number): number {
  return Math.abs(speed) <= deceleration ? 0 : speed - Math.sign(speed) * deceleration;
}
