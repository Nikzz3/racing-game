// Halves a Radiance .hdr light probe until it is at most `width` pixels wide.
//   node client/scripts/shrink-hdr.mjs <in.hdr> <out.hdr> <width>
import { readFileSync, writeFileSync } from "node:fs";
import { FloatType } from "three";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";

const [input, output, limit] = process.argv.slice(2);
const maxWidth = Number(limit);
if (!Number.isSafeInteger(maxWidth) || maxWidth <= 0)
  throw new Error("Width limit must be a positive integer");
const file = readFileSync(input);
const loader = new HDRLoader().setDataType(FloatType);
let { width, height, data } = loader.parse(
  file.buffer.slice(file.byteOffset, file.byteOffset + file.length),
);
while (width > maxWidth) {
  if (width % 2 || height % 2) throw new Error("Cannot halve odd HDR dimensions");
  const [w, h] = [width / 2, height / 2];
  const half = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < 3; c++) {
        const at = (dx, dy) => data[((2 * y + dy) * width + 2 * x + dx) * 4 + c];
        half[(y * w + x) * 4 + c] = (at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1)) / 4;
      }
  [width, height, data] = [w, h, half];
}

/** Shared-exponent pixels, each channel of a row run-length coded (the format's "new" RLE). */
if (width < 8 || width > 32767) throw new Error("HDR RLE width must be 8–32767 pixels");
const rows = [];
for (let y = 0; y < height; y++) {
  const planes = [0, 1, 2, 3].map(() => new Uint8Array(width));
  for (let x = 0; x < width; x++) {
    const [r, g, b] = data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3);
    const peak = Math.max(r, g, b);
    if (peak < 1e-32) continue;
    const exponent = Math.floor(Math.log2(peak)) + 1;
    const scale = 256 / 2 ** exponent;
    [r, g, b].forEach((value, c) => (planes[c][x] = Math.min(255, value * scale)));
    planes[3][x] = exponent + 128;
  }
  const row = [2, 2, width >> 8, width & 255];
  for (const plane of planes)
    for (let x = 0; x < width;) {
      let run = 1;
      while (x + run < width && run < 127 && plane[x + run] === plane[x]) run++;
      if (run > 2) row.push(128 + run, plane[x]);
      else {
        run = 1;
        while (
          x + run < width &&
          run < 128 &&
          !(plane[x + run] === plane[x + run + 1] && plane[x + run] === plane[x + run + 2])
        )
          run++;
        row.push(run, ...plane.subarray(x, x + run));
      }
      x += run;
    }
  rows.push(Buffer.from(row));
}
const header = `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`;
writeFileSync(output, Buffer.concat([Buffer.from(header), ...rows]));
