/** Keep one upload in flight while the GPU draws the next frame. */
export async function streamFrames(
  socket: WebSocket,
  frames: number,
  draw: (index: number) => Uint8Array,
  timeout = 30000,
) {
  function wait(index?: number) {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(new Error("Frame transport timed out")), timeout);
      socket.onclose = socket.onerror = () => finish(new Error("Frame transport lost"));
      if (index === undefined) socket.onopen = () => finish();
      else
        socket.onmessage = (event) => {
          if (event.data === String(index)) finish();
          else finish(new Error("Unexpected frame acknowledgment"));
        };
    });
  }
  try {
    await wait();
    const start = performance.now();
    let pixels = draw(0);
    for (let i = 0; i < frames; i++) {
      if (socket.readyState !== WebSocket.OPEN) throw new Error("Frame socket closed");
      socket.send(pixels as Uint8Array<ArrayBuffer>);
      const taken = wait(i);
      // Drawing can throw before the pending acknowledgment settles.
      try {
        if (i + 1 < frames) pixels = draw(i + 1);
      } catch (error) {
        void taken.catch(() => {});
        throw error;
      }
      await taken;
    }
    return performance.now() - start;
  } finally {
    socket.close();
  }
}
