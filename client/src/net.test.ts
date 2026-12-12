import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_STATE_BUFFERED_BYTES, Net } from "./net";

class BrowserSocket extends EventTarget {
  static readonly OPEN = 1;
  static instances: BrowserSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];

  constructor(readonly url: string) {
    super();
    BrowserSocket.instances.push(this);
  }

  close(): void {
    this.readyState = 2;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  message(value: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
}

beforeEach(() => {
  BrowserSocket.instances = [];
  vi.stubGlobal("WebSocket", BrowserSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("times out a stalled connection and ignores its late events", async () => {
  vi.useFakeTimers();
  const net = new Net();
  const status = vi.fn();
  const receive = vi.fn();
  net.onStatus(status);
  net.onMessage(receive);
  const rejected = vi.fn();
  void net.connect("ws://stalled").catch(rejected);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(rejected).toHaveBeenCalledWith(
    expect.objectContaining({ message: "The connection timed out." }),
  );
  expect(status.mock.calls.at(-1)).toEqual(["offline"]);
  expect(BrowserSocket.instances[0].readyState).toBe(2);
  BrowserSocket.instances[0].open();
  BrowserSocket.instances[0].message({ type: "welcome" });
  expect(status.mock.calls.at(-1)).toEqual(["offline"]);
  expect(receive).not.toHaveBeenCalled();
});

it("clears the connection deadline on success", async () => {
  vi.useFakeTimers();
  const net = new Net();
  const status = vi.fn();
  net.onStatus(status);
  const connected = net.connect("ws://server");
  BrowserSocket.instances[0].open();
  await connected;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(status.mock.calls).toEqual([["connecting"], ["connected"]]);
  expect(BrowserSocket.instances[0].readyState).toBe(1);
});

describe("WebSocket replacement", () => {
  it("ignores messages queued by the old connection after reconnecting", async () => {
    const net = new Net();
    const receive = vi.fn();
    net.onMessage(receive);
    const first = net.connect("ws://first");
    BrowserSocket.instances[0].open();
    await first;

    const second = net.connect("ws://second");
    BrowserSocket.instances[1].open();
    await second;
    BrowserSocket.instances[0].message({ type: "left" });
    BrowserSocket.instances[1].message({ type: "rooms", rooms: [] });

    expect(receive.mock.calls).toEqual([[{ type: "rooms", rooms: [] }]]);
  });

  it("does not announce connected when a superseded socket opens", async () => {
    const net = new Net();
    const status = vi.fn();
    net.onStatus(status);
    void net.connect("ws://first").catch(() => {});
    const second = net.connect("ws://second");
    BrowserSocket.instances[0].open();
    expect(status.mock.calls).toEqual([["connecting"], ["connecting"]]);
    BrowserSocket.instances[1].open();
    await second;
    expect(status.mock.calls.at(-1)).toEqual(["connected"]);
  });

  it("rejects the superseded connection with an identifiable cancellation", async () => {
    const net = new Net();
    const rejected = vi.fn();
    void net.connect("ws://first").catch(rejected);
    const second = net.connect("ws://second");
    await Promise.resolve();
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ name: "AbortError" }));
    BrowserSocket.instances[1].open();
    await second;
  });
});

describe("uplink backpressure", () => {
  const STATE = { type: "state" as const, x: 1, y: 0, z: 2, rot: 0, speed: 10 };

  it("drops superseded state updates past MAX_STATE_BUFFERED_BYTES while still delivering control messages", async () => {
    const net = new Net();
    const connected = net.connect("ws://server");
    const socket = BrowserSocket.instances[0];
    socket.open();
    await connected;

    socket.bufferedAmount = MAX_STATE_BUFFERED_BYTES;
    net.send(STATE);
    expect(socket.sent).toHaveLength(1);

    socket.bufferedAmount = MAX_STATE_BUFFERED_BYTES + 1;
    net.send(STATE);
    expect(socket.sent).toHaveLength(1);

    net.send({ type: "respawn" });
    net.send({ type: "leaveRoom" });
    expect(socket.sent.slice(1).map((raw) => JSON.parse(raw))).toEqual([
      { type: "respawn" },
      { type: "leaveRoom" },
    ]);
  });
});
