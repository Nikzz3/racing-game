import * as THREE from "three";
import {
  BARRIER_OFFSET,
  ROAD_HALF_WIDTH,
  nearestCenterline,
  racingLine,
  type Track,
  type TrackSample,
} from "@racing/shared";
import { getMaterial, getModel, instancedFromModel } from "./models";
import { ALPHA_REFLECTIVE } from "./pipeline";
import { renderQuality, type QualityTier } from "./quality";
import { freezeStatic } from "./scene";
import { dressStart } from "./starting-grid";
import { finishSurfaces } from "./surfaces";

const BARRIER_DIST = ROAD_HALF_WIDTH + BARRIER_OFFSET;
const FLAT_ROAD_NAMES = /Fine_asphalt|Gravel|Signal_vermilion|Warm_ivory/;
const FLAT_ROAD_MATERIALS = new Set([
  "Fine asphalt",
  "gravel_concrete",
  "Signal vermilion",
  "Warm ivory",
]);
const FLAT_ROAD_MAX_HEIGHT = 0.15;
const roadBounds = new THREE.Box3();
const simplifiedMaterials = new WeakMap<THREE.MeshStandardMaterial, THREE.MeshLambertMaterial>();

function isFlatRoadSurface(part: THREE.Mesh): boolean {
  if (FLAT_ROAD_NAMES.test(part.name)) return true;
  const material = Array.isArray(part.material) ? part.material[0] : part.material;
  if (material && FLAT_ROAD_MATERIALS.has(material.name)) return true;
  part.geometry.computeBoundingBox();
  if (!part.geometry.boundingBox) return true;
  roadBounds.copy(part.geometry.boundingBox).applyMatrix4(part.matrixWorld);
  return roadBounds.max.y - roadBounds.min.y <= FLAT_ROAD_MAX_HEIGHT;
}

function lambertFromStandard(source: THREE.MeshStandardMaterial): THREE.MeshLambertMaterial {
  const cached = simplifiedMaterials.get(source);
  if (cached) return cached;
  const material = new THREE.MeshLambertMaterial({
    name: source.name,
    color: source.color.clone(),
    map: source.map,
    emissive: source.emissive.clone(),
    emissiveIntensity: source.emissiveIntensity,
    emissiveMap: source.emissiveMap,
    vertexColors: source.vertexColors,
    side: source.side,
    transparent: source.transparent,
    opacity: source.opacity,
    alphaTest: source.alphaTest,
  });
  simplifiedMaterials.set(source, material);
  return material;
}

/** `multiDraw` as the scene's bundle reports it; see instancedFromModel. */
export function buildTrack(
  scene: THREE.Scene,
  track: Track,
  multiDraw = false,
  tier: QualityTier = renderQuality().tier,
): void {
  const { samples } = track;
  const physical = tier !== "low";
  const group = new THREE.Group();
  const road = getModel(`track:${track.id}`);
  if (road) {
    const surface = road.clone(true);
    surface.updateMatrixWorld(true);
    // Flat road surfaces (asphalt, gravel shoulders, painted curbs) receive shadows
    // without wasting shadow-pass draws or casting coplanar shadows; vertical structures keep casting.
    surface.traverse((part) => {
      if (!(part instanceof THREE.Mesh)) return;
      part.castShadow = !isFlatRoadSurface(part);
      part.receiveShadow = true;
      textureRoad(part, track, tier);
    });
    group.add(surface);
  } else group.add(emergencyRoad(samples, tier));
  const start = samples[0];
  const heading = Math.atan2(start.dirX, start.dirZ);
  const gate = getModel("prop:start-gate")?.clone(true);
  if (gate) {
    gate.position.set(start.x, 0, start.z);
    gate.rotation.y = heading;
    dressStart(gate, track);
    if (physical) {
      const flags = gate.getObjectByName("start-flags");
      if (flags) finishSurfaces(flags, "cloth");
      finishSurfaces(gate, "painted");
    }
    group.add(gate);
  }
  const stand = getModel("prop:grandstand");
  if (stand) {
    const rotation = new THREE.Quaternion().setFromAxisAngle(
      THREE.Object3D.DEFAULT_UP,
      heading + Math.PI / 2,
    );
    const scale = new THREE.Vector3(1, 1, 1);
    const matrices = [-38, -18, 18, 38].map((offset) =>
      new THREE.Matrix4().compose(
        new THREE.Vector3(
          start.x + start.dirX * offset - start.dirZ * 24,
          0,
          start.z + start.dirZ * offset + start.dirX * 24,
        ),
        rotation,
        scale,
      ),
    );
    const stands = instancedFromModel(stand, matrices, true, multiDraw);
    stands.name = "grandstands";
    if (physical) finishSurfaces(stands, "concrete");
    group.add(stands);
  }
  const barrier = getModel("prop:barrier");
  if (barrier) {
    const barriers = instancedFromModel(barrier, barrierMatrices(samples), true, multiDraw);
    if (physical) finishSurfaces(barriers, "concrete");
    group.add(barriers);
  }
  scene.add(group);
  freezeStatic(group);
}

/** The exported asphalt and paint have no UV sets. Project the library's
 * aggregate at road scale, preserving all the authored edges and bevels. */
function textureRoad(part: THREE.Mesh, track: Track, tier: QualityTier): void {
  if (!(part.material instanceof THREE.MeshStandardMaterial)) return;
  const asphalt = part.material.name === "Fine asphalt";
  const painted = ["Signal vermilion", "Warm ivory"].includes(part.material.name);
  const simplify = tier === "low";
  if (!asphalt && !painted) {
    if (simplify) part.material = lambertFromStandard(part.material);
    return;
  }
  const stone = getMaterial("gravel_concrete");
  if (!stone?.map) {
    if (simplify) part.material = lambertFromStandard(part.material);
    return;
  }

  const geometry = part.geometry.clone();
  part.userData.owned = true;
  part.geometry = geometry;
  // Neutralise the ochre of the gravel beneath the binder and road paint.
  // The sky's own blue lights it above the low tier, so there the paint needs less of it.
  const neutral = simplify ? new THREE.Color(3.15, 3.8, 5.15) : new THREE.Color(3.1, 3.5, 4.05);
  const tinted = part.material.color.clone().multiply(neutral);

  if (simplify) {
    part.material = new THREE.MeshLambertMaterial({
      name: part.material.name,
      color: tinted,
      map: stone.map,
      vertexColors: part.material.vertexColors,
      side: part.material.side,
    });
  } else {
    const material = part.material.clone();
    part.material = material;
    material.map = stone.map;
    material.normalMap = stone.normalMap;
    material.normalScale.setScalar(asphalt ? 0.36 : 0.13);
    material.color.copy(tinted);
    if (asphalt) {
      material.roughness = 0.72;
      material.roughnessMap = getMaterial("concrete_floor_worn_001")?.roughnessMap ?? null;
      if (material.roughnessMap) material.roughness = 1;
    }
  }

  const positions = geometry.getAttribute("position");
  const uv = new THREE.BufferAttribute(new Float32Array(positions.count * 2), 2);
  const withStreaks = asphalt && !simplify;
  const tireOffset = withStreaks
    ? new THREE.BufferAttribute(new Float32Array(positions.count), 1)
    : null;
  const line = withStreaks ? racingLine(track) : null;
  const point = new THREE.Vector3();
  for (let i = 0; i < positions.count; i++) {
    point.fromBufferAttribute(positions, i).applyMatrix4(part.matrixWorld);
    uv.setXY(i, point.x / 5, -point.z / 5);
    if (tireOffset && line) {
      const { index } = nearestCenterline(point.x, point.z, track.samples);
      const { x, z, dirX, dirZ } = line[index];
      tireOffset.setX(i, (point.x - x) * dirZ - (point.z - z) * dirX);
    }
  }
  geometry.setAttribute("uv", uv);
  if (!tireOffset) return;
  // Interpolating the lateral distance puts the worn strips exactly on the
  // actual racing line, with no separate decal pass or depth fighting.
  geometry.setAttribute("tireOffset", tireOffset);
  part.material.onBeforeCompile = (shader) => {
    shader.vertexShader = `attribute float tireOffset;
      varying float vTireOffset;
      ${shader.vertexShader.replace(
        "#include <begin_vertex>",
        `
      #include <begin_vertex>
      vTireOffset = tireOffset;
    `,
      )}`;
    shader.fragmentShader = `varying float vTireOffset;
      ${shader.fragmentShader
        .replace(
          "#include <map_fragment>",
          `
      #include <map_fragment>
      float lane = abs(vTireOffset);
      float streaks = texture2D(map, vec2(0.2 * vTireOffset, dot(vMapUv, vec2(0.03, 0.07)))).r;
      float tires = 1.0 - smoothstep(0.02, 0.7, abs(lane - 0.8));
      float rubber = (1.0 - smoothstep(0.6, 3.0, lane)) * 0.16 + tires * 0.28;
      diffuseColor.rgb *= 1.0 - rubber * (0.5 + 1.8 * streaks);
    `,
        )
        .replace(
          "#include <opaque_fragment>",
          `#include <opaque_fragment>
      gl_FragColor.a = ${ALPHA_REFLECTIVE.toFixed(1)};`,
        )}`;
  };
}

/** One barrier segment per two samples, skipping spans that would cross the road. */
function barrierMatrices(samples: TrackSample[]): THREE.Matrix4[] {
  const matrices: THREE.Matrix4[] = [];
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    rotation = new THREE.Quaternion(),
    scale = new THREE.Vector3(1, 1, 1);
  const edge = (s: TrackSample, side: number, out: THREE.Vector3) =>
    out.set(s.x - s.dirZ * BARRIER_DIST * side, 0, s.z + s.dirX * BARRIER_DIST * side);
  for (const side of [-1, 1]) {
    for (let i = 0; i < samples.length; i += 2) {
      edge(samples[i], side, a);
      edge(samples[(i + 2) % samples.length], side, b);
      if (
        nearestCenterline(a.x, a.z, samples).dist < ROAD_HALF_WIDTH + 0.5 ||
        nearestCenterline(b.x, b.z, samples).dist < ROAD_HALF_WIDTH + 0.5
      )
        continue;
      const dx = b.x - a.x,
        dz = b.z - a.z;
      rotation.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, Math.atan2(dx, dz));
      scale.z = Math.hypot(dx, dz) + 0.12;
      matrices.push(new THREE.Matrix4().compose(a.add(b).multiplyScalar(0.5), rotation, scale));
    }
  }
  return matrices;
}

/** Keeps the circuit usable if the asset download fails. */
function emergencyRoad(samples: TrackSample[], tier: QualityTier): THREE.Mesh {
  const vertices: number[] = [],
    indices: number[] = [];
  samples.forEach((s, i) => {
    for (const side of [-1, 1])
      vertices.push(
        s.x - s.dirZ * ROAD_HALF_WIDTH * side,
        0.02,
        s.z + s.dirX * ROAD_HALF_WIDTH * side,
      );
    const a = i * 2,
      b = ((i + 1) % samples.length) * 2;
    indices.push(a, a + 1, b + 1, a, b + 1, b);
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const material =
    tier === "low"
      ? new THREE.MeshLambertMaterial({ color: 0x303b3d, side: THREE.DoubleSide })
      : new THREE.MeshStandardMaterial({ color: 0x303b3d, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.userData.owned = true;
  return mesh;
}
