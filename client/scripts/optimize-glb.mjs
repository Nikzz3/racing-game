// Shrinks Blender GLB exports (the asset library and standalone track files) in place.
// Run after every Blender export: `npm run optimize:glb -w client` (see assets/blender/README.md).
//
// 1. Unused extensions (KHR_materials_iridescence) and redundant identity vertex colors
//    (all-white/all-opaque COLOR_0) are stripped; VEC4 COLOR_0 with opaque alpha becomes VEC3.
// 2. UV sets on primitives whose material has no texture and unreferenced textures are dropped.
// 3. Opaque materials on closed geometry switch to single-sided (backface-culled), keeping
//    transparent materials and foliage/banner surfaces double-sided.
// 4. Over-dense meshes (broadleaf trees, high-poly cars, miniature previews, heavy garage
//    props, and over-beveled track props) are simplified with meshoptimizer while keeping
//    silhouettes, wheel contact bounds, headlights, garage floor/walls, and preview asphalt
//    decks intact.
// 5. Textures are capped at 1024px (512px for metallic/roughness maps) and encoded as WebP
//    (EXT_texture_webp) to cut download size and GPU VRAM.
// 6. Identical vertex/index buffers, meshes and images are deduplicated.
// 7. Geometry is quantized (KHR_mesh_quantization) and compressed with EXT_meshopt_compression.
//
// The script is idempotent: a second run produces a byte-identical file.
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { NodeIO, Primitive, PropertyType } from "@gltf-transform/core";
import {
  ALL_EXTENSIONS,
  EXTMeshoptCompression,
  EXTTextureWebP,
  KHRMaterialsIridescence,
  KHRMeshQuantization,
} from "@gltf-transform/extensions";
import {
  dedup,
  prune,
  quantize,
  simplifyPrimitive,
  weldPrimitive,
} from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import sharp from "sharp";

const DEFAULT_PATH = fileURLToPath(
  new URL("../public/models/rework/sunset-ridge.glb", import.meta.url),
);
// Anything denser than this is almost certainly a modifier applied by mistake in Blender.
const DENSE_MESH_VERTICES = 100_000;

const MAX_TEXTURE_SIZE = 1024;
const MAX_ROUGHNESS_SIZE = 512;

const NATURE_SIMPLIFY_ABOVE = 6_000;
const NATURE_TARGET_TRIANGLES = 3_000;
const NATURE_MAX_ERROR = 0.05;

const CAR_SIMPLIFY_ABOVE = 30_000;
const CAR_TARGET_TRIANGLES = 18_000;
const CAR_BODY_MAX_ERROR = 0.025;
const CAR_INTERIOR_MAX_ERROR = 0.08;
const CAR_WHEEL_MAX_ERROR = 0.06;
const CAR_TIRE_MAX_ERROR = 0.004;
const CAR_MIN_PRIMITIVE_TRIANGLES = 100;

const PREVIEW_SIMPLIFY_ABOVE = 15_000;
const PREVIEW_TARGET_TRIANGLES = 10_000;
const PREVIEW_MAX_ERROR = 0.03;

const GARAGE_SIMPLIFY_ABOVE = 35_000;
const GARAGE_TARGET_TRIANGLES = 20_000;
const GARAGE_MAX_ERROR = 0.02;
const GARAGE_MIN_PRIMITIVE_TRIANGLES = 500;

// Heavy instanced props whose multi-segment Blender bevels inflate draw cost; keep small
// structural/accent primitives (grandstand stands/roof/frame, barrier stripe) untouched.
const PROP_SIMPLIFY_BUDGETS = new Map([
  ["prop:grandstand", { above: 2_400, target: 1_900, minPrimitive: 250, maxError: 0.05 }],
  ["prop:barrier", { above: 120, target: 84, minPrimitive: 100, maxError: 0.05 }],
]);

// Keep double-sided rendering on foliage (including one-sided grass cards),
// matching tree bark (so trees batch into one draw), banners, and transparent surfaces.
const KEEP_DOUBLE_SIDED = /foliage|cedar bark|banner/i;
// Materials in standalone track files that inherit textures from the main asset library.
const SHARED_TEXTURED_MATERIALS = /gravel|grass|concrete|plaster|metal|shutter/i;

const [input = DEFAULT_PATH, output = input] = process.argv.slice(2);

await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  "meshopt.encoder": MeshoptEncoder,
  "meshopt.decoder": MeshoptDecoder,
});

const before = (await stat(input)).size;
const document = await io.read(input);
const root = document.getRoot();
const vertexCount = (mesh) =>
  (mesh?.listPrimitives() ?? []).reduce(
    (sum, primitive) => sum + (primitive.getAttribute("POSITION")?.getCount() ?? 0),
    0,
  );
const primitiveTriangles = (primitive) =>
  (primitive.getIndices() ?? primitive.getAttribute("POSITION")).getCount() / 3;
const triangleCount = (mesh) =>
  mesh.listPrimitives().reduce((sum, primitive) => sum + primitiveTriangles(primitive), 0);

// Strip heavy physical iridescence extension (unused on active car finishes).
for (const extension of root.listExtensionsUsed()) {
  if (extension.extensionName === KHRMaterialsIridescence.EXTENSION_NAME) {
    extension.dispose();
  }
}

// Drop identity white COLOR_0 attributes (e.g. car:sedan-sports) and strip redundant
// all-1s alpha from VEC4 COLOR_0 so runtime car batching can merge those meshes cleanly.
const colorSample = [0, 0, 0, 1];
for (const mesh of root.listMeshes()) {
  for (const primitive of mesh.listPrimitives()) {
    const color = primitive.getAttribute("COLOR_0");
    if (!color) continue;
    const type = color.getType();
    if (type !== "VEC3" && type !== "VEC4") continue;
    const count = color.getCount();
    let allWhite = true;
    let allOpaque = true;
    for (let i = 0; i < count; i++) {
      color.getElement(i, colorSample);
      if (colorSample[0] < 0.999 || colorSample[1] < 0.999 || colorSample[2] < 0.999) {
        allWhite = false;
      }
      if (type === "VEC4" && colorSample[3] < 0.999) {
        allOpaque = false;
      }
      if (!allWhite && !allOpaque) break;
    }
    if (allWhite && allOpaque) {
      primitive.setAttribute("COLOR_0", null);
    } else if (type === "VEC4" && allOpaque) {
      const rgb = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        color.getElement(i, colorSample);
        rgb[i * 3] = colorSample[0];
        rgb[i * 3 + 1] = colorSample[1];
        rgb[i * 3 + 2] = colorSample[2];
      }
      primitive.setAttribute("COLOR_0", document.createAccessor().setType("VEC3").setArray(rgb));
    }
  }
}

// Disable doubleSided on opaque closed surfaces (cars, buildings, rocks, track geometry).
for (const material of root.listMaterials()) {
  if (material.getAlphaMode() !== "OPAQUE") continue;
  if (KEEP_DOUBLE_SIDED.test(material.getName())) continue;
  material.setDoubleSided(false);
}

// Standalone track files are exported without textures and inherit textured materials from the
// main library at runtime: keep UVs on those shared textured surfaces, drop unused UVs elsewhere
// (e.g. untextured preview trees) so flat-shaded simplification recognizes them.
const hasEmbeddedTextures = root.listTextures().length > 0;
if (!hasEmbeddedTextures) {
  for (const mesh of root.listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const matName = primitive.getMaterial()?.getName() ?? "";
      if (SHARED_TEXTURED_MATERIALS.test(matName)) continue;
      for (const semantic of primitive.listSemantics()) {
        if (semantic.startsWith("TEXCOORD_")) primitive.setAttribute(semantic, null);
      }
    }
  }
}

// Drop vertex attributes no material reads and unreferenced textures before simplification.
await document.transform(
  prune({
    propertyTypes: [
      PropertyType.MESH,
      PropertyType.PRIMITIVE,
      PropertyType.ACCESSOR,
      PropertyType.TEXTURE,
    ],
    keepLeaves: true,
    keepAttributes: !hasEmbeddedTextures,
    keepExtras: true,
  }),
);

// Untextured, uncoloured triangles whose three corners always share one normal: rebuilding
// flat normals after simplification then loses nothing.
function isFlatShaded(primitive) {
  const semantics = primitive.listSemantics().sort().join();
  const indices = primitive.getIndices()?.getArray();
  const normals = primitive.getAttribute("NORMAL")?.getArray();
  if (primitive.getMode() !== Primitive.Mode.TRIANGLES || semantics !== "NORMAL,POSITION")
    return false;
  if (!indices || !normals || primitive.listTargets().length > 0) return false;
  for (let corner = 0; corner < indices.length; corner++) {
    const first = indices[corner - (corner % 3)] * 3;
    for (let axis = 0; axis < 3; axis++)
      if (normals[indices[corner] * 3 + axis] !== normals[first + axis]) return false;
  }
  return true;
}

function simplifyFlatShaded(primitive, ratio, error = NATURE_MAX_ERROR) {
  const posAttr = primitive.getAttribute("POSITION");
  const isQuantizedPos = posAttr.getNormalized() && posAttr.getArray() instanceof Int16Array;
  primitive.setAttribute("NORMAL", null);
  weldPrimitive(primitive);
  simplifyPrimitive(primitive, {
    simplifier: MeshoptSimplifier,
    ratio,
    error,
    lockBorder: false,
  });
  const indices = primitive.getIndices().getArray();
  const source = primitive.getAttribute("POSITION").getArray();
  const positions = isQuantizedPos
    ? new Int16Array(indices.length * 3)
    : new Float32Array(indices.length * 3);
  const normals = isQuantizedPos
    ? new Int16Array(indices.length * 3)
    : new Float32Array(indices.length * 3);
  for (let corner = 0; corner < indices.length; corner++) {
    positions.set(source.subarray(indices[corner] * 3, indices[corner] * 3 + 3), corner * 3);
  }
  for (let face = 0; face < positions.length; face += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = positions.subarray(face, face + 9);
    const [ux, uy, uz, vx, vy, vz] = [bx - ax, by - ay, bz - az, cx - ax, cy - ay, cz - az];
    const normal = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const length = Math.hypot(...normal);
    const unit = length > 0 ? normal.map((n) => n / length) : [0, 1, 0];
    const encoded = isQuantizedPos
      ? unit.map((n) => Math.max(-32767, Math.min(32767, Math.round(n * 32767))))
      : unit;
    for (let corner = 0; corner < 9; corner += 3) normals.set(encoded, face + corner);
  }
  const accessor = (array) =>
    document.createAccessor().setType("VEC3").setArray(array).setNormalized(isQuantizedPos);
  primitive
    .setIndices(null)
    .setAttribute("POSITION", accessor(positions))
    .setAttribute("NORMAL", accessor(normals));
  // Corners that share a position and a face normal become one vertex again, as in the export.
  weldPrimitive(primitive);
}

function simplifySmoothByPosition(primitive, ratio, error) {
  if (
    primitive.getMode() !== Primitive.Mode.TRIANGLES ||
    primitive.listSemantics().sort().join() !== "NORMAL,POSITION" ||
    primitive.listTargets().length > 0
  ) {
    return;
  }
  primitive.setAttribute("NORMAL", null);
  weldPrimitive(primitive);
  simplifyPrimitive(primitive, {
    simplifier: MeshoptSimplifier,
    ratio,
    error,
    lockBorder: false,
  });
  const indices = primitive.getIndices().getArray();
  const positions = primitive.getAttribute("POSITION").getArray();
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3;
    const b = indices[i + 1] * 3;
    const c = indices[i + 2] * 3;
    const ux = positions[b] - positions[a];
    const uy = positions[b + 1] - positions[a + 1];
    const uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a];
    const vy = positions[c + 1] - positions[a + 1];
    const vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    for (const v of [a, b, c]) {
      normals[v] += nx;
      normals[v + 1] += ny;
      normals[v + 2] += nz;
    }
  }
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (len > 0) {
      normals[i] /= len;
      normals[i + 1] /= len;
      normals[i + 2] /= len;
    } else {
      normals[i + 1] = 1;
    }
  }
  primitive.setAttribute("NORMAL", document.createAccessor().setType("VEC3").setArray(normals));
}

function simplifySmooth(primitive, ratio, error, lockBorder = true) {
  if (primitive.getMode() !== Primitive.Mode.TRIANGLES || primitive.listTargets().length > 0)
    return;
  weldPrimitive(primitive);
  simplifyPrimitive(primitive, {
    simplifier: MeshoptSimplifier,
    ratio,
    error,
    lockBorder,
  });
}

function insideNode(node, predicate) {
  for (let current = node; current; current = current.getParentNode()) {
    if (predicate(current)) return true;
  }
  return false;
}

const simplifiedMeshes = new Set();

// 1. Nature models: keep tree species below NATURE_SIMPLIFY_ABOVE untouched (exact tri budgets).
for (const model of root.listNodes()) {
  if (!model.getName().startsWith("nature:")) continue;
  const meshes = new Set();
  model.traverse((node) => node.getMesh() && meshes.add(node.getMesh()));
  const triangles = [...meshes].reduce((sum, mesh) => sum + triangleCount(mesh), 0);
  if (triangles <= NATURE_SIMPLIFY_ABOVE) continue;
  const ratio = NATURE_TARGET_TRIANGLES / triangles;
  for (const mesh of meshes) {
    if (simplifiedMeshes.has(mesh)) continue;
    simplifiedMeshes.add(mesh);
    for (const primitive of mesh.listPrimitives()) {
      if (isFlatShaded(primitive)) simplifyFlatShaded(primitive, ratio);
      else console.warn(`warning: ${mesh.getName()} is not flat-shaded; not simplified.`);
    }
  }
  const after = [...meshes].reduce((sum, mesh) => sum + triangleCount(mesh), 0);
  console.log(
    `simplify: ${model.getName()} ${triangles.toLocaleString("en")} -> ` +
      `${after.toLocaleString("en")} triangles.`,
  );
}

// 2. High-poly cars (e.g. car:race, car:race-future): simplify heavy sub-meshes while keeping
//    Warm_headlights untouched and preserving bodywork silhouettes & wheel contact bounds.
for (const model of root.listNodes()) {
  if (!model.getName().startsWith("car:")) continue;
  const entries = [];
  const seen = new Set();
  model.traverse((node) => {
    const mesh = node.getMesh();
    if (!mesh || seen.has(mesh)) return;
    seen.add(mesh);
    entries.push({
      node,
      mesh,
      isHeadlight: insideNode(node, (n) => n.getName().includes("Warm_headlights")),
      isWheel: insideNode(node, (n) => n.getName().startsWith("wheel_")),
      isBodywork: Boolean(
        node.getExtras()?.authored_bodywork || node.getParentNode()?.getExtras()?.authored_bodywork,
      ),
    });
  });
  const triangles = entries.reduce((sum, entry) => sum + triangleCount(entry.mesh), 0);
  if (triangles <= CAR_SIMPLIFY_ABOVE) continue;
  let fixedTriangles = 0;
  for (const { mesh, isHeadlight } of entries) {
    for (const primitive of mesh.listPrimitives()) {
      const count = primitiveTriangles(primitive);
      if (isHeadlight || count <= CAR_MIN_PRIMITIVE_TRIANGLES) fixedTriangles += count;
    }
  }
  const reducible = Math.max(1, triangles - fixedTriangles);
  const ratio = Math.min(1, Math.max(0.12, (CAR_TARGET_TRIANGLES - fixedTriangles) / reducible));
  for (const { node, mesh, isHeadlight, isWheel, isBodywork } of entries) {
    if (isHeadlight || simplifiedMeshes.has(mesh)) continue;
    simplifiedMeshes.add(mesh);
    const isTire = isWheel && /tire/i.test(node.getName());
    const error = isTire
      ? CAR_TIRE_MAX_ERROR
      : isWheel
        ? CAR_WHEEL_MAX_ERROR
        : isBodywork
          ? CAR_BODY_MAX_ERROR
          : CAR_INTERIOR_MAX_ERROR;
    for (const primitive of mesh.listPrimitives()) {
      const beforeTris = primitiveTriangles(primitive);
      if (beforeTris <= CAR_MIN_PRIMITIVE_TRIANGLES) continue;
      if (!isBodywork && !isTire && primitive.listSemantics().sort().join() === "NORMAL,POSITION") {
        simplifySmoothByPosition(primitive, ratio, error);
      } else {
        simplifySmooth(primitive, ratio, error, isTire);
      }
    }
  }
  const after = entries.reduce((sum, entry) => sum + triangleCount(entry.mesh), 0);
  console.log(
    `simplify: ${model.getName()} ${triangles.toLocaleString("en")} -> ` +
      `${after.toLocaleString("en")} triangles.`,
  );
}

const isPreviewAsphalt = (node) => /Fine[_ ]asphalt/i.test(node.getName());
const isGarageStructure = (node) => /floor|walls/i.test(node.getName());

// 3. Track preview miniatures: simplify heavy trees & props while keeping Fine asphalt intact.
for (const model of root.listNodes()) {
  if (!model.getName().startsWith("preview:")) continue;
  const instances = [];
  model.traverse((node) => {
    const mesh = node.getMesh();
    if (mesh) instances.push({ node, mesh });
  });
  const triangles = instances.reduce((sum, entry) => sum + triangleCount(entry.mesh), 0);
  if (triangles <= PREVIEW_SIMPLIFY_ABOVE) continue;
  let fixedTriangles = 0;
  for (const { node, mesh } of instances) {
    if (isPreviewAsphalt(node)) fixedTriangles += triangleCount(mesh);
  }
  const reducible = Math.max(1, triangles - fixedTriangles);
  const ratio = Math.min(1, Math.max(0.1, (PREVIEW_TARGET_TRIANGLES - fixedTriangles) / reducible));
  for (const { node, mesh } of instances) {
    if (isPreviewAsphalt(node) || simplifiedMeshes.has(mesh)) continue;
    simplifiedMeshes.add(mesh);
    for (const primitive of mesh.listPrimitives()) {
      if (primitiveTriangles(primitive) <= 250) continue;
      if (isFlatShaded(primitive)) simplifyFlatShaded(primitive, ratio, NATURE_MAX_ERROR);
      else simplifySmooth(primitive, ratio, PREVIEW_MAX_ERROR, false);
    }
  }
  const after = instances.reduce((sum, entry) => sum + triangleCount(entry.mesh), 0);
  console.log(
    `simplify: ${model.getName()} ${triangles.toLocaleString("en")} -> ` +
      `${after.toLocaleString("en")} triangles.`,
  );
}

// 4. Garage environment: simplify heavy non-floor/non-wall props.
for (const model of root.listNodes()) {
  if (model.getName() !== "environment:garage") continue;
  const entries = [];
  const seen = new Set();
  model.traverse((node) => {
    const mesh = node.getMesh();
    if (!mesh || seen.has(mesh)) return;
    seen.add(mesh);
    entries.push({ node, mesh });
  });
  const triangles = entries.reduce((sum, entry) => sum + triangleCount(entry.mesh), 0);
  if (triangles <= GARAGE_SIMPLIFY_ABOVE) continue;
  let fixedTriangles = 0;
  for (const { node, mesh } of entries) {
    for (const primitive of mesh.listPrimitives()) {
      const count = primitiveTriangles(primitive);
      if (isGarageStructure(node) || count <= GARAGE_MIN_PRIMITIVE_TRIANGLES)
        fixedTriangles += count;
    }
  }
  const reducible = Math.max(1, triangles - fixedTriangles);
  const ratio = Math.min(1, Math.max(0.12, (GARAGE_TARGET_TRIANGLES - fixedTriangles) / reducible));
  for (const { node, mesh } of entries) {
    if (isGarageStructure(node) || simplifiedMeshes.has(mesh)) continue;
    simplifiedMeshes.add(mesh);
    for (const primitive of mesh.listPrimitives()) {
      if (primitiveTriangles(primitive) <= GARAGE_MIN_PRIMITIVE_TRIANGLES) continue;
      if (isFlatShaded(primitive)) simplifyFlatShaded(primitive, ratio, GARAGE_MAX_ERROR);
      else simplifySmooth(primitive, ratio, GARAGE_MAX_ERROR, true);
    }
  }
  const after = entries.reduce((sum, entry) => sum + triangleCount(entry.mesh), 0);
  console.log(
    `simplify: ${model.getName()} ${triangles.toLocaleString("en")} -> ` +
      `${after.toLocaleString("en")} triangles.`,
  );
}

// 5. Heavy instanced track props (grandstands, barriers): collapse multi-segment bevels while
//    preserving clean architectural silhouettes and keeping small structural primitives intact.
for (const model of root.listNodes()) {
  const budget = PROP_SIMPLIFY_BUDGETS.get(model.getName());
  if (!budget) continue;
  const meshes = new Set();
  model.traverse((node) => node.getMesh() && meshes.add(node.getMesh()));
  const triangles = [...meshes].reduce((sum, mesh) => sum + triangleCount(mesh), 0);
  if (triangles <= budget.above) continue;
  let fixedTriangles = 0;
  for (const mesh of meshes) {
    for (const primitive of mesh.listPrimitives()) {
      const count = primitiveTriangles(primitive);
      if (count <= budget.minPrimitive) fixedTriangles += count;
    }
  }
  const reducible = Math.max(1, triangles - fixedTriangles);
  const ratio = Math.min(1, Math.max(0.08, (budget.target - fixedTriangles) / reducible));
  for (const mesh of meshes) {
    if (simplifiedMeshes.has(mesh)) continue;
    simplifiedMeshes.add(mesh);
    for (const primitive of mesh.listPrimitives()) {
      if (primitiveTriangles(primitive) <= budget.minPrimitive) continue;
      if (
        primitive.getMode() === Primitive.Mode.TRIANGLES &&
        primitive.listSemantics().sort().join() === "NORMAL,POSITION" &&
        primitive.listTargets().length === 0
      ) {
        simplifyFlatShaded(primitive, ratio, budget.maxError);
      } else {
        simplifySmooth(primitive, ratio, budget.maxError, false);
      }
    }
  }
  const after = [...meshes].reduce((sum, mesh) => sum + triangleCount(mesh), 0);
  console.log(
    `simplify: ${model.getName()} ${triangles.toLocaleString("en")} -> ` +
      `${after.toLocaleString("en")} triangles.`,
  );
}

// Simplification replaces geometry buffers; remove the now-unreferenced accessors.
await document.transform(
  prune({
    propertyTypes: [
      PropertyType.MESH,
      PropertyType.PRIMITIVE,
      PropertyType.ACCESSOR,
      PropertyType.TEXTURE,
    ],
    keepLeaves: true,
    keepAttributes: !hasEmbeddedTextures,
    keepExtras: true,
  }),
);

// Classify textures by material slot so metallic/roughness maps resize to 512px max
// and normal maps get higher WebP quality.
const normalTextures = new Set();
const metallicRoughnessTextures = new Set();
const colorOrNormalTextures = new Set();
for (const material of root.listMaterials()) {
  const base = material.getBaseColorTexture();
  const normal = material.getNormalTexture();
  const mr = material.getMetallicRoughnessTexture();
  if (base) colorOrNormalTextures.add(base);
  if (normal) {
    normalTextures.add(normal);
    colorOrNormalTextures.add(normal);
  }
  if (mr) metallicRoughnessTextures.add(mr);
}

for (const texture of root.listTextures()) {
  const image = texture.getImage();
  if (!image) continue;
  const name = texture.getName();
  const isNormal = normalTextures.has(texture) || /_nor_/i.test(name);
  const isMetallicRoughness =
    !colorOrNormalTextures.has(texture) &&
    (metallicRoughnessTextures.has(texture) || /rough|metallic/i.test(name));
  const maxDim = isMetallicRoughness ? MAX_ROUGHNESS_SIZE : MAX_TEXTURE_SIZE;
  const meta = await sharp(image).metadata();
  const needsResize = (meta.width ?? 0) > maxDim || (meta.height ?? 0) > maxDim;
  // Already WebP and within size cap: skip re-encoding so a second run is byte-identical.
  if (texture.getMimeType() === "image/webp" && !needsResize) continue;
  let pipeline = sharp(image).toColourspace("srgb");
  if (needsResize) {
    pipeline = pipeline.resize({
      width: maxDim,
      height: maxDim,
      fit: "inside",
      withoutEnlargement: true,
    });
  }
  const encoded = await pipeline
    .webp(isNormal ? { quality: 92, effort: 6 } : { quality: 84, effort: 6 })
    .toBuffer();
  texture.setImage(new Uint8Array(encoded)).setMimeType("image/webp");
}

if (root.listTextures().some((texture) => texture.getMimeType() === "image/webp")) {
  document.createExtension(EXTTextureWebP).setRequired(true);
}

await document.transform(
  // Materials are looked up by name at runtime, so only merge unnamed data.
  dedup({ propertyTypes: [PropertyType.ACCESSOR, PropertyType.MESH, PropertyType.TEXTURE] }),
);

// Quantize geometry once (idempotent on already-quantized files) before meshopt compression.
// 16-bit positions preserve sub-millimeter garage floor and tire contact precision while
// halving vertex buffer VRAM relative to Float32.
const alreadyQuantized = root
  .listExtensionsUsed()
  .some((extension) => extension.extensionName === KHRMeshQuantization.EXTENSION_NAME);
if (!alreadyQuantized) {
  await document.transform(
    quantize({
      quantizePosition: 16,
      quantizeNormal: 10,
      quantizeTexcoord: 12,
      cleanup: false,
    }),
  );
  await document.transform(
    prune({
      propertyTypes: [PropertyType.ACCESSOR],
      keepLeaves: true,
      keepAttributes: true,
      keepExtras: true,
    }),
    dedup({ propertyTypes: [PropertyType.ACCESSOR] }),
  );
}

document
  .createExtension(EXTMeshoptCompression)
  .setRequired(true)
  // Despite its name, QUANTIZE is the filter-free mode: it stores the data as given.
  .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });

for (const node of root.listNodes()) {
  const vertices = vertexCount(node.getMesh());
  if (vertices > DENSE_MESH_VERTICES) {
    console.warn(
      `warning: ${node.getName()} has ${vertices.toLocaleString("en")} vertices; ` +
        "check its Blender modifiers before shipping.",
    );
  }
}

await io.write(output, document);
const after = (await stat(output)).size;
const mb = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`;
console.log(`${output}: ${mb(before)} -> ${mb(after)}`);
