// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientMessage, RaceState, ServerMessage, Variant } from "@racing/shared";
import { RacingApp } from "./app";
import type { ConnectionState } from "./net";
import type { LobbyCallbacks } from "./ui/lobby";
import { LoadingScreen } from "./ui/loading-screen";

const { connect, send, loadAssets, paintGarage, setStartable, games, replays } = vi.hoisted(() => ({
  connect: vi.fn<() => Promise<void>>(),
  send: vi.fn<(message: ClientMessage) => void>(),
  loadAssets: vi.fn<() => Promise<void>>(),
  paintGarage: vi.fn<() => boolean>(),
  setStartable: vi.fn<(startable: boolean) => void>(),
  /** The messages each Game was handed, in the order it was created. */
  games: [] as ServerMessage[][],
  /** Whether each ReplayViewer opened was disposed, in the order it was opened. */
  replays: [] as { disposed: boolean }[],
}));
let lobby: LobbyCallbacks;
let selectedVariant: Variant;
let armHuman = false;
const receiveReplayFrames = vi.fn();
let reportStatus: (state: ConnectionState) => void;
let deliver: (message: ServerMessage) => void;
vi.mock("./net", async (original) => ({
  Net: class extends (await original<typeof import("./net")>()).Net {
    connect = connect;
    send = send;
    onMessage(callback: (message: ServerMessage) => void) {
      deliver = callback;
      return () => {};
    }
    onStatus(callback: (state: ConnectionState) => void) {
      reportStatus = callback;
      return () => {};
    }
  },
}));
vi.mock("./game/game", () => ({
  Game: class {
    private readonly messages: ServerMessage[] = [];
    constructor() {
      games.push(this.messages);
    }
    onMessage(message: ServerMessage) {
      this.messages.push(message);
    }
    receiveReplayFrames = receiveReplayFrames;
    setStandings() {}
    dispose() {}
  },
}));
vi.mock("./game/replay", () => ({
  ReplayViewer: class {
    private readonly state = { disposed: false };
    constructor() {
      replays.push(this.state);
    }
    dispose() {
      this.state.disposed = true;
    }
  },
}));
vi.mock("./game/models", () => ({ preloadModels: loadAssets }));
vi.mock("./ui/lobby", () => ({
  Lobby: class {
    get selectedVariant() {
      return selectedVariant;
    }
    prepareGarage = paintGarage;
    paintGarageThumbnails() {}
    setStartable = setStartable;
    saveName() {}
    get armedPacer() {
      return armHuman
        ? { kind: "replay", name: "Ana", track: "sunset-ridge", difficulty: "medium" }
        : null;
    }
    constructor(_root: HTMLElement, callbacks: LobbyCallbacks) {
      lobby = callbacks;
    }
    setConnection() {}
    setRooms() {}
    setLeaderboard() {}
    setDaily() {}
    show() {}
    hide() {}
  },
}));

/** Lets an opening ReplayViewer get past its wait for the assets. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

beforeEach(() => {
  armHuman = false;
  receiveReplayFrames.mockReset();
  selectedVariant = "hatchback-sports";
  games.length = 0;
  replays.length = 0;
  connect.mockReset();
  send.mockReset();
  setStartable.mockReset();
  loadAssets.mockReset().mockResolvedValue();
  paintGarage.mockReset().mockReturnValue(true);
});
afterEach(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  document.body.replaceChildren();
});

describe("reconnect notices", () => {
  beforeEach(() => vi.useFakeTimers());

  it("automatically retries failures with exponential backoff capped at 30 seconds", async () => {
    connect.mockRejectedValue(new Error("Server unavailable"));
    const app = new RacingApp(document.body);
    await app.start();
    for (const [index, delay] of [1000, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(connect).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(index + 2);
    }
  });

  it("resets the backoff once a reconnected server sends its welcome, not when it opens", async () => {
    connect.mockResolvedValue();
    const app = new RacingApp(document.body);
    await app.start();
    const dropAfterOpening = (): string | null | undefined => {
      reportStatus("connected");
      reportStatus("offline");
      return document.querySelector(".connect-error")?.textContent;
    };
    // A server that accepts and drops every connection keeps backing off.
    expect(dropAfterOpening()).toContain(
      "Connection lost. Reconnecting automatically in 1 seconds",
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(dropAfterOpening()).toContain("in 2 seconds");
    await vi.advanceTimersByTimeAsync(2000);
    reportStatus("connected");
    deliver({ type: "welcome", playerId: "p1", rooms: [], leaderboard: [] });
    reportStatus("offline");
    expect(document.querySelector(".connect-error")?.textContent).toContain("in 1 seconds");
  });

  it("schedules only one retry when both offline status and rejection report a failure", async () => {
    connect.mockImplementation(async () => {
      reportStatus("offline");
      throw new Error("Server unavailable");
    });
    const app = new RacingApp(document.body);
    await app.start();
    expect(document.querySelector(".connect-error")?.textContent).toContain(
      "The racing server is unavailable",
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it("lets a manual reconnect replace the scheduled retry", async () => {
    connect.mockRejectedValueOnce(new Error("Server unavailable")).mockResolvedValue();
    const app = new RacingApp(document.body);
    await app.start();
    document.querySelector<HTMLButtonElement>(".connect-error button")!.click();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".connect-error")).toBeNull();
  });

  it("ignores a failed connection superseded by a newer successful attempt", async () => {
    let failFirst!: (error: Error) => void;
    connect.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          failFirst = reject;
        }),
    );
    connect.mockResolvedValueOnce();
    const app = new RacingApp(document.body);
    const first = app.start();
    await app.start();
    failFirst(new Error("Old connection failed"));
    await first;
    expect(document.querySelector(".connect-error")).toBeNull();
  });

  it("suppresses deliberate cancellation while showing genuine connection failures", async () => {
    connect.mockRejectedValueOnce(new DOMException("Connection superseded", "AbortError"));
    const app = new RacingApp(document.body);
    await app.start();
    expect(document.querySelector(".connect-error")).toBeNull();

    connect.mockRejectedValueOnce(new Error("Server unavailable"));
    await app.start();
    expect(document.querySelector(".connect-error")?.textContent).toContain(
      "The racing server is unavailable",
    );
  });
});

describe("initial garage loading", () => {
  it("keeps the grid car for Drive now when late standings unlock the saved Garage car", async () => {
    const play = vi.spyOn(LoadingScreen.prototype, "play").mockImplementationOnce(() => {});
    try {
      new RacingApp(document.body);
      reportStatus("connected");
      await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
      const [gridCar, drive] = play.mock.calls[0];
      expect(gridCar).toBe("hatchback-sports");
      selectedVariant = "race";
      drive();
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ type: "hello", variant: gridCar }),
      );
      deliver({ type: "left" });
      send.mockClear();
      lobby.onCreate("Next room", "sunset-ridge", "medium");
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ type: "hello", variant: "race" }),
      );
    } finally {
      play.mockRestore();
    }
  });

  it("covers the lobby until assets resolve and the garage has initialized", async () => {
    let complete!: () => void;
    loadAssets.mockReturnValue(
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
    );
    new RacingApp(document.body);
    expect(document.querySelector(".game-loading")).not.toBeNull();
    expect(paintGarage).not.toHaveBeenCalled();
    complete();
    await vi.waitFor(() => expect(paintGarage).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(document.querySelector(".game-loading.is-ready")).not.toBeNull());
  });

  it("keeps recovery controls available when the garage cannot initialize", async () => {
    paintGarage.mockReturnValue(false);
    new RacingApp(document.body);
    await vi.waitFor(() =>
      expect(document.querySelector<HTMLElement>(".game-loading")?.dataset.state).toBe("error"),
    );
    expect(document.querySelector(".game-loading.is-ready")).toBeNull();
    expect(document.querySelector(".loading-status")!.textContent).toContain(
      "could not start on this device",
    );
  });

  it("defers prepareGarage behind the intro flight so Drive now never builds the garage before the race", async () => {
    const matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("matchMedia", matchMedia);
    const play = vi.spyOn(LoadingScreen.prototype, "play").mockImplementationOnce(() => {});
    const takeWorld = vi
      .spyOn(LoadingScreen.prototype, "takeWorld")
      .mockImplementationOnce(function (this: LoadingScreen) {
        this.dismiss();
        return undefined;
      });
    try {
      new RacingApp(document.body);
      reportStatus("connected");
      await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
      expect(paintGarage).not.toHaveBeenCalled();

      const [, drive] = play.mock.calls[0];
      drive();
      deliver({
        type: "joined",
        roomId: "r1",
        roomName: "Room",
        difficulty: "medium",
        track: "sunset-ridge",
      });
      await vi.waitFor(() => expect(games).toHaveLength(1));
      expect(paintGarage).not.toHaveBeenCalled();

      // Leaving the race lazily initializes the garage on return to the lobby.
      deliver({ type: "left" });
      expect(paintGarage).toHaveBeenCalledOnce();
    } finally {
      play.mockRestore();
      takeWorld.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("joining a Room mid-race", () => {
  const joined: ServerMessage = {
    type: "joined",
    roomId: "r1",
    roomName: "Room",
    difficulty: "medium",
    track: "sunset-ridge",
  };
  const race: RaceState = {
    format: "knockout",
    phase: "racing",
    laps: 2,
    goT: 1_000,
    entrants: [{ id: "a", name: "A", slot: 0, laps: 0, status: "racing" }],
  };
  const pacers: ServerMessage = { type: "racePacers", pacers: [] };

  it("does not load a lobby or previous Room reply into the rearmed human Pacer", async () => {
    new RacingApp(document.body);
    armHuman = true;
    lobby.onReplay("Ana", "sunset-ridge", "easy");
    deliver(joined);
    await vi.waitFor(() => expect(games).toHaveLength(1));
    deliver({ type: "left" });
    deliver(joined);
    await vi.waitFor(() => expect(games).toHaveLength(2));
    const ids = send.mock.calls.flatMap(([m]) => (m.type === "getReplay" ? [m.requestId] : []));
    expect(ids).toHaveLength(3);
    for (const requestId of ids)
      deliver({
        type: "replay",
        requestId,
        name: "Ana",
        track: "sunset-ridge",
        timeMs: 500,
        frames: [[0, requestId!, 0, 0, 0]],
      });
    expect(receiveReplayFrames).toHaveBeenCalledExactlyOnceWith(
      [[0, ids[2], 0, 0, 0]],
      undefined,
      "Ana",
    );
  });
  it("hands the Game the race sent while it was still loading, and forgets it on leaving", async () => {
    new RacingApp(document.body);
    deliver(joined);
    deliver(pacers);
    deliver({ type: "race", race });
    await vi.waitFor(() => expect(games).toHaveLength(1));
    expect(games[0]).toEqual([pacers, { type: "race", race }]);

    deliver({ type: "left" });
    deliver(joined);
    await vi.waitFor(() => expect(games).toHaveLength(2));
    expect(games[1]).toEqual([]);
  });
});

describe("entering a Room", () => {
  it("sends one request at a time, and only while connected", () => {
    new RacingApp(document.body);
    const create = () => lobby.onCreate("Room", "sunset-ridge", "medium");
    const requests = () => send.mock.calls.filter(([message]) => message.type === "createRoom");
    create();
    expect(requests()).toHaveLength(0);
    reportStatus("connected");
    expect(setStartable).toHaveBeenLastCalledWith(true);
    create();
    create();
    expect(requests()).toHaveLength(1);
    expect(setStartable).toHaveBeenLastCalledWith(false);
    deliver({ type: "error", message: "Room no longer exists" });
    expect(setStartable).toHaveBeenLastCalledWith(true);
    create();
    expect(requests()).toHaveLength(2);
  });
});

describe("Replays opened from the Lobby", () => {
  const replay: ServerMessage = {
    type: "replay",
    name: "Ana",
    track: "sunset-ridge",
    timeMs: 60_000,
    frames: [
      [0, 0, 0, 0, 0],
      [16, 1, 0, 0, 0],
    ],
  };

  it("open only for the Lobby's own request, not a Pacer's arriving after leaving a Room", async () => {
    new RacingApp(document.body);
    deliver({ type: "left" });
    deliver(replay);
    await settle();
    expect(replays).toHaveLength(0);
    lobby.onReplay("Ana", "sunset-ridge", "medium");
    deliver(replay);
    await settle();
    expect(replays).toHaveLength(1);
  });

  it.each([true, false])(
    "correlates crossed difficulties (older first: %s)",
    async (olderFirst) => {
      new RacingApp(document.body);
      lobby.onReplay("Ana", "sunset-ridge", "easy");
      lobby.onReplay("Ana", "sunset-ridge", "hard");
      const replies = send.mock.calls.flatMap(([req]) =>
        req.type === "getReplay" ? [{ ...replay, requestId: req.requestId }] : [],
      );
      expect(replies[0].requestId).toBeDefined();
      deliver(replies[olderFirst ? 0 : 1]);
      await settle();
      expect(replays).toHaveLength(olderFirst ? 0 : 1);
      deliver(replies[olderFirst ? 1 : 0]);
      await settle();
      expect(replays).toEqual([{ disposed: false }]);
    },
  );
  it.each(["No replay available for Ana", "Replay is temporarily unavailable"])(
    "accepts a legacy retry after %s",
    async (message) => {
      new RacingApp(document.body);
      lobby.onReplay("Ana", "sunset-ridge", "medium");
      deliver({ type: "error", message });
      lobby.onReplay("Ana", "sunset-ridge", "medium");
      deliver(replay);
      await settle();
      expect(replays).toHaveLength(1);
    },
  );
  it.each([replay, { type: "error", message: "Replay is temporarily unavailable" } as const])(
    "discards an ambiguous legacy batch across a view change, then accepts a retry after $type",
    async (first) => {
      new RacingApp(document.body);
      lobby.onReplay("Ana", "sunset-ridge", "easy");
      deliver({ type: "left" });
      lobby.onReplay("Ana", "sunset-ridge", "hard");
      deliver(first);
      deliver(replay);
      await settle();
      expect(replays).toHaveLength(0);
      lobby.onReplay("Ana", "sunset-ridge", "hard");
      deliver(replay);
      await settle();
      expect(replays).toHaveLength(1);
    },
  );
  it("keep playing when the connection drops", async () => {
    new RacingApp(document.body);
    lobby.onReplay("Ana", "sunset-ridge", "medium");
    deliver(replay);
    await settle();
    reportStatus("offline");
    expect(replays).toEqual([{ disposed: false }]);
  });
});
