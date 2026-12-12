import { beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { dailyChallenge } from "@racing/shared";
import { pool } from "./db";
import { createPlayer, RoomManager, ROOM_TTL_MS, SNAPSHOT_KEEPALIVE_MS } from "./rooms";
import { MAX_BUFFERED_BYTES } from "./transport";

vi.mock("./db", () => ({ pool: { query: vi.fn() } }));

beforeEach(() => {
  vi.mocked(pool.query)
    .mockReset()
    .mockResolvedValue({ rows: [] } as never);
});

describe("room lifecycle", () => {
  it("keeps a room registered when its only driver joins it again", () => {
    const manager = new RoomManager();
    const room = manager.create("Evening race", "hard", "stormhaven");
    const player = createPlayer("driver", {} as WebSocket);
    manager.join(player, room.id);
    manager.join(player, room.id);
    expect(manager.rooms.get(room.id)).toBe(room);
    expect(manager.list()).toEqual([
      {
        id: room.id,
        name: "Evening race",
        players: 1,
        difficulty: "hard",
        track: "stormhaven",
      },
    ]);
    expect(player.room).toBe(room);
  });

  it("keeps a driver's lap and race progress when they join the Room they are in", () => {
    const manager = new RoomManager();
    const room = manager.create("Evening race", "hard", "stormhaven");
    const player = createPlayer("driver", {} as WebSocket);
    manager.join(player, room.id);
    const timing = { ...player.timing, laps: 2, missedCheckpoints: 3 };
    player.timing = timing;
    manager.join(player, room.id);
    expect(player.timing).toBe(timing);
    expect(player.timing).toMatchObject({ laps: 2, missedCheckpoints: 3 });
  });

  it("waits for room creation before deleting the last driver's room", async () => {
    let finishInsert!: (value: never) => void;
    vi.mocked(pool.query).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInsert = resolve;
        }) as never,
    );
    const manager = new RoomManager();
    const room = manager.create("Race", "medium");
    const player = createPlayer("driver", {} as WebSocket);
    manager.join(player, room.id);
    manager.leave(player);
    await Promise.resolve();
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(manager.list()).toEqual([]);
    finishInsert({ rows: [] } as never);
    await vi.waitFor(() => expect(pool.query).toHaveBeenCalledTimes(2));
    expect(vi.mocked(pool.query).mock.calls[1][0]).toContain("DELETE FROM rooms");
  });

  it("expires after one hour and detaches every driver when closed", () => {
    const manager = new RoomManager();
    const room = manager.create("Race", "easy");
    const first = createPlayer("a", {} as WebSocket);
    const second = createPlayer("b", {} as WebSocket);
    manager.join(first, room.id);
    manager.join(second, room.id);
    expect(room.expired(room.createdAt + ROOM_TTL_MS - 1)).toBe(false);
    expect(room.expired(room.createdAt + ROOM_TTL_MS)).toBe(true);
    manager.close(room);
    expect(first.room).toBeNull();
    expect(second.room).toBeNull();
    expect(room.players.size).toBe(0);
    expect(manager.list()).toEqual([]);
  });

  it("never writes a Daily Room to the rooms table, where load() would restore it", async () => {
    const manager = new RoomManager();
    const room = manager.dailyRoom(dailyChallenge(Date.parse("2026-10-05T12:00:00Z")));
    const player = createPlayer("driver", {} as WebSocket);
    manager.join(player, room.id);
    manager.leave(player);
    await Promise.resolve();
    expect(manager.list()).toEqual([]);
    expect(pool.query).not.toHaveBeenCalled();
  });
});

function socket(bufferedAmount: number) {
  const sent: string[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    bufferedAmount,
    send: (data: string | Buffer) => sent.push(typeof data === "string" ? data : data.toString()),
  } as unknown as WebSocket;
  return { ws, sent };
}

describe("snapshot delivery", () => {
  it("skips a backlogged driver's snapshot but still delivers other messages", () => {
    const manager = new RoomManager();
    const room = manager.create("Race", "medium");
    const draining = socket(0);
    const stalled = socket(MAX_BUFFERED_BYTES + 1);
    manager.join(createPlayer("a", draining.ws), room.id);
    manager.join(createPlayer("b", stalled.ws), room.id);

    room.broadcastSnapshot(1000);
    expect(draining.sent.map((data) => JSON.parse(data))).toEqual([
      { type: "snapshot", t: 1000, players: room.snapshot() },
    ]);
    expect(stalled.sent).toEqual([]);

    room.broadcast({ type: "left" });
    expect(stalled.sent).toEqual([JSON.stringify({ type: "left" })]);
  });

  it("quantizes coordinates, rotation, speed and timestamp in snapshots", () => {
    const manager = new RoomManager();
    const room = manager.create("Race", "medium");
    const driver = createPlayer("a", socket(0).ws);
    manager.join(driver, room.id);
    driver.x = 12.3456789;
    driver.y = -0.001;
    driver.z = -210.987654;
    driver.rot = 1.5707963267;
    driver.speed = 34.56789;
    driver.stateT = 123456.789;

    const [snap] = room.snapshot();
    expect(snap.x).toBe(12.35);
    expect(snap.y).toBe(0);
    expect(Object.is(snap.y, 0)).toBe(true);
    expect(snap.z).toBe(-210.99);
    expect(snap.rot).toBe(1.571);
    expect(snap.speed).toBe(34.57);
    expect(snap.t).toBe(123457);
  });

  it("skips idle snapshot broadcasts until marked dirty or the 1 Hz keepalive elapses", () => {
    const manager = new RoomManager();
    const room = manager.create("Race", "medium");
    const client = socket(0);
    manager.join(createPlayer("a", client.ws), room.id);

    room.broadcastSnapshot(1_000);
    expect(client.sent).toHaveLength(1);

    // Idle ticks within the keepalive interval do not broadcast.
    room.broadcastSnapshot(1_050);
    room.broadcastSnapshot(1_000 + SNAPSHOT_KEEPALIVE_MS - 1);
    expect(client.sent).toHaveLength(1);

    // Keepalive fires once SNAPSHOT_KEEPALIVE_MS has elapsed.
    room.broadcastSnapshot(1_000 + SNAPSHOT_KEEPALIVE_MS);
    expect(client.sent).toHaveLength(2);

    // Marking dirty sends immediately on the very next 50 ms tick.
    room.markSnapshotDirty();
    room.broadcastSnapshot(1_000 + SNAPSHOT_KEEPALIVE_MS + 50);
    expect(client.sent).toHaveLength(3);
  });
});
