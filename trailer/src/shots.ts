import { endCard } from "./end-card";
import type { Shot } from "./film";
import { action, beside, dolly, ease, field, gameplay, handheld, lerp, spot, V } from "./rigs";

const RIDGE = "sunset-ridge";
const STORM = "stormhaven";
const ARROW = "arrowhead";

/** Fog renders near white; hold it back until the forest reads as silhouettes. */
const FOG = {
  exposure: 0.82,
  contrast: 1.22,
  saturation: 0.82,
  bloom: 0.05,
  vignette: 0.55,
  shadows: [-0.02, 0.0, 0.03],
  highlights: [0, 0, 0],
} satisfies Shot["grade"];

const opening: Shot[] = [
  action({
    id: "01-whoosh",
    frames: 120,
    sim: {
      track: RIDGE,
      from: 893,
      seconds: 3,
      speed: 50,
      drivers: [{ variant: "race", lane: 0.5 }],
    },
    preroll: 0,
    look: ([car], t) => ({
      eye: spot(RIDGE, 975, -5.4, 0.4).add(handheld(t, 0.012)),
      aim: beside(car, 0, 0.75, 0),
      fov: lerp(13, 36, ease(t, 0.5, 1.5)),
    }),
    shot: { near: 0.1, samples: 32 },
  }),
  {
    id: "02-valley",
    frames: 240,
    world: { track: RIDGE },
    samples: 8,
    shadow: 200,
    setup(stage) {
      const eye = dolly([
        V(-430, 156, 262),
        V(-385, 138, 226),
        V(-338, 120, 188),
        V(-292, 104, 150),
      ]);
      const aim = dolly([V(10, 50, -60), V(20, 40, -66), V(34, 32, -74)]);
      return (t) => {
        const u = t / 4;
        stage.subject.set(0, 0, 0);
        return { eye: eye(u), aim: aim(u), fov: 42, roll: 0.02 * Math.sin(u * 3) };
      };
    },
  },
  {
    id: "03-headlight",
    frames: 120,
    world: "garage",
    samples: 32,
    near: 0.05,
    setup(stage) {
      const rig = stage.garage!;
      const x = -17.5;
      return (t) => {
        const u = t / 2;
        rig.lighting.position.x = x;
        return {
          eye: V(lerp(x - 1.35, x + 0.9, u), lerp(0.5, 0.75, u), lerp(4.3, 4.6, u)),
          aim: V(lerp(x - 0.8, x - 0.05, u), 0.6, 1.4),
          fov: 30,
          aperture: 0.03,
        };
      };
    },
  },
  {
    id: "04-lineup",
    frames: 120,
    world: "garage",
    samples: 24,
    near: 0.1,
    setup(stage) {
      const rig = stage.garage!;
      return (t) => {
        const u = t / 2;
        const x = lerp(-13, 9, u);
        rig.lighting.position.x = x + 3;
        return { eye: V(x, 1.35, 5.6), aim: V(x + 5.2, 0.7, 0), fov: 40 };
      };
    },
  },
  {
    id: "05-fog",
    frames: 120,
    world: { track: STORM, preset: "foggy-morning" },
    samples: 10,
    grade: FOG,
    setup(stage) {
      return (t) => {
        const u = t / 2;
        const eye = spot(STORM, lerp(1040, 1052, u), 1, lerp(0.8, 3.2, u));
        stage.subject.copy(eye);
        return { eye, aim: spot(STORM, 1120, 0, 4.5), fov: 36 };
      };
    },
  },
];

const start = { track: RIDGE, from: 1676, seconds: 7, speed: 0, go: 4 } as const;
const grid = [0, 1, 2, 3, 4, 5].map((i) => ({
  ...field[i],
  lane: i % 2 ? 2.5 : -2.5,
  gap: -Math.floor(i / 2) * 9.8,
}));
const launch = [
  { ...grid[0], pace: (t: number) => Math.max(0, t - 4) * 24 },
  { ...grid[1], gap: (t: number) => Math.max(0, t - 4.4) * 1.6 },
  {
    ...grid[2],
    variant: "sedan-sports" as const,
    gap: (t: number) => -9.8 + Math.max(0, t - 4) * 1.5,
  },
  { ...grid[3], gap: (t: number) => -9.8 + Math.max(0, t - 4) * 1.2 },
  { ...grid[4], gap: (t: number) => -19.6 + Math.max(0, t - 4) * 1.5 },
  { ...grid[5], gap: (t: number) => -19.6 + Math.max(0, t - 4) * 1 },
];
const startSim = { ...start, drivers: launch };

const gridShots: Shot[] = [
  action({
    id: "06-grid",
    frames: 60,
    sim: startSim,
    preroll: 0,
    look: ([car], t) => ({
      eye: beside(car, lerp(-7.5, -6.4, t), 0.7, lerp(9, 6, t)),
      aim: beside(car, 2, 1.1, -8),
      fov: 40,
      focus: 9,
      aperture: 0.03,
    }),
  }),
  gameplay({
    id: "07-three",
    frames: 60,
    sim: startSim,
    me: 2,
    preroll: 1,
    goAt: 4,
    room: "Sunset Showdown",
    lapStart: 0,
  }),
  action({
    id: "08-two",
    frames: 60,
    sim: startSim,
    preroll: 2,
    look: (poses, t) => ({
      eye: beside(poses[0], lerp(4.2, 3.2, t), 0.55, 7.2),
      aim: beside(poses[0], 1.2, 0.75, 0),
      fov: 30,
      focus: 6.4,
      aperture: 0.05,
    }),
    shot: { samples: 32 },
  }),
  gameplay({
    id: "09-go",
    frames: 180,
    sim: startSim,
    me: 2,
    preroll: 3,
    goAt: 4,
    room: "Sunset Showdown",
    lapStart: 0,
  }),
];

const pack = field.map((f, i) => ({
  ...f,
  lane: [-2, 2, -1, 2.4, -2.4, 1][i],
  gap: -i * 5.5,
}));

const ridge: Shot[] = [
  action({
    id: "10-pack",
    frames: 120,
    sim: { track: RIDGE, from: 95, seconds: 3.5, speed: 58, drivers: pack },
    smooth: 0.5,
    look: ([car], t) => ({
      eye: beside(car, lerp(5.5, 1.5, t / 2), lerp(3.4, 1.5, t / 2), lerp(15, 10, t / 2)),
      aim: beside(car, 0, 0.6, -7),
      fov: 40,
    }),
  }),
  action({
    id: "11-pan",
    frames: 60,
    sim: { track: RIDGE, from: 470, seconds: 2.5, speed: 60, drivers: pack.slice(0, 4) },
    look: ([car], t) => ({
      eye: spot(RIDGE, 548, 8.4, 0.9).add(handheld(t, 0.03)),
      aim: beside(car, 0, 0.6, -2),
      fov: 38,
    }),
    shot: { near: 0.1 },
  }),
  action({
    id: "12-wheel",
    frames: 60,
    sim: {
      track: RIDGE,
      from: 985,
      seconds: 2.5,
      speed: 60,
      drivers: [
        { variant: "race", lane: -1.3 },
        { variant: "race-future", lane: 1.5, gap: (t) => -3 + t * 1.6 },
      ],
    },
    smooth: 0.4,
    look: ([car], t) => ({
      eye: beside(car, 5.6, 0.7, lerp(4.4, 2.6, t)).add(handheld(t, 0.03, 2)),
      aim: beside(car, 0.6, 0.65, -0.6),
      fov: 46,
    }),
    shot: { near: 0.1, samples: 28 },
  }),
  gameplay({
    id: "13-overtake",
    frames: 120,
    sim: {
      track: RIDGE,
      from: 930,
      seconds: 4,
      speed: 40,
      drivers: [
        { ...field[0], lane: 1.8, pace: 40 },
        {
          ...field[2],
          gap: (t) => -11 + Math.max(0, t - 0.8) * 9.5,
          lane: (t) => lerp(1.6, -2.4, ease(t, 0.9, 1.6)),
        },
        { ...field[3], gap: 13, lane: 2.4 },
        { ...field[1], gap: 24, lane: 0.5 },
      ],
    },
    me: 1,
    room: "Sunset Showdown",
    lapStart: 14200,
    lap: 2,
    best: 26480,
    last: 26480,
  }),
];

const arrow: Shot[] = [
  action({
    id: "14-straight",
    frames: 120,
    preset: "golden-hour",
    sim: {
      track: ARROW,
      from: 2010,
      seconds: 3.5,
      speed: 72,
      drivers: [
        { variant: "race-future", lane: -1 },
        { variant: "hatchback-sports", lane: 2.4, gap: (t) => -7 + t * 2.4 },
        { variant: "sedan-sports", lane: -3.6, gap: (t) => -14 + t * 2.4 },
        { variant: "race", lane: 0.6, gap: -21 },
      ],
    },
    smooth: 0.6,
    look: ([car], t) => ({
      eye: beside(
        car,
        lerp(-16, -5, t / 2),
        lerp(14, 2.2, ease(t, 0, 2)),
        lerp(-26, 9, ease(t, 0, 2)),
      ),
      aim: beside(car, 0, 0.6, lerp(6, -5, t / 2)),
      fov: 50,
    }),
  }),
  action({
    id: "15-bumper",
    frames: 60,
    preset: "golden-hour",
    sim: {
      track: ARROW,
      from: 655,
      seconds: 2.5,
      speed: 58,
      drivers: [
        { variant: "race", lane: 0 },
        { variant: "hatchback-sports", gap: 8.5, lane: -2.6 },
      ],
    },
    smooth: 0.12,
    look: ([car], t) => ({
      eye: beside(car, -1.32, 0.5, -0.5).add(handheld(t * 3, 0.008)),
      aim: beside(car, -1.2, 0.72, 12),
      fov: 66,
    }),
    shot: { near: 0.05, samples: 32 },
  }),
  action({
    id: "16-hairpin",
    frames: 60,
    preset: "golden-hour",
    sim: { track: ARROW, from: 1218, seconds: 2.5, speed: 44, drivers: pack.slice(1, 5) },
    preroll: 0.5,
    look: ([car], t) => ({
      eye: spot(ARROW, 1281, 8.3, 0.55).add(handheld(t, 0.02, 5)),
      aim: beside(car, 0, lerp(1.8, 0.8, ease(t, 0.4, 0.9)), -2),
      fov: lerp(20, 40, ease(t, 0.35, 0.95)),
    }),
    shot: { near: 0.1, samples: 24 },
  }),
  gameplay({
    id: "17-golden",
    frames: 120,
    preset: "golden-hour",
    sim: {
      track: ARROW,
      from: 1390,
      seconds: 4,
      speed: 50,
      drivers: [
        { ...field[1], gap: 0, pace: 52 },
        { ...field[4], gap: -9 },
        { ...field[5], gap: 14, lane: 2 },
      ],
    },
    me: 1,
    room: "Arrowhead Open",
    lapStart: 21400,
    lap: 2,
    best: 31020,
    last: 31870,
  }),
];

const storm: Shot[] = [
  action({
    id: "18-esses",
    frames: 120,
    preset: "dusk",
    sim: {
      track: STORM,
      from: 770,
      seconds: 3.5,
      speed: 42,
      drivers: pack.slice(0, 5).map((d, i) => ({ ...d, lane: undefined, gap: -i * 8 })),
    },
    smooth: 0.8,
    look: ([car], t) => ({
      eye: beside(car, lerp(7, -4, t / 2), lerp(13, 9, t / 2), -36),
      aim: beside(car, 0, 0, -8),
      fov: 40,
    }),
  }),
  action({
    id: "19-tails",
    frames: 60,
    preset: "dusk",
    sim: { track: STORM, from: 100, seconds: 2.5, speed: 66, drivers: [pack[1], pack[3], pack[0]] },
    smooth: 0.3,
    look: (poses, t) => ({
      eye: beside(poses[0], lerp(-2.6, 2.2, t), 0.6, -8.5),
      aim: beside(poses[0], 0, 0.7, 2),
      fov: 44,
    }),
    shot: { near: 0.1, samples: 28 },
  }),
  action({
    id: "20-dusk-side",
    frames: 60,
    preset: "dusk",
    sim: {
      track: STORM,
      from: 1560,
      seconds: 2.5,
      speed: 64,
      drivers: [
        { ...pack[1], lane: -1 },
        { ...pack[2], lane: 2, gap: (t) => -5 + t * 2 },
      ],
    },
    smooth: 0.4,
    look: ([car], t) => ({
      eye: beside(car, lerp(-6.4, -5.2, t), 0.75, lerp(5.5, 3, t)),
      aim: beside(car, 0, 0.7, -0.4),
      fov: 44,
    }),
    shot: { near: 0.1, samples: 28 },
  }),
  gameplay({
    id: "21-dusk-play",
    frames: 120,
    preset: "dusk",
    sim: {
      track: STORM,
      from: 1090,
      seconds: 4,
      speed: 52,
      drivers: [
        { ...field[2], gap: 0, pace: 52 },
        { ...field[3], gap: -10 },
        { ...field[0], gap: 13, lane: -2 },
      ],
    },
    me: 1,
    room: "Daily Challenge",
    lapStart: 17300,
    lap: 3,
    best: 34110,
    last: 34110,
  }),
];

const calm: Shot[] = [
  action({
    id: "22-fog-burst",
    frames: 120,
    preset: "foggy-morning",
    sim: { track: STORM, from: 430, seconds: 4, speed: 62, drivers: pack.slice(0, 5) },
    preroll: 0,
    look: (_, t) => ({
      eye: spot(STORM, 560, -5.2, 0.75).add(handheld(t, 0.015)),
      aim: spot(STORM, 520, 0, 1.4),
      fov: 26,
    }),
    shot: { grade: FOG },
  }),
  action({
    id: "23-slowmo",
    frames: 180,
    sim: {
      track: RIDGE,
      from: 1590,
      seconds: 3,
      speed: 62,
      drivers: [
        { variant: "race-future", lane: 1.4 },
        { variant: "race", lane: -1.7, gap: (t) => 2.6 + t * 2 },
      ],
    },
    clock: (t) => 0.5 + t * 0.22,
    smooth: 0.5,
    look: ([car], t) => ({
      eye: beside(car, lerp(5.2, 4.6, t / 3), lerp(0.5, 0.7, t / 3), lerp(-6.4, -3.2, t / 3)),
      aim: beside(car, -0.6, 0.85, lerp(0.6, 0.9, t / 3)),
      fov: 40,
      aperture: 0.03,
    }),
    shot: { near: 0.1, samples: 24, shutter: 0.9 },
  }),
  {
    id: "24-gate",
    frames: 120,
    world: { track: RIDGE },
    samples: 12,
    setup(stage) {
      return (t) => {
        const u = t / 2;
        const eye = spot(RIDGE, lerp(1634, 1642, u), -1.5, lerp(0.5, 1.6, u));
        stage.subject.copy(eye);
        return { eye, aim: spot(RIDGE, 1679, 0, 6), fov: 40 };
      };
    },
  },
  action({
    id: "25-ramp",
    frames: 60,
    sim: { track: RIDGE, from: 1180, seconds: 3, speed: 56, drivers: [{ variant: "race" }] },
    clock: (t) => 0.5 + 0.2 * t + 0.8 * t ** 4,
    smooth: 0.3,
    look: ([car], t) => ({
      eye: beside(car, 1.7, 0.42, lerp(-2.5, -1.9, t)),
      aim: beside(car, 0.75, 0.42, 0.9),
      fov: 52,
    }),
    shot: { near: 0.05, samples: 32 },
  }),
];

/** One beat each: every car in the garage. */
const cars: Shot[] = (
  [
    ["race", RIDGE, 1600, "sunset", 60, [2.6, 0.45, 6.4], [2, 0.5, 5.4], 38],
    ["race-future", STORM, 60, "dusk", 62, [-4.6, 0.6, 3.4], [-4.4, 0.6, 1.2], 44],
    ["sedan-sports", ARROW, 40, "golden-hour", 62, [-3.4, 1.0, 5.8], [-2.4, 0.9, 5], 42],
    ["hatchback-sports", RIDGE, 0, "sunset", 60, [3.4, 1.1, 5.6], [2.6, 0.8, 5.2], 42],
    ["suv", STORM, 420, "foggy-morning", 56, [-2.8, 0.55, 6.8], [-2, 0.55, 5.8], 40],
    ["taxi", RIDGE, 1560, "sunset", 58, [0.6, 7.5, 5], [-0.6, 6.2, 5.6], 44],
    ["police", STORM, 80, "dusk", 64, [2.4, 0.5, 6.8], [1.4, 0.5, 5.6], 40],
    ["van", ARROW, 2040, "golden-hour", 62, [4.2, 0.6, 4.6], [3.6, 0.6, 5.4], 42],
  ] as const
).map(([variant, track, from, preset, speed, a, b, fov], i) =>
  action({
    id: `26-${i + 1}-${variant}`,
    frames: 30,
    preset,
    sim: { track, from, seconds: 1.5, speed, drivers: [{ variant, lane: 0 }] },
    preroll: 0.3,
    smooth: 0.3,
    look: ([car], t) => {
      const u = t * 2;
      return {
        eye: beside(car, lerp(a[0], b[0], u), lerp(a[1], b[1], u), lerp(a[2], b[2], u)),
        aim: beside(car, 0, 0.65, 0.3),
        fov,
        roll: (i % 2 ? 1 : -1) * 0.03,
      };
    },
    shot: { near: 0.1, samples: 28, ...(preset === "foggy-morning" ? { grade: FOG } : {}) },
  }),
);

const finale: Shot[] = [
  action({
    id: "27-chase",
    frames: 120,
    sim: { track: RIDGE, from: 1490, seconds: 3.5, speed: 50, drivers: pack },
    smooth: 0.8,
    look: ([car], t) => ({
      eye: beside(car, lerp(-7, 4, t / 2), lerp(12, 5, ease(t, 0, 2)), lerp(-44, -34, t / 2)),
      aim: beside(car, 0, lerp(3, 4, t / 2), 6),
      fov: 44,
    }),
    shot: { shadow: 80 },
  }),
  gameplay({
    id: "28-finish",
    frames: 240,
    sim: {
      track: RIDGE,
      from: 1530,
      seconds: 6,
      speed: 58,
      drivers: [
        { ...field[1], lane: 2.2, pace: (t) => (t < 2.4 ? 58 : 60) },
        {
          ...field[0],
          gap: (t) => -11 + Math.min(20, Math.max(0, t - 0.7) * 9),
          lane: (t) => lerp(1.8, -1.8, ease(t, 0.8, 1.5)),
        },
        { ...field[2], gap: -20, lane: -1 },
      ],
    },
    me: 1,
    preroll: 0.9,
    room: "Sunset Showdown",
    lapStart: 22400,
    lap: 3,
    best: 25910,
    last: 25910,
    finish: 1679,
  }),
  {
    id: "29-end",
    frames: 360,
    world: { track: RIDGE },
    samples: 8,
    shadow: 200,
    setup(stage) {
      return (t) => {
        const u = t / 6;
        stage.subject.set(0, 0, 0);
        return {
          eye: V(lerp(-352, -322, u), lerp(84, 92, u), lerp(120, 96, u)),
          aim: V(60, lerp(66, 74, u), -72),
          fov: 40,
        };
      };
    },
    light: (t) => ({ exposure: lerp(1.2, 0.62, ease(t, 0, 0.7)), fade: 1 - ease(t, 5.2, 5.95) }),
    hud: endCard,
  },
];

export const SHOTS: Shot[] = [
  ...opening,
  ...gridShots,
  ...ridge,
  ...arrow,
  ...storm,
  ...calm,
  ...cars,
  ...finale,
];
