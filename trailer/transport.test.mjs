// node --import tsx --test trailer/transport.test.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { encodeFrames } from "./encoder.mjs";
import { streamFrames } from "./src/stream.ts";

test("unknown modes fail before starting Vite or an encoder", () => {
  const result = spawnSync(process.execPath, ["render.mjs", "vidoe"], {
    cwd: import.meta.dirname,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown render mode/);
});

for (const [code, signal] of [
  [null, "SIGTERM"],
  [1, null],
  [0, null],
]) {
  test(`encoder exit ${code}/${signal}`, async () => {
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), {
      end: () => child.emit("close", code, signal),
      destroy() {},
    });
    child.kill = () => {};
    const result = encodeFrames(child, async () => 23);
    if (code === 0) assert.equal(await result, 23);
    else await assert.rejects(result, /ffmpeg stopped/);
  });
}
for (const failure of ["spawn", "stdin", "early exit"]) {
  test(failure + " interrupts a blocked page", async () => {
    const child = new EventEmitter();
    let stopped = false;
    child.kill = () => {
      stopped = true;
    };
    child.stdin = Object.assign(new EventEmitter(), { destroy() {} });
    await assert.rejects(
      encodeFrames(child, () => {
        if (failure === "early exit") child.emit("close", 0, null);
        else (failure === "spawn" ? child : child.stdin).emit("error", new Error(failure));
        return new Promise(() => {});
      }),
    );
    assert.ok(stopped);
  });
}
for (const fail of ["open", "close", "error", "first", "last", "wrong", "none"]) {
  test("frame transport: " + fail, async () => {
    let sent = 0,
      closed = false;
    const socket = {
      readyState: WebSocket.OPEN,
      send() {
        const index = sent++;
        queueMicrotask(() => {
          if ((fail === "first" && index === 0) || (fail === "last" && index === 1)) return;
          if (fail === "error") socket.onerror();
          else socket.onmessage({ data: fail === "wrong" ? "42" : String(index) });
        });
      },
      close() {
        closed = true;
      },
    };
    const result = streamFrames(socket, 2, () => new Uint8Array(4), 20);
    if (fail === "close") socket.onclose();
    else if (fail !== "open") socket.onopen();
    if (fail === "none") await result;
    else await assert.rejects(result, /timed out|lost|acknowledgment/);
    if (fail === "last" || fail === "none") assert.equal(sent, 2);
    assert.ok(closed);
  });
}
