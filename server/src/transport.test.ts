import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { encodeText, MAX_QUEUED_BYTES, sendEncoded } from "./transport";

describe("sendEncoded", () => {
  it("cuts off a socket that stopped reading instead of queueing without bound", () => {
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: MAX_QUEUED_BYTES + 1,
      send: vi.fn(),
      terminate: vi.fn(),
    };
    sendEncoded(socket as unknown as WebSocket, "{}");
    expect(socket.terminate).toHaveBeenCalledOnce();
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("sends pre-encoded Buffers as text frames with a single shared error callback", () => {
    const first = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn() };
    const second = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn() };
    const buf = encodeText('{"type":"left"}');

    sendEncoded(first as unknown as WebSocket, buf);
    sendEncoded(second as unknown as WebSocket, buf);

    expect(first.send).toHaveBeenCalledWith(buf, { binary: false }, expect.any(Function));
    expect(second.send).toHaveBeenCalledWith(buf, { binary: false }, expect.any(Function));
    // Both calls share the exact same options object and module-level callback function.
    expect(first.send.mock.calls[0][1]).toBe(second.send.mock.calls[0][1]);
    expect(first.send.mock.calls[0][2]).toBe(second.send.mock.calls[0][2]);
  });
});
