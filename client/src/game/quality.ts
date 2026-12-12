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
/** Under a 30 fps cap (Chrome's Energy Saver) the typical frame takes two refreshes... */
const CAPPED_MEDIAN_MS = 36;
/** ...and hardly any frame is faster, however much the timing jitters. */
const CAPPED_FAST_MS = 28;
const STEP = 0.85;
/** Giving up a tier lasts across races, so it takes this many slow windows in a row at the floor. */
const FLOOR_WINDOWS = 2;

export type AdaptiveDecision = number | "shadows-off" | "downgrade";

/**
 * Watches a race's frame pacing, fed every rAF timestamp, and says when to draw
 * fewer pixels: a lower pixel ratio, live "shadows-off" relief once at the floor,
 * or "downgrade" if frames stay slow. It never raises the ratio, so the image does not pump.
 */
export class AdaptiveResolution {
  private previous: number | null = null;
  private resumeAt = 0;
  private windowStart = 0;
  private intervals: number[] = [];
  private slowAtFloor = 0;
  private shadowsDisabled = false;
  private finished = false;

  constructor(
    private pixelRatio: number,
    private readonly floor: number,
    private readonly canDisableShadows = false,
  ) {}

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
    const fiftyHz = p10 >= 19.5 && p10 <= 20.8;
    const slow = fiftyHz ? p10 * SLOW_MARGIN : SLOW_MS;
    if (p90 <= slow) {
      this.slowAtFloor = 0;
      return null;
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
