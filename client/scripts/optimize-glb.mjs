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
//    decks intact. Car panels are turned to face the cameras, since culling (3) would
//    otherwise open holes where they are inside-out or seen from both sides.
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
  compactPrimitive,
  dedup,
  prune,
  quantize,
  simplifyPrimitive,
  weldPrimitive,
} from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import sharp from "sharp";
import { visibleSides } from "./visible-sides.ts";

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

// Well above the simplified cars, so a second run leaves them alone.
const CAR_SIMPLIFY_ABOVE = 50_000;
// How far a surface may move, in metres. meshoptimizer's own error is a share of each mesh's
// size, which let a 4.6 m body move 11 cm: panels crumpled and grille meshes vanished.
const CAR_BODY_MAX_ERROR = 0.005;
const CAR_TRIM_MAX_ERROR = 0.02;
const CAR_INTERIOR_MAX_ERROR = 0.03;
// Behind opaque windows: only a Pacer's translucent car shows it.
const CAR_INTERIOR = /Interior|Seat|Pedals|Floormat/;
const CAR_WHEEL_MAX_ERROR = 0.02;
const CAR_TIRE_MAX_ERROR = 0.008;
// Metres of error a fully turned normal counts as on the coachwork, so highlights keep their shape.
const CAR_BODY_NORMAL_WEIGHT = 0.05;
const CAR_MIN_PRIMITIVE_TRIANGLES = 100;
// Cameras stay near or above the road.
const CAR_VIEW_ELEVATIONS = [-10, 0, 10, 25, 50, 75];
// The Hyper's shell is empty behind its grilles, ducts and tail, so the road shows straight
// through the car. These dark boxes inside it, clear of the steered wheels, block the view.
const CAR_CORES = new Map([
  [
    "car:race-future",
    {
      material: "race-future Interior_Black",
      boxes: [
        { min: [-3.4, 0.1, -1.68], max: [-2.3, 0.54, 1.5] },
        { min: [-3.6, 0.5, -1.2], max: [-2.1, 0.78, -1] },
        { min: [-3.55, 0.12, -1.25], max: [-2.15, 0.5, 0.6] },
        { min: [-3.72, 0.12, 1.62], max: [-1.98, 0.44, 1.7] },
        { min: [-3.6, 0.09, 1.6], max: [-2.1, 0.12, 1.78] },
        { min: [-3.25, 0.09, 1.78], max: [-2.45, 0.12, 2] },
      ],
    },
  ],
]);
// Fewer pixels than this over all views is a glancing edge, not a visible back.
const SECOND_SIDE_MIN_PIXELS = 8;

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

function simplifyCarSurface(primitive, error, normalWeight, flags = []) {
  weldPrimitive(primitive);
  const vectors = (semantic) => {
    const accessor = primitive.getAttribute(semantic);
    const values = new Float32Array(accessor.getCount() * 3);
    for (let i = 0; i < accessor.getCount(); i++)
      values.set(accessor.getElement(i, []).slice(0, 3), i * 3);
    return values;
  };
  const [indices] = MeshoptSimplifier.simplifyWithAttributes(
    new Uint32Array(primitive.getIndices().getArray()),
    vectors("POSITION"),
    3,
    vectors("NORMAL"),
    3,
    [normalWeight, normalWeight, normalWeight],
    null,
    0,
    error,
    ["ErrorAbsolute", ...flags],
  );
  primitive.setIndices(document.createAccessor().setType("SCALAR").setArray(indices));
  compactPrimitive(primitive);
}

/** Adds the car's CAR_CORES boxes as one mesh, in the car's own space. */
function addCore(car, { material, boxes }) {
  const positions = [];
  const normals = [];
  const indices = [];
  for (const { min, max } of boxes) {
    for (const axis of [0, 1, 2]) {
      for (const sign of [-1, 1]) {
        const [u, v] =
          sign > 0 ? [(axis + 1) % 3, (axis + 2) % 3] : [(axis + 2) % 3, (axis + 1) % 3];
        const first = positions.length / 3;
        for (const [atU, atV] of [
          [min, min],
          [max, min],
          [max, max],
          [min, max],
        ]) {
          const corner = [];
          corner[axis] = (sign > 0 ? max : min)[axis];
          corner[u] = atU[u];
          corner[v] = atV[v];
          positions.push(...corner);
          normals.push(...[0, 1, 2].map((i) => (i === axis ? sign : 0)));
        }
        indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
      }
    }
  }
  const vectors = (values) =>
    document.createAccessor().setType("VEC3").setArray(new Float32Array(values));
  const primitive = document
    .createPrimitive()
    .setMaterial(root.listMaterials().find((candidate) => candidate.getName() === material))
    .setAttribute("POSITION", vectors(positions))
    .setAttribute("NORMAL", vectors(normals))
    .setIndices(document.createAccessor().setType("SCALAR").setArray(new Uint16Array(indices)));
  const name = `${car.getName().replace(":", "_")}_Core`;
  const mesh = document.createMesh(name).addPrimitive(primitive);
  // The game keeps it out of translucent Pacers, which would show it as a box.
  const node = document.createNode(name).setMesh(mesh).setExtras({ car_core: true });
  car.addChild(node);
  return { node, mesh };
}

/**
 * Turns panels to face whoever can see them. Mirrored panels of a car can come out of
 * Blender inside-out (winding and normals alike), and single sheets such as spoilers and
 * grilles show both sides. Both look right only while two-sided, so backface culling opens
 * holes in the car. Flips each connected panel that mostly shows its back, then gives the
 * triangles whose back is still visible a second, reversed face.
 */
function faceOutwards(surfaces) {
  const panels = surfaces.map(({ node, primitive }) => {
    const indices = primitive.getIndices().getArray();
    const position = primitive.getAttribute("POSITION");
    const matrix = node.getWorldMatrix();
    const corners = new Float32Array(indices.length * 3);
    for (let corner = 0; corner < indices.length; corner++) {
      const [x, y, z] = position.getElement(indices[corner], []);
      for (let axis = 0; axis < 3; axis++)
        corners[corner * 3 + axis] =
          matrix[axis] * x + matrix[4 + axis] * y + matrix[8 + axis] * z + matrix[12 + axis];
    }
    return { primitive, corners };
  });
  const all = new Float32Array(panels.reduce((sum, { corners }) => sum + corners.length, 0));
  let offset = 0;
  for (const { corners } of panels) {
    all.set(corners, offset);
    offset += corners.length;
  }
  const { front, back } = visibleSides(all, CAR_VIEW_ELEVATIONS);
  const total = { flipped: 0, doubled: 0 };
  let first = 0;
  for (const { primitive, corners } of panels) {
    const indices = primitive.getIndices().getArray();
    const kept = [];
    const reversed = [];
    for (const panel of connectedPanels(corners)) {
      const pixels = (side) => panel.reduce((sum, triangle) => sum + side[first + triangle], 0);
      const flip = pixels(back) > pixels(front);
      for (const triangle of panel) {
        const face = indices.slice(triangle * 3, triangle * 3 + 3);
        const bothSides = (flip ? front : back)[first + triangle] >= SECOND_SIDE_MIN_PIXELS;
        if (!flip || bothSides) kept.push(...face);
        if (flip || bothSides) reversed.push(...face.toReversed());
        if (bothSides) total.doubled++;
        else if (flip) total.flipped++;
      }
    }
    if (reversed.length > 0) setFaces(primitive, kept, reversed);
    first += indices.length / 3;
  }
  return total;
}

/** Groups triangles joined along an edge with matching winding, by position. */
function connectedPanels(corners) {
  const triangles = corners.length / 9;
  const parent = Array.from({ length: triangles }, (_, triangle) => triangle);
  const find = (triangle) => {
    while (parent[triangle] !== triangle) triangle = parent[triangle] = parent[parent[triangle]];
    return triangle;
  };
  const edges = new Map();
  const key = (corner) => corners.subarray(corner * 3, corner * 3 + 3).join();
  const eachEdge = (visit) => {
    for (let triangle = 0; triangle < triangles; triangle++) {
      const points = [0, 1, 2].map((corner) => key(triangle * 3 + corner));
      points.forEach((point, corner) => visit(point, points[(corner + 1) % 3], triangle));
    }
  };
  eachEdge((from, to, triangle) => edges.set(`${from}|${to}`, triangle));
  eachEdge((from, to, triangle) => {
    const neighbour = edges.get(`${to}|${from}`);
    if (neighbour !== undefined) parent[find(triangle)] = find(neighbour);
  });
  return Map.groupBy(parent.keys(), find).values();
}

/** Draws `kept` as authored and `reversed` from copied vertices whose normals point back. */
function setFaces(primitive, kept, reversed) {
  const count = primitive.getAttribute("POSITION").getCount();
  for (const semantic of primitive.listSemantics()) {
    const source = primitive.getAttribute(semantic);
    const values = source.getArray();
    const copy = semantic === "NORMAL" ? values.map((value) => -value) : values;
    const array = new values.constructor(values.length * 2);
    array.set(values);
    array.set(copy, values.length);
    primitive.setAttribute(
      semantic,
      document
        .createAccessor()
        .setType(source.getType())
        .setNormalized(source.getNormalized())
        .setArray(array),
    );
  }
  const indices = new Uint32Array([...kept, ...reversed.map((index) => index + count)]);
  primitive.setIndices(document.createAccessor().setType("SCALAR").setArray(indices));
  compactPrimitive(primitive);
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

// 2. High-poly cars (car:race, car:race-future): simplify within a visible tolerance, keeping
//    Warm_headlights untouched, then turn every opaque panel towards the cameras.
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
  for (const { mesh, isHeadlight, isWheel, isBodywork } of entries) {
    if (isHeadlight) continue;
    const isTire =
      isWheel && mesh.listPrimitives().some((p) => /tire/i.test(p.getMaterial().getName()));
    const isInterior = mesh
      .listPrimitives()
      .every((p) => CAR_INTERIOR.test(p.getMaterial().getName()));
    const error = isTire
      ? CAR_TIRE_MAX_ERROR
      : isWheel
        ? CAR_WHEEL_MAX_ERROR
        : isBodywork
          ? CAR_BODY_MAX_ERROR
          : isInterior
            ? CAR_INTERIOR_MAX_ERROR
            : CAR_TRIM_MAX_ERROR;
    for (const primitive of mesh.listPrimitives()) {
      if (primitiveTriangles(primitive) > CAR_MIN_PRIMITIVE_TRIANGLES)
        // Wheels blur and interiors hide: collapsing their creases too halves their triangles.
        simplifyCarSurface(
          primitive,
          error,
          isBodywork ? CAR_BODY_NORMAL_WEIGHT : 0,
          isWheel || isInterior ? ["Permissive"] : [],
        );
    }
  }
  const core = CAR_CORES.get(model.getName());
  if (core) entries.push(addCore(model, core));
  const simplified = entries.reduce((sum, entry) => sum + triangleCount(entry.mesh), 0);
  // Wheels are solid, and turn and steer, so the body may not count on them for cover.
  const { flipped, doubled } = faceOutwards(
    entries
      .filter((entry) => !entry.isWheel)
      .flatMap(({ node, mesh }) =>
        mesh
          .listPrimitives()
          .filter((primitive) => primitive.getMaterial()?.getAlphaMode() === "OPAQUE")
          .map((primitive) => ({ node, primitive })),
      ),
  );
  console.log(
    `simplify: ${model.getName()} ${triangles.toLocaleString("en")} -> ` +
      `${simplified.toLocaleString("en")} triangles, then turned ${flipped} outwards and ` +
      `gave ${doubled} a second side.`,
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
