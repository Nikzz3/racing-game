// Renders what the camera hears of every car, with the game's own engine synth and sound model.
// npx tsx audio/engines.ts   (reads dist/log/*.json, writes dist/audio/engines.f32: 48 kHz stereo)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Engine, dopplerShift, engineLoopLevels, hearing } from "../../client/src/game/sound-model";
import { ENGINE_LOOP_RPMS, engineLoop, roadLoop } from "../../client/src/game/sound-synth";

const RATE = 48000;
const PER_FRAME = RATE / 60;
const root = resolve(import.meta.dirname, "../dist");
const order: { id: string; frames: number }[] = JSON.parse(
  readFileSync(`${root}/log/order.json`, "utf8"),
);
const loops = ENGINE_LOOP_RPMS.map((rpm, i) => engineLoop(RATE, rpm, i + 1));
const road = roadLoop(RATE);
const total = order.reduce((n, s) => n + s.frames, 0) * PER_FRAME;
const mix = new Float32Array(total * 2);

/** Shots in slow motion sound slowed down too. */
const SLOW: Record<string, number> = { "23-slowmo": 0.45, "25-ramp": 0.8 };
const LEVEL: Record<string, number> = {
  "01-whoosh": 1.7,
  "09-go": 1.3,
  "15-bumper": 1.2,
  "23-slowmo": 0.7,
};

/** On the grid the cars stand still, so their drivers blip the throttle: seconds into the trailer, length, how far. */
const BLIPS = [
  [12.15, 0.3, 0.7],
  [12.7, 0.22, 0.5],
  [13.2, 0.34, 0.85],
  [13.75, 0.2, 0.6],
  [14.15, 0.36, 0.95],
  [14.7, 0.2, 0.7],
  [15.12, 1.2, 1],
];
const blip = (t: number, car: number) => {
  const lag = car * 0.045;
  return BLIPS.reduce(
    (most, [at, length, depth], i) =>
      (i + car) % 3 === 2 && at < 15
        ? most
        : t > at + lag && t < at + lag + length
          ? Math.max(most, depth)
          : most,
    0,
  );
};

let seed = 11;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;

/** What the smooth loops lack: every firing lands a little differently, and breathes noise through the pipe. */
class Exhaust {
  private turn = random() * 8;
  private firing = 0;
  private strength = 1;
  private low = 0;
  private band = 0;
  private wander = 0;
  constructor(private readonly tone: number) {}
  /** Returns [how the tone is scaled, the rasp to add] for one sample at `rpm`. */
  step(rpm: number, load: number): [number, number] {
    this.turn += rpm / 30 / RATE;
    const whole = Math.floor(this.turn);
    if (whole !== this.firing) {
      this.firing = whole;
      // A lumpy cylinder order gives the half-order growl of a real engine; the rest is chance.
      this.strength = [1, 0.62, 0.9, 0.7][whole % 4] * (0.72 + 0.56 * random());
    }
    const since = this.turn - whole;
    const burst = this.strength * Math.exp(-since * (4.5 - 2 * load));
    this.wander += (random() - 0.5 - this.wander) * 0.0004;
    const hiss = random() * 2 - 1;
    const k = Math.min(0.9, (this.tone * (0.7 + rpm / 7000) * 6.28) / RATE);
    this.low += k * (hiss * burst - this.low - 0.45 * this.band);
    this.band += k * this.low;
    return [
      0.45 + 0.8 * burst + this.wander * 6,
      (this.low * 1.5 + hiss * burst * 0.12) * (0.35 + 0.65 * load),
    ];
  }
}

const tap = (loop: Float32Array, at: number) => {
  const i = Math.floor(at);
  const a = loop[i % loop.length];
  return a + (loop[(i + 1) % loop.length] - a) * (at - i);
};

let offset = 0;
for (const { id, frames } of order) {
  const rows: { eye: number[]; forward: number[]; cars: number[][] }[] = JSON.parse(
    readFileSync(`${root}/log/${id}.json`, "utf8"),
  );
  const slow = SLOW[id] ?? 1;
  const gain = LEVEL[id] ?? 1;
  const count = rows[0].cars.length;
  for (let c = 0; c < count; c++) {
    const engine = new Engine(80);
    const exhaust = new Exhaust(850 + c * 170);
    // Cars of a field are never in tune with each other.
    const detune = 1 + [0, 0.06, -0.07, 0.11, -0.12, 0.03][c % 6];
    const [, , v0, th0] = rows[0].cars[c];
    for (let i = 0; i < 60; i++) engine.update(1 / 60, v0, th0);
    let before: {
      distance: number;
      pan: number;
      level: number;
      pitch: number;
      levels: number[];
      rpm: number;
      load: number;
      wind: number;
    } | null = null;
    const phase = loops.map((_, i) => c * 977 + i * 131);
    let roadPhase = c * 5003;
    for (let f = 0; f < frames; f++) {
      const { eye, forward, cars } = rows[f];
      const [x, z, speed, pressed] = cars[c];
      const seconds = (offset / PER_FRAME + f) / 60;
      const throttle = seconds > 12 && seconds < 16.1 && speed < 1 ? blip(seconds, c) : pressed;
      engine.update(slow / 60, speed, throttle);
      const flat = Math.hypot(forward[0], forward[1]) || 1;
      const ear = hearing(
        { x: eye[0], z: eye[2], forwardX: forward[0] / flat, forwardZ: forward[1] / flat },
        x,
        z,
      );
      const distance = Math.hypot(ear.distance, eye[1]);
      const receding: number = before && f > 0 ? (distance - before.distance) * 60 : 0;
      const pitch = before
        ? before.pitch +
          (dopplerShift(Math.max(-90, Math.min(90, receding)) * 1.3) * slow - before.pitch) * 0.5
        : slow;
      const now = {
        distance,
        pan: ear.pan,
        level: Math.min(1, 7 / Math.max(3, distance)) ** 1.15,
        pitch,
        levels: engineLoopLevels(engine.rpm, ENGINE_LOOP_RPMS),
        rpm: engine.rpm,
        load: engine.load,
        wind: Math.min(1, speed / 65) ** 2,
      };
      const from = before ?? now;
      for (let s = 0; s < PER_FRAME; s++) {
        const u = s / PER_FRAME;
        const mixUp = (a: number, b: number) => a + (b - a) * u;
        const rpm = mixUp(from.rpm, now.rpm) * mixUp(from.pitch, now.pitch) * detune;
        const load = mixUp(from.load, now.load);
        const [lump, rasp] = exhaust.step(rpm, load);
        let tone = 0;
        for (let i = 0; i < loops.length; i++) {
          phase[i] += rpm / ENGINE_LOOP_RPMS[i];
          const l = mixUp(from.levels[i], now.levels[i]);
          if (l > 0.001) tone += l * tap(loops[i], phase[i]);
        }
        roadPhase += 1.1 * mixUp(from.pitch, now.pitch);
        const out =
          (Math.tanh((tone * lump * 0.75 + rasp * 0.9) * (0.45 + 0.75 * load) * 1.5) * 0.6 +
            tap(road, roadPhase) * 0.6 * mixUp(from.wind, now.wind)) *
          mixUp(from.level, now.level);
        // Each cut fades over a few milliseconds so it never clicks.
        const edge = Math.min(1, (f * PER_FRAME + s) / 240, ((frames - f) * PER_FRAME - s) / 240);
        const angle = ((mixUp(from.pan, now.pan) + 1) * Math.PI) / 4;
        const i = (offset + f * PER_FRAME + s) * 2;
        mix[i] += out * gain * edge * Math.cos(angle);
        mix[i + 1] += out * gain * edge * Math.sin(angle);
      }
      before = now;
    }
  }
  offset += frames * PER_FRAME;
}
mkdirSync(`${root}/audio`, { recursive: true });
writeFileSync(`${root}/audio/engines.f32`, Buffer.from(mix.buffer));
console.log(`engines: ${(total / RATE).toFixed(2)} s`);
