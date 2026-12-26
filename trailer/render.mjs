// Renders the trailer's shots: node render.mjs <stills|video|hud|log> [--shots a,b] [--quality 1] [--at 0,0.5,1]
import { encodeFrames } from "./encoder.mjs";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createServer } from "vite";

const root = import.meta.dirname;
const { chromium } = createRequire(resolve(root, "../e2e/package.json"))("@playwright/test");
const { WebSocketServer } = createRequire(resolve(root, "../server/package.json"))("ws");
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    shots: { type: "string" },
    quality: { type: "string", default: "1" },
    at: { type: "string", default: "0.02,0.35,0.65,0.98" },
  },
});
const mode = positionals[0] ?? "stills";
if (!["stills", "video", "hud", "log"].includes(mode))
  throw new Error("Unknown render mode: " + mode);
const quality = Number(values.quality);
const out = (...parts) => {
  const dir = resolve(root, "dist", ...parts.slice(0, -1));
  mkdirSync(dir, { recursive: true });
  return resolve(dir, parts.at(-1));
};

let encoder = null;
let received = 0;
let world = null;
// Frames travel over a WebSocket: Chrome takes a second to upload 8 MB with fetch.
const frames = new WebSocketServer({
  port: 0,
  host: "127.0.0.1",
  maxPayload: 1 << 25,
  perMessageDeflate: false,
});
frames.on("connection", (socket) => {
  const child = encoder;
  if (!child) {
    socket.close();
    return;
  }
  let index = 0;
  socket.on("error", (error) => child.stdin.destroy(error));
  socket.on("message", (pixels) => {
    if (child !== encoder || !child.stdin.writable) {
      socket.close();
      return;
    }
    child.stdin.write(pixels, (error) => {
      if (error) {
        socket.terminate();
        return;
      }
      if (++received % 8 === 0) globalThis.gc?.();
      socket.send(String(index++));
    });
  });
});
const server = await createServer({
  configFile: resolve(root, "vite.config.mjs"),
  server: { port: 5290, strictPort: false },
});
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch({
  args: ["--use-gl=angle", "--use-angle=gl-egl", "--ignore-gpu-blocklist", "--enable-gpu"],
});

const openPage = async () => {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.on("pageerror", (error) => console.error("page:", error.message));
  page.on("console", (m) => m.type() === "error" && console.error("page:", m.text()));
  await page.goto(url);
  await page.waitForFunction(() => window.film);
  await page.evaluate(() => window.film.ready);
  return page;
};

let failed = false;
try {
  let page = await openPage();
  const wanted = values.shots?.split(",");
  if (mode === "log")
    writeFileSync(
      out("log", "order.json"),
      JSON.stringify(await page.evaluate(() => window.film.list())),
    );
  const shots = (await page.evaluate(() => window.film.list())).filter(
    (s) => !wanted || wanted.includes(s.id),
  );
  for (const shot of shots) {
    if (mode === "hud" && !shot.hud) continue;
    if (mode === "hud") {
      await page.evaluate((id) => window.film.openHud(id), shot.id);
      for (let i = 0; i < shot.frames; i++) {
        await page.evaluate((f) => window.film.hud(f), i);
        await page.screenshot({
          path: out("hud", shot.id, `${String(i).padStart(4, "0")}.png`),
          omitBackground: true,
        });
      }
      console.log(`hud ${shot.id}: ${shot.frames} frames`);
      // A HUD leaves timers behind; the next one starts on a clean page.
      await page.close();
      page = await openPage();
      continue;
    }
    // Naming a shot renders it again; a plain run only fills in what is missing.
    if (mode === "video" && !wanted && existsSync(out("shots", `${shot.id}.mkv`))) continue;
    // One circuit in memory at a time.
    if (world && world !== shot.world) {
      await page.close();
      page = await openPage();
    }
    world = shot.world;
    await page.evaluate((id) => window.film.open(id), shot.id);
    if (mode === "log") {
      writeFileSync(
        out("log", `${shot.id}.json`),
        JSON.stringify(await page.evaluate(() => window.film.log())),
      );
    } else if (mode === "stills") {
      for (const [n, u] of values.at.split(",").map(Number).entries()) {
        const index = Math.min(shot.frames - 1, Math.floor(u * shot.frames));
        const image = await page.evaluate(([i, q]) => window.film.still(i, q), [index, quality]);
        writeFileSync(
          out("stills", `${shot.id}-${n}.jpg`),
          Buffer.from(image.split(",")[1], "base64"),
        );
      }
    } else {
      const file = out("shots", `${shot.id}.mkv`);
      const partial = out("shots", `partial-${shot.id}.mkv`);
      encoder = spawn(
        "ffmpeg",
        `-y -loglevel error -f rawvideo -pix_fmt rgba -s 1920x1080 -r 60 -i - -vf scale=out_color_matrix=bt709:out_range=tv,format=yuv444p -c:v libx264 -preset ultrafast -qp 6 -color_primaries bt709 -color_trc bt709 -colorspace bt709`
          .split(" ")
          .concat(partial),
        { stdio: ["pipe", "inherit", "inherit"] },
      );
      let ms;
      try {
        ms = await encodeFrames(encoder, () =>
          page.evaluate(
            ([n, q, port]) => window.film.run(n, q, port),
            [shot.frames, quality, frames.address().port],
          ),
        );
      } finally {
        encoder = null;
      }
      renameSync(partial, file);
      console.log(`${shot.id}: ${shot.frames} frames, ${(ms / shot.frames).toFixed(0)} ms/frame`);
    }
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  for (const socket of frames.clients) socket.terminate();
  frames.close();
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
