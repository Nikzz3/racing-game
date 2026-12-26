// Runs in the page before the game does (see capture.ts). It takes over every clock, the
// random numbers and the WebSocket, so a race plays out identically on every build: time
// only moves when `__stage.step()` is called, and the "server" is the script in `config`.
(() => {
  const config = window.__stageConfig;
  const FRAME_MS = 1000 / 60;
  const real = {
    now: performance.now.bind(performance),
    raf: window.requestAnimationFrame.bind(window),
  };

  let seed = 20261223;
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  let now = 1000;
  const epoch = Date.parse("2026-12-01T12:00:00Z");
  let ids = 1;
  const timers = new Map();
  let frames = new Map();
  performance.now = () => now;
  Date.now = () => epoch + Math.round(now);
  const later =
    (repeat) =>
    (callback, delay = 0, ...args) => {
      const every = Math.max(1, Number(delay) || 0);
      // Repeating timers tick on one grid, whenever loading let the game start them.
      const at = repeat ? (Math.floor(now / every) + 1) * every : now + every;
      timers.set(ids, { at, every: repeat ? every : 0, run: () => callback(...args) });
      return ids++;
    };
  const cancel = (id) => void timers.delete(id);
  window.setTimeout = later(false);
  window.setInterval = later(true);
  window.clearTimeout = window.clearInterval = cancel;
  window.requestIdleCallback = (callback) =>
    window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 1);
  window.cancelIdleCallback = cancel;
  window.requestAnimationFrame = (callback) => {
    frames.set(ids, callback);
    return ids++;
  };
  window.cancelAnimationFrame = (id) => void frames.delete(id);

  function advance(ms) {
    const end = now + ms;
    for (;;) {
      let next = null;
      for (const [id, timer] of timers)
        if (timer.at <= end && (!next || timer.at < next.timer.at)) next = { id, timer };
      if (!next) break;
      now = Math.max(now, next.timer.at);
      if (next.timer.every) next.timer.at += next.timer.every;
      else timers.delete(next.id);
      next.timer.run();
    }
    now = end;
  }

  // ---- the scripted server -------------------------------------------------
  let delivered = false;
  let socket = null;
  const challenge = {
    number: 1,
    date: "2026-12-01",
    track: config.track,
    difficulty: "medium",
    variant: config.variant,
    scene: config.scene,
  };
  let raceStart = null;
  let me = null;
  let joined = null;
  const send = (message) =>
    socket?.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  const snapshotOf = (id, name, variant, pose) => ({
    id,
    name,
    variant,
    y: 0,
    laps: 0,
    lastLapMs: null,
    bestLapMs: null,
    lapStartT: raceStart !== null && now >= raceStart ? raceStart : null,
    nextCheckpoint: 1,
    spawns: 0,
    ...pose,
  });
  const poseAt = (path, ms) => {
    const at = Math.min(Math.max(ms, 0) / FRAME_MS, path.length - 1.001);
    const i = Math.floor(at);
    const k = at - i;
    const [a, b] = [path[i], path[i + 1]];
    const turn = Math.atan2(Math.sin(b[2] - a[2]), Math.cos(b[2] - a[2]));
    return {
      x: a[0] + (b[0] - a[0]) * k,
      z: a[1] + (b[1] - a[1]) * k,
      rot: a[2] + turn * k,
      speed: a[3],
    };
  };
  function broadcast() {
    if (!joined || !me) return;
    const players = [snapshotOf("me", "Nova", config.variant, me)];
    for (const { id, name, variant, path } of config.rivals)
      players.push(
        snapshotOf(id, name, variant, {
          ...poseAt(path, raceStart === null ? 0 : now - raceStart),
          t: now,
        }),
      );
    send({ type: "snapshot", t: now, players });
  }
  class StageSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    constructor() {
      super();
      socket = this;
      window.setTimeout(() => {
        this.dispatchEvent(new Event("open"));
        const daily = config.scene ? { challenge, entries: [] } : undefined;
        send({ type: "welcome", playerId: "me", rooms: [], leaderboard: [], daily });
      });
    }
    close() {}
    send(data) {
      const message = JSON.parse(data);
      if (message.type === "state")
        me = { x: message.x, z: message.z, rot: message.rot, speed: message.speed, t: now };
      if (message.type === "createRoom" || message.type === "joinDaily") {
        joined = {
          type: "joined",
          roomId: "stage",
          roomName: "Sunset Cup",
          difficulty: "medium",
          track: config.track,
          ...(config.scene ? { daily: challenge } : {}),
        };
        window.setTimeout(() => {
          send(joined);
          delivered = true;
        });
      }
    }
  }
  window.WebSocket = StageSocket;
  window.setInterval(broadcast, 50);

  // ---- the driver: a gamepad steering for the path its own simulation drove ----
  let near = 0;
  const pad = { connected: true, mapping: "standard", axes: [0, 0], buttons: [] };
  for (let i = 0; i < 17; i++) pad.buttons.push({ pressed: false, value: 0 });
  navigator.getGamepads = () => {
    let [throttle, brake, steer] = [0, 0, 0];
    if (me && raceStart !== null && now >= raceStart) {
      const ahead = ((now - me.t) / 1000) * me.speed;
      const x = me.x + Math.sin(me.rot) * ahead;
      const z = me.z + Math.cos(me.rot) * ahead;
      const off = (i) => Math.hypot(config.own[i][0] - x, config.own[i][1] - z);
      while (near < config.own.length - 40 && off(near + 1) <= off(near)) near++;
      const aim = config.own[Math.min(near + 13, config.own.length - 1)];
      const bearing = Math.atan2(aim[0] - x, aim[1] - z) - me.rot;
      steer = Math.atan2(Math.sin(bearing), Math.cos(bearing)) * 2.5;
      steer = Math.max(-1, Math.min(1, steer));
      const pace = config.own[near + 4][3];
      throttle = me.speed < pace ? 1 : 0;
      brake = me.speed > pace + 1.5 ? 1 : 0;
    }
    pad.buttons[7].value = throttle;
    pad.buttons[6].value = brake;
    // Undo the stick's dead zone; right is positive on a stick, left in the game.
    pad.axes[0] = steer === 0 ? 0 : -Math.sign(steer) * (0.15 + 0.85 * Math.abs(steer));
    return [pad];
  };

  // ---- controls for capture.ts ---------------------------------------------
  const contexts = [];
  const original = Reflect.get(HTMLCanvasElement.prototype, "getContext");
  HTMLCanvasElement.prototype.getContext = new Proxy(original, {
    apply(getContext, canvas, args) {
      const context = Reflect.apply(getContext, canvas, args);
      if (context && args[0] === "webgl2") contexts.push({ canvas, gl: context });
      return context;
    },
  });
  const tick = () => {
    advance(FRAME_MS);
    const due = frames;
    frames = new Map();
    for (const callback of due.values()) callback(now);
  };
  // Promises and decoded images only land between tasks, as they do between real frames.
  const channel = new MessageChannel();
  const breathe = () =>
    new Promise((done) => {
      channel.port1.onmessage = () => done();
      channel.port2.postMessage(0);
    });
  const step = async (count = 1) => {
    for (let i = 0; i < count; i++) {
      tick();
      await breathe();
    }
  };
  /** Wait until the GPU has really finished, which a frame callback does not. */
  const settle = () => {
    const pixel = new Uint8Array(4);
    for (const { canvas, gl } of contexts) {
      if (!canvas.isConnected || gl.isContextLost()) continue;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    }
  };
  window.__stage = {
    step,
    /** Play on to a fixed moment, so whatever loading took no longer shows in the clouds. */
    async until(ms) {
      if (now > ms) throw new Error(`the game took until ${now} ms to load`);
      while (now + FRAME_MS <= ms) await step();
      advance(ms - now);
    },
    ready: () =>
      delivered &&
      !!document.querySelector('.race-viewport:not([aria-busy="true"]) canvas')?.isConnected,
    me: () => me,
    /** Put everyone on the grid; GO comes `countdownMs` later. */
    race(countdownMs) {
      raceStart = now + countdownMs;
      const entrant = (id, name, slot, extra) => ({
        id,
        name,
        slot,
        laps: 0,
        status: "racing",
        ...extra,
      });
      const entrants = [
        ...config.rivals.map((r) => entrant(r.id, r.name, r.slot)),
        entrant("me", "Nova", config.slot),
        ...config.pacers.map((p) => entrant(p.id, p.name, p.slot, { pacer: true })),
      ].sort((a, b) => a.slot - b.slot);
      const race = { format: "race", phase: "countdown", laps: 3, goT: raceStart, entrants };
      send({ type: "racePacers", pacers: config.pacers });
      send({ type: "race", race });
      window.setTimeout(
        () => send({ type: "race", race: { ...race, phase: "racing" } }),
        countdownMs,
      );
    },
    settle,
    /** Real milliseconds per frame, CPU and GPU, with the game's clock running at 60 fps. */
    measure(count) {
      settle();
      const times = [];
      for (let i = 0; i < count; i++) {
        const from = real.now();
        tick();
        settle();
        times.push(real.now() - from);
      }
      return times;
    },
    /** Two real frames, so the browser has put the last draw on screen. */
    present: () => new Promise((done) => real.raf(() => real.raf(() => done()))),
  };
})();
