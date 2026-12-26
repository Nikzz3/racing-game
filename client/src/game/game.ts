import * as THREE from "three";
import {
  CAR_VARIANTS,
  CHECKPOINT_PENALTY_MS,
  DEFAULT_DIFFICULTY,
  DEFAULT_TRACK_SLUG,
  gridSlot,
  MAX_SPEED_MS,
  medalTimes,
  recordedLapTimes,
  reachedCheckpoint,
  resolveTrack,
  type Difficulty,
  type PlayerSnapshot,
  type RacePacer,
  type RaceState,
  type ReplayFrame,
  type ScenePreset,
  type ServerMessage,
  type Standing,
  type Track,
  type Variant,
} from "@racing/shared";
import type { Net } from "../net";
import type { ArmedPacer } from "../ui/lobby";
import { Hud } from "../ui/hud";
import { formatMs } from "../util";
import { animateCar, createCarMesh, disposeCarMesh, resolveVariant } from "./car";
import { Input, type CarInput } from "./input";
import { TouchControls, type SteeringMode } from "./touch";
import { CarPhysics } from "./physics";
import { RemotePlayers } from "./remote";
import { ServerClock } from "./server-clock";
import { PacerOverlay, pacerDelta } from "./pacer";
import { GridPacers } from "./grid-pacers";
import { ladderStep, standingOn, type Board, type Rival } from "./ladder";
import type { Pose } from "./pose-interpolation";
import {
  cycleTarget,
  driveMode,
  raceEvents,
  raceRole,
  racingIds,
  spectatorTarget,
  type DriveMode,
} from "./race";
import {
  compileWorld,
  createScene,
  disposeWorld,
  renderWorld,
  snapBehindCar,
  updateSun,
  type SceneBundle,
} from "./scene";
import { DrivingCamera, START_SAMPLE } from "./driving-camera";
import { buildTrack } from "./trackMesh";
import {
  AdaptiveResolution,
  capPixelRatio,
  CHEAP_RENDER,
  downgradeQuality,
  FramePacer,
  renderQuality,
} from "./quality";
import { E2eSeam } from "./e2e-seam";
import { autopilotInput } from "./harness";
import { GamepadPoller, Rumble } from "./gamepad";
import type { DriverSound, HeardCar, RaceSound, Sound } from "./sound";
import { impactLevel, roughness, type Listener } from "./sound-model";

const SEND_MS = 50;
/** Keepalive send cadence (ms) when completely stationary (2 Hz). */
const STATIONARY_KEEPALIVE_MS = 500;
/** Start anyway if the driver never reports the shaders ready, e.g. after a context loss. */
const PRECOMPILE_LIMIT_MS = 5000;
const IDLE: CarInput = { throttle: 0, brake: 0, steer: 0 };
/** Renderers whose Variant shaders have already been precompiled once this session. */
const precompiledRenderers = new WeakSet<THREE.WebGLRenderer>();

declare global {
  interface Window {
    __autopilot?: (enabled: boolean) => void;
  }
}

/**
 * One hidden car of every Variant, one with a name tag: Variants use different
 * shader features, so any opponent's car is linked before it first appears.
 */
function compileTemplate(): THREE.Group | null {
  try {
    const template = new THREE.Group();
    for (const [index, variant] of CAR_VARIANTS.entries()) {
      const last = index === CAR_VARIANTS.length - 1;
      try {
        template.add(createCarMesh("compile", last ? "compile" : undefined, variant));
      } catch (error) {
        // Environments without a 2D canvas (headless/jsdom) cannot draw the label sprite;
        // still precompile the car geometry and materials.
        if (!last) throw error;
        template.add(createCarMesh("compile", undefined, variant));
      }
    }
    template.visible = false;
    return template;
  } catch (error) {
    // An opponent's shaders then link when it arrives.
    console.warn("Remote car shaders could not precompile", error);
    return null;
  }
}

/** Release the template's canvas label texture without disposing the linked SpriteMaterial program. */
function disposeTemplateLabels(template: THREE.Group): void {
  template.traverse((part) => {
    if (part instanceof THREE.Sprite) part.material.map?.dispose();
  });
}

export class Game {
  private readonly track: Track;
  private readonly car: CarPhysics;
  private readonly carMesh: THREE.Group;
  private readonly bundle: SceneBundle;
  private readonly drivingCamera: DrivingCamera;
  private readonly hud: Hud;
  private readonly remote: RemotePlayers;
  private readonly touch: TouchControls;
  private readonly input: Input;
  private readonly container = document.createElement("div");
  private sendTimer: ReturnType<typeof setInterval> | null = null;
  private seam: E2eSeam | null = null;
  private readonly started: Promise<void>;
  private readonly resolution: AdaptiveResolution | null;
  private readonly framePacer = new FramePacer();
  private adaptiveRatio = Number.POSITIVE_INFINITY;
  private resizePending = false;
  private loopStarted = false;
  private pacer: PacerOverlay | null = null;
  private sound: RaceSound | null;
  private readonly gamepads = new GamepadPoller();
  private readonly rumble = new Rumble(this.gamepads.read);
  /** Where the camera hears from; refreshed every frame. */
  private readonly listener: Listener = { x: 0, z: 0, forwardX: 0, forwardZ: 1 };
  private readonly driverSound: DriverSound = { speed: 0, throttle: 0, onTrack: true, hit: 0 };
  private readonly heardCars: HeardCar[] = [];
  private readonly gridPacerHeardPool: HeardCar[] = [];
  private readonly pacerHeard: HeardCar = { id: "pacer", x: 0, z: 0, speed: 0, pacer: true };
  private readonly statePayload = {
    type: "state" as const,
    x: 0,
    y: 0,
    z: 0,
    rot: 0,
    speed: 0,
    t: 0,
  };
  private lastSentX = Number.NaN;
  private lastSentZ = Number.NaN;
  private lastSentRot = Number.NaN;
  private lastSentSpeed = Number.NaN;
  private lastSendWall = Number.NEGATIVE_INFINITY;
  private readonly view = new THREE.Vector3();
  private readonly unsubscribeSound: () => void;
  private pacerTimes: (number | null)[] = [];
  private gridRevision = 0;
  private readonly gridPacers: GridPacers;
  /** The Room's race, as the server last published it; null while free driving. */
  private race: RaceState | null = null;
  /** As of the last frame, or the last race update. */
  private mode: DriveMode = "drive";
  /** GO time of the race this car was last put on the grid for. */
  private gridFor: number | null = null;
  /** The car a Spectator chose to watch; unset follows whoever leads. */
  private following: string | null = null;
  private readonly board: Board;
  private standings: readonly Standing[] = [];
  private nextCheckpoint = 0;
  private localLapStart: number | null = null;
  private progress: PlayerSnapshot | null = null;
  private readonly serverClock = new ServerClock();
  /** Server time the lap in progress started; null before the line is crossed. */
  private lapStartT: number | null = null;
  /** Checkpoint Penalties the lap in progress has collected, per the server. */
  private lapPenaltyMs = 0;
  private missedCheckpoints = 0;
  private previous: number | null = null;
  /**
   * When the car's physical state was current, on the local clock. Sent with
   * it, so other clients space its poses by when they happened, not by when
   * the send timer or the network delivered them.
   */
  private stateTime = performance.now();
  private animation = 0;
  private disposed = false;
  private autopilot = false;

  constructor(
    parent: HTMLElement,
    private readonly net: Net,
    private readonly myId: string,
    roomName: string,
    onLeave: () => void,
    difficulty: Difficulty = DEFAULT_DIFFICULTY,
    trackSlug = DEFAULT_TRACK_SLUG,
    armedPacer?: ArmedPacer | null,
    private readonly variant?: Variant,
    steering?: SteeringMode,
    scene: ScenePreset = "sunset",
    private readonly audio: Sound | null = null,
    openingWorld?: SceneBundle,
  ) {
    this.track = resolveTrack(trackSlug);
    this.board = { track: this.track.id, difficulty };
    this.car = new CarPhysics(difficulty, this.track.samples);
    this.container.className = "race-viewport";
    // Quick start already has the live grid. A newly built track needs a first frame.
    if (!openingWorld) this.container.setAttribute("aria-busy", "true");
    parent.append(this.container);
    try {
      this.bundle = openingWorld ?? createScene(this.container, this.track.samples, scene);
      if (openingWorld) this.container.append(openingWorld.renderer.domElement);
      else buildTrack(this.bundle.scene, this.track, this.bundle.multiDraw);
      this.drivingCamera = new DrivingCamera(this.bundle.camera);
      this.remote = new RemotePlayers(this.bundle.scene, myId, MAX_SPEED_MS[difficulty]);
      this.gridPacers = new GridPacers(this.bundle.scene);
      this.carMesh = createCarMesh(myId, undefined, variant);
      this.bundle.scene.add(this.carMesh);
      const settings = audio?.settings;
      const toggleMute = settings && (() => settings.toggleMuted());
      this.hud = new Hud(
        parent,
        roomName,
        onLeave,
        this.track.checkpoints.length,
        () => this.requestRespawn(),
        this.track,
        {
          start: (format) => this.net.send({ type: "startRace", format }),
          cycle: (step) => this.cycle(step),
        },
        toggleMute,
      );
      this.unsubscribeSound = settings
        ? settings.subscribe(() => this.hud.setMuted(settings.muted))
        : () => undefined;
      if (settings) this.hud.setMuted(settings.muted);
      this.touch = new TouchControls(parent, steering);
      this.gamepads.attach();
      this.input = new Input(this.touch, this.gamepads.read);
      this.input.onRespawn = () => this.requestRespawn();
      this.input.onCycle = (step) => this.cycle(step);
      this.input.onRaceRival = () => this.hud.acceptRivalPrompt();
      this.input.onToggleMute = toggleMute ?? null;
      this.input.attach();
      if (armedPacer) {
        this.pacer = new PacerOverlay(this.bundle.scene, armedPacer.name);
        this.hud.showPacerChip(() => this.dismissPacer(), armedPacer.name);
      }
      this.installSeam();
      this.spawn(
        openingWorld ? { sample: this.track.samples.length + START_SAMPLE, offset: 0 } : null,
      );
      if (!CHEAP_RENDER) this.drivingCamera.start(this.car.x, this.car.z, this.car.heading);
      this.startSendTimer();
      window.addEventListener("resize", this.resize);
      document.addEventListener("visibilitychange", this.visibility);
      // Dev-console hook: window.__autopilot(true) hands the wheel to the follower.
      window.__autopilot = (enabled) => {
        this.autopilot = enabled;
      };
      const quality = renderQuality();
      if (!CHEAP_RENDER) {
        const capped = capPixelRatio(
          devicePixelRatio,
          quality,
          this.container.clientWidth,
          this.container.clientHeight,
        );
        this.bundle.renderer.setPixelRatio(capped);
      }
      // Software WebGL under e2e is always slow, and its tier is already the cheapest.
      this.resolution = CHEAP_RENDER
        ? null
        : new AdaptiveResolution(
            this.bundle.renderer.getPixelRatio(),
            quality.minPixelRatio,
            this.bundle.sun.castShadow,
          );
      // Last, so a race view that failed to start leaves no voices playing.
      this.sound = audio?.race(this.car.topSpeed) ?? null;
      this.started = this.start();
    } catch (error) {
      // The caller falls back to the Lobby, which a half-built race view must not cover.
      this.dispose();
      throw error;
    }
  }
  /**
   * Link every shader, and draw once, before the first frame instead of stalling
   * the first frames of the race. The scene already holds the (hidden) Pacer; the
   * template covers every Variant an opponent may drive and its name tag, and the
   * draw links the shadow pass's depth shaders, which compiling skips. The race
   * renderer keeps its programs, so later races find most of them already linked.
   */
  private async start(): Promise<void> {
    const { renderer, scene } = this.bundle;
    const needsTemplate = !precompiledRenderers.has(renderer);
    const template = needsTemplate ? compileTemplate() : null;
    if (template) scene.add(template);
    try {
      compileWorld(this.bundle);
      // Without parallel compilation the draw below links them just as synchronously.
      if (renderer.extensions.has("KHR_parallel_shader_compile")) await this.shadersLinked();
      if (!this.disposed) {
        updateSun(this.bundle, this.car.x, this.car.z);
        renderWorld(this.bundle);
        if (template) precompiledRenderers.add(renderer);
      }
    } catch (error) {
      console.warn("Shaders could not precompile", error);
    }
    // Removed and its canvas texture disposed; materials stay alive so linked programs stay cached.
    if (template) {
      scene.remove(template);
      disposeTemplateLabels(template);
    }
    if (this.disposed) return;
    this.loopStarted = true;
    this.container.removeAttribute("aria-busy");
    this.restartFrameClock();
    if (!document.hidden && this.animation === 0) {
      this.animation = requestAnimationFrame(this.frame);
    }
  }
  /**
   * Poll the driver's parallel link, not compileAsync(), whose poller outlives a race
   * left early and then reads the disposed renderer.
   */
  private async shadersLinked(): Promise<void> {
    // three types info.programs without the readiness check its programs carry.
    const programs = (this.bundle.renderer.info.programs ?? []) as unknown as {
      isReady(): boolean;
    }[];
    const deadline = performance.now() + PRECOMPILE_LIMIT_MS;
    while (!this.disposed && performance.now() < deadline) {
      if (programs.every((program) => program.isReady())) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  private startSendTimer(): void {
    if (this.sendTimer !== null || this.disposed || document.hidden) return;
    this.sendTimer = setInterval(() => {
      // A Spectator has no car, and the e2e seam sends its own states while it drives.
      if (
        document.hidden ||
        this.mode === "spectate" ||
        (this.mode === "drive" && this.seam?.driving)
      )
        return;
      this.sendState();
    }, SEND_MS);
  }
  private stopSendTimer(): void {
    if (this.sendTimer === null) return;
    clearInterval(this.sendTimer);
    this.sendTimer = null;
  }
  private resize = (): void => {
    this.resizePending = true;
  };
  private applyResize(): void {
    this.resizePending = false;
    const width = this.container.clientWidth;
    const height = Math.max(1, this.container.clientHeight);
    this.bundle.camera.aspect = width / height;
    this.bundle.camera.updateProjectionMatrix();
    if (!CHEAP_RENDER) {
      const capped = capPixelRatio(devicePixelRatio, renderQuality(), width, height);
      this.adaptiveRatio = Math.min(this.adaptiveRatio, capped);
      this.resolution?.clampPixelRatio(capped);
      this.bundle.renderer.setPixelRatio(this.adaptiveRatio);
    }
    this.bundle.renderer.setSize(width, height);
  }
  private visibility = (): void => {
    if (document.hidden) {
      this.stopSendTimer();
      cancelAnimationFrame(this.animation);
      this.animation = 0;
      return;
    }
    this.framePacer.reset();
    this.car.resetAccumulator();
    this.restartFrameClock();
    this.startSendTimer();
    if (this.loopStarted && !this.disposed && this.animation === 0) {
      this.animation = requestAnimationFrame(this.frame);
    }
  };
  /** Discard wall time that no longer belongs to the car being rendered. */
  private restartFrameClock(): void {
    this.previous = null;
    this.stateTime = performance.now();
  }
  private spawn(spot: { sample: number; offset: number } | null = null): void {
    this.car.spawnAtSample(
      spot?.sample ?? this.track.samples.length + START_SAMPLE,
      spot?.offset ?? (this.seam ? 0 : (Math.random() - 0.5) * 7),
    );
    this.carMesh.position.set(this.car.x, 0, this.car.z);
    this.carMesh.rotation.y = this.car.heading;
    this.drivingCamera.reset();
    snapBehindCar(this.bundle.camera, this.car.x, this.car.z, this.car.heading);
    this.lastSendWall = Number.NEGATIVE_INFINITY;
    this.restartFrameClock();
  }
  /** The driver's Respawn: not while the car waits on the grid for GO, nor for a Spectator. */
  private requestRespawn(): void {
    if (this.mode === "drive") this.respawn();
  }
  private respawn(): void {
    this.net.send({ type: "respawn" });
    this.resetCar();
  }
  /** Back to the spawn, or to the car's own grid slot while it races, abandoning the lap in progress. */
  private resetCar(): void {
    const slot = this.race?.entrants.find((e) => e.id === this.myId && e.status === "racing")?.slot;
    this.spawn(slot === undefined ? null : gridSlot(this.track, slot));
    this.lapStartT = null;
    this.hud.setCurrentLap(null);
    this.nextCheckpoint = 0;
    this.localLapStart = null;
    this.pacer?.onRespawn();
  }
  private dismissPacer(): void {
    this.pacer?.dispose();
    this.pacer = null;
    this.pacerTimes = [];
    this.localLapStart = null;
    this.nextCheckpoint = 0;
    this.hud.hidePacerChip();
  }
  /** Seat a race's grid Pacers, linked now rather than when they appear at GO. */
  private seatGridPacers(pacers: RacePacer[]): void {
    const revision = ++this.gridRevision;
    // Like a rebuilt armed Pacer, they wait for the precompile; the race has not started yet.
    void this.started.then(() => {
      if (this.disposed || revision !== this.gridRevision) return;
      for (const model of this.gridPacers.set(pacers)) compileWorld(this.bundle, model);
    });
  }
  private setRace(race: RaceState | null): void {
    for (const event of raceEvents(this.race, race, this.myId)) this.hud.toast(event);
    const previous = this.race;
    this.race = race;
    this.updateMode(performance.now());
    this.remote.setRacing(racingIds(race));
    this.hud.setRace(race, this.myId);
    if (!race) {
      this.gridRevision++;
      this.gridPacers.clear();
      this.following = null;
      // The Room is back to free driving: every car starts again from the spawn.
      if (previous) this.respawn();
      return;
    }
    // The armed Pacer sits races out.
    if (!previous) this.pacer?.onRespawn();
    const onGrid = race.phase === "countdown" && raceRole(race, this.myId) === "racing";
    if (onGrid && this.gridFor !== race.goT) {
      // The server has already reset this car's lap, so this is no Respawn of the driver's.
      this.gridFor = race.goT;
      this.resetCar();
    }
  }
  /** Re-judge what the local car does at `localNow`; returns the server time that was judged at. */
  private updateMode(localNow: number): number {
    const serverNow = this.serverClock.now(localNow);
    const next = driveMode(this.race, this.myId, serverNow);
    if (this.mode !== next) this.drivingCamera.reset();
    this.mode = next;
    return serverNow;
  }
  private cycle(step: 1 | -1): void {
    if (this.mode === "spectate") this.following = cycleTarget(this.race, this.following, step);
  }
  /** The car a Spectator watches, named in the banner, and its pose if it is drawn. */
  private watch(): Pose | null {
    const target = spectatorTarget(this.race, this.following);
    // A chosen car that stopped racing hands the camera back to whoever leads.
    if (target?.id !== this.following) this.following = null;
    this.hud.setSpectating(target?.name ?? null);
    return target && (this.remote.pose(target.id) ?? this.gridPacers.pose(target.id));
  }
  /** Swap the Pacer for a Rival in place; like any Pacer it starts at the next start-line crossing. */
  private raceRival({ name }: Rival): void {
    this.dismissPacer();
    this.hud.hideRivalPrompt();
    this.pacer = new PacerOverlay(this.bundle.scene, name);
    this.hud.showPacerChip(() => this.dismissPacer(), name);
    this.net.requestReplay({ type: "getReplay", name, ...this.board });
  }
  /**
   * The driver's Standings feed the HUD's Medal chip. Those answering one of the
   * driver's laps may also award a better Medal and climb the Rival ladder; the
   * baseline, or a reply to the Lobby's request, only refreshes the chip.
   */
  setStandings(standings: readonly Standing[], afterLap = false): void {
    const before = this.standings;
    this.standings = standings;
    this.hud.setMedal(
      medalTimes(this.board.track, this.board.difficulty),
      standingOn(standings, this.board)?.bestMs ?? null,
    );
    if (!afterLap) return;
    const { award, rival } = ladderStep(
      before,
      standings,
      this.board,
      this.pacer?.driverName ?? null,
    );
    if (award) this.hud.awardMedal(award.medal, award.lapMs, award.unlocked);
    if (rival?.kind === "offer") {
      const offered = rival.rival;
      this.hud.showRivalPrompt(offered.name, offered.timeMs, () => this.raceRival(offered));
    } else if (rival?.kind === "beaten") {
      const { next } = rival;
      if (next) this.raceRival(next);
      this.hud.toast(
        next
          ? `Rival beaten! Next up: ${next.name} ${formatMs(next.timeMs)}`
          : "Rival beaten! Top of the ladder — no faster replay on this board",
        true,
      );
    }
  }
  receiveReplayFrames(frames: ReplayFrame[], variant?: Variant, name?: string): void {
    const requestedPacer = this.pacer;
    // A recorded Variant rebuilds the Pacer, disposing materials the precompile may
    // still be waiting on, so the frames wait for it; the race has not started yet.
    void this.started.then(() => {
      // A human Replay asked for before the Rival ladder swapped its Pacer is stale.
      if (
        !this.pacer ||
        this.pacer !== requestedPacer ||
        this.disposed ||
        (name !== undefined && name !== this.pacer.driverName)
      )
        return;
      this.pacer.setFrames(frames, variant);
      this.pacerTimes = recordedLapTimes(frames, this.track);
      // Link a rebuilt Pacer now, not when it first appears mid-lap.
      compileWorld(this.bundle, this.pacer.model);
    });
  }
  onMessage(message: ServerMessage): void {
    if (message.type === "snapshot") {
      this.serverClock.observe(message.t, performance.now());
      this.remote.onSnapshot(message.players, message.t);
      this.hud.setStandings(message.players, this.myId);
      const me = message.players.find((p) => p.id === this.myId);
      if (me) {
        this.progress = me;
        this.hud.setMyProgress(me);
        this.lapStartT = me.lapStartT;
        this.lapPenaltyMs = me.lapPenaltyMs ?? 0;
        const missed = me.missedCheckpoints ?? 0;
        if (missed > this.missedCheckpoints)
          this.hud.flashCheckpointPenalty(
            (missed - this.missedCheckpoints) * CHECKPOINT_PENALTY_MS,
          );
        this.missedCheckpoints = missed;
      }
    } else if (message.type === "lap") {
      if (message.playerId === this.myId) {
        this.seam?.recordLapSubmission(message.laps);
        const suffix = message.isTrackRecord
          ? "  TRACK RECORD!"
          : message.isPersonalBest
            ? "  Personal best!"
            : "";
        const penalty = message.penaltyMs ? ` (+${message.penaltyMs / 1000}s)` : "";
        this.hud.toast(
          `Lap ${message.laps} / ${formatMs(message.lapTimeMs)}${penalty}${suffix}`,
          message.isTrackRecord,
        );
      } else if (message.isTrackRecord)
        this.hud.toast(`${message.name} set a track record: ${formatMs(message.lapTimeMs)}`, true);
    } else if (message.type === "racePacers") this.seatGridPacers(message.pacers);
    else if (message.type === "race") this.setRace(message.race);
  }
  private sendState(force = false): void {
    const x = Math.round(this.car.x * 100) / 100;
    const z = Math.round(this.car.z * 100) / 100;
    const rot = Math.round(this.car.heading * 1000) / 1000;
    const speed = Math.round(this.car.speed * 100) / 100;
    const now = performance.now();
    if (
      !force &&
      speed === 0 &&
      x === this.lastSentX &&
      z === this.lastSentZ &&
      rot === this.lastSentRot &&
      speed === this.lastSentSpeed &&
      now - this.lastSendWall < STATIONARY_KEEPALIVE_MS
    ) {
      return;
    }
    this.lastSentX = x;
    this.lastSentZ = z;
    this.lastSentRot = rot;
    this.lastSentSpeed = speed;
    this.lastSendWall = now;
    const payload = this.statePayload;
    payload.x = x;
    payload.z = z;
    payload.rot = rot;
    payload.speed = speed;
    payload.t = Math.round(this.stateTime);
    this.net.send(payload);
  }
  private checkCrossing(now: number): void {
    if (!this.pacer) return;
    const crossed = reachedCheckpoint(
      this.track.checkpoints,
      this.nextCheckpoint,
      this.car.x,
      this.car.z,
    );
    if (crossed === null) return;
    this.nextCheckpoint = (crossed + 1) % this.track.checkpoints.length;
    if (crossed === 0) {
      this.localLapStart = now;
      this.pacer.restart(now);
      return;
    }
    if (this.localLapStart === null || !this.pacer.isPlaying()) return;
    const delta = pacerDelta(this.pacerTimes, crossed, now - this.localLapStart);
    if (delta !== null)
      this.hud.toast(`vs Pacer ${delta < 0 ? "−" : "+"}${Math.round(Math.abs(delta))}ms`);
  }
  private frame = (now: number): void => {
    this.animation = 0;
    if (this.disposed || document.hidden) return;
    if (!CHEAP_RENDER && !this.seam?.driving) {
      if (!this.framePacer.shouldRender(now)) {
        this.animation = requestAnimationFrame(this.frame);
        return;
      }
      this.resolution?.setCanPace(this.framePacer.canPace);
    }
    if (this.resizePending) this.applyResize();
    this.gamepads.beginFrame();
    this.adaptResolution(now);
    const elapsed = this.previous === null ? 0 : Math.max(0, (now - this.previous) / 1000);
    this.previous = now;
    let dt = Math.min(elapsed, 0.05),
      input = IDLE;
    const serverNow = this.updateMode(now);
    const spectating = this.mode === "spectate";
    // Injected inputs wait for GO, and for the end of a race their driver spectates.
    const seam = this.mode === "drive" && this.seam?.driving ? this.seam : null;
    const injecting = seam !== null;
    // Remote cars move first so the local car collides with them where they are drawn.
    this.remote.update(dt, serverNow);
    if (seam) {
      // The seam sends mid-advance; its steps all belong to this frame.
      this.stateTime = now;
      dt = seam.advance(elapsed, 3);
    } else if (this.mode === "drive") {
      input = this.autopilot
        ? autopilotInput(this.car, this.track.samples, 12)
        : this.input.read(dt);
      // Reading a gamepad can synchronously respawn the car.
      if (this.previous === null) {
        this.previous = now;
        dt = 0;
      } else this.car.advance(elapsed, input, this.remote.obstacles());
      this.stateTime = now - this.car.backlog * 1000;
    } else {
      // Held on the grid, where its states still show it, or put away while spectating.
      this.stateTime = now;
    }
    const pose = injecting ? this.car : this.car.getRenderPose();
    this.carMesh.visible = !spectating;
    this.carMesh.position.set(pose.x, 0, pose.z);
    this.carMesh.rotation.y = pose.heading;
    animateCar(this.carMesh, pose.speed, input.steer, dt);
    if (this.race) this.gridPacers.update(this.race, serverNow, dt);
    else {
      this.checkCrossing(now);
      this.pacer?.update(now, dt);
    }
    const view = spectating ? this.watch() : pose;
    if (!spectating) this.hud.setSpectating(null);
    if (view) {
      this.drivingCamera.update(view.x, view.z, view.heading, view.speed, dt);
      updateSun(this.bundle, view.x, view.z);
    }
    const remotes = this.remote.positions();
    const gridPacers = this.gridPacers.positions();
    this.feedback(now, dt, input, spectating, remotes, gridPacers);
    this.touch.setHidden(spectating);
    this.hud.setRespawnEnabled(this.mode === "drive");
    this.hud.setRaceClock(serverNow);
    this.hud.setSpeed(spectating ? (view?.speed ?? 0) : this.car.speed);
    this.hud.setPosition(this.car.x, this.car.z);
    this.hud.setDriverShown(!spectating);
    this.hud.setRemotePositions(remotes, gridPacers);
    this.hud.setOffTrack(!spectating && !this.car.onTrack && Math.abs(this.car.speed) > 1);
    this.hud.setCurrentLap(
      spectating || this.lapStartT === null
        ? null
        : Math.max(serverNow - this.lapStartT, 0) + this.lapPenaltyMs,
    );
    // While the e2e seam replays inputs, skip the draw: under software WebGL a
    // frame costs 100ms+, and the seam's per-frame step cap (which keeps state
    // sends from bursting past the server's speed window) would turn that into a
    // lap several times slower than real time. Nothing asserts on pixels while
    // inputs are injected; rendering resumes once the recording is spent.
    if (!injecting) renderWorld(this.bundle);
    this.animation = requestAnimationFrame(this.frame);
  };
  /**
   * What the driver hears and, on a gamepad, feels this frame. A Spectator's car is put
   * away, so it neither sounds nor rumbles; the cars they watch still do.
   */
  private feedback(
    now: number,
    dt: number,
    input: CarInput,
    spectating: boolean,
    remotes: HeardCar[],
    gridPacers: HeardCar[],
  ): void {
    const impact = this.car.takeImpact();
    const hit = spectating ? 0 : impactLevel(impact);
    this.rumble.impact(hit, now);
    this.rumble.surface(spectating ? 0 : roughness(this.car.speed, this.car.onTrack), now);
    if (!this.sound) return;
    const { camera } = this.bundle;
    camera.getWorldDirection(this.view);
    const flat = Math.hypot(this.view.x, this.view.z) || 1;
    this.listener.x = camera.position.x;
    this.listener.z = camera.position.z;
    this.listener.forwardX = this.view.x / flat;
    this.listener.forwardZ = this.view.z / flat;
    // The armed Pacer is put away during a race, when the grid's Pacers drive instead.
    const cars = this.heardCars;
    cars.length = 0;
    for (let i = 0; i < remotes.length; i++) cars.push(remotes[i]);
    for (let i = 0; i < gridPacers.length; i++) {
      const gp = gridPacers[i];
      let slot = this.gridPacerHeardPool[i];
      if (!slot) {
        slot = { id: gp.id, x: gp.x, z: gp.z, speed: gp.speed, pacer: true };
        this.gridPacerHeardPool[i] = slot;
      } else {
        slot.id = gp.id;
        slot.x = gp.x;
        slot.z = gp.z;
        slot.speed = gp.speed;
      }
      cars.push(slot);
    }
    const pacer = this.pacer?.pose;
    if (pacer) {
      this.pacerHeard.x = pacer.x;
      this.pacerHeard.z = pacer.z;
      this.pacerHeard.speed = pacer.speed;
      cars.push(this.pacerHeard);
    }
    try {
      let driver: DriverSound | null = null;
      if (!spectating) {
        this.driverSound.speed = this.car.speed;
        this.driverSound.throttle = input.throttle;
        this.driverSound.onTrack = this.car.onTrack;
        this.driverSound.hit = hit;
        driver = this.driverSound;
      }
      this.sound.update(dt, driver, this.listener, cars);
    } catch (error) {
      // The browser's audio API throws where the frame loop must not: lose the sound, not the race.
      console.warn("Race sound stopped", error);
      this.sound.dispose();
      this.sound = null;
    }
  }
  private adaptResolution(now: number): void {
    const step = this.resolution?.frame(now) ?? null;
    if (step === null) return;
    if (step === "pace") {
      this.framePacer.engagePacing();
      this.resolution?.setCanPace(this.framePacer.canPace);
    } else if (step === "shadows-off") {
      this.disableShadowsLive();
    } else if (step === "downgrade") {
      this.disableShadowsLive();
      downgradeQuality();
    } else {
      const capped = capPixelRatio(
        devicePixelRatio,
        renderQuality(),
        this.container.clientWidth,
        Math.max(1, this.container.clientHeight),
      );
      this.adaptiveRatio = Math.min(step, capped);
      this.resolution?.clampPixelRatio(this.adaptiveRatio);
      this.bundle.renderer.setPixelRatio(this.adaptiveRatio);
    }
  }
  /**
   * Stop redrawing shadows mid-race. The sun keeps its shadow slot, so no shader relinks:
   * the pipeline falls back to the circuit's baked shadows and the cars' contact shade.
   */
  private disableShadowsLive(): void {
    const { shadow } = this.bundle.sun;
    shadow.intensity = 0;
    shadow.autoUpdate = false;
  }
  private installSeam(): void {
    if (!import.meta.env.VITE_E2E) return;
    this.seam = new E2eSeam(
      {
        step: (dt, input) => this.car.update(dt, input),
        localState: () => ({
          position: { x: this.car.x, z: this.car.z },
          heading: this.car.heading,
          speed: this.car.speed,
          checkpoint: this.progress?.nextCheckpoint ?? 0,
          lap: {
            laps: this.progress?.laps ?? 0,
            active: this.progress?.lapStartT != null,
            lastLapMs: this.progress?.lastLapMs ?? null,
            bestLapMs: this.progress?.bestLapMs ?? null,
          },
        }),
        remotePositions: () => this.remote.positions(),
        sendState: () => this.sendState(true),
        playerVariants: () => ({
          [this.myId]: resolveVariant(this.myId, this.variant),
          ...this.remote.resolvedVariants(),
        }),
        pacerVariant: () => this.pacer?.resolvedVariant() ?? null,
        pacerState: () => this.pacer?.state() ?? null,
        soundState: () => {
          const output = this.audio?.state();
          return output && this.sound ? { ...output, engines: this.sound.engines } : null;
        },
      },
      SEND_MS,
    );
    this.seam.install();
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.animation);
    this.stopSendTimer();
    window.removeEventListener("resize", this.resize);
    document.removeEventListener("visibilitychange", this.visibility);
    // Also unwinds a constructor that threw part-way, so any part may not exist yet.
    this.input?.detach();
    this.gamepads?.detach();
    this.touch?.dispose();
    this.sound?.dispose();
    this.unsubscribeSound?.();
    this.remote?.dispose();
    this.pacer?.dispose();
    this.gridPacers?.clear();
    this.seam?.dispose();
    this.hud?.dispose();
    if (this.carMesh) {
      this.carMesh.removeFromParent();
      disposeCarMesh(this.carMesh);
    }
    if (this.bundle) disposeWorld(this.bundle);
    this.container.remove();
    delete window.__autopilot;
  }
}
