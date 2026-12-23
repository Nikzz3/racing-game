import * as THREE from "three";
import { noise } from "./atmosphere";
import type { QualityTier } from "./quality";
import { translucent } from "./surfaces";
import type { valley } from "./valley";

const DENSITY_BY_TIER: Record<QualityTier, number> = { high: 1.25, medium: 0.9, low: 0.45 };
const FOREST_CELLS = 4;
/** Firs this close to the centreline (m) grow boughs; the driver never gets nearer to the rest. */
const BOUGH_REACH: Record<QualityTier, number> = { high: 105, medium: 45, low: 0 };
/** Within this distance (m) a fir grows its full number of boughs. */
const FULL_BOUGHS = 42;
const TEXTURE_HEIGHT = 256;

/** A whole fir, for the two crossed planes; `boughs` adds one bough seen from above beside it. */
function firTexture(boughs: boolean): THREE.DataTexture {
  const columns = boughs ? 256 : 128;
  const pixels = new Uint8Array(columns * TEXTURE_HEIGHT * 4).fill(155);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0;
  const random = THREE.MathUtils.seededRandom;
  random(617);
  let left = 0;
  const brush = (x: number, y: number, r: number, light: number) => {
    for (let i = Math.floor(x - r); i <= x + r; i++)
      for (let j = Math.floor(y - r); j <= y + r; j++) {
        if (i < 0 || i >= 128 || j < 0 || j >= 256) continue;
        const p = (j * columns + left + i) * 4;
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
  left = 128;
  for (let y = 0; boughs && y < 246; y++) brush(64, y, 1.7 - y / 200, 62);
  for (let y = 10; boughs && y < 244; y += 8.5) {
    const reach = 58 * Math.sin(Math.PI * Math.min(1, 0.2 + (0.8 * y) / 255)) ** 0.75;
    for (const side of [-1, 1]) {
      const from = y + random() * 4;
      const twig = reach * (0.62 + 0.38 * random());
      const lean = 0.55 + random() * 0.5;
      for (let i = 0; i < twig; i += 1.5) {
        const x = 64 + side * i,
          v = from + i * lean;
        const light = 88 + random() * 80 + i * 0.9;
        const needle = 2 + 4.5 * (1 - i / twig) * (0.6 + 0.4 * random());
        brush(x, v, 0.6, 72);
        brush(x + side, v + lean, 0.5, 72);
        for (let j = 1; j < needle; j++) {
          brush(x + side * j * 0.25, v + j, 0.4, light);
          brush(x + side * j * 0.9, v - j * 0.45, 0.4, light * 0.84);
        }
      }
    }
  }
  const texture = new THREE.DataTexture(pixels, columns, TEXTURE_HEIGHT);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

const needleMaps = new Map<boolean, THREE.DataTexture>();

class ForestCell {
  /** `span` is the share of the texture's width one card covers. */
  constructor(private readonly span: number) {}
  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly uvs: number[] = [];
  private readonly colors: number[] = [];
  private readonly indices: number[] = [];

  /** A card from `a`-`b` at its foot to `c`-`d` at its tip, lit as part of a round tree. */
  card(corners: number[][], normals: number[][], u: number, shades: number[], color: THREE.Color) {
    const first = this.positions.length / 3;
    corners.forEach((corner, i) => {
      this.positions.push(...corner);
      this.normals.push(...normals[i]);
      this.uvs.push(u + (i % 2) * this.span, i >> 1);
      const shade = shades[i];
      this.colors.push(color.r * shade, color.g * shade, color.b * shade);
    });
    this.indices.push(first, first + 1, first + 2, first + 1, first + 3, first + 2);
  }

  geometry(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(this.normals, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(this.uvs, 2));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(this.colors, 3));
    geometry.setIndex(this.indices);
    geometry.computeBoundingSphere();
    return geometry;
  }
}

interface Fir {
  x: number;
  y: number;
  z: number;
  height: number;
  width: number;
  turn: number;
  color: THREE.Color;
}

/** `foot` and `crown` are the painted shade; unlit planes need much more of it. */
function growPlanes(cell: ForestCell, fir: Fir, foot: number, crown: number): void {
  const { x, y, z, height, width, turn, color } = fir;
  const shades = [foot, foot, crown, crown];
  for (let side = 0; side < 2; side++) {
    const angle = turn + (side * Math.PI) / 2;
    const cos = Math.cos(angle),
      sin = Math.sin(angle);
    const dx = cos * width,
      dz = sin * width;
    const near = [-cos * 0.86, 0.5, -sin * 0.86],
      far = [cos * 0.86, 0.5, sin * 0.86];
    cell.card(
      [
        [x - dx, y, z - dz],
        [x + dx, y, z + dz],
        [x - dx, y + height, z - dz],
        [x + dx, y + height, z + dz],
      ],
      [near, far, near, far],
      0,
      shades,
      color,
    );
  }
}

/** Whorls of drooping boughs around the trunk, so a fir by the road has depth and a crown. */
function growBoughs(cell: ForestCell, fir: Fir, near: boolean): void {
  const { x, y, z, height, width, turn, color } = fir;
  const whorls = Math.round(near ? 6 + height / 2 : 5 + height / 3);
  for (let whorl = 0; whorl < whorls; whorl++) {
    const up = 0.13 + (0.8 * whorl) / whorls;
    const reach = width * 1.12 * (1 - up) ** 0.86 + 0.12;
    const count = (whorl > whorls * 0.7 ? 5 : 9) - (near ? 0 : 3);
    for (let i = 0; i < count; i++) {
      const wild = noise(x * 3.1 + whorl * 7.7, z * 2.3 + i * 3.9);
      const angle = turn * 5 + whorl * 1.9 + ((i + wild * 0.7) / count) * 2 * Math.PI;
      const cos = Math.cos(angle),
        sin = Math.sin(angle);
      const length = reach * (0.78 + 0.4 * wild),
        half = length * (near ? 0.3 : 0.42);
      const root = y + height * up + length * 0.12,
        tip = root - length * (0.34 + 0.2 * wild);
      const lift = [cos * 0.55, 0.84, sin * 0.55];
      const shade = 0.55 + 0.7 * up;
      cell.card(
        [
          [x - sin * half, root, z + cos * half],
          [x + sin * half, root, z - cos * half],
          [x + cos * length - sin * half, tip, z + sin * length + cos * half],
          [x + cos * length + sin * half, tip, z + sin * length - cos * half],
        ],
        [lift, lift, lift, lift],
        0.5,
        [shade * 0.42, shade * 0.42, shade * 1.25, shade * 1.25],
        color,
      );
    }
  }
}

/** Needles lit by the sun and sky, glowing where the low sun stands behind them. */
function litNeedles(map: THREE.Texture): THREE.Material {
  const material = new THREE.MeshStandardMaterial({
    map,
    vertexColors: true,
    side: THREE.DoubleSide,
    alphaTest: 0.32,
    roughness: 0.82,
  });
  // Boughs are too ragged to show a finely filtered shadow (sunlight.ts).
  Object.assign(material, { defines: { STANDARD: "", FOLIAGE: 1 } });
  // The cards stand for a round tree: both faces keep the normal of its outside.
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <normal_fragment_begin>",
        "#include <normal_fragment_begin>\nnormal = normalize( vNormal );",
      )
      // Needles finer than a pixel would fuse into a leaf. Let each frame keep another share of
      // them instead; temporal anti-aliasing turns that into see-through boughs.
      .replace(
        "#include <alphatest_fragment>",
        `#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS == 2
          if ( diffuseColor.a < 0.3 + 0.55 * sunNoise() ) discard;
          diffuseColor.a = 1.0;
        #else
          #include <alphatest_fragment>
        #endif`,
      );
    translucent(shader, 0.7);
  };
  return material;
}

/**
 * Spatially chunked firs, denser on the outer slopes. On the low tier they are unlit cards
 * with their shade painted on; above it they take the sun, and shade the circuit.
 */
export function treeline(
  terrain: ReturnType<typeof valley>,
  sun: THREE.DirectionalLight,
  quality: QualityTier | boolean = "high",
): THREE.Group {
  const tier: QualityTier = typeof quality === "boolean" ? (quality ? "low" : "high") : quality;
  const lit = tier !== "low";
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
        .setHex(lit ? 0x3f6a49 : 0x344842)
        .lerp(gold, random() ** 5 * (lit ? 0.85 : 0.42))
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
        cell = new ForestCell(lit ? 0.5 : 1);
        cells.set(cellKey, cell);
      }
      const fir = { x, y, z, height, width, turn: t, color };
      if (!lit) growPlanes(cell, fir, 0.23, 1.6);
      else if (terrain.distances[i] >= BOUGH_REACH[tier]) growPlanes(cell, fir, 0.4, 1.25);
      else {
        growBoughs(cell, fir, terrain.distances[i] < FULL_BOUGHS);
        // The planes stay as the dark heart of the tree, behind the boughs.
        fir.width *= 0.72;
        growPlanes(cell, fir, 0.3, 0.9);
      }
      terrain.darken(col, row);
    }
  }
  const needles = needleMaps.get(lit) ?? firTexture(lit);
  needleMaps.set(lit, needles);
  const material = lit
    ? litNeedles(needles)
    : new THREE.MeshBasicMaterial({
        color: new THREE.Color().lerp(sun.color, 0.35),
        vertexColors: true,
        map: needles,
        side: THREE.DoubleSide,
        alphaTest: 0.32,
      });
  const forest = new THREE.Group();
  forest.name = "forest";
  for (const [key, cell] of cells) {
    const mesh = new THREE.Mesh(cell.geometry(), material);
    mesh.name = `forest_${key % FOREST_CELLS}_${Math.floor(key / FOREST_CELLS)}`;
    mesh.castShadow = mesh.receiveShadow = lit;
    mesh.userData.owned = true;
    forest.add(mesh);
  }
  return forest;
}
