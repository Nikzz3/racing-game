export type QualityTier = "high" | "medium" | "low";
export interface RenderQuality {
  tier: QualityTier;
  /** MSAA is fixed when a context is created, so only a new renderer picks up a change. */
  antialias: boolean;
  maxPixelRatio: number;
  /** How far adaptive resolution may lower a race's pixel ratio before giving up a tier. */
  minPixelRatio: number;
  shadows: boolean;
  anisotropy: number;
}

// The e2e suite renders under software WebGL, where the shadow pass and MSAA
// dominate frame time and the seam's per-frame step cap turns slow frames into
// slow laps (docs/agents/e2e-testing.md). Nothing in the suite asserts on either.
export const CHEAP_RENDER = Boolean(import.meta.env.VITE_E2E);

// MSAA is nearly free on Apple's tile-based GPUs but roughly doubles frame time on
// Intel and AMD integrated graphics, which also pay heavily for pixel ratio and
// anisotropic filtering of the ground at grazing angles.
const TIERS: Record<QualityTier, RenderQuality> = {
  high: {
    tier: "high",
    antialias: true,
    maxPixelRatio: 1.5,
    minPixelRatio: 0.85,
    shadows: true,
    anisotropy: 4,
  },
  medium: {
    tier: "medium",
    antialias: false,
    maxPixelRatio: 1.25,
    minPixelRatio: 0.75,
    shadows: true,
    anisotropy: 2,
  },
  low: {
    tier: "low",
    antialias: false,
    maxPixelRatio: 1,
    minPixelRatio: 0.7,
    shadows: false,
    anisotropy: 1,
  },
};
const MAX_PIXELS: Record<QualityTier, number> = {
  high: 2_800_000,
  medium: 1_800_000,
  low: 1_100_000,
};
const ORDER: QualityTier[] = ["low", "medium", "high"];
const STORAGE_KEY = "racer-quality";

/** The starting tier for a WebGL renderer string (UNMASKED_RENDERER_WEBGL where exposed). */
export function tierForRenderer(renderer: string): QualityTier {
  if (
    /swiftshader|llvmpipe|softpipe|lavapipe|nouveau|virgl|svga3d|\bwarp\b|basic render|software/i.test(
      renderer,
    )
  )
    return "low";
  // Older Intel integrated graphics struggle to hold 60 fps with shadow maps.
  if (/intel(?:\(r\))?\s+(?:hd graphics|uhd graphics 6\d\d)\b/i.test(renderer)) return "low";
  // Entry-level laptop/desktop GeForces and integrated Radeon RX Vega.
  if (/geforce (?:mx\d*|\d+mx|gt \d+|\d{3,4}m)\b|radeon(?:\s*\(tm\))?\s+rx vega\b/i.test(renderer))
    return "medium";
  if (
    /apple (?:m\d|gpu)|nvidia|geforce|quadro|radeon(?:\s*\(tm\))?\s+(?:rx|pro)\b|\barc(?:\s*\(tm\))?\s+[ab]\d/i.test(
      renderer,
    )
  )
    return "high";
  return "medium";
}

/**
 * Effective pixel ratio for a viewport: respects both the tier's DPR cap and
 * a backing-store pixel budget so fullscreen 4K/Retina laptops stay at 60 fps.
 */
export function capPixelRatio(
  dpr: number,
  quality: RenderQuality,
  width: number,
  height: number,
): number {
  const base = Math.min(dpr, quality.maxPixelRatio);
  const area = width * height;
  if (!Number.isFinite(area) || area <= 0) return base;
  const budget = Math.sqrt(MAX_PIXELS[quality.tier] / area);
  return Math.max(0.5, Math.min(base, Math.round(budget * 100) / 100));
}

let gpu = "";
let current: RenderQuality | undefined;

/** Settings every WebGLRenderer should be created with; stable until `downgradeQuality()`. */
export function renderQuality(): RenderQuality {
  if (current) return current;
  if (CHEAP_RENDER) return (current = TIERS.low);
  const cached = cachedQuality();
  if (cached) {
    gpu = cached.gpu;
    console.info(`Render quality: ${cached.tier} (${gpu || "unknown GPU"}, cached)`);
    return (current = TIERS[cached.tier]);
  }
  gpu = rendererName();
  const tier = tierForRenderer(gpu);
  saveQuality(gpu, tier);
  console.info(`Render quality: ${tier} (${gpu || "unknown GPU"})`);
  return (current = TIERS[tier]);
}

/**
 * Start later renderers one tier lower, and remember that for this GPU until the
 * browser session ends: a slow session (thermals, a busy CPU) is not a verdict for good.
 */
export function downgradeQuality(): void {
  const lower = ORDER[ORDER.indexOf(renderQuality().tier) - 1];
  if (!lower) return;
  current = TIERS[lower];
  console.info(`Render quality lowered to ${lower} for the next race`);
  saveQuality(gpu, lower);
}

function cachedQuality(): { gpu: string; tier: QualityTier } | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "null") as {
      gpu?: unknown;
      tier?: unknown;
    } | null;
    if (
      saved &&
      typeof saved.gpu === "string" &&
      typeof saved.tier === "string" &&
      ORDER.includes(saved.tier as QualityTier)
    ) {
      return { gpu: saved.gpu, tier: saved.tier as QualityTier };
    }
    return null;
  } catch {
    return null;
  }
}

function saveQuality(gpuName: string, tier: QualityTier): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ gpu: gpuName, tier }));
  } catch {
    // Without storage the cache/downgrade lasts until the page reloads.
  }
}

function rendererName(): string {
  if (typeof WebGL2RenderingContext === "undefined") return "";
  // Ask for the same GPU the race renderer will, then release the context at once.
  const gl = document
    .createElement("canvas")
    .getContext("webgl2", { powerPreference: "high-performance" });
  if (!gl) return "";
  let name = String(gl.getParameter(gl.RENDERER));
  // Chromium and Safari mask RENDERER; Firefox reports a sanitized real name there.
  if (/webkit webgl/i.test(name)) {
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    if (info) name = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
  }
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return name;
}

const WARM_UP_MS = 1200;
const WINDOW_MS = 1200;
const COOLDOWN_MS = 600;
/** Longer gaps are a hidden tab or a one-off stall, not a frame rate. */
const PAUSE_MS = 250;
/** Below ~55.5 fps for most of a window... */
const SLOW_MS = 18;
/**
 * ...or, on a slower display (50 Hz), a frame this much longer than its refresh. The
 * refresh is read off the window's fastest frames, and taken to be at most 50 Hz,
 * so a GPU that never once keeps up cannot pass its own pace off as the display's.
 */
const SLOW_MARGIN = 1.15;
/** Fastest-frame ceiling (ms) indicating a >90 Hz display capable of integer frame pacing. */
const HIGH_REFRESH_FAST_MS = 12;
/** p90/p10 spread on a >90 Hz display that signals VSync judder (e.g. 8.3 ms / 16.7 ms bouncing). */
const JUDDER_RATIO = 1.45;
/** Under a 30 fps cap (Chrome's Energy Saver) the typical frame takes two refreshes... */
const CAPPED_MEDIAN_MS = 36;
/** ...and hardly any frame is faster, however much the timing jitters. */
const CAPPED_FAST_MS = 28;
const STEP = 0.85;
/** Giving up a tier lasts across races, so it takes this many slow windows in a row at the floor. */
const FLOOR_WINDOWS = 2;

const REFRESH_SAMPLES = 24;
const MIN_REFRESH_INTERVAL_MS = 2;
const COMMON_REFRESH_RATES = [50, 60, 75, 90, 120, 144, 165, 240] as const;

function snapRefreshRate(hz: number): number {
  let best: number = COMMON_REFRESH_RATES[0];
  let bestDiff = Math.abs(hz - best);
  for (let i = 1; i < COMMON_REFRESH_RATES.length; i++) {
    const rate = COMMON_REFRESH_RATES[i];
    const diff = Math.abs(hz - rate);
    if (diff < bestDiff) {
      best = rate;
      bestDiff = diff;
    }
  }
  return best;
}

/**
 * Measures the display's native refresh rate from early rAF timestamps and, once
 * engaged on a >90 Hz panel, paces rendering to an exact integer VSync divisor
 * (60 FPS on 120/240 Hz, 72 FPS on 144 Hz, 82.5 FPS on 165 Hz) with zero pulldown judder.
 */
export class FramePacer {
  private _refreshHz = 60;
  private _divisor = 1;
  private measured = false;
  private previous: number | null = null;
  private lastRendered: number | null = null;
  private readonly samples: number[] = [];
  private frameCount = 0;

  get refreshHz(): number {
    return this._refreshHz;
  }

  get divisor(): number {
    return this._divisor;
  }

  /** Integer 60fps-class VSync divisor for the detected panel (1 for <= 90 Hz displays). */
  get targetDivisor(): number {
    return this._refreshHz <= 90 ? 1 : Math.floor(this._refreshHz / 60);
  }

  /** True when the display supports a higher integer divisor than currently active. */
  get canPace(): boolean {
    return this._divisor < this.targetDivisor;
  }

  /**
   * Step the VSync divisor up to the display's integer 60fps-class target.
   * Returns the active divisor (stays 1 on <= 90 Hz displays).
   */
  engagePacing(): number {
    const target = this.targetDivisor;
    if (target <= 1 || this._divisor >= target) return this._divisor;
    this._divisor = target;
    this.frameCount = 0;
    return this._divisor;
  }

  /**
   * Decide whether this rAF tick should render. Feeds refresh-rate estimation while
   * unpaced; when paced, renders every `divisor`-th tick, or immediately if at least
   * one full paced interval has already elapsed (e.g., missed callbacks under load or
   * moving the window to a 60 Hz monitor, preventing a 30 FPS drop).
   */
  shouldRender(now: number): boolean {
    if (this._divisor === 1) {
      if (!this.measured) {
        const previous = this.previous;
        this.previous = now;
        if (previous !== null) {
          const interval = now - previous;
          if (interval >= MIN_REFRESH_INTERVAL_MS && interval <= PAUSE_MS) {
            this.samples.push(interval);
            if (this.samples.length >= REFRESH_SAMPLES) {
              this.samples.sort((a, b) => a - b);
              const p10 = this.samples[Math.floor(this.samples.length * 0.1)];
              this._refreshHz = snapRefreshRate(1000 / p10);
              this.measured = true;
              this.samples.length = 0;
            }
          }
        }
      }
      this.lastRendered = now;
      return true;
    }
    const targetMs = (1000 / this._refreshHz) * this._divisor;
    const overdue = this.lastRendered !== null && now - this.lastRendered >= targetMs - 1.5;
    this.frameCount = (this.frameCount + 1) % this._divisor;
    if (this.frameCount === 0 || overdue) {
      this.frameCount = 0;
      this.lastRendered = now;
      return true;
    }
    return false;
  }

  /** Reset timing phase after a pause such as tab visibility restore. */
  reset(): void {
    this.previous = null;
    this.lastRendered = null;
    this.frameCount = 0;
  }
}

/** High-refresh VSync judder only matters once slow frames exceed 10 ms (<100 fps). */
const JUDDER_MIN_MS = 10;

export type AdaptiveDecision = number | "pace" | "shadows-off" | "downgrade";

/**
 * Watches a race's frame pacing, fed every rAF timestamp, and says when to back off:
 * integer VSync `"pace"` on >90 Hz displays first, then a lower pixel ratio, live
 * `"shadows-off"` relief once at the floor, or `"downgrade"` if frames stay slow.
 * It never raises the ratio, so the image does not pump.
 */
export class AdaptiveResolution {
  private previous: number | null = null;
  private resumeAt = 0;
  private windowStart = 0;
  private intervals: number[] = [];
  private slowAtFloor = 0;
  private paced = false;
  private shadowsDisabled = false;
  private finished = false;

  constructor(
    private pixelRatio: number,
    private readonly floor: number,
    private readonly canDisableShadows = false,
    private canPace = false,
  ) {}

  /** Inform the monitor whether the display supports integer frame pacing (>90 Hz). */
  setCanPace(canPace: boolean): void {
    this.canPace = canPace;
  }

  /** Synchronize the monitor when a viewport resize lowers the active pixel-ratio cap. */
  clampPixelRatio(cap: number): void {
    if (cap < this.pixelRatio) this.pixelRatio = cap;
  }

  frame(now: number): AdaptiveDecision | null {
    const previous = this.previous;
    this.previous = now;
    if (this.finished) return null;
    if (previous === null) {
      this.resumeAt = now + WARM_UP_MS;
      return null;
    }
    const interval = now - previous;
    if (interval > PAUSE_MS) {
      this.intervals.length = 0;
      this.resumeAt = Math.max(this.resumeAt, now + COOLDOWN_MS);
    }
    if (now < this.resumeAt) return null;
    if (!this.intervals.length) this.windowStart = previous;
    this.intervals.push(interval);
    if (now - this.windowStart < WINDOW_MS) return null;
    const sorted = this.intervals.sort((a, b) => a - b);
    const len = sorted.length;
    const p10 = sorted[Math.floor(len * 0.1)];
    const median = sorted[Math.floor(len / 2)];
    const p90 = sorted[Math.ceil(len * 0.9) - 1];
    this.intervals.length = 0;
    const fiftyHz = median >= 19.5 && median <= 20.8 && p10 >= 18;
    const slow = fiftyHz ? median * SLOW_MARGIN : SLOW_MS;
    const highRefreshJudder =
      this.canPace &&
      !this.paced &&
      p10 < HIGH_REFRESH_FAST_MS &&
      p90 > Math.max(JUDDER_MIN_MS, p10 * JUDDER_RATIO);
    if (p90 <= slow && !highRefreshJudder) {
      this.slowAtFloor = 0;
      return null;
    }
    if (this.canPace && !this.paced) {
      this.paced = true;
      this.resumeAt = now + COOLDOWN_MS;
      this.slowAtFloor = 0;
      return "pace";
    }
    // A 30 fps cap and a GPU running 18-25 ms under 60 Hz vsync look identical (33.3 ms).
    // Keep probing down to the floor (and live shadow relief) so a GPU just over budget
    // can unlock 60 fps; only conclude it is an external 30 fps cap once none of that moves it,
    // and never permanently downgrade a tier for a cap.
    const capped = p10 >= CAPPED_FAST_MS && median <= CAPPED_MEDIAN_MS;
    if (this.pixelRatio > this.floor) {
      this.resumeAt = now + COOLDOWN_MS;
      this.pixelRatio = Math.max(this.floor, Math.round(this.pixelRatio * STEP * 100) / 100);
      return this.pixelRatio;
    }
    if (this.canDisableShadows && !this.shadowsDisabled) {
      this.shadowsDisabled = true;
      this.resumeAt = now + COOLDOWN_MS;
      this.slowAtFloor = 0;
      return "shadows-off";
    }
    if (capped) {
      this.finished = true;
      return null;
    }
    if (++this.slowAtFloor < FLOOR_WINDOWS) return null;
    this.finished = true;
    return "downgrade";
  }
}
