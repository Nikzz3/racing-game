import * as THREE from "three";
import { nearestCenterline, type TrackSample } from "@racing/shared";
import { noise } from "./atmosphere";
import { getMaterial } from "./models";

const STEP = 6;
const WORLD = new THREE.Box3(new THREE.Vector3(-576, 0, -576), new THREE.Vector3(576, 0, 576));

/** Leave both the driveable surface and the start stands on the physics plane. */
export function clearance(x: number, z: number, samples: TrackSample[]): number {
  const start = samples[0];
  const dx = x - start.x,
    dz = z - start.z;
  const along = dx * start.dirX + dz * start.dirZ;
  const across = -dx * start.dirZ + dz * start.dirX;
  if (Math.abs(along) < 65 && across > 10 && across < 48) return 0;
  return nearestCenterline(x, z, samples).dist;
}

/** The lobby diorama uses a cropped patch with the same road and elevations. */
export function valley(samples: TrackSample[], bounds = WORLD) {
  const center = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const columns = Math.ceil(size.x / STEP),
    rows = Math.ceil(size.z / STEP);
  const geometry = new THREE.PlaneGeometry(size.x, size.z, columns, rows);
  geometry.translate(center.x, -center.z, 0);
  const positions = geometry.getAttribute("position");
  const uv = geometry.getAttribute("uv");
  const colors = new THREE.BufferAttribute(new Float32Array(positions.count * 3), 3);
  const distances = new Float32Array(positions.count);
  const { smoothstep } = THREE.MathUtils;
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i),
      z = -positions.getY(i);
    const distance = clearance(x, z, samples);
    const edge = Math.min(x - bounds.min.x, bounds.max.x - x, z - bounds.min.z, bounds.max.z - z);
    distances[i] = edge < 10 ? 0 : distance;
    const meadow = noise(x / 55, z / 55);
    const scrub = noise(x / 17, z / 11);
    const pasture = smoothstep(0.45 * meadow + 0.55 * scrub, 0.17, 0.83);
    const verge = 1 - smoothstep(distance, 13, 23);
    const height = smoothstep(distance, 25, 130) * (6 + 26 * noise(x / 145, z / 145) + 6 * meadow);
    positions.setZ(i, height * smoothstep(edge, 0, 20));
    uv.setXY(i, x / 5 + meadow, -z / 5 + scrub);
    colors.setXYZ(
      i,
      0.45 + 1.08 * pasture + 0.35 * verge,
      0.67 + 0.64 * pasture,
      0.74 + 0.25 * pasture,
    );
  }
  geometry.setAttribute("color", colors);
  geometry.computeVertexNormals();
  const source = getMaterial("leafy_grass");
  const ground = new THREE.Mesh(
    geometry,
    new THREE.MeshLambertMaterial({
      color: source ? 0x9bd6c7 : 0x96945a,
      map: source?.map ?? null,
      vertexColors: true,
    }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.015;
  ground.receiveShadow = true;
  ground.name = "meadow";
  ground.userData.owned = true;

  // Use the same diagonal as PlaneGeometry. Props must rest on the rendered triangles.
  function heightAt(x: number, z: number): number {
    const u = ((x - bounds.min.x) * columns) / size.x,
      v = ((z - bounds.min.z) * rows) / size.z;
    const row = columns + 1;
    const left = Math.min(columns - 1, Math.floor(u));
    const top = Math.min(rows - 1, Math.floor(v));
    const i = top * row + left;
    const tx = u - left,
      tz = v - top;
    const b = positions.getZ(i + 1),
      c = positions.getZ(i + row);
    return tx + tz <= 1
      ? positions.getZ(i) * (1 - tx - tz) + b * tx + c * tz
      : positions.getZ(i + row + 1) * (tx + tz - 1) + b * (1 - tz) + c * (1 - tx);
  }
  return { ground, heightAt, distances };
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

/** A single batch of firs, denser on the outer slopes. */
export function treeline(
  terrain: ReturnType<typeof valley>,
  sun: THREE.DirectionalLight,
  low: boolean,
): THREE.Mesh {
  const positions: number[] = [],
    uvs: number[] = [],
    colors: number[] = [],
    indices: number[] = [];
  const vertices = terrain.ground.geometry.getAttribute("position");
  const shade = terrain.ground.geometry.getAttribute("color");
  const random = THREE.MathUtils.seededRandom;
  random(273);
  const color = new THREE.Color();
  const gold = new THREE.Color(0xbc8237);
  for (let i = 0; i < vertices.count; i++) {
    const gx = vertices.getX(i),
      gz = -vertices.getY(i);
    if (terrain.distances[i] < 27 || gx * gx + gz * gz > 540 ** 2) continue;
    const density = noise(gx / 74 + 7, gz / 88 - 1);
    if (random() > (density - 0.15) * (low ? 0.84 : 1.25)) continue;
    const x = gx + (random() - 0.5) * STEP,
      z = gz + (random() - 0.5) * STEP;
    const y = terrain.heightAt(x, z) - 0.3;
    const height = 4 + 11 * random() + 5 * density;
    const width = height * (0.2 + 0.12 * random());
    const t = random() * Math.PI;
    const light = 0.55 + random() * 0.8;
    color
      .setHex(0x344842)
      .lerp(gold, random() ** 5 * 0.42)
      .multiplyScalar(light);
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
    shade.setXYZ(i, shade.getX(i) * 0.3, shade.getY(i) * 0.4, shade.getZ(i) * 0.5);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  const material = new THREE.MeshBasicMaterial({
    color: new THREE.Color().lerp(sun.color, 0.35),
    vertexColors: true,
    map: (needles ??= firTexture()),
    side: THREE.DoubleSide,
    alphaTest: 0.32,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "forest";
  mesh.castShadow = sun.castShadow;
  mesh.userData.owned = true;
  return mesh;
}
