import type { Pose } from "./pose-interpolation";

/** Footprint every Variant collides with: the length models are scaled to, and about their width. */
export const CAR_HALF_LENGTH = 2.1;
export const CAR_HALF_WIDTH = 0.95;

/** Another player's car as this client draws it this frame. */
export interface CarObstacle extends Readonly<Pose> {
  /**
   * ±1: which way to separate when the two cars sit exactly on top of each other
   * (e.g. both spawned on the same grid slot). The two clients must pick opposite
   * sides, or each pushes its own car the same way and they leapfrog forever.
   */
  readonly side: 1 | -1;
}

export interface CarContact {
  /** Unit normal pointing from the obstacle towards the car. */
  nx: number;
  nz: number;
  /** How far the car must move along the normal to stop overlapping. */
  depth: number;
}

const MAX_REACH = 2 * Math.hypot(CAR_HALF_LENGTH, CAR_HALF_WIDTH);
const MAX_REACH_SQ = MAX_REACH * MAX_REACH;

/**
 * Separating-axis test between two car footprints (oriented rectangles on the
 * ground plane). Returns the shortest way out for `car`, or null when they do
 * not overlap. Pass `out` on hot paths to avoid per-hit allocations.
 */
export function carContact(
  car: Readonly<Pose>,
  other: CarObstacle,
  out?: CarContact,
): CarContact | null {
  const dx = car.x - other.x;
  const dz = car.z - other.z;
  if (dx * dx + dz * dz > MAX_REACH_SQ) return null;

  // With coincident centres both clients must search tied axes in the same order.
  const swap = dx === 0 && dz === 0 && car.heading > other.heading;
  const first = swap ? other : car,
    second = swap ? car : other;
  const s1 = Math.sin(first.heading);
  const c1 = Math.cos(first.heading);
  const s2 = Math.sin(second.heading);
  const c2 = Math.cos(second.heading);

  const absCos = Math.abs(s1 * s2 + c1 * c2);
  const absSin = Math.abs(c1 * s2 - s1 * c2);
  const sumLong = CAR_HALF_LENGTH + CAR_HALF_LENGTH * absCos + CAR_HALF_WIDTH * absSin;
  const sumWide = CAR_HALF_WIDTH + CAR_HALF_LENGTH * absSin + CAR_HALF_WIDTH * absCos;

  // Axis 1: car forward (s1, c1)
  const along1 = dx * s1 + dz * c1;
  const depth1 = sumLong - Math.abs(along1);
  if (depth1 <= 0) return null;
  let bestDepth = depth1;
  let bestAx = s1;
  let bestAz = c1;
  let bestAlong = along1;

  // Axis 2: car right (c1, -s1)
  const along2 = dx * c1 - dz * s1;
  const depth2 = sumWide - Math.abs(along2);
  if (depth2 <= 0) return null;
  if (depth2 < bestDepth) {
    bestDepth = depth2;
    bestAx = c1;
    bestAz = -s1;
    bestAlong = along2;
  }

  // Axis 3: other forward (s2, c2)
  const along3 = dx * s2 + dz * c2;
  const depth3 = sumLong - Math.abs(along3);
  if (depth3 <= 0) return null;
  if (depth3 < bestDepth) {
    bestDepth = depth3;
    bestAx = s2;
    bestAz = c2;
    bestAlong = along3;
  }

  // Axis 4: other right (c2, -s2)
  const along4 = dx * c2 - dz * s2;
  const depth4 = sumWide - Math.abs(along4);
  if (depth4 <= 0) return null;
  if (depth4 < bestDepth) {
    bestDepth = depth4;
    bestAx = c2;
    bestAz = -s2;
    bestAlong = along4;
  }

  // An exact overlap has no direction to part along. Orient the axis the same way
  // on both clients (each may hold it negated, with rounding noise in the other
  // component) so opposite `side`s part the cars.
  const canonical = Math.abs(bestAx) > 1e-9 ? Math.sign(bestAx) : Math.sign(bestAz);
  const sign = bestAlong === 0 ? other.side * canonical : Math.sign(bestAlong);
  const nx = bestAx * sign;
  const nz = bestAz * sign;
  if (out) {
    out.nx = nx;
    out.nz = nz;
    out.depth = bestDepth;
    return out;
  }
  return { nx, nz, depth: bestDepth };
}
