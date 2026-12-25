/** Pixels across a car in each view: about 1.5 cm each. */
const VIEW_SIZE = 360;
const AZIMUTHS = 16;
/** A front face this close behind a back face still covers it once back faces are culled. */
const COVER_DISTANCE = 0.005;

/**
 * Looks at triangles from all around, as if both sides were drawn, and counts how many
 * pixels show each triangle's front and its back. A visible back is a hole in a
 * single-sided (backface-culled) material. Used by `optimize-glb.mjs` to turn car panels
 * outwards and by the asset tests to prove no car is see-through.
 *
 * @param corners Nine numbers per triangle, in metres.
 * @param elevations Camera heights in degrees above the horizon.
 */
export function visibleSides(
  corners: ArrayLike<number>,
  elevations: readonly number[],
): { front: Uint32Array; back: Uint32Array } {
  const triangles = corners.length / 9;
  const front = new Uint32Array(triangles);
  const back = new Uint32Array(triangles);
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < corners.length; i++) {
    low[i % 3] = Math.min(low[i % 3], corners[i]);
    high[i % 3] = Math.max(high[i % 3], corners[i]);
  }
  const center = low.map((value, axis) => (value + high[axis]) / 2);
  const radius = Math.hypot(...low.map((value, axis) => high[axis] - value)) / 2;
  const scale = VIEW_SIZE / 2 / radius;
  const pixels = VIEW_SIZE * VIEW_SIZE;
  const depth = { front: new Float32Array(pixels), back: new Float32Array(pixels) };
  const nearest = { front: new Int32Array(pixels), back: new Int32Array(pixels) };
  const x = [0, 0, 0];
  const y = [0, 0, 0];
  const z = [0, 0, 0];

  for (const elevation of elevations) {
    for (let step = 0; step < AZIMUTHS; step++) {
      const azimuth = (step / AZIMUTHS) * 2 * Math.PI;
      const [sinA, cosA] = [Math.sin(azimuth), Math.cos(azimuth)];
      const pitch = (elevation * Math.PI) / 180;
      const [sinE, cosE] = [Math.sin(pitch), Math.cos(pitch)];
      for (const side of ["front", "back"] as const) {
        depth[side].fill(-Infinity);
        nearest[side].fill(-1);
      }
      for (let triangle = 0; triangle < triangles; triangle++) {
        for (let corner = 0; corner < 3; corner++) {
          const at = triangle * 9 + corner * 3;
          const px = corners[at] - center[0];
          const py = corners[at + 1] - center[1];
          const pz = corners[at + 2] - center[2];
          const toward = px * sinA + pz * cosA;
          x[corner] = (px * cosA - pz * sinA) * scale + VIEW_SIZE / 2;
          y[corner] = (py * cosE - toward * sinE) * scale + VIEW_SIZE / 2;
          z[corner] = py * sinE + toward * cosE;
        }
        const area = (x[1] - x[0]) * (y[2] - y[0]) - (y[1] - y[0]) * (x[2] - x[0]);
        if (Math.abs(area) < 1e-9) continue;
        const sideDepth = area > 0 ? depth.front : depth.back;
        const sideNearest = area > 0 ? nearest.front : nearest.back;
        // No spreads or keyed lookups from here down: they doubled the cost of a car.
        const left = Math.max(0, Math.ceil(Math.min(x[0], x[1], x[2])));
        const bottom = Math.max(0, Math.ceil(Math.min(y[0], y[1], y[2])));
        const top = Math.min(VIEW_SIZE - 1, Math.floor(Math.max(y[0], y[1], y[2])));
        const right = Math.min(VIEW_SIZE - 1, Math.floor(Math.max(x[0], x[1], x[2])));
        for (let row = bottom; row <= top; row++) {
          for (let column = left; column <= right; column++) {
            const b = ((column - x[0]) * (y[2] - y[0]) - (row - y[0]) * (x[2] - x[0])) / area;
            const c = ((x[1] - x[0]) * (row - y[0]) - (y[1] - y[0]) * (column - x[0])) / area;
            if (b < 0 || c < 0 || b + c > 1) continue;
            const distance = z[0] + b * (z[1] - z[0]) + c * (z[2] - z[0]);
            const pixel = row * VIEW_SIZE + column;
            if (distance <= sideDepth[pixel]) continue;
            sideDepth[pixel] = distance;
            sideNearest[pixel] = triangle;
          }
        }
      }
      for (let pixel = 0; pixel < pixels; pixel++) {
        if (nearest.back[pixel] >= 0 && depth.back[pixel] > depth.front[pixel] + COVER_DISTANCE)
          back[nearest.back[pixel]]++;
        else if (nearest.front[pixel] >= 0) front[nearest.front[pixel]]++;
      }
    }
  }
  return { front, back };
}
