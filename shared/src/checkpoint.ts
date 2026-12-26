import { BARRIER_OFFSET, CHECKPOINT_RADIUS, ROAD_HALF_WIDTH, type TrackSample } from "./track";

/** Added to the lap for every Checkpoint the car misses (ADR-0012). */
export const CHECKPOINT_PENALTY_MS = 2000;

/** Out to the barriers, past where physics lets a car go, so the start/finish cannot be driven around. */
const START_LINE_HALF_WIDTH = ROAD_HALF_WIDTH + BARRIER_OFFSET;
/** The recorded coordinates are rounded to centimetres on both axes. */
export function recordedStart(gate: TrackSample, x: number, z: number): boolean {
  return inside(gate, 0, x, z, Math.SQRT2 * 0.005);
}

function inside(gate: TrackSample, index: number, x: number, z: number, tolerance = 0): boolean {
  const dx = x - gate.x;
  const dz = z - gate.z;
  const d2 = dx * dx + dz * dz;
  if (d2 <= (CHECKPOINT_RADIUS + tolerance) ** 2) return true;
  // A car on the road enters the radius before it reaches the line, so this only
  // catches one passing the start beside the road, and on-road timing is unchanged.
  return (
    index === 0 &&
    d2 <= (START_LINE_HALF_WIDTH + tolerance) ** 2 &&
    dx * gate.dirX + dz * gate.dirZ >= -tolerance
  );
}

/**
 * The gate a car at (x, z) is in, searching forward from the owed gate `next`
 * up to the start/finish and at most half a lap ahead; null when it is in none.
 * Gates the search passed over were missed. The half-lap bound keeps a car
 * reversing over the start/finish from reaching the gates behind it.
 */
export function reachedCheckpoint(
  checkpoints: readonly TrackSample[],
  next: number,
  x: number,
  z: number,
): number | null {
  const n = checkpoints.length;
  for (let ahead = 0; ahead < n / 2; ahead++) {
    const index = (next + ahead) % n;
    if (inside(checkpoints[index], index, x, z)) return index;
    if (index === 0) return null;
  }
  return null;
}
