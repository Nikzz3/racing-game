/** Only a complete stream followed by a clean encoder exit may replace a shot. */
export async function encodeFrames(encoder, stream) {
  let ended = false;
  const done = new Promise((resolve, reject) => {
    encoder.once("error", reject);
    encoder.stdin.once("error", reject);
    encoder.once("close", (code, signal) => {
      if (ended && code === 0 && !signal) resolve();
      else reject(new Error("ffmpeg stopped: " + (signal ?? code)));
    });
  });
  try {
    const ms = await Promise.race([done, stream()]);
    ended = true;
    encoder.stdin.end();
    await done;
    return ms;
  } catch (error) {
    encoder.stdin.destroy();
    encoder.kill();
    throw error;
  }
}
