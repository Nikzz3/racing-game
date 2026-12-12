import {
  CHECKPOINT_PENALTY_MS,
  asVariant,
  type Difficulty,
  type ReplayFrame,
  type TrackSlug,
  type Variant,
} from "@racing/shared";
import { pool } from "./db";
import type { PacerReplay } from "./race";

/** 20 Hz × 5 minutes; longer laps drop their replay. */
export const MAX_REPLAY_FRAMES = 6000;

const ROUND_2 = 100;
const ROUND_3 = 1000;

export function makeFrame(
  t: number,
  x: number,
  z: number,
  rot: number,
  speed: number,
): ReplayFrame {
  return [
    Math.round(t),
    Math.round(x * ROUND_2) / ROUND_2,
    Math.round(z * ROUND_2) / ROUND_2,
    Math.round(rot * ROUND_3) / ROUND_3,
    Math.round(speed * ROUND_2) / ROUND_2,
  ];
}

/**
 * Record a lap time and, in the same transaction, its replay. Returns true if
 * the leaderboard changed. A null `frames` means the recording was invalid, so
 * any stale replay for this name is removed rather than left beside a newer
 * best time. `variant` is the car driven for THIS lap: whitelisted here
 * (missing or invalid becomes NULL) and only rewritten by an improved lap.
 */
export async function submitLap(
  name: string,
  track: TrackSlug,
  difficulty: Difficulty,
  timeMs: number,
  frames: ReplayFrame[] | null,
  variant?: Variant,
): Promise<boolean> {
  const storedVariant = asVariant(variant) ?? null;
  const client = await pool.connect();
  let failed = false;
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO best_laps (name, track, difficulty, time_ms, date, variant)
       VALUES ($1, $2, $3, $4, now(), $5)
       ON CONFLICT (name, track, difficulty) DO UPDATE
         SET time_ms = EXCLUDED.time_ms, date = EXCLUDED.date, variant = EXCLUDED.variant
       WHERE best_laps.time_ms > EXCLUDED.time_ms`,
      [name, track, difficulty, timeMs, storedVariant],
    );
    const changed = (result.rowCount ?? 0) > 0;
    if (changed) {
      if (frames) {
        await client.query(
          `INSERT INTO replays (name, track, difficulty, time_ms, frames, created_at, variant)
           VALUES ($1, $2, $3, $4, $5::jsonb, now(), $6)
           ON CONFLICT (name, track, difficulty) DO UPDATE
             SET time_ms = EXCLUDED.time_ms, frames = EXCLUDED.frames, created_at = EXCLUDED.created_at,
                 variant = EXCLUDED.variant`,
          [name, track, difficulty, timeMs, JSON.stringify(frames), storedVariant],
        );
      } else {
        await client.query(
          "DELETE FROM replays WHERE name = $1 AND track = $2 AND difficulty = $3",
          [name, track, difficulty],
        );
      }
    }
    await client.query("COMMIT");
    return changed;
  } catch (err) {
    failed = true;
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    // After a timeout the ROLLBACK may never have run either: discard the connection
    // rather than hand the next caller one still inside this transaction.
    client.release(failed);
  }
}

/** A board's fastest Replays, fastest first: the laps grid Pacers drive. */
export async function fastestReplays(
  track: TrackSlug,
  difficulty: Difficulty,
  limit: number,
): Promise<PacerReplay[]> {
  const { rows } = await pool.query(
    // A penalized lap's time runs past its recording, which a grid Pacer races
    // by: only clean laps are seated, so a Pacer laps at its listed time.
    `SELECT name, frames, variant FROM replays WHERE track = $1 AND difficulty = $2
       AND time_ms < (frames -> -1 ->> 0)::float8 + $4
     ORDER BY time_ms ASC, name ASC LIMIT $3`,
    [track, difficulty, limit, CHECKPOINT_PENALTY_MS],
  );
  return rows.map((row) => ({
    name: row.name,
    frames: row.frames as ReplayFrame[],
    variant: asVariant(row.variant),
  }));
}

export async function getReplay(
  name: string,
  track: TrackSlug,
  difficulty: Difficulty,
): Promise<{ timeMs: number; frames: ReplayFrame[]; variant?: Variant } | null> {
  const { rows } = await pool.query(
    "SELECT time_ms, frames, variant FROM replays WHERE name = $1 AND track = $2 AND difficulty = $3",
    [name, track, difficulty],
  );
  if (rows.length === 0) return null;
  return {
    timeMs: rows[0].time_ms,
    frames: rows[0].frames as ReplayFrame[],
    // Re-whitelist on the way out: NULL (legacy rows) and unknown strings become absent.
    variant: asVariant(rows[0].variant),
  };
}
