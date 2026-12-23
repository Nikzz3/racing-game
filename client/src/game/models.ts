import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { TRACKS } from "@racing/shared";
import { renderQuality } from "./quality";

const library = new Map<string, THREE.Group>();
const materials = new Map<string, THREE.MeshStandardMaterial>();
const natureMaterials = new Map<string, THREE.Material>();
const carBatchedMaterials = new Map<string, THREE.MeshStandardMaterial>();
const wheelBatchedMaterials = new Map<THREE.Side, THREE.MeshStandardMaterial>();
const textures = new Set<THREE.Texture>();
let ready = false;
let pending: Promise<void> | undefined;
// Resolved against Vite's base so the packaged desktop build (base "./") can load it too.
const ASSET_LIBRARY_URL = `${import.meta.env.BASE_URL}models/rework/sunset-ridge.glb`;
/** A photographed car workshop (Poly Haven, CC0): the light of the garage and the track table. */
const WORKSHOP_URL = `${import.meta.env.BASE_URL}lighting/workshop.hdr`;
let workshop: THREE.Texture | null = null;
/** Tracks bundled inside the main library GLB; newer tracks ship as their own file. */
const LIBRARY_TRACKS = new Set(["sunset-ridge", "stormhaven"]);

/** The library's geometry is meshopt-compressed by `npm run optimize:glb -w client`. */
export function createAssetLoader(): GLTFLoader {
  return new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
}

/** Blender collection names are preserved in glTF extras even after Three sanitizes node names. */
export function registerLibrary(root: THREE.Group): void {
  root.traverse((node) => {
    const name: string = node.userData.name ?? node.name;
    if (!/^(car|nature|prop|track|preview|environment):/.test(name)) return;
    const group = new THREE.Group();
    group.name = name;
    for (const child of node.children) group.add(child.clone(true));
    group.traverse((part) => {
      if (!(part instanceof THREE.Mesh)) return;
      part.castShadow = true;
      part.receiveShadow = true;
      if (Array.isArray(part.material)) part.material = part.material.map(shareMaterial);
      else part.material = shareMaterial(part.material);
    });
    if (name.startsWith("car:")) {
      // The source lays cars out on a workshop floor. Remove that display offset.
      const bounds = new THREE.Box3().setFromObject(group, true);
      const center = bounds.getCenter(new THREE.Vector3());
      const offset = new THREE.Vector3(center.x, bounds.min.y, center.z);
      for (const child of group.children) child.position.sub(offset);
      group.updateMatrixWorld(true);
      mergeCarBody(group);
    } else {
      group.updateMatrixWorld(true);
      if (name.startsWith("nature:") || name.startsWith("prop:")) batchStaticSurfaces(group);
    }
    library.set(name, group);
  });
  setTextureAnisotropy(renderQuality().anisotropy);
}

/** The first surface registered under a name is the one every later file uses: track
 * files are exported without textures and pick up the library's textured materials. */
function shareMaterial(material: THREE.Material): THREE.Material {
  if (!(material instanceof THREE.MeshStandardMaterial)) return material;
  const existing = material.name ? materials.get(material.name) : undefined;
  if (existing) return existing;
  materials.set(material.name, material);
  for (const texture of [material.map, material.normalMap, material.roughnessMap]) {
    if (texture) textures.add(texture);
  }
  return material;
}

/** Anisotropic filtering of the library's surfaces, applied by each context that uploads them. */
export function setTextureAnisotropy(level: number): void {
  for (const texture of textures) texture.anisotropy = level;
}

function isUntextured(material: THREE.MeshStandardMaterial): boolean {
  return (
    !material.map &&
    !material.normalMap &&
    !material.roughnessMap &&
    !material.metalnessMap &&
    !material.emissiveMap &&
    !material.aoMap
  );
}

/** Dequantizes integer/normalized position & normal buffers to Float32 before applying
 * transforms, because Three's BufferAttribute.applyMatrix4 clamps normalized Int16 to [-1, 1]. */
function dequantizeClone(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geometry = source.clone();
  for (const name of ["position", "normal"] as const) {
    const attr = geometry.getAttribute(name);
    if (!attr || (attr.array instanceof Float32Array && !attr.normalized)) continue;
    const data = new Float32Array(attr.count * attr.itemSize);
    for (let index = 0; index < attr.count; index++) {
      data[index * 3] = attr.getX(index);
      data[index * 3 + 1] = attr.getY(index);
      data[index * 3 + 2] = attr.getZ(index);
    }
    geometry.setAttribute(name, new THREE.BufferAttribute(data, attr.itemSize));
  }
  return geometry;
}

function bakeVertexColor(
  geometry: THREE.BufferGeometry,
  tint: THREE.Color,
  multiplyExisting: boolean,
): void {
  const count = geometry.attributes.position.count;
  const colors = new Float32Array(count * 3);
  const existing = multiplyExisting ? geometry.getAttribute("color") : undefined;
  for (let index = 0; index < count; index++) {
    colors[index * 3] = tint.r * (existing?.getX(index) ?? 1);
    colors[index * 3 + 1] = tint.g * (existing?.getY(index) ?? 1);
    colors[index * 3 + 2] = tint.b * (existing?.getZ(index) ?? 1);
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
}

function ensureIndexed(geometry: THREE.BufferGeometry): void {
  if (geometry.index) return;
  const count = geometry.attributes.position.count;
  const indices = count > 65535 ? new Uint32Array(count) : new Uint16Array(count);
  for (let i = 0; i < count; i++) indices[i] = i;
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
}

function sharedNatureMaterial(
  source: THREE.MeshStandardMaterial,
  vertexColors: boolean,
  preserveTint = false,
  scope: "nature" | "prop" = "nature",
): THREE.Material {
  // Keep nature (tinted via BatchedMesh.setColorAt -> USE_BATCHING_COLOR) and
  // untinted track props (BatchedMesh with _colorsTexture === null) on distinct
  // material instances: Three.js r181's WebGLRenderer checks `object.colorTexture`
  // instead of `object._colorsTexture` when switching programs on a shared material.
  if (isUntextured(source)) {
    const colorHex = vertexColors && !preserveTint ? 0xffffff : source.color.getHex();
    const key = [
      scope,
      "lambert",
      colorHex,
      source.emissive.getHex(),
      source.emissiveIntensity,
      source.opacity,
      source.alphaTest,
      source.side,
      source.flatShading,
      vertexColors,
    ].join(",");
    const cached = natureMaterials.get(key);
    if (cached) return cached;
    const material = new THREE.MeshLambertMaterial({
      color: colorHex,
      emissive: source.emissive.clone(),
      emissiveIntensity: source.emissiveIntensity,
      opacity: source.opacity,
      alphaTest: source.alphaTest,
      side: source.side,
      flatShading: source.flatShading,
      vertexColors,
    });
    natureMaterials.set(key, material);
    return material;
  }
  const key = `${scope}|standard|${materialBatchKey(source)}|${vertexColors}`;
  const cached = natureMaterials.get(key);
  if (cached) return cached;
  const material = source.clone();
  if (vertexColors) {
    material.color.set(0xffffff);
    material.vertexColors = true;
  }
  natureMaterials.set(key, material);
  return material;
}

function lambertBatchKey(material: THREE.MeshStandardMaterial): string {
  return [
    "lambert",
    material.emissive.getHex(),
    material.emissiveIntensity,
    material.opacity,
    material.alphaTest,
    material.side,
    material.flatShading,
  ].join(",");
}

/** Static world models (nature and track props) bake diffuse tints into linear vertex colors
 * so equivalent surfaces share one draw per spatial batch, in both the color and shadow passes.
 * Untextured static surfaces switch to shared MeshLambertMaterial, skipping PBR IBL on
 * hundreds of scattered trees, rocks, grass clumps, barriers, and grandstands. */
function batchStaticSurfaces(model: THREE.Group): void {
  const scope = model.name.startsWith("nature:") ? "nature" : "prop";
  const batches = new Map<string, BatchableMesh[]>();
  model.traverseVisible((part) => {
    if (!isBatchable(part)) return;
    const matKey = isUntextured(part.material)
      ? lambertBatchKey(part.material)
      : materialBatchKey(part.material);
    const key = `${matKey}|${geometryLayoutKey(part.geometry)}`;
    const batch = batches.get(key);
    if (batch) batch.push(part);
    else batches.set(key, [part]);
  });
  for (const parts of batches.values()) {
    if (parts.length === 1) {
      if (isUntextured(parts[0].material)) {
        const single: THREE.Mesh = parts[0];
        single.material = sharedNatureMaterial(
          parts[0].material,
          parts[0].material.vertexColors,
          true,
          scope,
        );
      }
      continue;
    }
    const geometries = parts.map((part) => {
      const geometry = dequantizeClone(part.geometry).applyMatrix4(part.matrixWorld);
      bakeVertexColor(geometry, part.material.color, part.material.vertexColors);
      return geometry;
    });
    const geometry = mergeGeometries(geometries);
    for (const source of geometries) source.dispose();
    if (!geometry) continue;
    const material = sharedNatureMaterial(parts[0].material, true, false, scope);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `${model.name}:batched`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    for (const part of parts) part.removeFromParent();
    model.add(mesh);
    mesh.updateMatrixWorld(true);
  }
}

/** Materials modified individually by `carFinish()` in `car.ts` or emissive lamps stay distinct. */
function isSpecialCarMaterial(material: THREE.MeshStandardMaterial): boolean {
  return (
    material.name.endsWith(" Optics") ||
    /Brakelight|StopLightRed/.test(material.name) ||
    / (Glass|WindowGlassMat)$/.test(material.name) ||
    (material instanceof THREE.MeshPhysicalMaterial && material.clearcoat > 0) ||
    (material.emissive.getHex() !== 0 && material.emissiveIntensity !== 0)
  );
}

function isHeadlight(part: THREE.Object3D): boolean {
  return Boolean(
    part.name.includes("Warm_headlights") || part.parent?.name.includes("Warm_headlights"),
  );
}

function quantizePbrChannel(value: number): number {
  return Math.round(value * 4) / 4;
}

function sharedCarVertexColorMaterial(
  source: THREE.MeshStandardMaterial,
  quantizePbr = false,
): THREE.MeshStandardMaterial {
  const key = `${quantizePbr ? "q" : "e"}|${materialBatchKey(source, quantizePbr)}`;
  const cached = carBatchedMaterials.get(key);
  if (cached) return cached;
  const material = source.clone();
  material.color.set(0xffffff);
  material.vertexColors = true;
  if (quantizePbr) {
    material.roughness = quantizePbrChannel(source.roughness);
    material.metalness = quantizePbrChannel(source.metalness);
  }
  carBatchedMaterials.set(key, material);
  return material;
}

function sharedWheelMaterial(side: THREE.Side): THREE.MeshStandardMaterial {
  const cached = wheelBatchedMaterials.get(side);
  if (cached) return cached;
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.45,
    metalness: 0.35,
    side,
  });
  wheelBatchedMaterials.set(side, material);
  return material;
}

/** Collapses each wheel's plain-colored parts (e.g. race & race-future) into one vertex-colored
 * mesh per `wheel_*` pivot, keeping wheel pivots intact. Parts painted by a color texture (police
 * tires and rims, race sidewalls and discs) keep their own material: vertex colors cannot carry it. */
function mergeCarWheels(car: THREE.Group): void {
  const wheels: THREE.Object3D[] = [];
  car.traverse((node) => {
    if (node.name.startsWith("wheel_") && !(node instanceof THREE.Mesh)) wheels.push(node);
  });
  const inverseWheel = new THREE.Matrix4();
  const localMatrix = new THREE.Matrix4();
  for (const wheel of wheels) {
    const parts: BatchableMesh[] = [];
    wheel.traverseVisible((part) => {
      if (isBatchable(part) && !part.material.map) parts.push(part);
    });
    if (parts.length < 2) continue;
    inverseWheel.copy(wheel.matrixWorld).invert();
    const geometries = parts.map((part) => {
      const geometry = dequantizeClone(part.geometry);
      for (const attr of Object.keys(geometry.attributes)) {
        if (attr !== "position" && attr !== "normal" && attr !== "color") {
          geometry.deleteAttribute(attr);
        }
      }
      ensureIndexed(geometry);
      localMatrix.multiplyMatrices(inverseWheel, part.matrixWorld);
      geometry.applyMatrix4(localMatrix);
      bakeVertexColor(geometry, part.material.color, part.material.vertexColors);
      return geometry;
    });
    const geometry = mergeGeometries(geometries);
    for (const source of geometries) source.dispose();
    if (!geometry) continue;
    const mesh = new THREE.Mesh(geometry, sharedWheelMaterial(parts[0].material.side));
    mesh.name = `${car.name}:${wheel.name}`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    for (const part of parts) part.removeFromParent();
    // Drop now-empty child containers left behind inside the wheel pivot.
    for (let i = wheel.children.length - 1; i >= 0; i--) {
      const child = wheel.children[i];
      if (child.children.length === 0 && !(child instanceof THREE.Mesh)) {
        child.removeFromParent();
      }
    }
    wheel.add(mesh);
    mesh.updateMatrixWorld(true);
  }
}

/** A car moves as a whole and only its wheels turn, so the rest of its body draws once
 * per shared surface (with untextured opaque parts vertex-color batched by shading inputs).
 * Coachwork keeps its tag and headlight assemblies keep their name. */
function mergeCarBody(car: THREE.Group): void {
  const batches = new Map<
    string,
    { parts: BatchableMesh[]; bakeColor: boolean; quantizeTrim: boolean }
  >();
  car.traverseVisible((part) => {
    if (!isBatchable(part) || insideWheel(part)) return;
    const bodywork = isBodywork(part);
    const headlight = isHeadlight(part);
    const bakeColor = isUntextured(part.material) && !isSpecialCarMaterial(part.material);
    const quantizeTrim = bakeColor && !bodywork && !headlight;
    const key = bakeColor
      ? `vc|${quantizeTrim ? "q" : "e"}|${materialBatchKey(part.material, quantizeTrim)}|${geometryLayoutKey(part.geometry)}|${bodywork}|${headlight}`
      : `mat|${part.material.uuid}|${geometryLayoutKey(part.geometry)}|${bodywork}|${headlight}`;
    const batch = batches.get(key);
    if (batch) batch.parts.push(part);
    else batches.set(key, { parts: [part], bakeColor, quantizeTrim });
  });
  for (const { parts, bakeColor, quantizeTrim } of batches.values()) {
    if (parts.length < 2) continue;
    const geometries = parts.map((part) => {
      const geometry = dequantizeClone(part.geometry).applyMatrix4(part.matrixWorld);
      ensureIndexed(geometry);
      if (bakeColor) bakeVertexColor(geometry, part.material.color, part.material.vertexColors);
      return geometry;
    });
    const geometry = mergeGeometries(geometries);
    for (const source of geometries) source.dispose();
    if (!geometry) continue;
    const material = bakeColor
      ? sharedCarVertexColorMaterial(parts[0].material, quantizeTrim)
      : parts[0].material;
    const mesh = new THREE.Mesh(geometry, material);
    const headlightTag = isHeadlight(parts[0]) ? "Warm_headlights:" : "";
    mesh.name = `${car.name}:${headlightTag}${parts[0].material.name}`;
    mesh.userData.authored_bodywork = isBodywork(parts[0]);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    for (const part of parts) part.removeFromParent();
    car.add(mesh);
    mesh.updateMatrixWorld(true);
  }
  mergeCarWheels(car);
}

function insideWheel(part: THREE.Object3D): boolean {
  for (let node: THREE.Object3D | null = part; node; node = node.parent)
    if (node.name.startsWith("wheel_")) return true;
  return false;
}

function isBodywork(part: THREE.Object3D): boolean {
  return Boolean(part.userData.authored_bodywork || part.parent?.userData.authored_bodywork);
}

type BatchableMesh = THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;

/** Only rigid, opaque, unmirrored standard surfaces merge cleanly into one draw. */
function isBatchable(part: THREE.Object3D): part is BatchableMesh {
  if (!(part instanceof THREE.Mesh) || part instanceof THREE.SkinnedMesh) return false;
  if (!(part.material instanceof THREE.MeshStandardMaterial)) return false;
  if (part.material.transparent) return false;
  // Pacers hide it (pacer.ts), so it stays a mesh of its own.
  if (part.userData.car_core) return false;
  if (part.geometry.getAttribute("color")?.itemSize === 4) return false;
  if (part.geometry.morphAttributes.position) return false;
  return part.matrixWorld.determinant() > 0;
}

/** The shading inputs that must match for two surfaces to share a material.
 * The diffuse colour is deliberately absent: it is baked into vertex colours. */
function materialBatchKey(material: THREE.MeshStandardMaterial, quantizePbr = false): string {
  const clearcoat = material instanceof THREE.MeshPhysicalMaterial ? material.clearcoat : 0;
  const roughness = quantizePbr ? quantizePbrChannel(material.roughness) : material.roughness;
  const metalness = quantizePbr ? quantizePbrChannel(material.metalness) : material.metalness;
  return [
    roughness,
    metalness,
    clearcoat,
    material.emissive.getHex(),
    material.emissiveIntensity,
    material.opacity,
    material.alphaTest,
    material.side,
    material.flatShading,
    material.map?.uuid,
    material.normalMap?.uuid,
    material.roughnessMap?.uuid,
    material.metalnessMap?.uuid,
    material.emissiveMap?.uuid,
    material.aoMap?.uuid,
  ].join(",");
}

/** Attribute layouts must match for merging (UVs, normals, tangents, etc.).
 * Position and normal are dequantized to Float32 before merging, so their storage type matches. */
function geometryLayoutKey(geometry: THREE.BufferGeometry): string {
  const layout = Object.entries(geometry.attributes)
    .map(([name, attribute]) =>
      name === "position" || name === "normal"
        ? `${name}:${attribute.itemSize}:false:Float32Array`
        : `${name}:${attribute.itemSize}:${attribute.normalized}:${attribute.array.constructor.name}`,
    )
    .sort()
    .join(";");
  return `${Boolean(geometry.index)}|${layout}`;
}

export type ModelLoadProgress = {
  phase: "loading" | "preparing" | "ready" | "error";
  loaded: number;
  total: number;
};
let loadProgress: ModelLoadProgress = { phase: "loading", loaded: 0, total: 0 };
const loadObservers = new Set<(progress: ModelLoadProgress) => void>();
function reportLoad(progress: ModelLoadProgress): void {
  loadProgress = progress;
  for (const observer of loadObservers) observer(progress);
}

/** Low skips the download; there, and if it fails, the Lobby lights its cars with a synthetic studio. */
async function loadWorkshopLight(): Promise<void> {
  if (renderQuality().tier === "low") return;
  try {
    const texture = await new HDRLoader().loadAsync(WORKSHOP_URL);
    texture.mapping = THREE.EquirectangularReflectionMapping;
    workshop = texture;
  } catch (error) {
    console.warn("Workshop lighting could not load", error);
  }
}

export function preloadModels(onProgress?: (progress: ModelLoadProgress) => void): Promise<void> {
  if (onProgress) {
    onProgress(loadProgress);
    if (!ready) loadObservers.add(onProgress);
  }
  if (pending) return pending;
  const libraryLoad = createAssetLoader().loadAsync(ASSET_LIBRARY_URL, (event) =>
    reportLoad({
      phase: "loading",
      loaded: event.loaded,
      total: event.lengthComputable ? event.total : 0,
    }),
  );
  // Start downloading standalone track files in parallel with the main asset library;
  // they are registered only after registerLibrary(scene) so material sharing stays intact.
  const lighting = loadWorkshopLight();
  const trackLoader = createAssetLoader();
  const prefetchedTracks = new Map(
    TRACKS.filter((track) => !LIBRARY_TRACKS.has(track.id)).map((track) => {
      const promise = trackLoader.loadAsync(
        `${import.meta.env.BASE_URL}models/tracks/${track.id}.glb`,
      );
      promise.catch(() => {});
      return [track.id, promise] as const;
    }),
  );
  return (pending = libraryLoad
    .then(async ({ scene }) => {
      reportLoad({ ...loadProgress, phase: "preparing" });
      registerLibrary(scene);
      await loadTrackFiles(prefetchedTracks);
      await lighting;
      reportLoad({ ...loadProgress, phase: "ready" });
    })
    .catch((error: unknown) => {
      console.warn("Blender assets could not load", error);
      reportLoad({ ...loadProgress, phase: "error" });
    })
    .finally(() => {
      ready = true;
      loadObservers.clear();
    }));
}
/** Tracks drawn after the library was split out ship as their own small file
 * (`assets/blender/track_tools.py`); register any track the library lacks. A file
 * that fails to load fails the preload like the library does, so the loading screen
 * offers its retry instead of racing on an untextured emergency road. */
async function loadTrackFiles(
  prefetched: ReadonlyMap<string, Promise<{ scene: THREE.Group }>>,
): Promise<void> {
  const loader = createAssetLoader();
  await Promise.all(
    TRACKS.filter((track) => !library.has(`track:${track.id}`)).map(async (track) => {
      const { scene } = await (prefetched.get(track.id) ??
        loader.loadAsync(`${import.meta.env.BASE_URL}models/tracks/${track.id}.glb`));
      registerLibrary(scene);
    }),
  );
}

export function workshopLight(): THREE.Texture | null {
  return workshop;
}

export function getModel(key: string): THREE.Group | null {
  return library.get(key) ?? null;
}

/** Reuse Blender-authored surfaces on terrain created by the game. */
export function getMaterial(name: string): THREE.MeshStandardMaterial | null {
  return materials.get(name) ?? null;
}

/**
 * Share geometry and materials across all placements. With `multiDraw` (the context's
 * WEBGL_multi_draw) each surface is one batch that culls every placement on its own
 * and draws the visible ones in a single call, in both the colour and shadow passes.
 * Without it three would issue a call per visible placement, so placements instance
 * per spatial cell instead, one call per surface and visible cell.
 */
export function instancedFromModel(
  model: THREE.Group,
  transforms: THREE.Matrix4[],
  shadows = true,
  multiDraw = false,
): THREE.Group {
  const group = new THREE.Group();
  if (transforms.length === 0) return group;
  model.updateMatrixWorld(true);
  const matrix = new THREE.Matrix4();
  // Small spatial batches let both the camera and shadow pass reject offscreen trees.
  // One world-wide instance buffer would draw every placement whenever any is visible.
  const cells = new Map<string, THREE.Matrix4[]>();
  for (const transform of transforms) {
    const key = `${Math.floor(transform.elements[12] / 100)},${Math.floor(transform.elements[14] / 100)}`;
    const cell = cells.get(key);
    if (cell) cell.push(transform);
    else cells.set(key, [transform]);
  }
  model.traverse((part) => {
    if (!(part instanceof THREE.Mesh)) return;
    const meshes: (THREE.InstancedMesh | THREE.BatchedMesh)[] = [];
    // A batch takes one material; glTF exports one per primitive.
    if (multiDraw && !Array.isArray(part.material)) {
      const { geometry } = part;
      const batch = new THREE.BatchedMesh(
        transforms.length,
        geometry.getAttribute("position").count,
        geometry.index?.count ?? 0,
        part.material,
      );
      if (!part.material.transparent) batch.sortObjects = false;
      const id = batch.addGeometry(geometry);
      for (const transform of transforms)
        batch.setMatrixAt(
          batch.addInstance(id),
          matrix.multiplyMatrices(transform, part.matrixWorld),
        );
      meshes.push(batch);
    } else {
      for (const placements of cells.values()) {
        const mesh = new THREE.InstancedMesh(part.geometry, part.material, placements.length);
        placements.forEach((placement, index) =>
          mesh.setMatrixAt(index, matrix.multiplyMatrices(placement, part.matrixWorld)),
        );
        mesh.computeBoundingSphere();
        meshes.push(mesh);
      }
    }
    for (const mesh of meshes) {
      mesh.castShadow = shadows;
      mesh.receiveShadow = true;
      group.add(mesh);
    }
  });
  return group;
}
