import type { ClientMessage, ReplayFrame, ServerMessage, Variant } from "@racing/shared";
import { makeFrame, MAX_REPLAY_FRAMES } from "./replay";
import type { Player, Room } from "./rooms";
import { settleSpawn, updateTiming } from "./timing";

export interface CompletedLap {
  room: Room;
  variant?: Variant;
  /** Null when the recording was discarded (over the frame cap). */
  frames: ReplayFrame[] | null;
  plausible: boolean;
  message: Extract<ServerMessage, { type: "lap" }>;
}

/** Furthest behind its arrival a state's time may fall, so a paused or wrong sender clock degrades to arrival stamps. */
const MAX_STATE_AGE_MS = 1000;

/**
 * When a reported pose was current, on the server clock, for other clients to
 * interpolate by. The sender's timestamp keeps its states evenly spaced however
 * the network or the snapshot tick bunched them; without one, arrival stands
 * in. Only rendering reads it: lap timing stays on arrival (ADR-0005).
 */
function stateTime(player: Player, sentAt: number | undefined, arrival: number): number {
  let t = arrival;
  if (sentAt !== undefined) {
    player.clock.observe(sentAt, arrival);
    // The offset includes this very message, so t never lands after arrival.
    t = Math.max(sentAt + player.clock.offset!, arrival - MAX_STATE_AGE_MS);
  }
  return Math.max(t, player.stateT ?? t);
}

/**
 * Apply a position report. On lap completion the finished recording and the
 * driver's identity are captured synchronously, before any persistence await,
 * so a later name change, room change or position cannot leak into them.
 */
export function recordState(
  player: Player,
  state: Extract<ClientMessage, { type: "state" }>,
  now: number,
): CompletedLap | null {
  const room = player.room;
  if (!room) return null;
  // A Spectator has no car until the race is over: nothing of theirs to place or time.
  if (room.race && !room.race.isRacing(player.id)) return null;
  const { x, y, z, rot, speed } = state;
  player.x = x;
  player.y = y;
  player.z = z;
  player.rot = rot;
  player.speed = speed;
  player.stateT = stateTime(player, state.t, now);
  room.markSnapshotDirty();

  const timing = player.timing;
  settleSpawn(timing);
  // Until GO the car may move on the grid, but its timing waits: nobody jumps the start.
  if (room.race && now < room.race.goT) return null;
  const wasRunning = timing.lapStartT !== null;
  const lap = updateTiming(
    timing,
    x,
    z,
    now,
    room.track.checkpoints,
    room.maxSpeedMs,
    room.minLapMs,
  );
  room.race?.driverProgress(player.id, timing, now);

  if (!lap) {
    if (timing.lapStartT === null) return null;
    if (!wasRunning) player.lapFrames = [makeFrame(0, x, z, rot, speed)];
    else if (player.lapFrames && player.lapFrames.length < MAX_REPLAY_FRAMES) {
      player.lapFrames.push(makeFrame(now - timing.lapStartT, x, z, rot, speed));
    } else player.lapFrames = null;
    return null;
  }

  const recording = player.lapFrames;
  const complete = recording !== null && recording.length < MAX_REPLAY_FRAMES;
  // Frames are the drive itself: the penalty is in the lap time, not the playback.
  if (complete) recording.push(makeFrame(lap.lapTimeMs - lap.penaltyMs, x, z, rot, speed));
  player.lapFrames = [makeFrame(0, x, z, rot, speed)];

  return {
    room,
    variant: room.daily?.variant ?? player.variant,
    frames: complete && recording.length >= 2 ? recording : null,
    plausible: lap.isPlausible,
    message: {
      type: "lap",
      playerId: player.id,
      name: player.name,
      lapTimeMs: lap.lapTimeMs,
      penaltyMs: lap.penaltyMs,
      bestLapMs: timing.bestLapMs ?? lap.lapTimeMs,
      laps: timing.laps,
      isPersonalBest: lap.isPersonalBest,
      isTrackRecord: false,
    },
  };
}
