/**
 * Films the real game on any build, frame by frame, so two builds can be compared.
 * See docs/rendering.md ("Comparing builds").
 *
 *   node --import tsx scripts/render-compare/capture.ts <stills|video|scene|measure> --url <client> …
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Variant } from "@racing/shared";
import { chromium, type Browser, type Page } from "@playwright/test";
import { field } from "./field";

interface Stage {
  step(count?: number): Promise<void>;
  until(ms: number): Promise<void>;
  ready(): boolean;
  race(countdownMs: number): void;
  settle(): void;
  measure(count: number): number[];
  present(): Promise<void>;
}
declare global {
  interface Window {
    __stage: Stage;
    __stageConfig: unknown;
  }
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string", multiple: true, default: ["http://127.0.0.1:5190"] },
    out: { type: "string", default: "." },
    name: { type: "string", default: "after" },
    /** high | medium | low; the game's own choice for this GPU when absent. */
    tier: { type: "string" },
    track: { type: "string", default: "sunset-ridge" },
    car: { type: "string", default: "hatchback-sports" },
    /** A Daily Challenge scene preset. */
    scene: { type: "string" },
    /** Seconds after GO to photograph (`scene`), comma separated. */
    at: { type: "string", default: "3" },
    only: { type: "string" },
    seconds: { type: "string", default: "14" },
    /** Browsers filming a part of the video each. */
    slices: { type: "string", default: "4" },
    rounds: { type: "string", default: "6" },
    size: { type: "string", default: "1920x1080" },
    headed: { type: "boolean", default: false },
  },
});
const [fullWidth, fullHeight] = values.size.split("x").map(Number);
const [width, height] = positionals[0] === "measure" ? [640, 360] : [fullWidth, fullHeight];
const FPS = 60;
const COUNTDOWN_MS = 1500;
/** When the race is called on the game's clock: past loading, the pull-back and the toasts. */
const RACE_AT_MS = 60_000;
const stage = readFileSync(join(import.meta.dirname, "stage.js"), "utf8");

const launch = () =>
  chromium.launch({
    headless: !values.headed,
    args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"],
  });

async function open(browser: Browser, url: string, scene = values.scene, motion = true) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    reducedMotion: motion ? "no-preference" : "reduce",
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => console.error(`[page] ${error.message}`));
  page.on("console", (message) => {
    if (
      message.type() === "error" ||
      message.type() === "warning" ||
      /quality/.test(message.text())
    )
      console.error(`[page ${message.type()}] ${message.text()}`);
  });
  const config = { ...field(values.track, values.car as Variant), scene };
  await page.addInitScript(`window.__stageConfig = ${JSON.stringify(config)};`);
  await page.addInitScript(
    `localStorage.setItem("racer-name", "Nova"); localStorage.setItem("racer-variant", ${JSON.stringify(values.car)});`,
  );
  if (values.tier)
    await page.addInitScript(
      `sessionStorage.setItem("racer-quality", ${JSON.stringify(JSON.stringify({ gpu: "capture", tier: values.tier }))});`,
    );
  await page.addInitScript(stage);
  await page.goto(url);
  return page;
}

/** Step the game's clock until `done`, giving real downloads and decoding time to land. */
async function until(page: Page, what: string, done: () => boolean): Promise<void> {
  const source = `window.__stage.step().then(() => Boolean((${done.toString()})()))`;
  for (let tries = 0; tries < 3000; tries++) {
    if (await page.evaluate<boolean>(source)) return;
    await new Promise((wake) => setTimeout(wake, 10));
  }
  throw new Error(`the game never reached: ${what}`);
}

async function shoot(page: Page, file: string): Promise<void> {
  await page.evaluate(() => window.__stage.present());
  await page.screenshot({ path: file, animations: "disabled" });
}

const flying = () => document.querySelector('.game-loading[data-state="flying"]') !== null;
const landed = () => document.querySelector('.game-loading[data-state="grid"]') !== null;

/** Through the intro onto the grid, as a player pressing "Drive now". */
async function toGrid(page: Page): Promise<void> {
  await until(page, "the flyover", flying);
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>(".intro-skip")!.click();
    document.querySelector<HTMLButtonElement>(".intro-drive")!.click();
  });
  await until(page, "the Room", () => window.__stage.ready());
}

async function toDaily(page: Page): Promise<void> {
  await until(page, "the Lobby", () => {
    const gone = !document.querySelector(".game-loading:not(.is-ready)");
    return gone && document.querySelector(".lobby-deck") !== null;
  });
  await page.evaluate(() => window.__stage.step(30));
  await page.evaluate(() => document.querySelector<HTMLButtonElement>(".daily-race")!.click());
  await until(page, "the Daily Room", () => window.__stage.ready());
}

async function toRace(browser: Browser, url: string): Promise<Page> {
  // Drive now reuses the Sunset Ridge flyover. Other circuits need a fresh world.
  const scene = values.scene ?? (values.track === "sunset-ridge" ? undefined : "sunset");
  const page = await open(browser, url, scene, !scene);
  await (scene ? toDaily(page) : toGrid(page));
  await page.evaluate(
    async ([at, ms]) => {
      await window.__stage.until(at);
      window.__stage.race(ms);
    },
    [RACE_AT_MS, COUNTDOWN_MS],
  );
  return page;
}

/** The four pictures: distance, materials, shadows in the race, reflections in the garage. */
async function stills(browser: Browser, url: string): Promise<void> {
  const file = (n: number) => join(values.out, `${values.name}-${n}.png`);
  const wanted = (n: number) => !values.only || values.only.split(",").includes(String(n));
  if (wanted(1) || wanted(2)) {
    const page = await open(browser, url);
    await until(page, "the flyover", flying);
    if (wanted(1)) {
      await page.evaluate(() => window.__stage.step(66));
      await shoot(page, file(1));
    }
    if (wanted(2)) {
      await until(page, "the landing", landed);
      await page.evaluate(() => window.__stage.step(20));
      await shoot(page, file(2));
    }
    await page.context().close();
  }
  if (wanted(3)) {
    const page = await toRace(browser, url);
    await page.evaluate((n) => window.__stage.step(n), (COUNTDOWN_MS / 1000 + 2.5) * FPS);
    await shoot(page, file(3));
    await page.context().close();
  }
  if (wanted(4)) {
    const page = await open(browser, url, undefined, false);
    await until(page, "the Garage", () => {
      const gone = !document.querySelector(".game-loading:not(.is-ready)");
      return gone && document.querySelector(".has-live-car") !== null;
    });
    await page.evaluate(() => window.__stage.step(120));
    await shoot(page, file(4));
    await page.context().close();
  }
}

async function scenes(browser: Browser, url: string): Promise<void> {
  const page = await toRace(browser, url);
  let elapsed = -COUNTDOWN_MS / 1000;
  for (const at of values.at.split(",").map(Number)) {
    await page.evaluate((n) => window.__stage.step(n), Math.round((at - elapsed) * FPS));
    elapsed = at;
    const label = [values.name, values.scene ?? "sunset", values.track, `${at}s`].join("-");
    await shoot(page, join(values.out, `${label}.png`));
  }
}

/** Films one slice of the race; every slice drives the whole race up to its first frame. */
async function slice(browser: Browser, url: string, from: number, to: number, file: string) {
  const page = await toRace(browser, url);
  const encoder = spawn(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "png", "-framerate", String(FPS)]
      .concat(["-i", "-", "-an", "-c:v", "libx264", "-preset", "slow", "-crf", "19"])
      .concat(["-vf", "scale=out_color_matrix=bt709:out_range=tv", "-pix_fmt", "yuv420p"])
      .concat(["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", file]),
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  await page.evaluate((n) => window.__stage.step(n), from);
  for (let i = from; i < to; i++) {
    await page.evaluate(async () => {
      await window.__stage.step();
      await window.__stage.present();
    });
    const png = await page.screenshot({ animations: "disabled" });
    if (!encoder.stdin.write(png)) await once(encoder.stdin, "drain");
  }
  encoder.stdin.end();
  const [code] = (await once(encoder, "close")) as [number];
  if (code !== 0) throw new Error(`ffmpeg exited with ${code}`);
  await page.context().close();
}

async function video(browser: Browser, url: string): Promise<void> {
  const frames = Number(values.seconds) * FPS;
  const slices = Number(values.slices);
  const cut = (i: number) => Math.round((frames * i) / slices);
  const files = Array.from({ length: slices }, (_, i) =>
    join(values.out, `.${values.name}-${i}.mp4`),
  );
  await Promise.all(files.map((file, i) => slice(browser, url, cut(i), cut(i + 1), file)));
  const list = join(values.out, `.${values.name}.txt`);
  writeFileSync(list, files.map((file) => `file '${resolve(file)}'`).join("\n"));
  const joined = spawn(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy"].concat([
      "-movflags",
      "+faststart",
      join(values.out, `${values.name}.mp4`),
    ]),
    { stdio: "inherit" },
  );
  const [code] = (await once(joined, "close")) as [number];
  if (code !== 0) throw new Error(`ffmpeg exited with ${code}`);
  for (const file of [list, ...files]) rmSync(file);
}

const quantile = (sorted: number[], q: number) => sorted[Math.floor((sorted.length - 1) * q)];

/** Every --url in turn, round after round, so a busy machine slows all of them alike. */
async function measure(): Promise<void> {
  const labels = values.name.split(",");
  const runs = await Promise.all(
    values.url.map(async (url, index) => {
      const browser = await launch();
      const page = await toRace(browser, url);
      await page.evaluate((n) => window.__stage.step(n), (COUNTDOWN_MS / 1000 + 1) * FPS);
      return { label: labels[index] ?? url, browser, page, times: [] as number[] };
    }),
  );
  // Playing up to the race in a small window saves minutes; only the measured frames are full size.
  for (const { page } of runs) {
    await page.setViewportSize({ width: fullWidth, height: fullHeight });
    await page.evaluate(() => window.__stage.present());
    await page.evaluate(() => window.__stage.step(5));
  }
  for (let round = 0; round < Number(values.rounds); round++)
    for (const run of runs)
      run.times.push(...(await run.page.evaluate(() => window.__stage.measure(30))));
  const report = runs.map(({ label, times }) => {
    const sorted = times.sort((a, b) => a - b);
    const pick = (q: number) => Number(quantile(sorted, q).toFixed(2));
    return {
      label,
      tier: values.tier,
      size: values.size,
      median: pick(0.5),
      p10: pick(0.1),
      p90: pick(0.9),
    };
  });
  console.table(report);
  writeFileSync(join(values.out, `measure-${values.tier ?? "auto"}.json`), JSON.stringify(report));
  await Promise.all(runs.map((run) => run.browser.close()));
}

mkdirSync(values.out, { recursive: true });
const command = positionals[0];
if (command === "measure") await measure();
else {
  const action = { stills, video, scene: scenes }[command];
  if (!action) throw new Error("usage: capture.ts <stills|video|scene|measure> --url <client>");
  const browser = await launch();
  try {
    await action(browser, values.url[0]);
  } finally {
    await browser.close();
  }
}
