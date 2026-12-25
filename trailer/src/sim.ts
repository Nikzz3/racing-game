import {
  jevSafeSpeed,
  nearestCenterline,
  racingLine,
  resolveTrack,
  type Difficulty,
  type Track,
  type Variant,
} from "@racing/shared";
import { CarPhysics, PHYSICS_STEP } from "../../client/src/game/physics";

/** A number, or a number that changes with sim time (seconds). */
export type Curve = number | ((t: number) => number);
const at = (curve: Curve, t: number) => (typeof curve === "number" ? curve : curve(t));

export interface Driver {
  variant: Variant;
  name?: string;
  /** Metres of circuit ahead (+) or behind (-) of the leader. The first driver is the leader. */
  gap?: Curve;
  /** Lateral position to hold, metres left (-) or right (+) of the centre line; unset follows the racing line. */
  lane?: Curve;
  /** Speed cap, m/s. */
  pace?: Curve;
}

export interface Pose {
  x: number;
  z: number;
  heading: number;
  speed: number;
  steer: number;
  throttle: number;
  /** Metres rolled, for the wheels. */
  rolled: number;
  /** Metres round the circuit from sample 0, unwrapped. */
  progress: number;
}
const KEYS = ["x", "z", "heading", "speed", "steer", "throttle", "rolled", "progress"] as const;

/** One car's drive, sampled every physics step and read at any time. */
export class Take {
  readonly poses: Pose[] = [];
  constructor(readonly driver: Driver) {}

  at(t: number): Pose {
    const u = Math.max(0, Math.min(this.poses.length - 1.0001, t / PHYSICS_STEP));
    const i = Math.floor(u);
    const a = this.poses[i];
    const b = this.poses[Math.min(i + 1, this.poses.length - 1)];
    const out = {} as Pose;
    for (const key of KEYS) out[key] = a[key] + (b[key] - a[key]) * (u - i);
    return out;
  }

  /** The same drive with its small steering corrections averaged out, for cameras to ride on. */
  smooth(tau: number): Take {
    const out = new Take(this.driver);
    const reach = Math.round((tau * 2) / PHYSICS_STEP);
    const heading = this.poses.map((p) => p.heading);
    const last = heading.length - 1;
    // Past either end the heading carries on turning, so the average never lags there.
    const read = (i: number) =>
      i < 0
        ? 2 * heading[0] - heading[Math.min(last, -i)]
        : i > last
          ? 2 * heading[last] - heading[Math.max(0, 2 * last - i)]
          : heading[i];
    this.poses.forEach((pose, i) => {
      let sum = 0;
      let total = 0;
      for (let k = -reach; k <= reach; k += 2) {
        const w = Math.exp(-2 * (k / reach) ** 2);
        sum += w * read(i + k);
        total += w;
      }
      out.poses.push({ ...pose, heading: sum / total });
    });
    return out;
  }
}

interface Course {
  track: Track;
  /** Metres from sample 0 to each sample. */
  along: Float64Array;
  length: number;
  /** The racing line's lateral offset from the centre line at each sample. */
  line: Float64Array;
}
const courses = new Map<string, Course>();

export function course(slug: string): Course {
  const cached = courses.get(slug);
  if (cached) return cached;
  const track = resolveTrack(slug);
  const { samples } = track;
  const along = new Float64Array(samples.length);
  for (let i = 1; i < samples.length; i++)
    along[i] =
      along[i - 1] + Math.hypot(samples[i].x - samples[i - 1].x, samples[i].z - samples[i - 1].z);
  const last = samples.at(-1)!;
  const length = along.at(-1)! + Math.hypot(samples[0].x - last.x, samples[0].z - last.z);
  const racing = racingLine(track);
  const line = Float64Array.from(
    samples,
    (s, i) => -(racing[i].x - s.x) * s.dirZ + (racing[i].z - s.z) * s.dirX,
  );
  const built = { track, along, length, line };
  courses.set(slug, built);
  return built;
}

/** A point `metres` round the circuit, `lane` metres right of the centre line; y = 0. */
export function roadPoint(slug: string, metres: number, lane = 0) {
  const { track, along, length, line } = course(slug);
  const { samples } = track;
  const m = ((metres % length) + length) % length;
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (along[mid] <= m) lo = mid;
    else hi = mid - 1;
  }
  const a = samples[lo];
  const b = samples[(lo + 1) % samples.length];
  const span = (lo + 1 < samples.length ? along[lo + 1] : length) - along[lo] || 1;
  const f = (m - along[lo]) / span;
  let dirX = a.dirX + (b.dirX - a.dirX) * f;
  let dirZ = a.dirZ + (b.dirZ - a.dirZ) * f;
  const n = Math.hypot(dirX, dirZ) || 1;
  dirX /= n;
  dirZ /= n;
  return {
    x: a.x + (b.x - a.x) * f - dirZ * lane,
    z: a.z + (b.z - a.z) * f + dirX * lane,
    dirX,
    dirZ,
    heading: Math.atan2(dirX, dirZ),
    line: line[lo] + (line[(lo + 1) % samples.length] - line[lo]) * f,
    index: lo,
  };
}

export interface SimOptions {
  track: string;
  difficulty?: Difficulty;
  /** Metres round the circuit the leader starts at. */
  from: number;
  seconds: number;
  /** Rolling-start speed; 0 for a standing start. */
  speed: number;
  /** Standing cars hold until this time. */
  go?: number;
  drivers: Driver[];
}

/** Drives every car together through the game's own physics, collisions included. */
export function simulate(options: SimOptions): Take[] {
  const { track: slug, difficulty = "medium", from, seconds, speed, go = 0, drivers } = options;
  const { track, along, length } = course(slug);
  const { samples } = track;
  const cars = drivers.map((driver) => {
    const start = from + at(driver.gap ?? 0, 0);
    const spot = roadPoint(slug, start);
    const lane = driver.lane === undefined ? spot.line : at(driver.lane, 0);
    const car = new CarPhysics(difficulty, samples);
    car.spawnAtSample(spot.index, lane);
    const placed = roadPoint(slug, start, lane);
    car.x = placed.x;
    car.z = placed.z;
    car.heading = placed.heading;
    car.speed = speed;
    return { car, driver, take: new Take(driver), rolled: 0, progress: start, wheel: 0, spot };
  });
  const locate = (c: (typeof cars)[number]) => {
    const { index } = nearestCenterline(c.car.x, c.car.z, samples);
    const s = samples[index];
    const raw = along[index] + (c.car.x - s.x) * s.dirX + (c.car.z - s.z) * s.dirZ;
    return raw + Math.round((c.progress - raw) / length) * length;
  };
  const steps = Math.ceil(seconds / PHYSICS_STEP) + 2;
  for (let step = 0; step < steps; step++) {
    const t = step * PHYSICS_STEP;
    const leader = cars[0];
    const obstacles = cars.map(({ car }) => ({
      x: car.x,
      z: car.z,
      heading: car.heading,
      speed: car.speed,
      side: 1 as const,
    }));
    cars.forEach((c, i) => {
      const { car, driver } = c;
      const reach = Math.max(9, Math.min(24, car.speed * 0.36));
      const ahead = roadPoint(slug, c.progress + reach);
      const lane = driver.lane === undefined ? ahead.line : at(driver.lane, t);
      const aimX = ahead.x - ahead.dirZ * lane;
      const aimZ = ahead.z + ahead.dirX * lane;
      let bearing = (Math.atan2(aimX - car.x, aimZ - car.z) - car.heading) % (Math.PI * 2);
      if (bearing > Math.PI) bearing -= Math.PI * 2;
      if (bearing < -Math.PI) bearing += Math.PI * 2;
      const safe = jevSafeSpeed(car, track) * 1.04;
      let target = Math.min(safe, at(driver.pace ?? Infinity, t), car.topSpeed);
      if (i > 0 && driver.gap !== undefined) {
        const error = leader.progress + at(driver.gap, t) - c.progress;
        const future = (at(driver.gap, t + 0.1) - at(driver.gap, t)) / 0.1;
        target = Math.min(target, Math.max(4, leader.car.speed + future + error * 1.6));
      }
      const held = t < go;
      const hold = (car.speed * car.speed * 0.01) / 65;
      const throttle = held ? 0 : Math.max(0, Math.min(1, hold + (target - car.speed) * 0.35));
      const brake = held ? 0 : car.speed > target + 1.5 ? Math.min(1, (car.speed - target) / 6) : 0;
      const steer = held ? 0 : Math.max(-1, Math.min(1, bearing * 2.5));
      c.take.poses.push({
        x: car.x,
        z: car.z,
        heading:
          i >= 0 && c.take.poses.length
            ? unwrap(c.take.poses.at(-1)!.heading, car.heading)
            : car.heading,
        speed: car.speed,
        steer: (c.wheel += (steer - c.wheel) * 0.08),
        throttle: brake > 0 ? 0 : throttle,
        rolled: (c.rolled += car.speed * PHYSICS_STEP),
        progress: c.progress,
      });
      if (!held)
        car.advance(
          PHYSICS_STEP,
          { steer, throttle: brake > 0 ? 0 : throttle, brake },
          obstacles.filter((_, j) => j !== i),
        );
      c.progress = locate(c);
    });
  }
  return cars.map((c) => c.take);
}

function unwrap(from: number, to: number): number {
  return to + Math.round((from - to) / (Math.PI * 2)) * Math.PI * 2;
}
