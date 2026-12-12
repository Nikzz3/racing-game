import * as THREE from "three";
import { BARRIER_OFFSET, GRID_SIZE, ROAD_HALF_WIDTH, gridSlot, type Track } from "@racing/shared";

const INK = 0x18202a;
const IVORY = 0xfff2d6;
const VERMILION = 0xf34b24;

type Placement = { matrix: THREE.Matrix4; color: number };

/** A few batches for the whole grid regardless of how many railings, flags or
 * starting boxes are in view. All transforms are local to the start bridge. */
export function dressStart(gate: THREE.Group, track: Track): void {
  const structure: Placement[] = [];
  const chevrons: Placement[] = [];
  const advertising: Placement[] = [];
  const flags: Placement[] = [];
  const part = new THREE.Object3D();
  function place(
    items: Placement[],
    color: number,
    x: number,
    y: number,
    z: number,
    width: number,
    height: number,
    depth: number,
    yaw = 0,
    roll = 0,
  ) {
    part.position.set(x, y, z);
    part.rotation.set(0, yaw, roll, "YXZ");
    part.scale.set(width, height, depth);
    part.updateMatrix();
    items.push({ matrix: part.matrix.clone(), color });
  }

  // A two-sided timing bridge, with fascia, truss and reflective collars.
  place(structure, INK, 0, 7.05, 0, 20.4, 2.12, 1.2);
  for (const side of [-1, 1]) {
    place(advertising, 0xffffff, 0, 7.05, side * 0.61, 20.35, 2.06, 1, side < 0 ? Math.PI : 0);
    for (const height of [1.05, 1.7, 2.35])
      place(structure, VERMILION, side * 9.5, height, 0, 0.78, 0.42, 0.78);
    for (const height of [8.15, 8.95])
      place(structure, INK, 0, height, side * 0.48, 20.4, 0.1, 0.1);
    for (let i = 0; i < 20; i++)
      place(structure, INK, i - 9.5, 8.55, side * 0.48, 1.28, 0.07, 0.08, 0, i % 2 ? 0.67 : -0.67);
  }

  const origin = track.samples[0];
  const local = (index: number, lateral: number) => {
    const s = track.samples[index];
    const dx = s.x + s.dirZ * lateral - origin.x;
    const dz = s.z - s.dirX * lateral - origin.z;
    return {
      x: dx * origin.dirZ - dz * origin.dirX,
      z: dx * origin.dirX + dz * origin.dirZ,
      yaw: Math.atan2(s.dirX, s.dirZ) - gate.rotation.y,
    };
  };
  // Match the exact race grid, including the curvature of the starting straight.
  for (let slot = 0; slot < GRID_SIZE; slot++) {
    const { sample, offset } = gridSlot(track, slot);
    const { x, z, yaw } = local(sample, -offset);
    const c = Math.cos(yaw),
      s = Math.sin(yaw);
    place(structure, IVORY, x + 2.35 * s, 0.036, z + 2.35 * c, 2.9, 0.01, 0.13, yaw);
    for (const side of [-1, 1])
      place(
        structure,
        IVORY,
        x + 1.4 * side * c + 1.45 * s,
        0.036,
        z - 1.4 * side * s + 1.45 * c,
        0.1,
        0.01,
        1.77,
        yaw,
      );
    place(structure, 0xffb136, x - 0.7 * s, 0.036, z - 0.7 * c, 2.85, 0.01, 0.085, yaw);
  }

  // Mark the outside of tight bends with chevrons aimed at the approach.
  // Kept in their own InstancedMesh so the start-straight bridge culls away from the start line.
  const rail = ROAD_HALF_WIDTH + BARRIER_OFFSET + 0.32;
  for (let i = 24; i < track.samples.length - 22; i += 4) {
    const before = track.samples[i - 4],
      after = track.samples[i + 4];
    const turn = before.dirZ * after.dirX - before.dirX * after.dirZ;
    if (Math.abs(turn) < 0.35) continue;
    const side = -Math.sign(turn);
    const { x, z, yaw } = local(i, rail * side);
    const facing = yaw + side * 0.55;
    place(chevrons, INK, x, 0.65, z, 0.14, 1.3, 0.14, facing);
    place(chevrons, INK, x, 1.75, z, 1.68, 1.55, 0.12, facing);
    for (const half of [-1, 1]) {
      place(
        chevrons,
        0xffc446,
        x - 0.08 * Math.sin(facing),
        1.75 + half * 0.28,
        z - 0.08 * Math.cos(facing),
        1.04,
        0.32,
        0.04,
        facing,
        side * half * 0.72,
      );
    }
  }

  for (let step = -9; step <= 18; step += 3) {
    const index = (step + track.samples.length) % track.samples.length;
    for (const side of [-1, 1]) {
      const { x, z, yaw } = local(index, rail * side);
      const facing = yaw - (side * Math.PI) / 2;
      if (step % 6 !== 0) {
        place(structure, INK, x, 1.31, z, 9, 0.91, 0.12, facing);
        place(
          advertising,
          0xffffff,
          x - side * 0.08 * Math.cos(yaw),
          1.31,
          z + side * 0.08 * Math.sin(yaw),
          8.98,
          0.89,
          1,
          facing,
        );
        continue;
      }
      place(structure, INK, x, 3.5, z, 0.1, 7, 0.1);
      const shade = (step / 6) % 2 ? VERMILION : IVORY;
      place(
        flags,
        shade,
        x + side * 0.64,
        4.82,
        z + 0.37,
        1.5,
        4.2,
        1,
        side < 0 ? Math.PI / 6 : -Math.PI / 6,
      );
    }
  }

  const matte = new THREE.MeshLambertMaterial();
  const startStructure = batch(structure, new THREE.BoxGeometry(), matte);
  startStructure.name = "start-structure";
  gate.add(startStructure);
  if (chevrons.length > 0) {
    const cornerChevrons = batch(chevrons, new THREE.BoxGeometry(), matte);
    cornerChevrons.name = "corner-chevrons";
    gate.add(cornerChevrons);
  }
  const cloth = new THREE.PlaneGeometry(1, 1, 8, 1);
  const positions = cloth.getAttribute("position");
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i);
    positions.setZ(i, 0.07 * Math.sin(10 * x));
    positions.setY(i, positions.getY(i) - x * 0.055);
  }
  cloth.computeVertexNormals();
  const fabric = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide });
  const wind = { value: 0 };
  fabric.onBeforeCompile = (shader) => {
    shader.uniforms.wind = wind;
    shader.vertexShader =
      "uniform float wind;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
       float wave = wind + instanceMatrix[3].z + position.y;
       float side = sign(instanceMatrix[0].z);
       transformed.z += (0.5 + position.x * side) * 0.19 * sin(wave + position.x * 5.);
      `,
      );
  };
  const banners = batch(flags, cloth, fabric, false);
  banners.name = "start-flags";
  banners.onBeforeRender = () => {
    wind.value = performance.now() * 0.004;
  };
  gate.add(banners);
  const signs = batch(advertising, new THREE.PlaneGeometry(), signboard(track.name), false);
  signs.name = "start-advertising";
  gate.add(signs);
}

function batch(
  items: Placement[],
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  receiveShadow = true,
) {
  const result = new THREE.InstancedMesh(geometry, material, items.length);
  const tint = new THREE.Color();
  items.forEach(({ matrix, color }, index) => {
    result.setMatrixAt(index, matrix);
    result.setColorAt(index, tint.setHex(color));
  });
  result.computeBoundingSphere();
  result.userData.owned = true;
  result.receiveShadow = receiveShadow;
  return result;
}

function signboard(name: string): THREE.Material {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 128;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(canvas.width / 2048, canvas.height / 208);
  ctx.fillStyle = "#18202a";
  ctx.fillRect(0, 0, 2048, 208);
  ctx.transform(1, 0, -0.28, 1, 28, 0);
  for (const start of [-70, 1718]) {
    ctx.fillStyle = "#ff502a";
    ctx.fillRect(start, 0, 405, 208);
    for (let x = 0; x < 8; x++)
      for (let y = 0; y < 4; y++) {
        if ((x + y) % 2 === 0) continue;
        ctx.fillStyle = "#b62d16";
        ctx.fillRect(start + x * 52, y * 52, 52, 52);
      }
  }
  ctx.fillStyle = "#fff4db";
  ctx.font = "900 135px Arial, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(name.toUpperCase(), 1024, 153, 1280);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.MeshBasicMaterial({ map, toneMapped: false });
  material.addEventListener("dispose", () => map.dispose());
  return material;
}
