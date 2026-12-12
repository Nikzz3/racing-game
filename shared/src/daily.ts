import { DIFFICULTIES, type Difficulty } from "./difficulty";
import { variantUnlocked } from "./medals";
import { TRACKS, type TrackSlug } from "./track";
import { CAR_VARIANTS, type Variant } from "./variant";

/**
 * The look of a Daily Challenge's world: sky, sun, light and fog. Purely
 * visual (CONTEXT.md "Daily Challenge"); every other Room renders "sunset".
 */
export const SCENE_PRESETS = ["sunset", "golden-hour", "dusk", "foggy-morning"] as const;

export type ScenePreset = (typeof SCENE_PRESETS)[number];

/** One shared challenge per UTC day, derived from the date alone (CONTEXT.md). */
export interface DailyChallenge {
  /** 1 on DAILY_EPOCH, counting up by one each UTC day. */
  number: number;
  /** The UTC day it runs, as YYYY-MM-DD. */
  date: string;
  track: TrackSlug;
  difficulty: Difficulty;
  variant: Variant;
  scene: ScenePreset;
}

/** The UTC day of Daily #1, the day the Daily Challenge was released. */
export const DAILY_EPOCH = "2026-10-04";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_EPOCH_DAY = Date.parse(DAILY_EPOCH) / DAY_MS;

/** The Daily forces only cars every driver may drive, never a Medal-locked one. */
const DAILY_VARIANTS = CAR_VARIANTS.filter((variant) => variantUnlocked(variant, null));

/** Cached UTC-midnight end timestamps by YYYY-MM-DD, avoiding Date.parse() at 20 Hz. */
const endsAtByDate = new Map<string, number>();
let lastDate = "";
let lastEndsAt = 0;

/** The challenge running at `now` (epoch ms); it rolls over at UTC midnight. */
export function dailyChallenge(now: number): DailyChallenge {
  const day = Math.floor(now / DAY_MS);
  const random = mulberry32(day);
  const pick = <T>(options: readonly T[]): T => options[Math.floor(random() * options.length)];
  const date = new Date(day * DAY_MS).toISOString().slice(0, 10);
  const endsAt = (day + 1) * DAY_MS;
  if (endsAtByDate.size >= 64) endsAtByDate.clear();
  endsAtByDate.set(date, endsAt);
  lastDate = date;
  lastEndsAt = endsAt;
  return {
    number: day - DAILY_EPOCH_DAY + 1,
    date,
    track: pick(TRACKS).id,
    difficulty: pick(DIFFICULTIES),
    variant: pick(DAILY_VARIANTS),
    scene: pick(SCENE_PRESETS),
  };
}

/** When `challenge` closes: the UTC midnight after its day, in epoch ms. */
export function dailyEndsAt(challenge: DailyChallenge): number {
  const date = challenge.date;
  if (date === lastDate) return lastEndsAt;
  let endsAt = endsAtByDate.get(date);
  if (endsAt === undefined) {
    endsAt = Date.parse(date) + DAY_MS;
    if (!Number.isNaN(endsAt)) {
      if (endsAtByDate.size >= 64) endsAtByDate.clear();
      endsAtByDate.set(date, endsAt);
    }
  }
  if (!Number.isNaN(endsAt)) {
    lastDate = date;
    lastEndsAt = endsAt;
  }
  return endsAt;
}

// A small seeded PRNG: neighbouring days get unrelated picks.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
