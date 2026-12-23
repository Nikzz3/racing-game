import {
  gridSlot,
  jevSafeSpeed,
  nearestCenterline,
  racingLineAhead,
  resolveTrack,
  type RacePacer,
  type Track,
  type Variant,
} from "@racing/shared";
import { lapFrames, runRacingLineLap } from "../../client/src/game/harness";
import { CarPhysics } from "../../client/src/game/physics";

/** x, z, heading, speed at 60 Hz from GO. */
type Path = [number, number, number, number][];

/** The racing-line driver of the harness, from a grid slot, holding `lane` metres off the line. */
function drive(track: Track, slot: number, pace: number, lane: number, seconds: number) {
  const car = new CarPhysics("medium", track.samples);
  const { sample, offset } = gridSlot(track, slot);
  car.spawnAtSample(sample, offset);
  const path: Path = [[car.x, car.z, car.heading, 0]];
  for (let step = 0; step < seconds * 60; step++) {
    const { index } = nearestCenterline(car.x, car.z, track.samples);
    const aim = racingLineAhead(track, index, Math.max(10, Math.min(25, car.speed * 0.4)));
    const bearing =
      Math.atan2(aim.x + aim.dirZ * lane - car.x, aim.z - aim.dirX * lane - car.z) - car.heading;
    const brake = car.speed > jevSafeSpeed(car, track) * pace;
    const input = {
      throttle: brake ? 0 : pace,
      brake: brake ? 1 : 0,
      steer: Math.max(-1, Math.min(1, Math.atan2(Math.sin(bearing), Math.cos(bearing)) * 2.5)),
    };
    car.update(1 / 60, input);
    path.push([car.x, car.z, car.heading, car.speed]);
  }
  return path;
}

/** A full grid for one track: this driver, three rivals and two ghosted Pacers. */
export function field(slug: string, variant: Variant) {
  const track = resolveTrack(slug);
  const seconds = 40;
  const rival = (
    id: string,
    name: string,
    car: Variant,
    slot: number,
    pace: number,
    lane: number,
  ) => ({
    id,
    name,
    variant: car,
    slot,
    path: drive(track, slot, pace, lane, seconds),
  });
  const lap = runRacingLineLap({ track });
  if (!lap) throw new Error(`no racing-line lap on ${slug}`);
  const frames = lapFrames(lap);
  const ghost = (id: string, name: string, car: Variant, late: number): RacePacer => ({
    id,
    name,
    variant: car,
    // A recorded lap starts at racing speed; slower playback keeps the ghosts in shot.
    frames: frames.map(([t, ...pose]) => [t * late, ...pose]),
  });
  return {
    track: slug,
    variant,
    slot: 3,
    own: drive(track, 3, 1, 0, seconds),
    rivals: [
      rival("r1", "Mika", "race-future", 0, 0.95, -3),
      rival("r2", "Juno", "police", 1, 0.91, 3),
      rival("r3", "Iris", "sedan-sports", 2, 0.93, -3),
    ],
    pacers: [ghost("pacer:1", "AI", "taxi", 1.32), ghost("pacer:2", "Ace", "van", 1.45)].map(
      (pacer, index) => ({ ...pacer, slot: 4 + index }),
    ),
  };
}
