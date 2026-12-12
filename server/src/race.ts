import {
  CHECKPOINT_PENALTY_MS,
  COUNTDOWN_MS,
  GRACE_MS,
  GRID_SIZE,
  pacerCheckpointTimes,
  RACE_LAPS,
  RESULTS_MS,
  type EntrantStatus,
  type RaceEntrant,
  type RaceFormat,
  type RacePacer,
  type RacePhase,
  type RaceState,
  type ReplayFrame,
  type Track,
  type Variant,
} from "@racing/shared";
import type { TimingState } from "./timing";

/** A persisted human Replay that may take an empty grid slot. */
export interface PacerReplay {
  name: string;
  frames: ReplayFrame[];
  variant?: Variant;
}

/** A recording's lap time: its last frame is back on the line. */
const lapMs = (frames: ReplayFrame[]): number => frames.at(-1)?.[0] ?? 0;

/**
 * The Pacers for a grid's empty slots, up to GRID_SIZE cars: `replays` in the
 * order given (the board's fastest first), skipping any recorded under a
 * driver entrant's name.
 */
export function gridPacers(
  driverNames: readonly string[],
  replays: readonly PacerReplay[],
): RacePacer[] {
  const seated = new Set(driverNames);
  return replays
    .filter(({ name, frames }) => !seated.has(name) && lapMs(frames) > 0)
    .slice(0, Math.max(0, GRID_SIZE - driverNames.length))
    .map(({ name, frames, variant }, i) => ({ id: `pacer:${i + 1}`, name, frames, variant }));
}

/** A Pacer's recorded lap, as the race reads it. */
interface PacerLap {
  ms: number;
  /** Lap time at which each Checkpoint after the line is first reached, in order. */
  checkpointMs: number[];
}

function pacerLap(frames: ReplayFrame[], track: Track): PacerLap {
  const [, ...afterLine] = pacerCheckpointTimes(frames, track.checkpoints);
  return { ms: lapMs(frames), checkpointMs: afterLine.filter((ms) => ms !== null) };
}

interface Entrant extends Omit<RaceEntrant, "pacer" | "laps"> {
  /** When each lap since GO was completed; its length is the laps completed. */
  lapT: number[];
  /** Checkpoints passed since GO, and when that count was reached: what positions rank by. */
  progress: number;
  progressT: number;
  /** When it went out; among equal progress the later out ranks ahead. */
  outT?: number;
  /** Set for a Pacer: the recording its progress follows. */
  lap?: PacerLap;
  /** Cursor into `lap.checkpointMs` for the current lap; reset whenever the Pacer completes a lap. */
  pacerCpIdx: number;
  /** A driver's session count of missed Checkpoints at GO; only misses after it are paid. */
  missedAtGo?: number;
  /** When a driver's completed laps count, once their Checkpoint Penalties are served. */
  servingT: number[];
  /** Last post-GO timing inputs seen for this driver, used to early-return on unchanged 20 Hz states. */
  seenPostGo: boolean;
  lastLaps: number;
  lastNext: number | undefined;
  lastLapStartT: number | null | undefined;
  lastMissed: number | undefined;
}

/**
 * Far longer than any honest lap (the lap-time floors run 13–35 s), so a race
 * still running `laps` × this after GO is only waiting on a driver who stopped:
 * whoever is still racing then is DNF, and the Room's Spectators drive again.
 */
export const MAX_LAP_MS = 5 * 60_000;

const STANDING: Record<EntrantStatus, number> = { finished: 0, racing: 1, out: 2 };

/**
 * Finished by time, then racing by progress, then out by the progress they
 * went out with, the later out ahead; equal progress goes to whoever reached
 * it first. Grid order settles anything left.
 */
function byPosition(a: Entrant, b: Entrant): number {
  return (
    STANDING[a.status] - STANDING[b.status] ||
    (a.finishMs ?? 0) - (b.finishMs ?? 0) ||
    b.progress - a.progress ||
    (b.outT ?? 0) - (a.outT ?? 0) ||
    a.progressT - b.progressT
  );
}

/**
 * One race in a Room, as a state machine over injected time: it seats the
 * grid, counts down to GO, ranks every entrant by progress, applies the
 * format's finish, elimination and grace rules, then shows results. Drivers
 * progress through the timing their states produce; Pacers through their
 * recordings, which lets the machine play a field of Pacers out ahead of the
 * clock once no driver is left racing.
 */
export class Race {
  /** Server time of GO. */
  readonly goT: number;
  /** Laps to finish: RACE_LAPS, or in a Knockout one per elimination. */
  readonly laps: number;
  private currentPhase: RacePhase = "countdown";
  /** The grace period's end while racing, or the results screen's end. */
  private deadlineT: number | undefined;
  /** The race's time limit: everyone still racing then is out. */
  private readonly endT: number;
  /** The Knockout lap whose last car goes out next. */
  private knockoutLap = 1;
  /** The time the machine has reached; ahead of the clock once the Pacers were played out. */
  private t: number;
  private readonly checkpoints: number;
  /** In grid order. */
  private readonly entrants: Entrant[];
  /** O(1) lookup by entrant id. */
  private readonly entrantsById = new Map<string, Entrant>();
  /** Scratch buffer reused by `tick()` when re-sorting positions. */
  private readonly sortedEntrants: Entrant[];
  private readonly hasPacers: boolean;
  private racingCount: number;
  private racingDriversCount: number;
  private pendingServingCount = 0;
  private rulesNeeded = false;
  /** Set whenever any published race state may have changed; cleared when `cachedState` is built. */
  private dirty = true;
  private stateVersion = 0;
  private cachedState: RaceState | null = null;

  constructor(
    readonly format: RaceFormat,
    track: Track,
    drivers: readonly { id: string; name: string }[],
    /** The grid's Pacers, as every driver in the Room is sent them. */
    readonly pacers: RacePacer[],
    now: number,
  ) {
    this.goT = now + COUNTDOWN_MS;
    this.t = now;
    this.checkpoints = track.checkpoints.length;
    this.hasPacers = pacers.length > 0;
    const seated: Pick<Entrant, "id" | "name" | "lap">[] = [
      ...drivers.map(({ id, name }) => ({ id, name })),
      ...pacers.map(({ id, name, frames }) => ({ id, name, lap: pacerLap(frames, track) })),
    ];
    this.entrants = seated.map((entrant, slot) => {
      const entry: Entrant = {
        ...entrant,
        slot,
        status: "racing",
        lapT: [],
        servingT: [],
        progress: 0,
        progressT: now,
        pacerCpIdx: 0,
        seenPostGo: false,
        lastLaps: -1,
        lastNext: undefined,
        lastLapStartT: undefined,
        lastMissed: undefined,
      };
      this.entrantsById.set(entry.id, entry);
      return entry;
    });
    this.sortedEntrants = [...this.entrants];
    this.racingCount = this.entrants.length;
    this.racingDriversCount = drivers.length;
    this.laps = format === "race" ? RACE_LAPS : this.entrants.length - 1;
    this.endT = this.goT + this.laps * MAX_LAP_MS;
  }

  get phase(): RacePhase {
    return this.currentPhase;
  }

  /** Monotonic counter incremented each time published race state is rebuilt. */
  get version(): number {
    return this.stateVersion;
  }

  /** Whether `id` is a car still racing; everyone else in the Room is a Spectator, with no car. */
  isRacing(id: string): boolean {
    return this.entrantsById.get(id)?.status === "racing";
  }

  /**
   * A driver entrant's timing after one of its states landed: its progress,
   * and its finish once it completes the race's laps. Ignored before GO, and
   * once the driver has finished or is out. Checkpoint Penalties run the
   * driver's race clock behind: a completed lap counts only once the penalties
   * missed since GO are served, and progress ties go against it by as much
   * (ADR-0012).
   */
  driverProgress(
    id: string,
    timing: Pick<TimingState, "laps" | "next" | "lapStartT" | "missedCheckpoints">,
    now: number,
  ): void {
    const driver = this.driver(id);
    if (!driver || driver.status !== "racing" || this.currentPhase === "results") return;
    if (this.currentPhase === "countdown" && now < this.goT) return;
    if (
      this.currentPhase === "racing" &&
      driver.seenPostGo &&
      timing.laps === driver.lastLaps &&
      timing.next === driver.lastNext &&
      timing.lapStartT === driver.lastLapStartT &&
      timing.missedCheckpoints === driver.lastMissed
    ) {
      return;
    }
    // The Pacers' laps up to now come first, so a tie at the line is decided in order.
    this.advance(now);
    if (this.currentPhase !== "racing" || driver.status !== "racing") return;
    driver.seenPostGo = true;
    driver.lastLaps = timing.laps;
    driver.lastNext = timing.next;
    driver.lastLapStartT = timing.lapStartT;
    driver.lastMissed = timing.missedCheckpoints;
    // Exact: the grid owes the line and timing ignores states before GO, so this
    // first state after it cannot have missed a gate.
    const missed = timing.missedCheckpoints ?? 0;
    driver.missedAtGo ??= missed;
    const servedT = this.t + (missed - driver.missedAtGo) * CHECKPOINT_PENALTY_MS;
    while (driver.lapT.length + driver.servingT.length < timing.laps) {
      driver.servingT.push(servedT);
      this.pendingServingCount++;
    }
    const n = this.checkpoints;
    const next = timing.next ?? 0;
    const inLap = timing.lapStartT === null ? 0 : next === 0 ? n : next;
    const progress = timing.laps * n + inLap;
    if (progress !== driver.progress) {
      driver.progress = progress;
      driver.progressT = servedT;
      this.dirty = true;
    }
    this.advance(now);
  }

  /** A driver entrant left the Room: out (DNF) if still racing. */
  leave(id: string, now: number): void {
    const driver = this.driver(id);
    if (!driver) return;
    this.advance(now);
    if (driver.status !== "racing") return;
    this.out(driver, this.t);
    this.rulesNeeded = true;
    this.advance(now);
  }

  /** Advance to `now`: the state to publish, or null once the results have shown. */
  tick(now: number): RaceState | null {
    this.advance(now);
    if (this.currentPhase === "results" && now >= this.deadlineT!) return null;
    if (!this.dirty && this.cachedState !== null) return this.cachedState;
    this.dirty = false;
    this.stateVersion++;
    const sorted = this.sortedEntrants;
    for (let i = 0; i < this.entrants.length; i++) sorted[i] = this.entrants[i];
    sorted.sort(byPosition);
    const entrants: RaceEntrant[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const entrant = sorted[i];
      entrants.push({
        id: entrant.id,
        name: entrant.name,
        pacer: entrant.lap ? true : undefined,
        slot: entrant.slot,
        laps: entrant.lapT.length,
        status: entrant.status,
        finishMs: entrant.finishMs,
      });
    }
    this.cachedState = {
      format: this.format,
      phase: this.currentPhase,
      laps: this.laps,
      goT: this.goT,
      deadlineT: this.deadlineT,
      entrants,
    };
    return this.cachedState;
  }

  /**
   * Play every event up to `now` in order. With no driver left racing, nothing
   * can change how the Pacers' recordings play out, so play them to the end.
   */
  private advance(now: number): void {
    if (this.currentPhase === "results") return;
    if (this.currentPhase === "countdown" && now < this.goT) {
      if (now > this.t) this.t = now;
      return;
    }
    if (
      this.currentPhase === "racing" &&
      !this.hasPacers &&
      this.pendingServingCount === 0 &&
      !this.rulesNeeded &&
      this.racingDriversCount > 0 &&
      now < this.endT &&
      (this.deadlineT === undefined || now < this.deadlineT)
    ) {
      if (now > this.t) this.t = now;
      return;
    }
    for (let t = this.nextEventT(); t <= now; t = this.nextEventT()) this.step(t);
    this.step(Math.max(now, this.t));
    while (this.racingDriversCount === 0) {
      const t = this.nextEventT();
      if (!Number.isFinite(t)) break;
      this.step(t);
    }
    if (this.currentPhase === "racing" && this.racingCount === 0) {
      this.currentPhase = "results";
      this.deadlineT = now + RESULTS_MS;
      this.dirty = true;
    }
  }

  /** When GO, a lap counting, the deadline or the time limit next changes the race; Infinity if nothing will. */
  private nextEventT(): number {
    if (this.currentPhase === "countdown") return this.goT;
    if (this.currentPhase !== "racing" || this.racingCount === 0) return Infinity;
    let next = this.deadlineT !== undefined && this.deadlineT > this.t ? this.deadlineT : Infinity;
    if (this.endT > this.t && this.endT < next) next = this.endT;
    for (let i = 0; i < this.entrants.length; i++) {
      const entrant = this.entrants[i];
      if (entrant.status !== "racing") continue;
      if (entrant.lap && entrant.lapT.length < this.laps) {
        const lapEnd = this.pacerLapT(entrant.lap, entrant.lapT.length + 1);
        if (lapEnd < next) next = lapEnd;
      }
      if (entrant.servingT.length > 0 && entrant.servingT[0] < next) {
        next = entrant.servingT[0];
      }
    }
    return next;
  }

  private step(t: number): void {
    this.t = t;
    this.rulesNeeded = false;
    if (this.currentPhase === "countdown" && t >= this.goT) {
      this.currentPhase = "racing";
      this.dirty = true;
    }
    if (this.currentPhase !== "racing") return;
    for (let i = 0; i < this.entrants.length; i++) {
      const entrant = this.entrants[i];
      if (entrant.status !== "racing") continue;
      if (entrant.lap) this.drivePacer(entrant, entrant.lap, t);
      // A served lap counts at its own time, not at the driver's next state.
      while (entrant.servingT.length > 0 && entrant.servingT[0] <= t) {
        entrant.lapT.push(entrant.servingT.shift()!);
        this.pendingServingCount--;
        this.dirty = true;
      }
    }
    if (this.format === "race") this.raceRules(t);
    else this.knockoutRules(t);
    if (t >= this.endT) {
      for (let i = 0; i < this.entrants.length; i++) {
        const entrant = this.entrants[i];
        if (entrant.status === "racing") this.out(entrant, this.endT);
      }
    }
  }

  /** When a Pacer completes lap k, looping its recording from the line at GO. */
  private pacerLapT(lap: PacerLap, k: number): number {
    return this.goT + k * lap.ms;
  }

  /** A Pacer's laps and progress at `t`, straight from its recording. */
  private drivePacer(pacer: Entrant, lap: PacerLap, t: number): void {
    while (pacer.lapT.length < this.laps && this.pacerLapT(lap, pacer.lapT.length + 1) <= t) {
      pacer.lapT.push(this.pacerLapT(lap, pacer.lapT.length + 1));
      pacer.pacerCpIdx = 0;
      this.dirty = true;
    }
    const lapStartT = this.pacerLapT(lap, pacer.lapT.length);
    const cps = lap.checkpointMs;
    let idx = pacer.pacerCpIdx;
    while (idx < cps.length && lapStartT + cps[idx] <= t) idx++;
    pacer.pacerCpIdx = idx;
    const progress = pacer.lapT.length * this.checkpoints + 1 + idx;
    const progressT = lapStartT + (idx > 0 ? cps[idx - 1] : 0);
    if (progress !== pacer.progress || progressT !== pacer.progressT) {
      pacer.progress = progress;
      pacer.progressT = progressT;
      this.dirty = true;
    }
  }

  /** Race: completing the laps finishes; the first finish gives the rest GRACE_MS. */
  private raceRules(t: number): void {
    for (let i = 0; i < this.entrants.length; i++) {
      const entrant = this.entrants[i];
      if (entrant.status !== "racing" || entrant.lapT.length < this.laps) continue;
      const finishT = entrant.lapT[this.laps - 1];
      this.finish(entrant, finishT);
      const nextDeadline = Math.min(this.deadlineT ?? Infinity, finishT + GRACE_MS);
      if (nextDeadline !== this.deadlineT) {
        this.deadlineT = nextDeadline;
        this.dirty = true;
      }
    }
    if (this.deadlineT === undefined || t < this.deadlineT) return;
    for (let i = 0; i < this.entrants.length; i++) {
      const entrant = this.entrants[i];
      if (entrant.status === "racing") this.out(entrant, this.deadlineT);
    }
  }

  /**
   * Knockout: once all cars still racing but one have completed the current
   * lap, that one is out; otherwise whoever has not completed it GRACE_MS
   * after the first car did is out. The last car still racing wins.
   */
  private knockoutRules(t: number): void {
    for (;;) {
      if (this.racingCount === 1) {
        for (let i = 0; i < this.entrants.length; i++) {
          if (this.entrants[i].status === "racing") {
            this.finish(this.entrants[i], t);
            break;
          }
        }
      }
      if (this.racingCount <= 1) break;
      const k = this.knockoutLap;
      let behindCount = 0;
      let firstBehind: Entrant | undefined;
      for (let i = 0; i < this.entrants.length; i++) {
        const car = this.entrants[i];
        if (car.status === "racing" && car.lapT.length < k) {
          behindCount++;
          if (!firstBehind) firstBehind = car;
        }
      }
      const deadline = this.knockoutDeadline(k);
      // None behind: the car that was has left, or the leaders lapped on
      // while the lap before waited out its grace; the last to complete it goes.
      if (behindCount <= 1) {
        this.out(firstBehind ?? this.lastRacingToComplete(k), t);
      } else if (deadline !== undefined && t >= deadline) {
        for (let i = 0; i < this.entrants.length; i++) {
          const car = this.entrants[i];
          if (car.status === "racing" && car.lapT.length < k) this.out(car, deadline);
        }
      } else break;
      this.knockoutLap++;
    }
    const nextDeadline = this.knockoutDeadline(this.knockoutLap);
    if (nextDeadline !== this.deadlineT) {
      this.deadlineT = nextDeadline;
      this.dirty = true;
    }
  }

  /** Of racing cars that have all completed lap k, the one that did last; further back on grid on a tie. */
  private lastRacingToComplete(k: number): Entrant {
    let last: Entrant | undefined;
    for (let i = 0; i < this.entrants.length; i++) {
      const car = this.entrants[i];
      if (car.status !== "racing") continue;
      if (!last || car.lapT[k - 1] >= last.lapT[k - 1]) last = car;
    }
    return last!;
  }

  /**
   * GRACE_MS after the first car still racing completed Knockout lap k;
   * undefined until one has. A car that completed it and then left starts no
   * clock, or the grace could run out on every car left racing.
   */
  private knockoutDeadline(k: number): number | undefined {
    let first = Infinity;
    for (let i = 0; i < this.entrants.length; i++) {
      const car = this.entrants[i];
      if (car.status === "racing" && car.lapT.length >= k && car.lapT[k - 1] < first) {
        first = car.lapT[k - 1];
      }
    }
    return Number.isFinite(first) ? first + GRACE_MS : undefined;
  }

  private finish(entrant: Entrant, t: number): void {
    entrant.status = "finished";
    entrant.finishMs = t - this.goT;
    if (entrant.servingT.length > 0) {
      this.pendingServingCount -= entrant.servingT.length;
      entrant.servingT.length = 0;
    }
    this.racingCount--;
    if (!entrant.lap) this.racingDriversCount--;
    this.dirty = true;
  }

  private out(entrant: Entrant, t: number): void {
    entrant.status = "out";
    entrant.outT = t;
    if (entrant.servingT.length > 0) {
      this.pendingServingCount -= entrant.servingT.length;
      entrant.servingT.length = 0;
    }
    this.racingCount--;
    if (!entrant.lap) this.racingDriversCount--;
    this.dirty = true;
  }

  private driver(id: string): Entrant | undefined {
    const entrant = this.entrantsById.get(id);
    return entrant && !entrant.lap ? entrant : undefined;
  }
}
