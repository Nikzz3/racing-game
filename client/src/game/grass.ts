import * as THREE from "three";
import { BARRIER_OFFSET, ROAD_HALF_WIDTH, type TrackSample } from "@racing/shared";
import { translucent } from "./surfaces";
import { clearance, type valley } from "./valley";

/** Metres from the centreline where tufts start and stop; beyond, the terrain's texture is enough. */
const FROM = ROAD_HALF_WIDTH + BARRIER_OFFSET + 0.5;
const TO = FROM + 15;
const TUFTS_PER_SAMPLE = 26;
/** Samples per batch, so whatever is behind the camera is skipped as a whole. */
const STRETCH = 24;
const BLADES = 7;

/** One tuft: curved blades leaning out of a common root. */
function tuft(): THREE.BufferGeometry {
  const positions: number[] = [],
    normals: number[] = [],
    shades: number[] = [],
    indices: number[] = [];
  for (let blade = 0; blade < BLADES; blade++) {
    const turn = blade * 2.4,
      lean = 0.1 + 0.16 * ((blade * 0.618) % 1),
      tall = 0.24 + 0.2 * ((blade * 0.381) % 1);
    const cos = Math.cos(turn),
      sin = Math.sin(turn);
    const first = positions.length / 3;
    const root = 0.05 * Math.sqrt(blade);
    for (const [up, half] of [
      [0, 0.022],
      [0.55, 0.016],
      [1, 0],
    ]) {
      const out = root + lean * up * up;
      for (const side of half > 0 ? [-1, 1] : [0]) {
        positions.push(cos * out - sin * half * side, tall * up, sin * out + cos * half * side);
        // Lit like the ground it grows from, so a field of it stays one surface.
        normals.push(cos * 0.25, 1, sin * 0.25);
        const shade = 0.4 + 0.75 * up;
        shades.push(shade, shade, shade);
      }
    }
    indices.push(first, first + 1, first + 2, first + 1, first + 3, first + 2);
    indices.push(first + 2, first + 3, first + 4);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(shades, 3));
  geometry.setIndex(indices);
  return geometry;
}

/** Long grass behind the barriers all around the circuit, swaying in the wind. */
export function verge(samples: TrackSample[], terrain: ReturnType<typeof valley>): THREE.Group {
  const geometry = tuft();
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    roughness: 0.85,
  });
  const wind = { value: 0 };
  material.onBeforeCompile = (shader) => {
    shader.uniforms.wind = wind;
    shader.vertexShader = `uniform float wind;\n${shader.vertexShader.replace(
      "#include <begin_vertex>",
      `#include <begin_vertex>
      vec2 stand = instanceMatrix[ 3 ].xz;
      transformed.xz += position.y * position.y * 0.55
        * sin( wind + stand * vec2( 0.31, 0.23 ) + 1.7 * sin( stand.yx * 0.7 ) );`,
    )}`;
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <normal_fragment_begin>",
      "#include <normal_fragment_begin>\nnormal = normalize( vNormal );",
    );
    translucent(shader, 0.5);
  };
  const random = THREE.MathUtils.seededRandom;
  random(911);
  const group = new THREE.Group();
  group.name = "verge";
  const place = new THREE.Object3D();
  const color = new THREE.Color();
  for (let from = 0; from < samples.length; from += STRETCH) {
    const matrices: THREE.Matrix4[] = [];
    const tints: THREE.Color[] = [];
    for (let i = from; i < Math.min(from + STRETCH, samples.length); i++) {
      const { x, z, dirX, dirZ } = samples[i];
      for (let n = 0; n < TUFTS_PER_SAMPLE; n++) {
        const side = n % 2 ? 1 : -1;
        // Thickest at the barrier, where the driver sees single blades.
        const out = side * (FROM + (TO - FROM) * random() ** 1.8);
        const along = (random() - 0.5) * 4;
        const px = x - dirZ * out + dirX * along,
          pz = z + dirX * out + dirZ * along;
        const [size, turn, tone] = [random(), random(), random()];
        if (clearance(px, pz, samples) < FROM) continue;
        place.position.set(px, terrain.heightAt(px, pz) - 0.03, pz);
        place.rotation.y = turn * Math.PI * 2;
        place.scale.setScalar(0.75 + 0.8 * size);
        place.updateMatrix();
        matrices.push(place.matrix.clone());
        tints.push(color.setRGB(0.07 + 0.07 * tone, 0.13 + 0.035 * tone, 0.03).clone());
      }
    }
    if (matrices.length === 0) continue;
    const mesh = new THREE.InstancedMesh(geometry, material, matrices.length);
    matrices.forEach((matrix, i) => {
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, tints[i]);
    });
    mesh.computeBoundingSphere();
    mesh.receiveShadow = true;
    mesh.userData.owned = true;
    mesh.onBeforeRender = () => {
      wind.value = performance.now() * 0.0016;
    };
    group.add(mesh);
  }
  return group;
}
