import type { ClientMessage, ServerMessage } from "@racing/shared";
export type ConnectionState = "connected" | "connecting" | "offline";

/** Drop superseded 20 Hz state updates once the uplink queue exceeds 16 KB. */
export const MAX_STATE_BUFFERED_BYTES = 16_384;

export class Net {
  private replaySequence = 0;
  private currentReplay: { key: string; id: number } | null = null;
  // Old servers omit IDs. Discard the entire overlapping batch if its replies
  // cannot be distinguished, including requests made by a previous view.
  private readonly pendingReplays = new Map<string, number>();
  private outstandingReplays = 0;
  requestReplay(request: Extract<ClientMessage, { type: "getReplay" }>): void {
    const key = request.track + ":" + request.name;
    const id = ++this.replaySequence;
    this.currentReplay = { key, id };
    this.outstandingReplays++;
    this.pendingReplays.set(key, (this.pendingReplays.get(key) ?? 0) + 1);
    this.send({ ...request, requestId: id });
  }
  cancelReplay(): void {
    this.currentReplay = null;
  }
  replayError(message: string): void {
    // Legacy errors identify neither the request nor the track. Keep ambiguous
    // keys until all replies have arrived, then allow a fresh untagged retry.
    if (
      message === "Replay is temporarily unavailable" ||
      message.startsWith("No replay available for ")
    )
      this.finishReplay();
  }
  private finishReplay(): void {
    if (this.outstandingReplays > 0 && --this.outstandingReplays === 0) {
      this.pendingReplays.clear();
      this.cancelReplay();
    }
  }
  acceptReplay(reply: Extract<ServerMessage, { type: "replay" }>): boolean {
    const key = reply.track + ":" + reply.name;
    const count = this.pendingReplays.get(key) ?? 0;
    if (!count) return false;
    const current = this.currentReplay;
    if (count > 1) this.pendingReplays.set(key, count - 1);
    else this.pendingReplays.delete(key);
    this.finishReplay();
    if (current?.key !== key) return false;
    if (reply.requestId !== undefined && reply.requestId !== current.id) return false;
    this.currentReplay = null;
    return reply.requestId !== undefined || count === 1;
  }
  private socket: WebSocket | null = null;
  private cancelConnection: (() => void) | null = null;
  private readonly messages = new Set<(message: ServerMessage) => void>();
  private readonly statuses = new Set<(state: ConnectionState) => void>();
  private status(state: ConnectionState): void {
    this.statuses.forEach((callback) => callback(state));
  }
  connect(url: string): Promise<void> {
    this.cancelConnection?.();
    this.cancelReplay();
    this.outstandingReplays = 0;
    this.pendingReplays.clear();
    const previous = this.socket;
    this.socket = null;
    previous?.close();
    this.status("connecting");
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this.socket = socket;
      let settled = false;
      const timeout = setTimeout(() => fail(new Error("The connection timed out.")), 10_000);
      const settle = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.cancelConnection === cancel) this.cancelConnection = null;
        if (error) reject(error);
        else resolve();
      };
      const cancel = (): void => settle(new DOMException("Connection superseded", "AbortError"));
      const fail = (error: Error): void => {
        if (this.socket !== socket) return;
        this.socket = null;
        settle(error);
        socket.close();
        this.status("offline");
      };
      this.cancelConnection = cancel;
      socket.addEventListener("open", () => {
        if (this.socket !== socket) return;
        settle();
        this.status("connected");
      });
      socket.addEventListener("error", () => {
        fail(new Error("The racing server is unavailable."));
      });
      socket.addEventListener("close", () => {
        fail(new Error("The connection closed."));
      });
      socket.addEventListener("message", (event) => {
        if (this.socket !== socket || typeof event.data !== "string") return;
        let data: unknown;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        if (typeof (data as { type?: unknown })?.type !== "string") return;
        for (const callback of this.messages) callback(data as ServerMessage);
      });
    });
  }
  send(message: ClientMessage): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    if (message.type === "state" && this.socket.bufferedAmount > MAX_STATE_BUFFERED_BYTES) return;
    this.socket.send(JSON.stringify(message));
  }
  onMessage(callback: (message: ServerMessage) => void): () => void {
    this.messages.add(callback);
    return () => this.messages.delete(callback);
  }
  onStatus(callback: (state: ConnectionState) => void): () => void {
    this.statuses.add(callback);
    return () => this.statuses.delete(callback);
  }
}
