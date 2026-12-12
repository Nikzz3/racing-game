import * as THREE from "three";
import { type TrackSample } from "@racing/shared";
import { noise } from "./atmosphere";
import { getMaterial } from "./models";
import type { QualityTier } from "./quality";

const WORLD = new THREE.Box3(new THREE.Vector3(-576, 0, -576), new THREE.Vector3(576, 0, 576));
const STEP_BY_TIER: Record<QualityTier, number> = { high: 6, medium: 8, low: 10 };
const DENSITY_BY_TIER: Record<QualityTier, number> = { high: 1.25, medium: 0.9, low: 0.45 };
const VALLEY_CHUNKS = 3;
const FOREST_CELLS = 4;
const GRID_CELL = 32;
/** Terrain height, verge blend, and forest exclusion all saturate by 130 m. */
const VALLEY_MAX_CLEARANCE = 130;

interface SampleGrid {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  nx: number;
  nz: number;
  offsets: Int32Array;
  xs: Float64Array;
  zs: Float64Array;
  indices: Int32Array;
}

const sampleGrids = new WeakMap<TrackSample[], SampleGrid>();

function sampleGrid(samples: TrackSample[]): SampleGrid {
  const cached = sampleGrids.get(samples);
  if (cached) return cached;
  let minX = Infinity,
    maxX = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    const { x, z } = samples[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const nx = Math.max(1, Math.floor((maxX - minX) / GRID_CELL) + 1);
  const nz = Math.max(1, Math.floor((maxZ - minZ) / GRID_CELL) + 1);
  const cellCount = nx * nz;
  const counts = new Int32Array(cellCount);
  for (let i = 0; i < samples.length; i++) {
    const gx = Math.floor((samples[i].x - minX) / GRID_CELL);
    const gz = Math.floor((samples[i].z - minZ) / GRID_CELL);
    counts[gz * nx + gx]++;
  }
  const offsets = new Int32Array(cellCount + 1);
  for (let c = 0; c < cellCount; c++) offsets[c + 1] = offsets[c] + counts[c];
  const cursor = offsets.slice(0, cellCount);
  const xs = new Float64Array(samples.length);
  const zs = new Float64Array(samples.length);
  const indices = new Int32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const { x, z } = samples[i];
    const gx = Math.floor((x - minX) / GRID_CELL);
    const gz = Math.floor((z - minZ) / GRID_CELL);
    const slot = cursor[gz * nx + gx]++;
    xs[slot] = x;
    zs[slot] = z;
    indices[slot] = i;
  }
  const grid: SampleGrid = { minX, maxX, minZ, maxZ, nx, nz, offsets, xs, zs, indices };
  sampleGrids.set(samples, grid);
  return grid;
}

function nearestInGrid(
  samples: TrackSample[],
  grid: SampleGrid,
  x: number,
  z: number,
  maxDist: number,
  hint: number,
): { index: number; dist: number } {
  let bestIndex = -1;
  let bestD2 = maxDist < Infinity ? maxDist * maxDist : Infinity;
  if (hint >= 0 && hint < samples.length) {
    const s = samples[hint];
    const dx = x - s.x;
    const dz = z - s.z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestIndex = hint;
    }
  }
  const ax = x < grid.minX ? grid.minX - x : x > grid.maxX ? x - grid.maxX : 0;
  const az = z < grid.minZ ? grid.minZ - z : z > grid.maxZ ? z - grid.maxZ : 0;
  if (ax * ax + az * az >= bestD2) {
    return { index: bestIndex, dist: Math.sqrt(bestD2) };
  }
  if (bestD2 === Infinity) {
    const s = samples[0];
    const dx = x - s.x;
    const dz = z - s.z;
    bestD2 = dx * dx + dz * dz;
    bestIndex = 0;
  }
  const r = Math.sqrt(bestD2);
  const gx0 = Math.max(0, Math.floor((x - r - grid.minX) / GRID_CELL));
  const gx1 = Math.min(grid.nx - 1, Math.floor((x + r - grid.minX) / GRID_CELL));
  const gz0 = Math.max(0, Math.floor((z - r - grid.minZ) / GRID_CELL));
  const gz1 = Math.min(grid.nz - 1, Math.floor((z + r - grid.minZ) / GRID_CELL));
  const { nx, offsets, xs, zs, indices } = grid;
  for (let gz = gz0; gz <= gz1; gz++) {
    const rowOffset = gz * nx;
    for (let gx = gx0; gx <= gx1; gx++) {
      const cell = rowOffset + gx;
      const start = offsets[cell];
      const end = offsets[cell + 1];
      for (let k = start; k < end; k++) {
        const dx = x - xs[k];
        const dz = z - zs[k];
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestIndex = indices[k];
        }
      }
    }
  }
  return { index: bestIndex, dist: Math.sqrt(bestD2) };
}

function inStartStands(x: number, z: number, start: TrackSample): boolean {
  const dx = x - start.x,
    dz = z - start.z;
  const along = dx * start.dirX + dz * start.dirZ;
  const across = -dx * start.dirZ + dz * start.dirX;
  return Math.abs(along) < 65 && across > 10 && across < 48;
}

/** Leave both the driveable surface and the start stands on the physics plane. */
export function clearance(x: number, z: number, samples: TrackSample[]): number {
  if (samples.length === 0) return Infinity;
  if (inStartStands(x, z, samples[0])) return 0;
  return nearestInGrid(samples, sampleGrid(samples), x, z, Infinity, -1).dist;
}

interface TerrainChunk {
  c0: number;
  c1: number;
  r0: number;
  r1: number;
  colors: THREE.BufferAttribute;
}

/** The lobby diorama uses a cropped patch with the same road and elevations. */
export function valley(samples: TrackSample[], bounds = WORLD, tier: QualityTier = "high") {
  const step = STEP_BY_TIER[tier];
  const center = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const columns = Math.ceil(size.x / step),
    rows = Math.ceil(size.z / step);
  const full = new THREE.PlaneGeometry(size.x, size.z, columns, rows);
  full.translate(center.x, -center.z, 0);
  const positions = full.getAttribute("position");
  const uv = full.getAttribute("uv");
  const colors = new Float32Array(positions.count * 3);
  const heights = new Float32Array(positions.count);
  const distances = new Float32Array(positions.count);
  const { smoothstep } = THREE.MathUtils;
  const grid = samples.length > 0 ? sampleGrid(samples) : null;
  const start = samples[0];
  const stride = columns + 1;
  let rowHint = -1;
  for (let r = 0; r <= rows; r++) {
    let hint = rowHint;
    for (let c = 0; c <= columns; c++) {
      const i = r * stride + c;
      const x = positions.getX(i),
        z = -positions.getY(i);
      let distance: number;
      if (!grid) {
        distance = VALLEY_MAX_CLEARANCE;
      } else if (inStartStands(x, z, start)) {
        distance = 0;
      } else {
        const hit = nearestInGrid(samples, grid, x, z, VALLEY_MAX_CLEARANCE, hint);
        hint = hit.index;
        distance = hit.dist;
      }
      if (c === 0) rowHint = hint;
      const edge = Math.min(x - bounds.min.x, bounds.max.x - x, z - bounds.min.z, bounds.max.z - z);
      distances[i] = edge < 10 ? 0 : distance;
      const meadow = noise(x / 55, z / 55);
      const scrub = noise(x / 17, z / 11);
      const pasture = smoothstep(0.45 * meadow + 0.55 * scrub, 0.17, 0.83);
      const verge = 1 - smoothstep(distance, 13, 23);
      const height =
        smoothstep(distance, 25, 130) * (6 + 26 * noise(x / 145, z / 145) + 6 * meadow);
      const zHeight = height * smoothstep(edge, 0, 20);
      positions.setZ(i, zHeight);
      heights[i] = zHeight;
      uv.setXY(i, x / 5 + meadow, -z / 5 + scrub);
      const ci = i * 3;
      colors[ci] = 0.45 + 1.08 * pasture + 0.35 * verge;
      colors[ci + 1] = 0.67 + 0.64 * pasture;
      colors[ci + 2] = 0.74 + 0.25 * pasture;
    }
  }
  full.computeVertexNormals();
  const normals = full.getAttribute("normal");

  const source = getMaterial("leafy_grass");
  const material = new THREE.MeshLambertMaterial({
    color: source ? 0x9bd6c7 : 0x96945a,
    map: source?.map ?? null,
    vertexColors: true,
  });
  const ground = new THREE.Group();
  ground.name = "valley";
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.015;

  const chunkCols = Math.min(VALLEY_CHUNKS, columns);
  const chunkRows = Math.min(VALLEY_CHUNKS, rows);
  const colBounds = Array.from({ length: chunkCols + 1 }, (_, i) =>
    Math.round((i * columns) / chunkCols),
  );
  const rowBounds = Array.from({ length: chunkRows + 1 }, (_, i) =>
    Math.round((i * rows) / chunkRows),
  );
  const chunks: TerrainChunk[] = [];
  for (let cz = 0; cz < chunkRows; cz++) {
    const r0 = rowBounds[cz],
      r1 = rowBounds[cz + 1];
    for (let cx = 0; cx < chunkCols; cx++) {
      const c0 = colBounds[cx],
        c1 = colBounds[cx + 1];
      const localCols = c1 - c0;
      const localRows = r1 - r0;
      const localStride = localCols + 1;
      const vertexCount = localStride * (localRows + 1);
      const chunkPos = new Float32Array(vertexCount * 3);
      const chunkNorm = new Float32Array(vertexCount * 3);
      const chunkUv = new Float32Array(vertexCount * 2);
      const chunkCol = new Float32Array(vertexCount * 3);
      for (let lr = 0; lr <= localRows; lr++) {
        for (let lc = 0; lc <= localCols; lc++) {
          const src = (r0 + lr) * stride + (c0 + lc);
          const dst = lr * localStride + lc;
          const dst3 = dst * 3;
          const src3 = src * 3;
          chunkPos[dst3] = positions.getX(src);
          chunkPos[dst3 + 1] = positions.getY(src);
          chunkPos[dst3 + 2] = positions.getZ(src);
          chunkNorm[dst3] = normals.getX(src);
          chunkNorm[dst3 + 1] = normals.getY(src);
          chunkNorm[dst3 + 2] = normals.getZ(src);
          chunkUv[dst * 2] = uv.getX(src);
          chunkUv[dst * 2 + 1] = uv.getY(src);
          chunkCol[dst3] = colors[src3];
          chunkCol[dst3 + 1] = colors[src3 + 1];
          chunkCol[dst3 + 2] = colors[src3 + 2];
        }
      }
      const indexCount = localCols * localRows * 6;
      const indices =
        vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
      let k = 0;
      for (let lr = 0; lr < localRows; lr++) {
        for (let lc = 0; lc < localCols; lc++) {
          const a = lr * localStride + lc;
          const b = a + 1;
          const c = a + localStride;
          const d = c + 1;
          indices[k++] = a;
          indices[k++] = c;
          indices[k++] = b;
          indices[k++] = c;
          indices[k++] = d;
          indices[k++] = b;
        }
      }
      const geometry = new THREE.BufferGeometry();
      const colorAttr = new THREE.BufferAttribute(chunkCol, 3);
      geometry.setAttribute("position", new THREE.BufferAttribute(chunkPos, 3));
      geometry.setAttribute("normal", new THREE.BufferAttribute(chunkNorm, 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(chunkUv, 2));
      geometry.setAttribute("color", colorAttr);
      geometry.setIndex(new THREE.BufferAttribute(indices, 1));
      geometry.computeBoundingSphere();
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `meadow_${cx}_${cz}`;
      mesh.receiveShadow = true;
      mesh.userData.owned = true;
      ground.add(mesh);
      chunks.push({ c0, c1, r0, r1, colors: colorAttr });
    }
  }
  full.dispose();

  function darken(col: number, row: number): void {
    for (const chunk of chunks) {
      if (col < chunk.c0 || col > chunk.c1 || row < chunk.r0 || row > chunk.r1) continue;
      const local = (row - chunk.r0) * (chunk.c1 - chunk.c0 + 1) + (col - chunk.c0);
      const attr = chunk.colors;
      attr.setXYZ(local, attr.getX(local) * 0.3, attr.getY(local) * 0.4, attr.getZ(local) * 0.5);
      attr.needsUpdate = true;
    }
  }

  // Use the same diagonal as PlaneGeometry. Props must rest on the rendered triangles.
  function heightAt(x: number, z: number): number {
    const u = ((x - bounds.min.x) * columns) / size.x,
      v = ((z - bounds.min.z) * rows) / size.z;
    const left = THREE.MathUtils.clamp(Math.floor(u), 0, columns - 1);
    const top = THREE.MathUtils.clamp(Math.floor(v), 0, rows - 1);
    const i = top * stride + left;
    const tx = u - left,
      tz = v - top;
    const b = heights[i + 1],
      c = heights[i + stride];
    return tx + tz <= 1
      ? heights[i] * (1 - tx - tz) + b * tx + c * tz
      : heights[i + stride + 1] * (tx + tz - 1) + b * (1 - tz) + c * (1 - tx);
  }
  return { ground, heightAt, distances, bounds: bounds.clone(), columns, rows, step, darken };
}

/** Needle clusters and drooping boughs cut into two intersecting planes per fir. */
function firTexture(): THREE.DataTexture {
  const pixels = new Uint8Array(128 * 256 * 4).fill(155);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0;
  const random = THREE.MathUtils.seededRandom;
  random(617);
  const brush = (x: number, y: number, r: number, light: number) => {
    for (let i = Math.floor(x - r); i <= x + r; i++)
      for (let j = Math.floor(y - r); j <= y + r; j++) {
        if (i < 0 || i >= 128 || j < 0 || j >= 256) continue;
        const p = (j * 128 + i) * 4;
        pixels[p] = pixels[p + 1] = pixels[p + 2] = Math.min(255, light);
        pixels[p + 3] = 255;
      }
  };
  for (let y = 0; y < 254; y++) brush(64, y, 1.8 - y / 155, 70);
  for (let y = 39; y < 254; y += 1.08) {
    const side = random() > 0.5 ? 1 : -1;
    const width = (0.22 + 0.78 * random()) * (2 + 63 * Math.pow(1 - y / 255, 0.94));
    const slope = 0.15 + random() * 0.31;
    const bright = 75 + random() * 120;
    for (let i = 0; i < width; i += 0.6) {
      const x = 64 + side * i;
      const v = y - slope * i + 0.006 * i * i;
      const length = (2 + random() * 12) * (1 - i / width);
      for (let j = 0; j <= length; j++) {
        brush(
          x + side * j * 0.6,
          v - j + random() * 3,
          0.6,
          bright * (1.18 + random() * 0.45 - j * 0.07),
        );
      }
    }
  }
  const texture = new THREE.DataTexture(pixels, 128, 256);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

let needles: THREE.DataTexture | undefined;

interface ForestCell {
  positions: number[];
  uvs: number[];
  colors: number[];
  indices: number[];
}

/** Spatially chunked firs, denser on the outer slopes; shadows stay off since forest AO is baked. */
export function treeline(
  terrain: ReturnType<typeof valley>,
  sun: THREE.DirectionalLight,
  quality: QualityTier | boolean = "high",
): THREE.Group {
  const tier: QualityTier = typeof quality === "boolean" ? (quality ? "low" : "high") : quality;
  const densityScale = DENSITY_BY_TIER[tier];
  const { bounds, columns, rows, step } = terrain;
  const sizeX = bounds.max.x - bounds.min.x;
  const sizeZ = bounds.max.z - bounds.min.z;
  const stride = columns + 1;
  const cells = new Map<number, ForestCell>();
  const random = THREE.MathUtils.seededRandom;
  random(273);
  const color = new THREE.Color();
  const gold = new THREE.Color(0xbc8237);
  for (let row = 0; row <= rows; row++) {
    const gz = bounds.min.z + (row * sizeZ) / rows;
    for (let col = 0; col <= columns; col++) {
      const i = row * stride + col;
      const gx = bounds.min.x + (col * sizeX) / columns;
      if (terrain.distances[i] < 27 || gx * gx + gz * gz > 540 ** 2) continue;
      const density = noise(gx / 74 + 7, gz / 88 - 1);
      if (random() > (density - 0.15) * densityScale) continue;
      const x = gx + (random() - 0.5) * step,
        z = gz + (random() - 0.5) * step;
      const y = terrain.heightAt(x, z) - 0.3;
      const height = 4 + 11 * random() + 5 * density;
      const width = height * (0.2 + 0.12 * random());
      const t = random() * Math.PI;
      const light = 0.55 + random() * 0.8;
      color
        .setHex(0x344842)
        .lerp(gold, random() ** 5 * 0.42)
        .multiplyScalar(light);
      const cellX = THREE.MathUtils.clamp(
        Math.floor(((x - bounds.min.x) / Math.max(sizeX, 1)) * FOREST_CELLS),
        0,
        FOREST_CELLS - 1,
      );
      const cellZ = THREE.MathUtils.clamp(
        Math.floor(((z - bounds.min.z) / Math.max(sizeZ, 1)) * FOREST_CELLS),
        0,
        FOREST_CELLS - 1,
      );
      const cellKey = cellZ * FOREST_CELLS + cellX;
      let cell = cells.get(cellKey);
      if (!cell) {
        cell = { positions: [], uvs: [], colors: [], indices: [] };
        cells.set(cellKey, cell);
      }
      const { positions, uvs, colors, indices } = cell;
      for (let side = 0; side < 2; side++) {
        const angle = t + (side * Math.PI) / 2;
        const dx = Math.cos(angle) * width,
          dz = Math.sin(angle) * width;
        const first = positions.length / 3;
        positions.push(
          x - dx,
          y,
          z - dz,
          x + dx,
          y,
          z + dz,
          x - dx,
          y + height,
          z - dz,
          x + dx,
          y + height,
          z + dz,
        );
        uvs.push(0, 0, 1, 0, 0, 1, 1, 1);
        for (const brightness of [0.23, 0.23, 1.6, 1.6])
          colors.push(color.r * brightness, color.g * brightness, color.b * brightness);
        indices.push(first, first + 1, first + 2, first + 1, first + 3, first + 2);
      }
      terrain.darken(col, row);
    }
  }
  const material = new THREE.MeshBasicMaterial({
    color: new THREE.Color().lerp(sun.color, 0.35),
    vertexColors: true,
    map: (needles ??= firTexture()),
    side: THREE.DoubleSide,
    alphaTest: 0.32,
  });
  const forest = new THREE.Group();
  forest.name = "forest";
  for (const [key, cell] of cells) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(cell.positions, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(cell.uvs, 2));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(cell.colors, 3));
    geometry.setIndex(cell.indices);
    geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `forest_${key % FOREST_CELLS}_${Math.floor(key / FOREST_CELLS)}`;
    mesh.castShadow = false;
    mesh.userData.owned = true;
    forest.add(mesh);
  }
  return forest;
}
