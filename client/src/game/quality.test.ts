// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AdaptiveResolution,
  capPixelRatio,
  tierForRenderer,
  type AdaptiveDecision,
} from "./quality";

/** A WebGL context that masks RENDERER, as Chromium does, and unmasks it to `name`. */
function gpu(name: string) {
  return vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    RENDERER: 1,
    getParameter: (parameter: number) => (parameter === 1 ? "WebKit WebGL" : name),
    getExtension: (extension: string) =>
      extension === "WEBGL_debug_renderer_info" ? { UNMASKED_RENDERER_WEBGL: 2 } : null,
  } as never);
}
const load = () => import("./quality");

/** Feed frames cycling through `pattern` (ms) until `seconds`, returning every decision. */
function run(
  monitor: AdaptiveResolution,
  pattern: number[],
  seconds: number,
  clock = { now: 0 },
): AdaptiveDecision[] {
  const decisions: AdaptiveDecision[] = [];
  for (let i = 0; clock.now < seconds * 1000; i++) {
    const decision = monitor.frame(clock.now);
    if (decision !== null) decisions.push(decision);
    clock.now += pattern[i % pattern.length];
  }
  return decisions;
}

describe("tierForRenderer", () => {
  it.each([
    [
      "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
    ],
    [
      "ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)",
    ],
    ["llvmpipe (LLVM 17.0.6, 256 bits)"],
    ["ANGLE (Mesa, Vulkan 1.3.0 (lavapipe), Mesa 24.0)"],
    ["NV137 (nouveau)"],
    ["virgl (Mesa)"],
    ["SVGA3D; build: RELEASE; LLVM;"],
    ["D3D11 WARP"],
    ["ANGLE (Intel, Intel(R) HD Graphics 520 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (Intel, Intel UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
  ])("puts software rendering and legacy Intel iGPUs on low: %s", (renderer) => {
    expect(tierForRenderer(renderer)).toBe("low");
  });

  it.each([
    ["ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)"],
    ["Apple GPU"],
    [
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Laptop GPU (0x00002560) Direct3D11 vs_5_0 ps_5_0, D3D11)",
    ],
    ["ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (NVIDIA, NVIDIA Quadro T1000 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (AMD, AMD Radeon(TM) RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (AMD, AMD Radeon (TM) RX 6800 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["AMD Radeon Pro 5500M OpenGL Engine"],
    ["ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (Intel, Intel(R) Arc (TM) B580 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)"],
  ])("puts Apple and discrete GPUs on high: %s", (renderer) => {
    expect(tierForRenderer(renderer)).toBe("high");
  });

  it.each([
    ["ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (Intel, ANGLE Metal Renderer: Intel(R) Iris(TM) Plus Graphics, Unspecified Version)"],
    ["ANGLE (Intel, Intel(R) Arc(TM) Graphics (0x00007D55) Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (AMD, Radeon RX Vega Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (AMD, AMD Radeon(TM) RX Vega 10 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (NVIDIA, NVIDIA GeForce MX450 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (NVIDIA, NVIDIA GeForce 940MX Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (NVIDIA, NVIDIA GeForce GT 1030 Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["ANGLE (NVIDIA, NVIDIA GeForce 940M Direct3D11 vs_5_0 ps_5_0, D3D11)"],
    ["Mali-G78"],
    [""],
  ])("puts integrated, entry-level and unknown GPUs on medium: %s", (renderer) => {
    expect(tierForRenderer(renderer)).toBe("medium");
  });
});

describe("capPixelRatio", () => {
  const high = {
    tier: "high" as const,
    antialias: true,
    maxPixelRatio: 1.5,
    minPixelRatio: 0.85,
    shadows: true,
    anisotropy: 4,
  };
  const medium = {
    tier: "medium" as const,
    antialias: false,
    maxPixelRatio: 1.25,
    minPixelRatio: 0.75,
    shadows: true,
    anisotropy: 2,
  };

  it("caps backing-store pixels on large Retina/4K viewports", () => {
    const dprHigh = capPixelRatio(2, high, 1920, 1080);
    expect(dprHigh).toBeLessThan(1.5);
    expect(1920 * dprHigh * 1080 * dprHigh).toBeLessThanOrEqual(2_850_000);

    const dprMed = capPixelRatio(2, medium, 1920, 1080);
    expect(dprMed).toBeLessThan(1.25);
    expect(1920 * dprMed * 1080 * dprMed).toBeLessThanOrEqual(1_850_000);
  });

  it("keeps the tier maxPixelRatio on smaller viewports and ignores zero area", () => {
    expect(capPixelRatio(2, high, 1280, 720)).toBe(1.5);
    expect(capPixelRatio(1, high, 1280, 720)).toBe(1);
    expect(capPixelRatio(2, high, 0, 0)).toBe(1.5);
  });
});

describe("renderQuality", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("WebGL2RenderingContext", class {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    sessionStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reads the unmasked renderer once and caches it across loads in sessionStorage", async () => {
    const getContext = gpu("ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)");
    const { renderQuality } = await load();
    expect(renderQuality()).toMatchObject({
      tier: "high",
      antialias: true,
      shadows: true,
      maxPixelRatio: 1.5,
      minPixelRatio: 0.85,
    });
    renderQuality();
    expect(getContext).toHaveBeenCalledOnce();

    // Subsequent module load reuses cached { gpu, tier } without creating another WebGL2 context.
    vi.resetModules();
    expect((await load()).renderQuality().tier).toBe("high");
    expect(getContext).toHaveBeenCalledOnce();
  });

  it("starts later renderers, and later races this session on the same GPU, one tier lower", async () => {
    gpu("ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)");
    const first = await load();
    expect(first.renderQuality().tier).toBe("medium");
    first.downgradeQuality();
    expect(first.renderQuality()).toMatchObject({ tier: "low", shadows: false });
    first.downgradeQuality();
    expect(first.renderQuality().tier).toBe("low");

    vi.resetModules();
    expect((await load()).renderQuality().tier).toBe("low");
  });

  it("re-probes cleanly if sessionStorage holds corrupted data", async () => {
    sessionStorage.setItem("racer-quality", "{not valid json");
    const getContext = gpu(
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    );
    expect((await load()).renderQuality().tier).toBe("high");
    expect(getContext).toHaveBeenCalledOnce();
  });
});

describe("AdaptiveResolution", () => {
  it("leaves a smooth 60 fps race alone", () => {
    expect(run(new AdaptiveResolution(1.5, 0.85), [16.7], 60)).toEqual([]);
  });

  it("leaves a smooth 50 Hz display alone without downgrading", () => {
    expect(run(new AdaptiveResolution(1.5, 0.85, true), [20], 60)).toEqual([]);
  });

  it("keeps adaptive steps below a tighter pixel-ratio cap after viewport resize", () => {
    const monitor = new AdaptiveResolution(1.5, 0.75, true);
    monitor.clampPixelRatio(0.9);
    const decisions = run(monitor, [16.7, 33.3, 33.3], 10);
    expect(decisions[0]).toBe(0.77);
  });

  it("catches 51-55 fps on VRR / high-Hz displays and steps down", () => {
    const decisions = run(new AdaptiveResolution(1.5, 0.85), [18.8], 20);
    expect(decisions[0]).toBe(1.27);
  });

  it("probes a steady 30 fps cadence down to floor and shadows-off, then never downgrades", () => {
    expect(run(new AdaptiveResolution(1.5, 1, true), [33.3], 60)).toEqual([
      1.27,
      1.08,
      1,
      "shadows-off",
    ]);
  });

  it("stops adapting once a VSync-snapped 30 fps GPU breaks free to 60 fps mid-probe", () => {
    const monitor = new AdaptiveResolution(1.5, 0.85, true);
    const clock = { now: 0 };
    // Stuck at 33.3 ms for the first two steps, then hits 60 fps after stepping to 1.08.
    const first = run(monitor, [33.3], 4.5, clock);
    expect(first).toEqual([1.27, 1.08]);
    expect(run(monitor, [16.7], 20, clock)).toEqual([]);
  });

  it("recognises a jittery 30 fps cap and never gives up a tier for it", () => {
    // Energy Saver's cap with scheduling hiccups: p90 lands well above 33 ms.
    const jittery = [33.3, 33.3, 30, 36.7, 33.3, 50, 33.3, 31, 35.6, 50];
    expect(run(new AdaptiveResolution(1.5, 1), jittery, 60)).toEqual([1.27, 1.08, 1]);
    expect(run(new AdaptiveResolution(1, 1), jittery, 60)).toEqual([]);
  });

  it("steps the pixel ratio down to the floor, disables shadows live, then asks for a lower tier once", () => {
    // GPU-bound under vsync: frames alternate between one and two refreshes.
    const decisions = run(new AdaptiveResolution(1.5, 1, true), [16.7, 33.3, 33.3], 60);
    expect(decisions).toEqual([1.27, 1.08, 1, "shadows-off", "downgrade"]);
  });

  it("gives up a tier only after frames stay slow at the floor", () => {
    const monitor = new AdaptiveResolution(1, 1);
    const clock = { now: 0 };
    run(monitor, [16.7], 3.6, clock);
    // A single slow window (~1.2 s), e.g. another app busy for a moment, is not a verdict.
    expect(run(monitor, [16.7, 33.3], 4.8, clock)).toEqual([]);
    expect(run(monitor, [16.7], 8.4, clock)).toEqual([]);
    expect(run(monitor, [16.7, 33.3], 12, clock)).toEqual(["downgrade"]);
  });

  it("treats a steady cadence well below 30 fps as load", () => {
    expect(run(new AdaptiveResolution(1.25, 1), [50], 20)[0]).toBe(1.06);
  });

  it("ignores the warm-up and waits a full window before judging", () => {
    const monitor = new AdaptiveResolution(1.5, 1);
    const clock = { now: 0 };
    // Warm-up (1.2 s) straight after the first frame is shader and texture warm-up.
    expect(run(monitor, [100], 1.2, clock)).toEqual([]);
    expect(run(monitor, [16.7], 2.4, clock)).toEqual([]);
    expect(run(monitor, [16.7, 33.3, 33.3], 3.5, clock)).toEqual([]);
    expect(run(monitor, [16.7, 33.3, 33.3], 3.7, clock)).toEqual([1.27]);
  });

  it("does not count a hidden tab or a single stall as slow frames", () => {
    const monitor = new AdaptiveResolution(1.5, 1);
    const clock = { now: 0 };
    run(monitor, [16.7], 3, clock);
    clock.now += 5000;
    expect(run(monitor, [16.7], 20, clock)).toEqual([]);
  });

  it("waits out a cooldown after each step so the resize is not judged", () => {
    const decisions: [number, AdaptiveDecision][] = [];
    const monitor = new AdaptiveResolution(1.75, 1);
    for (let now = 0, i = 0; now < 25_000; now += [16.7, 33.3][i++ % 2]) {
      const decision = monitor.frame(now);
      if (decision !== null) decisions.push([now, decision]);
    }
    const times = decisions.map(([now]) => now);
    for (let i = 1; i < times.length; i++)
      expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(1700);
    expect(decisions.map(([, decision]) => decision)).toEqual([1.49, 1.27, 1.08, 1, "downgrade"]);
  });
});
