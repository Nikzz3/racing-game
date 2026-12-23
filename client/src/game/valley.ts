import * as THREE from "three";
import { type TrackSample } from "@racing/shared";
import { noise } from "./atmosphere";
import { getMaterial } from "./models";
import type { QualityTier } from "./quality";

const WORLD = new THREE.Box3(new THREE.Vector3(-576, 0, -576), new THREE.Vector3(576, 0, 576));
const STEP_BY_TIER: Record<QualityTier, number> = { high: 6, medium: 8, low: 10 };
const VALLEY_CHUNKS = 3;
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

/** Grass with relief. Two scales of the texture, mixed by a slow third, hide that it repeats. */
function meadow(color: number, source: THREE.MeshStandardMaterial | null): THREE.Material {
  const material = new THREE.MeshStandardMaterial({
    color,
    map: source?.map ?? null,
    normalMap: source?.normalMap ?? null,
    vertexColors: true,
    roughness: 0.95,
  });
  material.normalScale.setScalar(1.3);
  if (!source?.map) return material;
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <map_fragment>",
      `float patchwork = smoothstep( 0.32, 0.62, texture2D( map, vMapUv * 0.037 ).g * 2.2 );
      vec3 turf = mix( texture2D( map, vMapUv ).rgb, texture2D( map, vMapUv.yx * 0.39 + 0.37 ).rgb, 0.2 + 0.6 * patchwork );
      diffuseColor.rgb *= turf * mix( 0.8, 1.18, patchwork );`,
    );
  };
  return material;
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
      const field = noise(x / 55, z / 55);
      const scrub = noise(x / 17, z / 11);
      const pasture = smoothstep(0.45 * field + 0.55 * scrub, 0.17, 0.83);
      const verge = 1 - smoothstep(distance, 13, 23);
      const height = smoothstep(distance, 25, 130) * (6 + 26 * noise(x / 145, z / 145) + 6 * field);
      const zHeight = height * smoothstep(edge, 0, 20);
      positions.setZ(i, zHeight);
      heights[i] = zHeight;
      uv.setXY(i, x / 5 + field, -z / 5 + scrub);
      const ci = i * 3;
      colors[ci] = 0.45 + 1.08 * pasture + 0.35 * verge;
      colors[ci + 1] = 0.67 + 0.64 * pasture;
      colors[ci + 2] = 0.74 + 0.25 * pasture;
    }
  }
  full.computeVertexNormals();
  const normals = full.getAttribute("normal");

  const source = getMaterial("leafy_grass");
  const color = !source ? 0x96945a : tier === "low" ? 0x9bd6c7 : 0x7cc98c;
  const material =
    tier === "low"
      ? new THREE.MeshLambertMaterial({ color, map: source?.map ?? null, vertexColors: true })
      : meadow(color, source);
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
  return {
    ground,
    turf: source?.map ?? null,
    heightAt,
    distances,
    bounds: bounds.clone(),
    columns,
    rows,
    step,
    darken,
  };
}
