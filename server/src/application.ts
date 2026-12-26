import { randomUUID } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import {
  dailyChallenge,
  dailyEndsAt,
  driverName,
  GRID_SIZE,
  MAX_NAME_LENGTH,
  parseClientMessage,
  type ClientMessage,
  type DailyBoard,
  type DailyChallenge,
  type LeaderboardEntry,
  type RaceFormat,
  type ServerMessage,
} from "@racing/shared";
import { dailyBoard, submitDailyLap } from "./daily";
import { bestTime, standings, topEntries } from "./leaderboard";
import { recordState, type CompletedLap } from "./lap-recording";
import { fastestReplays, getReplay, submitLap } from "./replay";
import { createPlayer, RoomManager, type Player } from "./rooms";
import { SerialQueues } from "./serial";
import { respawnTiming } from "./timing";
import { encodeText, send, sendEncoded } from "./transport";

/** ws hands text frames over as a Buffer, but its `RawData` type also admits an
 *  ArrayBuffer (whose `toString()` is "[object ArrayBuffer]") and Buffer chunks. */
function rawToString(raw: RawData): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString();
  return Buffer.isBuffer(raw) ? raw.toString() : Buffer.from(raw).toString();
}

/**
 * A socket's message budget: a client sends states every 50 ms (20/s) plus the
 * odd control message, so 100/s is five times that, and a 200-message burst
 * absorbs ten seconds of states a stalled link delivers at once. Messages past
 * the budget are dropped unread.
 */
export const MESSAGE_RATE = 100;
export const MESSAGE_BURST = 200;

/** A token bucket over `Date.now()`; true while the socket is within its budget. */
function messageBudget(): () => boolean {
  let tokens = MESSAGE_BURST;
  let refilledT = Date.now();
  return () => {
    const now = Date.now();
    // Clamped, so a clock stepping back never drains the bucket.
    tokens = Math.min(MESSAGE_BURST, tokens + (Math.max(0, now - refilledT) * MESSAGE_RATE) / 1000);
    refilledT = now;
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
}

/** Short TTL keeps connect storms coalesced while picking up out-of-band DB writes promptly. */
const LEADERBOARD_CACHE_TTL_MS = 500;

export class RacingApplication {
  readonly rooms = new RoomManager();
  private readonly players = new Set<Player>();
  // Each (track, difficulty) board compares the record and writes the lap as
  // one job, so two laps finishing together cannot both claim the record.
  private readonly boardWrites = new SerialQueues("Failed to persist completed lap");
  // Each driver's Standings go out in the order they were asked for, so an older
  // lookup can never land after, and overwrite, the one answering a newer lap.
  private readonly standingsSends = new SerialQueues("Failed to load standings");
  // Keyed by day, so each write's board is broadcast in write order.
  private readonly dailyWrites = new SerialQueues("Failed to persist daily lap");
  /**
   * Today's board as last written, so a welcome never shows an older one than
   * the broadcasts around it; tick() rolls it over at UTC midnight.
   */
  private daily: DailyBoard = { challenge: dailyChallenge(Date.now()), entries: [] };
  /** Cached all-time top entries with a short TTL and single-flight coalescing. */
  private leaderboard: LeaderboardEntry[] | null = null;
  private leaderboardAt = 0;
  private leaderboardSeq = 0;
  private leaderboardLoad: Promise<LeaderboardEntry[]> | null = null;
  /** The room list and leaderboard as last broadcast, so an unchanged one is not sent again. */
  private roomsData = "";
  private leaderboardData = "";

  async load(): Promise<void> {
    await this.rooms.load();
    const seq = ++this.leaderboardSeq;
    const [daily, leaderboard] = await Promise.all([
      dailyBoard(this.daily.challenge),
      topEntries(),
    ]);
    this.daily = daily;
    if (seq === this.leaderboardSeq) {
      this.leaderboard = leaderboard;
      this.leaderboardAt = Date.now();
      this.leaderboardLoad = null;
    }
  }

  /** Clear the cached leaderboard so the next connect refreshes from Postgres. */
  invalidateLeaderboard(): void {
    this.leaderboardSeq++;
    this.leaderboard = null;
    this.leaderboardAt = 0;
    this.leaderboardLoad = null;
  }

  private loadLeaderboard(): Promise<LeaderboardEntry[]> {
    if (this.leaderboardLoad) return this.leaderboardLoad;
    const seq = this.leaderboardSeq;
    const load = topEntries().then(
      (entries) => {
        if (this.leaderboardLoad === load) this.leaderboardLoad = null;
        if (seq === this.leaderboardSeq) {
          this.leaderboard = entries;
          this.leaderboardAt = Date.now();
          return entries;
        }
        // Superseded by a newer PB write while in flight: serve the newer cache or re-read.
        if (this.leaderboard !== null) return this.leaderboard;
        return this.loadLeaderboard();
      },
      (error) => {
        if (this.leaderboardLoad === load) this.leaderboardLoad = null;
        if (seq !== this.leaderboardSeq) return this.leaderboard ?? this.loadLeaderboard();
        throw error;
      },
    );
    this.leaderboardLoad = load;
    return load;
  }

  connect(socket: WebSocket): void {
    const player = createPlayer(randomUUID().slice(0, 8), socket);
    this.players.add(player);
    // Messages arriving before the welcome is sent are held until then.
    const pending: ClientMessage[] = [];
    let ready = false;
    const withinBudget = messageBudget();

    socket.on("message", (raw) => {
      if (!withinBudget()) return;
      try {
        const message = parseClientMessage(JSON.parse(rawToString(raw)));
        if (!message) return;
        if (ready) this.receive(player, message);
        else if (pending.length < 128) pending.push(message);
        else socket.close(1008, "Too many messages before welcome");
      } catch (error) {
        if (!(error instanceof SyntaxError))
          console.error("Failed to handle racing message:", error);
      }
    });
    socket.on("error", (error) => console.error("WebSocket error:", error));
    socket.on("close", () => {
      pending.length = 0;
      const room = this.rooms.leave(player);
      this.players.delete(player);
      if (room) this.broadcastRooms();
    });

    if (this.leaderboard !== null && Date.now() - this.leaderboardAt < LEADERBOARD_CACHE_TTL_MS) {
      if (socket.readyState === WebSocket.OPEN) {
        send(socket, {
          type: "welcome",
          playerId: player.id,
          rooms: this.rooms.list(),
          leaderboard: this.leaderboard,
          daily: this.daily,
        });
        ready = true;
      }
      return;
    }

    void this.loadLeaderboard()
      .catch((error) => {
        console.error("Failed to load welcome leaderboard:", error);
        return [];
      })
      .then((leaderboard) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        send(socket, {
          type: "welcome",
          playerId: player.id,
          rooms: this.rooms.list(),
          leaderboard,
          daily: this.daily,
        });
        ready = true;
        for (const message of pending.splice(0)) this.receive(player, message);
      })
      .catch((error) => console.error("Failed to initialize driver:", error));
  }

  tick(now = Date.now()): void {
    if (now >= dailyEndsAt(this.daily.challenge)) {
      // Open Lobbies roll over; no lap of the new day can have finished yet.
      this.daily = { challenge: dailyChallenge(now), entries: [] };
      this.broadcast({ type: "daily", board: this.daily });
    }
    let changed = false;
    for (const room of this.rooms.rooms.values()) {
      if (room.expired(now)) {
        room.broadcast({ type: "left" });
        this.rooms.close(room);
        changed = true;
      } else if (room.players.size) {
        room.updateRace(now);
        room.broadcastSnapshot(now);
      }
    }
    if (changed) this.broadcastRooms();
  }

  private receive(player: Player, message: ClientMessage): void {
    switch (message.type) {
      case "hello":
        player.name = driverName(message.name);
        player.variant = message.variant;
        player.room?.markSnapshotDirty();
        return;
      case "createRoom":
        this.join(
          player,
          this.rooms.create(message.roomName, message.difficulty, message.track).id,
        );
        return;
      case "joinRoom":
        this.join(player, message.roomId);
        return;
      case "joinDaily":
        this.join(player, this.rooms.dailyRoom(dailyChallenge(Date.now())).id, true);
        return;
      case "leaveRoom":
        if (this.rooms.leave(player)) this.broadcastRooms();
        send(player.ws, { type: "left" });
        return;
      case "respawn":
        if (player.room) {
          respawnTiming(player.timing);
          player.lapFrames = [];
          player.room.markSnapshotDirty();
        }
        return;
      case "startRace":
        void this.startRace(player, message.format).catch((error) =>
          console.error("Failed to start race:", error),
        );
        return;
      case "state": {
        const lap = recordState(player, message, Date.now());
        if (lap) this.completeLap(player, lap);
        return;
      }
      case "getReplay":
        void this.replay(player, message).catch((error) => {
          console.error("Failed to load replay:", error);
          send(player.ws, { type: "error", message: "Replay is temporarily unavailable" });
        });
        return;
      case "getStandings":
        void this.sendStandings(player, driverName(message.name), false);
        return;
    }
  }

  /**
   * Only joinDaily enters a Daily Room: a client predating it would race there
   * in its own car and scene, which on a foggy day means seeing further.
   */
  private join(player: Player, id: string, daily = false): void {
    const room =
      Boolean(this.rooms.rooms.get(id)?.daily) === daily ? this.rooms.join(player, id) : null;
    if (!room) {
      send(player.ws, { type: "error", message: "Room no longer exists" });
      return;
    }
    send(player.ws, {
      type: "joined",
      roomId: room.id,
      roomName: room.name,
      difficulty: room.difficulty,
      track: room.track.id,
      daily: room.daily,
    });
    room.sendRace(player);
    this.broadcastRooms();
  }

  private async startRace(player: Player, format: RaceFormat): Promise<void> {
    const room = player.room;
    if (!room?.canStartRace()) return;
    room.raceStarting = true;
    try {
      // Names are unique per board, so GRID_SIZE rows cover every driver's own Replay skipped.
      const replays = await fastestReplays(room.track.id, room.difficulty, GRID_SIZE).catch(
        (error) => {
          console.error("Failed to load grid Pacers:", error);
          return [];
        },
      );
      // The caller may have left, or the Room emptied or expired, while the Pacers loaded.
      if (player.room !== room || this.rooms.rooms.get(room.id) !== room) return;
      if (!room.startRace(format, replays, Date.now())) {
        send(player.ws, { type: "error", message: "A Knockout needs at least two cars" });
      }
    } finally {
      room.raceStarting = false;
    }
  }

  private async replay(
    player: Player,
    message: Extract<ClientMessage, { type: "getReplay" }>,
  ): Promise<void> {
    const name = message.name.trim().slice(0, MAX_NAME_LENGTH);
    const replay = name ? await getReplay(name, message.track, message.difficulty) : null;
    if (!replay) {
      send(player.ws, {
        type: "error",
        message: `No replay available for ${name || "this driver"}`,
      });
      return;
    }
    send(player.ws, {
      type: "replay",
      requestId: message.requestId,
      name,
      track: message.track,
      ...replay,
    });
  }

  /** Standings are background state, so a failed lookup is only logged, never shown. */
  private sendStandings(player: Player, name: string, afterLap: boolean): Promise<void> {
    return this.standingsSends.enqueue(player.id, async () => {
      if (player.ws.readyState !== WebSocket.OPEN) return;
      send(player.ws, { type: "standings", name, afterLap, standings: await standings(name) });
    });
  }

  private completeLap(player: Player, lap: CompletedLap): void {
    const { room, message } = lap;
    if (!lap.plausible) {
      console.info(
        `Implausible lap rejected: player=${message.name} track=${room.track.id}` +
          ` difficulty=${room.difficulty} lapTimeMs=${message.lapTimeMs} minLapMs=${room.minLapMs}`,
      );
      room.broadcast(message);
      return;
    }
    if (room.daily) this.submitDaily(room.daily, message.name, message.lapTimeMs);
    // The lap is broadcast only after the record comparison so isTrackRecord
    // is right; position snapshots keep flowing meanwhile.
    void this.boardWrites.enqueue(`${room.track.id}:${room.difficulty}`, async () => {
      try {
        const record = await bestTime(room.track.id, room.difficulty);
        const changed = await submitLap(
          message.name,
          room.track.id,
          room.difficulty,
          message.lapTimeMs,
          lap.frames,
          lap.variant,
        );
        if (changed) {
          message.isTrackRecord = message.lapTimeMs < (record ?? Infinity);
          // Invalidate before reading so a failed refresh retries on next connect, and
          // tag with a sequence number so an older concurrent read cannot overwrite a newer one.
          this.invalidateLeaderboard();
          const seq = this.leaderboardSeq;
          const entries = await topEntries().catch((error) => {
            console.error("Failed to refresh leaderboard after saving lap:", error);
            return null;
          });
          if (entries && seq === this.leaderboardSeq) {
            this.leaderboard = entries;
            this.leaderboardAt = Date.now();
            this.leaderboardLoad = null;
            // Most personal bests are outside every board's top entries and change nothing here.
            const data = JSON.stringify({
              type: "leaderboard",
              entries,
            } satisfies ServerMessage);
            if (data !== this.leaderboardData) {
              this.leaderboardData = data;
              this.broadcastEncoded(data);
            }
          }
        }
      } finally {
        room.broadcast(message);
      }
      // Improved or not, the client offers the Rival after every lap. Sent to the
      // driver's socket rather than the room, which they may have left by now. Not
      // awaited: the driver's own queue orders it, and the board need not wait on it.
      void this.sendStandings(player, message.name, true);
    });
  }

  /** Under the Room's own day, so a lap finishing past midnight stays with its challenge. */
  private submitDaily(challenge: DailyChallenge, name: string, timeMs: number): void {
    void this.dailyWrites.enqueue(challenge.date, async () => {
      if (!(await submitDailyLap(challenge.date, name, timeMs))) return;
      const board = await dailyBoard(challenge);
      // Lobbies that already rolled over must not fall back to the closed day.
      if (challenge.date !== this.daily.challenge.date) return;
      this.daily = board;
      this.broadcast({ type: "daily", board });
    });
  }

  private broadcast(message: ServerMessage): void {
    this.broadcastEncoded(JSON.stringify(message));
  }

  private broadcastEncoded(data: string): void {
    if (this.players.size === 0) return;
    const encoded = encodeText(data);
    for (const player of this.players) sendEncoded(player.ws, encoded);
  }

  private broadcastRooms(): void {
    const data = JSON.stringify({
      type: "rooms",
      rooms: this.rooms.list(),
    } satisfies ServerMessage);
    if (data === this.roomsData) return;
    this.roomsData = data;
    this.broadcastEncoded(data);
  }
}
