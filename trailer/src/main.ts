import "../../client/src/style.css";
import "../../client/src/ui/medals.css";
import { FPS, Reel, load } from "./film";
import { HEIGHT, WIDTH } from "./post";
import { SHOTS } from "./shots";

let reel: Reel | null = null;
/** The HUD's own timers (toasts, the Medal) run on the film's clock during its capture. */
let filmNow = 0;
let timers: { id: number; due: number; run: () => void }[] = [];
function useFilmClock(): void {
  let next = 1;
  window.setTimeout = ((run: () => void, ms = 0) => {
    timers.push({ id: next, due: filmNow + ms, run });
    return next++;
  }) as unknown as typeof window.setTimeout;
  window.clearTimeout = (id) => {
    timers = timers.filter((timer) => timer.id !== id);
  };
}

let drawHud: ((t: number) => void) | null = null;
const find = (id: string) => {
  const shot = SHOTS.find((s) => s.id === id);
  if (!shot) throw new Error(`No shot called ${id}`);
  return shot;
};

const film = {
  ready: load(),
  list: () =>
    SHOTS.map(({ id, frames, hud, world }) => ({
      id,
      frames,
      hud: Boolean(hud),
      world: JSON.stringify(world),
    })),
  open(id: string) {
    reel = new Reel(find(id));
  },
  /** Renders the whole shot, streaming each frame in order to the encoder while the next one renders. */
  async run(frames: number, quality: number, port: number) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((open) => (socket.onopen = open));
    const started = performance.now();
    let taken: Promise<unknown> = Promise.resolve();
    for (let i = 0; i < frames; i++) {
      const pixels = reel!.frame(i, quality);
      await taken;
      taken = new Promise((next) => (socket.onmessage = next));
      socket.send(pixels as Uint8Array<ArrayBuffer>);
      // Yield, so the upload runs while the GPU works on the next frame.
      await new Promise((next) => setTimeout(next, 0));
    }
    await taken;
    socket.close();
    return performance.now() - started;
  },
  still(index: number, quality: number, type = "image/jpeg"): string {
    const pixels = reel!.frame(index, quality);
    const canvas = document.createElement("canvas");
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    const image = new ImageData(new Uint8ClampedArray(pixels), WIDTH, HEIGHT);
    canvas.getContext("2d")!.putImageData(image, 0, 0);
    return canvas.toDataURL(type, 0.92);
  },
  log: () => reel!.log(),
  /** The open shot's scene, for inspecting it from the console. */
  stage: () => reel!.stage,
  openHud(id: string) {
    document.querySelector<HTMLElement>("#stage")!.hidden = true;
    const overlay = document.querySelector<HTMLElement>("#overlay")!;
    overlay.replaceChildren();
    useFilmClock();
    drawHud = find(id).hud!(overlay);
  },
  /** CSS animations are driven by the film's clock: each is pinned to its age on the timeline. */
  async hud(index: number) {
    const now = (index / FPS) * 1000;
    filmNow = now;
    for (const timer of timers.filter((t) => t.due <= now)) {
      clearTimeout(timer.id);
      timer.run();
    }
    drawHud!(index / FPS);
    for (const animation of document.getAnimations()) {
      const tagged = animation as Animation & { bornAt?: number };
      tagged.bornAt ??= now;
      animation.pause();
      animation.currentTime = now - tagged.bornAt;
    }
    await new Promise((done) => requestAnimationFrame(() => done(null)));
  },
};
declare global {
  interface Window {
    film: typeof film;
  }
}
window.film = film;
