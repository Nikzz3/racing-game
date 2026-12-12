import type { E2eSoundState } from "./e2e-seam";
import {
  Engine,
  REDLINE_RPM,
  apparentThrottle,
  approach,
  dopplerShift,
  engineLoopLevels,
  hearing,
  roughness,
  type Hearing,
  type Listener,
} from "./sound-model";
import type { SoundSettings } from "./sound-settings";
import { ENGINE_LOOP_RPMS, engineLoop, gravelLoop, roadLoop, thudShot } from "./sound-synth";

/** Events that count as a user gesture under autoplay rules, so they may start the audio. */
const GESTURES = ["pointerdown", "pointerup", "keydown", "touchend"] as const;
/** Time constant (s) levels and pitches glide to each frame's value with; steps would crackle. */
const GLIDE = 0.03;
/** How long a voice takes to fall silent when it stops (s). */
const RELEASE = 0.05;
/** Delay (ms) letting master gain fade smoothly to 0 before suspending the AudioContext. */
const FADE_SUSPEND_MS = (RELEASE * 2 + 0.05) * 1000;
/** AudioParam scheduling cadence (s): matches GLIDE = 0.03 s so 60–165 Hz loops schedule at 30 Hz. */
const PARAM_INTERVAL = 1 / 30;
/** Negligible AudioParam deltas below which setTargetAtTime() is skipped. */
const GAIN_EPS = 1e-3;
const RATE_EPS = 1e-3;
const FREQ_EPS = 5;
const PAN_EPS = 5e-3;

// The mix, before the driver's volume.
const ENGINE_LEVEL = 0.55;
const ROAD_LEVEL = 0.12;
const GRAVEL_LEVEL = 0.45;
const THUD_LEVEL = 0.9;
/** Other players' engines sit under the driver's own, and Pacers quieter still. */
const OTHER_ENGINE_LEVEL = 0.3;
const PACER_ENGINE_LEVEL = 0.2;
/** Only the nearest cars get an engine voice; anything further is barely audible anyway. */
const HEARD_CARS = 6;
/** A heard car competes for its voice as if this much nearer than it is. */
const VOICE_HYSTERESIS = 0.8;
/** Shortest gap between two thuds (s): a shove that lasts several steps is one hit. */
const THUD_GAP = 0.12;
/** A teleport (respawn, join) is not motion: cap the speed Doppler sees (m/s). */
const MAX_RECEDING_SPEED = 120;

interface SoundBuffers {
  engine: AudioBuffer[];
  road: AudioBuffer;
  gravel: AudioBuffer;
  thud: AudioBuffer;
}

/** The driver's own car, as its sound needs it this frame. */
export interface DriverSound {
  speed: number;
  throttle: number;
  onTrack: boolean;
  /** How hard the car was hit this frame, 0..1 (`impactLevel`). */
  hit: number;
}

/** Another car the driver can hear: a remote player or the Pacer. */
export interface HeardCar {
  id: string;
  x: number;
  z: number;
  speed: number;
  pacer?: boolean;
}

function browserContext(): AudioContext | null {
  return typeof AudioContext === "function" ? new AudioContext() : null;
}

/**
 * The game's audio output, one per app: the AudioContext, the master volume that follows
 * the driver's settings, and the synthesised sounds. Autoplay rules only let a context
 * start inside a user gesture (Safari) or after one (Chromium), so the first gesture in
 * the Lobby creates and starts it, which lets a race resume it later without one. The
 * context only runs while a race is on a visible page.
 */
export class Sound {
  private context: AudioContext | null = null;
  /** Built for the first race: synthesising the sounds takes tens of milliseconds. */
  private mix: { master: GainNode; buffers: SoundBuffers } | null = null;
  private races = 0;
  /** No Web Audio, or the browser refused a context: every race runs silent. */
  private unavailable = false;
  /** Whether the context has ever run; see `gesture`. */
  private started = false;
  private suspendTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly settings: SoundSettings,
    private readonly createContext: () => AudioContext | null = browserContext,
  ) {
    settings.subscribe(() => this.applyVolume());
    for (const type of GESTURES) window.addEventListener(type, this.gesture, { capture: true });
    document.addEventListener("visibilitychange", this.wake);
  }

  private get silent(): boolean {
    return this.settings.gain === 0;
  }

  /** The sound of one race, or null where the browser has no Web Audio. */
  race(topSpeed: number): RaceSound | null {
    const context = this.open();
    if (!context) return null;
    let race: RaceSound;
    try {
      this.mix ??= buildMix(context, this.settings.gain);
      race = new RaceSound(
        context,
        this.mix.master,
        this.mix.buffers,
        topSpeed,
        () => {
          this.races--;
          // Let the stopped voices fade before the context stops rendering.
          setTimeout(this.wake, FADE_SUSPEND_MS);
        },
        () => this.silent,
      );
    } catch (error) {
      // Out of memory, say: lose the sound, not the race. Any voice started before the
      // failure never had its level raised from 0.
      console.warn("Race sound could not start", error);
      return null;
    }
    this.races++;
    this.wake();
    return race;
  }

  /** The output as the e2e journey sees it: null before the first race. */
  state(): Omit<E2eSoundState, "engines"> | null {
    if (!this.context || !this.mix) return null;
    return { context: this.context.state, gain: this.mix.master.gain.value };
  }

  private open(): AudioContext | null {
    if (this.context || this.unavailable) return this.context;
    try {
      this.context = this.createContext();
    } catch (error) {
      // Browsers cap how many contexts a page may hold; the races run silent instead.
      console.warn("Audio could not start", error);
    }
    if (!this.context) {
      this.unavailable = true;
      return null;
    }
    // A suspend or resume only lands later, so act again on whatever state it reaches.
    this.context.onstatechange = this.wake;
    return this.context;
  }

  private markStarted(): void {
    if (this.started) return;
    this.started = true;
    for (const type of GESTURES) window.removeEventListener(type, this.gesture, { capture: true });
  }

  private resumeContext(context: AudioContext): void {
    context.resume().catch(() => undefined);
    // Synchronous test doubles (and some environments) transition before returning.
    if (context.state === "running") this.markStarted();
  }

  /**
   * Started inside a gesture, the context may be resumed later without one. A start can
   * be refused (a touch only counts once released), so every gesture retries until the
   * context has run once, after which the gesture listeners are removed.
   */
  private gesture = (): void => {
    const context = this.open();
    if (context && !this.started && context.state !== "running") this.resumeContext(context);
    else this.wake();
  };

  /**
   * Runs the context while an audible race is on a visible page and suspends it otherwise.
   * As a gesture listener it also retries a start the autoplay policy refused.
   */
  private wake = (): void => {
    const context = this.context;
    if (!context) return;
    if (context.state === "running") this.markStarted();
    const wanted = this.races > 0 && !document.hidden && !this.silent;
    // Safari also stops a context as "interrupted" (a phone call, say), which resume() ends.
    // Both reject while the context is closing; there is nothing left to play then.
    const { state } = context;
    if (wanted && state !== "running" && state !== "closed") {
      this.resumeContext(context);
    } else if (!wanted && state === "running") {
      context.suspend().catch(() => undefined);
    }
  };

  private applyVolume(): void {
    if (this.suspendTimer !== null) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
    if (!this.context || !this.mix) return;
    const gain = this.settings.gain;
    this.mix.master.gain.setTargetAtTime(gain, this.context.currentTime, GLIDE);
    if (gain === 0) {
      this.suspendTimer = setTimeout(() => {
        this.suspendTimer = null;
        this.wake();
      }, FADE_SUSPEND_MS);
    } else {
      this.wake();
    }
  }
}

/** The master volume, a limiter after it, and every sound synthesised at the context's rate. */
function buildMix(
  context: AudioContext,
  gain: number,
): { master: GainNode; buffers: SoundBuffers } {
  const master = context.createGain();
  master.gain.value = gain;
  // Several cars and a thud can stack up; squash the peaks instead of clipping.
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -10;
  limiter.knee.value = 10;
  limiter.ratio.value = 6;
  master.connect(limiter).connect(context.destination);
  const loop = (samples: Float32Array) => {
    const buffer = context.createBuffer(1, samples.length, context.sampleRate);
    buffer.getChannelData(0).set(samples);
    return buffer;
  };
  const rate = context.sampleRate;
  return {
    master,
    buffers: {
      engine: ENGINE_LOOP_RPMS.map((rpm, index) => loop(engineLoop(rate, rpm, index + 1))),
      road: loop(roadLoop(rate)),
      gravel: loop(gravelLoop(rate)),
      thud: loop(thudShot(rate)),
    },
  };
}

interface AudibleCar {
  id: string;
  speed: number;
  pacer: boolean;
  distance: number;
  pan: number;
  level: number;
  rank: number;
}

/**
 * Everything one race sounds like: the driver's engine, the road or grass
 * under the car and the thud of a hit, plus a quieter engine placed in the stereo field
 * for each nearby remote car and the Pacer.
 */
export class RaceSound {
  private readonly output: GainNode;
  private readonly engine: Engine;
  private readonly engineVoice: EngineVoice;
  private readonly road: LoopVoice;
  private readonly gravel: LoopVoice;
  private readonly others = new Map<string, OtherCar>();
  private readonly audible: AudibleCar[] = [];
  private readonly audiblePool: AudibleCar[] = [];
  private readonly present = new Set<string>();
  private readonly heardScratch: Hearing = { distance: 0, pan: 0, level: 0 };
  private lastThud = Number.NEGATIVE_INFINITY;
  private paramElapsed = 0;
  private initialized = false;
  private hadDriver: boolean | null = null;
  private ended = false;

  constructor(
    private readonly context: AudioContext,
    destination: AudioNode,
    private readonly buffers: SoundBuffers,
    private readonly topSpeed: number,
    private readonly onEnd: () => void,
    private readonly isSilent: () => boolean = () => false,
  ) {
    this.output = context.createGain();
    this.output.connect(destination);
    this.engine = new Engine(topSpeed);
    const started: { stop(): void }[] = [];
    const voice = <T extends { stop(): void }>(built: T): T => {
      started.push(built);
      return built;
    };
    try {
      this.engineVoice = voice(new EngineVoice(context, buffers.engine, this.output));
      this.road = voice(new LoopVoice(context, buffers.road, this.output, 600));
      this.gravel = voice(new LoopVoice(context, buffers.gravel, this.output));
    } catch (error) {
      // A failed start leaves nothing behind: the voices built so far stop, and the output
      // they play into leaves the mix. (A voice stops its own loops if it fails halfway.)
      for (const built of started) built.stop();
      this.output.disconnect();
      throw error;
    }
  }

  /** Engine voices playing: the driver's and one per heard car. */
  get engines(): number {
    return this.ended ? 0 : 1 + this.others.size;
  }

  /** `driver` is null while the driver's car is put away (a Spectator's): only other cars sound. */
  update(
    dt: number,
    driver: DriverSound | null,
    listener: Listener,
    cars: readonly HeardCar[],
  ): void {
    if (this.ended || this.context.state !== "running" || this.isSilent()) return;
    const hasDriver = driver !== null;
    const modeChanged = this.hadDriver !== hasDriver;
    this.hadDriver = hasDriver;
    this.paramElapsed += Math.max(0, dt);
    const scheduleParams = !this.initialized || modeChanged || this.paramElapsed >= PARAM_INTERVAL;
    if (scheduleParams) {
      const stepDt = this.paramElapsed;
      this.paramElapsed = 0;
      this.initialized = true;
      if (driver) this.drive(stepDt, driver);
      else this.silence();
      this.hear(stepDt, listener, cars, true);
    } else {
      if (driver && driver.hit > 0) this.maybeThud(driver.hit);
      this.hear(0, listener, cars, false);
    }
  }

  private maybeThud(hit: number): void {
    const now = this.context.currentTime;
    if (now - this.lastThud >= THUD_GAP) {
      this.lastThud = now;
      this.thud(hit);
    }
  }

  private drive(dt: number, driver: DriverSound): void {
    const speed = Math.abs(driver.speed);
    const speedShare = Math.min(1, speed / Math.max(1, this.topSpeed));
    this.engine.update(dt, driver.speed, driver.throttle);
    this.engineVoice.set(this.engine.rpm, this.engine.load, ENGINE_LEVEL);
    this.road.set(
      ROAD_LEVEL * speedShare * speedShare * (driver.onTrack ? 1 : 0.4),
      0.8 + 0.4 * speedShare,
      300 + 1500 * speedShare,
    );
    this.gravel.set(
      GRAVEL_LEVEL * roughness(driver.speed, driver.onTrack),
      0.7 + 0.5 * Math.min(1, speed / 20),
    );
    if (driver.hit > 0) this.maybeThud(driver.hit);
  }

  private silence(): void {
    this.engineVoice.set(this.engine.rpm, 0, 0);
    this.road.set(0, 1);
    this.gravel.set(0, 1);
  }

  /** Gives the nearest cars an engine voice placed where they are, and releases the rest. */
  private hear(
    dt: number,
    listener: Listener,
    cars: readonly HeardCar[],
    scheduleParams: boolean,
  ): void {
    const audible = this.audible;
    audible.length = 0;
    let count = 0;
    for (let i = 0; i < cars.length; i++) {
      const car = cars[i];
      const heard = hearing(listener, car.x, car.z, this.heardScratch);
      // Other clients' poses are relayed unchecked, and an AudioParam throws on a value
      // that isn't finite: a forged pose must not reach one.
      if (!Number.isFinite(heard.distance) || !Number.isFinite(car.speed)) continue;
      // A car already heard keeps its voice until another is clearly nearer, so two cars
      // at the edge of earshot don't trade one back and forth.
      const rank = heard.distance * (this.others.has(car.id) ? VOICE_HYSTERESIS : 1);
      let entry = this.audiblePool[count];
      if (!entry) {
        entry = {
          id: car.id,
          speed: car.speed,
          pacer: Boolean(car.pacer),
          distance: heard.distance,
          pan: heard.pan,
          level: heard.level,
          rank,
        };
        this.audiblePool[count] = entry;
      } else {
        entry.id = car.id;
        entry.speed = car.speed;
        entry.pacer = Boolean(car.pacer);
        entry.distance = heard.distance;
        entry.pan = heard.pan;
        entry.level = heard.level;
        entry.rank = rank;
      }
      audible.push(entry);
      count++;
    }
    if (audible.length > 1) audible.sort(byRank);
    const present = this.present;
    present.clear();
    const limit = Math.min(audible.length, HEARD_CARS);
    for (let i = 0; i < limit; i++) {
      const car = audible[i];
      present.add(car.id);
      let other = this.others.get(car.id);
      let created = false;
      if (!other) {
        other = new OtherCar(this.context, this.buffers.engine, this.output, this.topSpeed);
        other.place(car.distance, car.speed);
        this.others.set(car.id, other);
        created = true;
      }
      if (scheduleParams || created) {
        const base = car.pacer ? PACER_ENGINE_LEVEL : OTHER_ENGINE_LEVEL;
        other.update(created ? 0 : dt, car.speed, car.distance, car.pan, base * car.level);
      }
    }
    for (const [id, other] of this.others) {
      if (present.has(id)) continue;
      other.stop();
      this.others.delete(id);
    }
  }

  private thud(level: number): void {
    const source = this.context.createBufferSource();
    source.buffer = this.buffers.thud;
    // Each hit a little different.
    source.playbackRate.value = 0.85 + 0.3 * Math.random();
    const gain = this.context.createGain();
    gain.gain.value = THUD_LEVEL * (0.35 + 0.65 * level);
    source.connect(gain).connect(this.output);
    source.onended = () => gain.disconnect();
    source.start();
  }

  dispose(): void {
    if (this.ended) return;
    this.ended = true;
    this.engineVoice.stop();
    this.road.stop();
    this.gravel.stop();
    for (const other of this.others.values()) other.stop();
    this.others.clear();
    const output = this.output;
    setTimeout(() => output.disconnect(), RELEASE * 4 * 1000);
    this.onEnd();
  }
}

function byRank(a: AudibleCar, b: AudibleCar): number {
  return a.rank - b.rank;
}

/**
 * One engine: every loop plays at once, pitched to the revs, and the two built nearest
 * them are faded in. Load opens a low-pass filter and raises the level.
 */
class EngineVoice {
  private readonly sources: AudioBufferSourceNode[] = [];
  private readonly levels: GainNode[];
  private readonly tone: BiquadFilterNode;
  readonly output: GainNode;
  private readonly loopLevels: number[];
  private readonly lastLevels: number[];
  private readonly lastRates: number[];
  private lastTone = Number.NaN;
  private lastLoudness = Number.NaN;

  constructor(
    private readonly context: AudioContext,
    buffers: AudioBuffer[],
    destination: AudioNode,
  ) {
    this.tone = context.createBiquadFilter();
    this.tone.type = "lowpass";
    this.output = context.createGain();
    this.output.gain.value = 0;
    this.tone.connect(this.output).connect(destination);
    this.loopLevels = buffers.map(() => 0);
    this.lastLevels = buffers.map(() => Number.NaN);
    this.lastRates = buffers.map(() => Number.NaN);
    this.levels = buffers.map(() => {
      const level = context.createGain();
      level.gain.value = 0;
      level.connect(this.tone);
      return level;
    });
    try {
      for (let i = 0; i < buffers.length; i++)
        this.sources.push(startLoop(context, buffers[i], this.levels[i]));
    } catch (error) {
      // Don't leave the loops that did start running with nothing to stop them.
      for (const source of this.sources) source.stop();
      throw error;
    }
  }

  /** `pitch` bends the whole note, for Doppler. */
  set(rpm: number, load: number, level: number, pitch = 1): void {
    const now = this.context.currentTime;
    const levels = engineLoopLevels(rpm, ENGINE_LOOP_RPMS, this.loopLevels);
    for (let i = 0; i < this.sources.length; i++) {
      const targetLevel = levels[i];
      if (
        Number.isNaN(this.lastLevels[i]) ||
        Math.abs(targetLevel - this.lastLevels[i]) > GAIN_EPS ||
        (targetLevel === 0 && this.lastLevels[i] !== 0)
      ) {
        this.lastLevels[i] = targetLevel;
        this.levels[i].gain.setTargetAtTime(targetLevel, now, GLIDE);
      }
      if (targetLevel > GAIN_EPS) {
        const rate = (rpm / ENGINE_LOOP_RPMS[i]) * pitch;
        if (Number.isNaN(this.lastRates[i]) || Math.abs(rate - this.lastRates[i]) > RATE_EPS) {
          this.lastRates[i] = rate;
          this.sources[i].playbackRate.setTargetAtTime(rate, now, GLIDE);
        }
      }
    }
    const tone = 500 + 2500 * load + 0.3 * rpm;
    if (Number.isNaN(this.lastTone) || Math.abs(tone - this.lastTone) > FREQ_EPS) {
      this.lastTone = tone;
      this.tone.frequency.setTargetAtTime(tone, now, GLIDE);
    }
    const loudness = level * (0.4 + 0.6 * load) * (0.8 + 0.2 * (rpm / REDLINE_RPM));
    if (
      Number.isNaN(this.lastLoudness) ||
      Math.abs(loudness - this.lastLoudness) > GAIN_EPS ||
      (loudness === 0 && this.lastLoudness !== 0)
    ) {
      this.lastLoudness = loudness;
      this.output.gain.setTargetAtTime(loudness, now, GLIDE);
    }
  }

  stop(): void {
    release(this.context, this.output, this.sources);
  }
}

/** A remote car or the Pacer: an engine judged from its speed, panned and Doppler-shifted. */
class OtherCar {
  private readonly engine: Engine;
  private readonly voice: EngineVoice;
  private readonly panner: StereoPannerNode;
  private speed = 0;
  private distance = 0;
  /** How fast it is moving away from the listener (m/s), smoothed. */
  private receding = 0;
  private lastPan = Number.NaN;

  constructor(
    private readonly context: AudioContext,
    buffers: AudioBuffer[],
    destination: AudioNode,
    topSpeed: number,
  ) {
    this.engine = new Engine(topSpeed);
    this.panner = context.createStereoPanner();
    this.panner.connect(destination);
    this.voice = new EngineVoice(context, buffers, this.panner);
  }

  /**
   * Where it was first heard and how fast it was going, so its first frame isn't heard as
   * a jump in Doppler or as an engine revving up from idle.
   */
  place(distance: number, speed: number): void {
    this.distance = distance;
    this.speed = speed;
    // A second of steady driving settles the gearbox at this speed.
    this.engine.update(1, speed, apparentThrottle(speed, speed, 1));
  }

  update(dt: number, speed: number, distance: number, pan: number, level: number): void {
    if (dt > 0) {
      const receding = Math.max(
        -MAX_RECEDING_SPEED,
        Math.min(MAX_RECEDING_SPEED, (distance - this.distance) / dt),
      );
      this.receding = approach(this.receding, receding, dt, 0.15);
    }
    this.engine.update(dt, speed, apparentThrottle(this.speed, speed, dt));
    this.speed = speed;
    this.distance = distance;
    if (Number.isNaN(this.lastPan) || Math.abs(pan - this.lastPan) > PAN_EPS) {
      this.lastPan = pan;
      this.panner.pan.setTargetAtTime(pan, this.context.currentTime, GLIDE);
    }
    this.voice.set(this.engine.rpm, this.engine.load, level, dopplerShift(this.receding));
  }

  stop(): void {
    this.voice.stop();
    setTimeout(() => this.panner.disconnect(), RELEASE * 4 * 1000);
  }
}

/** One looping sound with a level, a playback rate and optionally a low-pass filter. */
class LoopVoice {
  private readonly source: AudioBufferSourceNode;
  private readonly output: GainNode;
  private readonly tone: BiquadFilterNode | null = null;
  private lastLevel = Number.NaN;
  private lastRate = Number.NaN;
  private lastCutoff = Number.NaN;

  constructor(
    private readonly context: AudioContext,
    buffer: AudioBuffer,
    destination: AudioNode,
    cutoff?: number,
  ) {
    this.output = context.createGain();
    this.output.gain.value = 0;
    this.output.connect(destination);
    let input: AudioNode = this.output;
    if (cutoff !== undefined) {
      this.tone = context.createBiquadFilter();
      this.tone.type = "lowpass";
      this.tone.frequency.value = cutoff;
      this.tone.connect(this.output);
      input = this.tone;
    }
    this.source = startLoop(context, buffer, input);
  }

  set(level: number, rate: number, cutoff?: number): void {
    const now = this.context.currentTime;
    if (
      Number.isNaN(this.lastLevel) ||
      Math.abs(level - this.lastLevel) > GAIN_EPS ||
      (level === 0 && this.lastLevel !== 0)
    ) {
      this.lastLevel = level;
      this.output.gain.setTargetAtTime(level, now, GLIDE);
    }
    if (level > GAIN_EPS) {
      if (Number.isNaN(this.lastRate) || Math.abs(rate - this.lastRate) > RATE_EPS) {
        this.lastRate = rate;
        this.source.playbackRate.setTargetAtTime(rate, now, GLIDE);
      }
      if (
        cutoff !== undefined &&
        this.tone &&
        (Number.isNaN(this.lastCutoff) || Math.abs(cutoff - this.lastCutoff) > FREQ_EPS)
      ) {
        this.lastCutoff = cutoff;
        this.tone.frequency.setTargetAtTime(cutoff, now, GLIDE);
      }
    }
  }

  stop(): void {
    release(this.context, this.output, [this.source]);
  }
}

/** Starts `buffer` looping into `destination`, from a random point so identical voices don't phase. */
function startLoop(
  context: AudioContext,
  buffer: AudioBuffer,
  destination: AudioNode,
): AudioBufferSourceNode {
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(destination);
  source.start(context.currentTime, Math.random() * buffer.duration);
  return source;
}

/** Fades `output` out, then stops the sources and unplugs the voice. */
function release(
  context: AudioContext,
  output: GainNode,
  sources: readonly AudioBufferSourceNode[],
): void {
  const now = context.currentTime;
  output.gain.cancelScheduledValues(now);
  output.gain.setTargetAtTime(0, now, RELEASE / 3);
  for (const source of sources) source.stop(now + RELEASE * 2);
  sources[0].onended = () => output.disconnect();
}
