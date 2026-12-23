import * as THREE from "three";
import { CAR_VARIANTS, type Variant } from "@racing/shared";
import { hashString } from "../util";
import { getModel } from "./models";
import { LABEL_LAYER } from "./pipeline";
import { renderQuality } from "./quality";

const COLORS = [0xd65b34, 0x4b7e9d, 0x688b56, 0xd2ac4a, 0x987caa, 0xb77b42, 0x438d86, 0xcc8591];
interface MovingParts {
  wheels: THREE.Object3D[];
  fronts: THREE.Object3D[];
  radius: number;
}
interface BodyFit {
  scale: number;
  lift: number;
}
export interface CarMeshOptions {
  contactShadow?: boolean;
  numberPlate?: boolean;
}
// Exact bounds visit every vertex, which takes milliseconds per car and far
// longer for the densest models. Library models never change, so fit each once
// instead of stalling a frame whenever a car spawns mid-race.
const bodyFits = new WeakMap<THREE.Object3D, BodyFit>();

// Keep the library untouched. Cars of one model (including the precompile
// template) can all use the same finish, but the front and rear share an
// optics atlas and need different illumination, and medium/low tiers drop
// clearcoat onto MeshStandardMaterial to skip the physical clearcoat BRDF.
const finishesHigh = new WeakMap<THREE.Material, THREE.Material>();
const finishesStandard = new WeakMap<THREE.Material, THREE.Material>();
const headlampsHigh = new WeakMap<THREE.Material, THREE.Material>();
const headlampsStandard = new WeakMap<THREE.Material, THREE.Material>();

function downgradePhysicalMaterial(source: THREE.MeshPhysicalMaterial): THREE.MeshStandardMaterial {
  const standard = new THREE.MeshStandardMaterial({
    name: source.name,
    color: source.color.clone(),
    roughness: source.roughness,
    metalness: source.metalness,
    map: source.map,
    normalMap: source.normalMap,
    normalScale: source.normalScale.clone(),
    roughnessMap: source.roughnessMap,
    metalnessMap: source.metalnessMap,
    aoMap: source.aoMap,
    aoMapIntensity: source.aoMapIntensity,
    emissive: source.emissive.clone(),
    emissiveMap: source.emissiveMap,
    emissiveIntensity: source.emissiveIntensity,
    transparent: source.transparent,
    opacity: source.opacity,
    alphaTest: source.alphaTest,
    depthWrite: source.depthWrite,
    side: source.side,
    vertexColors: source.vertexColors,
    flatShading: source.flatShading,
  });
  return standard;
}

function carFinish(source: THREE.Material, front: boolean): THREE.Material {
  if (!(source instanceof THREE.MeshStandardMaterial)) return source;
  const highQuality = renderQuality().tier === "high";
  const cache = front
    ? highQuality
      ? headlampsHigh
      : headlampsStandard
    : highQuality
      ? finishesHigh
      : finishesStandard;
  const cached = cache.get(source);
  if (cached) return cached;
  const isClearcoat = source instanceof THREE.MeshPhysicalMaterial && source.clearcoat > 0;
  const isOptics = source.name.endsWith(" Optics");
  const isBrake = /Brakelight|StopLightRed/.test(source.name);
  const isGlass = / (Glass|WindowGlassMat)$/.test(source.name);
  if (!isOptics && !isBrake && !isGlass && !isClearcoat) {
    cache.set(source, source);
    return source;
  }
  const material: THREE.MeshStandardMaterial =
    !highQuality && source instanceof THREE.MeshPhysicalMaterial
      ? downgradePhysicalMaterial(source)
      : source.clone();
  if (isOptics) {
    // The atlas includes reversing and indicator lenses. Only light the red
    // channel at the back, leaving the other lenses to catch ambient light.
    if (front) material.emissive.setRGB(1.2, 1.3, 1.45);
    else material.emissive.setRGB(1.45, 0.08, 0.03);
  } else if (isBrake) {
    material.emissiveIntensity = 5;
  } else if (isGlass) {
    material.color.setHex(0x587281);
    material.roughness = 0.055;
    material.metalness = 0.86;
  } else if (isClearcoat) {
    if (material instanceof THREE.MeshPhysicalMaterial) {
      material.clearcoat = 1;
      material.clearcoatRoughness = 0.09;
    }
    if (material.name === "hatchback-sports Body") {
      material.color.setHex(0xffad59);
      material.metalness = 0.42;
    }
  }
  cache.set(source, material);
  return material;
}

const SHADOW_TEXTURE_SIZE = 64;
let shadowTexture: THREE.CanvasTexture | null | undefined;

function getContactShadowTexture(): THREE.CanvasTexture | null {
  if (shadowTexture !== undefined) return shadowTexture;
  if (typeof document === "undefined") return (shadowTexture = null);
  const canvas = document.createElement("canvas");
  canvas.width = SHADOW_TEXTURE_SIZE;
  canvas.height = SHADOW_TEXTURE_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return (shadowTexture = null);
  if (typeof ctx.createImageData === "function" && typeof ctx.putImageData === "function") {
    const img = ctx.createImageData(SHADOW_TEXTURE_SIZE, SHADOW_TEXTURE_SIZE);
    const { data } = img;
    for (let py = 0; py < SHADOW_TEXTURE_SIZE; py++) {
      const z = Math.abs((py + 0.5) / SHADOW_TEXTURE_SIZE - 0.5) * 4.2;
      for (let px = 0; px < SHADOW_TEXTURE_SIZE; px++) {
        const x = Math.abs((px + 0.5) / SHADOW_TEXTURE_SIZE - 0.5) * 3.4;
        const chassis =
          (1 - THREE.MathUtils.smoothstep(x, 0.45, 1.65)) *
          (1 - THREE.MathUtils.smoothstep(z, 1.2, 2.1));
        const tire = 1 - THREE.MathUtils.smoothstep(Math.hypot(x - 0.8, z - 1.34), 0.1, 0.45);
        const alpha = Math.min(0.93, 0.81 * chassis + 0.45 * tire);
        const offset = (py * SHADOW_TEXTURE_SIZE + px) * 4;
        data[offset] = 5;
        data[offset + 1] = 7;
        data[offset + 2] = 10;
        data[offset + 3] = Math.round(alpha * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  } else if (typeof ctx.createRadialGradient === "function") {
    const half = SHADOW_TEXTURE_SIZE / 2;
    const gradient = ctx.createRadialGradient(half, half, 4, half, half, half);
    gradient.addColorStop(0, "rgba(5, 7, 10, 0.9)");
    gradient.addColorStop(0.7, "rgba(5, 7, 10, 0.5)");
    gradient.addColorStop(1, "rgba(5, 7, 10, 0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, SHADOW_TEXTURE_SIZE, SHADOW_TEXTURE_SIZE);
  } else {
    return (shadowTexture = null);
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  return (shadowTexture = map);
}

/** Occlusion under the chassis and tires, including when shadow maps are off.
 * Rendered as a 2-triangle quad with a shared cached 64x64 radial-occlusion texture. */
let shadow: THREE.Mesh | undefined;
function getContactShadow(): THREE.Mesh {
  if (shadow) return shadow;
  const map = getContactShadowTexture();
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(3.4, 4.2, 1, 1),
    map
      ? new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false })
      : new THREE.MeshBasicMaterial({
          color: 0x05070a,
          transparent: true,
          opacity: 0.45,
          depthWrite: false,
        }),
  );
  mesh.name = "contact-shadow";
  mesh.rotation.x = -Math.PI / 2;
  // Clear the raised paint on the grid and the curbs.
  mesh.position.y = 0.085;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return (shadow = mesh);
}

// Centre of each flat plate recess after fitting the car. The two racing
// bodies and the SUV with its rear spare have no mount.
const PLATE_MOUNTS: Partial<Record<Variant, [height: number, depth: number]>> = {
  "hatchback-sports": [0.705, 2.04],
  "sedan-sports": [0.652, 1.97],
  taxi: [0.675, 2.06],
  police: [0.815, 2.031],
  van: [0.55, 2.017],
};
let plate: THREE.Mesh | null | undefined;
function getNumberPlate(): THREE.Mesh | null {
  if (plate !== undefined) return plate;
  if (typeof document === "undefined") return (plate = null);
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (!ctx) return (plate = null);
  ctx.fillStyle = "#10151b";
  ctx.fillRect(0, 0, 256, 64);
  ctx.strokeStyle = "#b4bbba";
  ctx.lineWidth = 2;
  ctx.strokeRect(4, 4, 248, 56);
  ctx.fillStyle = "#ff5320";
  ctx.fillRect(9, 9, 28, 46);
  ctx.fillStyle = "#fff8e7";
  ctx.font = "bold 50px monospace";
  ctx.fillText("SR·001", 48, 50);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.5, 0.133),
    new THREE.MeshBasicMaterial({ map }),
  );
  mesh.name = "number-plate";
  mesh.rotation.y = Math.PI;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return (plate = mesh);
}

/** `body` is a fresh, unscaled clone of `source`, measured on the first call only. */
function bodyFit(source: THREE.Object3D, body: THREE.Object3D): BodyFit {
  let fit = bodyFits.get(source);
  if (!fit) {
    const bounds = new THREE.Box3().setFromObject(body, true);
    const scale = 4.2 / Math.max(0.01, bounds.max.z - bounds.min.z);
    fit = { scale, lift: -bounds.min.y * scale };
    bodyFits.set(source, fit);
  }
  return fit;
}

export function resolveVariant(id: string, variant?: Variant): Variant {
  return variant ?? CAR_VARIANTS[hashString(id) % CAR_VARIANTS.length];
}

function insideWheel(part: THREE.Object3D): boolean {
  for (let node: THREE.Object3D | null = part; node; node = node.parent) {
    if (node.name.startsWith("wheel_")) return true;
  }
  return false;
}

function isBodywork(part: THREE.Object3D): boolean {
  return Boolean(part.userData.authored_bodywork || part.parent?.userData.authored_bodywork);
}

function isExteriorShadowMaterial(material: THREE.Material): boolean {
  if (material.transparent) return false;
  if (!(material instanceof THREE.MeshStandardMaterial)) return true;
  if (/ (Glass|WindowGlassMat)$/.test(material.name)) return false;
  if (
    material.name.endsWith(" Optics") ||
    /Brakelight|StopLightRed|Signallight/.test(material.name)
  )
    return false;
  if (material.emissive.getHex() !== 0 && material.emissiveIntensity !== 0) return false;
  return true;
}

function meshTriangleCount(mesh: THREE.Mesh): number {
  const count = mesh.geometry.index?.count ?? mesh.geometry.getAttribute("position")?.count ?? 0;
  return count / 3;
}

// Keep shadow casting on the 1–2 primary exterior bodywork shells; tiny accent sub-meshes
// (bolts, trim badges) below this fraction of the main shell skip the shadow pass.
const MIN_SHADOW_SHELL_RATIO = 0.25;

export function createCarMesh(
  id: string,
  name?: string,
  variant?: Variant,
  options?: CarMeshOptions,
): THREE.Group {
  const car = new THREE.Group();
  car.userData.actor = true;
  const model = resolveVariant(id, variant);
  const source = getModel(`car:${model}`);
  if (source) {
    const body = source.clone(true);
    const { scale, lift } = bodyFit(source, body);
    body.scale.setScalar(scale);
    body.position.y = lift;
    const wheels: THREE.Object3D[] = [];
    const bodyworkCasters: THREE.Mesh[] = [];
    const fallbackCasters: THREE.Mesh[] = [];
    body.traverse((part) => {
      if (part instanceof THREE.Mesh) {
        const front = part.name.includes("Warm_headlights");
        part.material = Array.isArray(part.material)
          ? part.material.map((m) => carFinish(m, front))
          : carFinish(part.material, front);
        part.castShadow = false;
        part.receiveShadow = true;
        const eligible = Array.isArray(part.material)
          ? part.material.some(isExteriorShadowMaterial)
          : isExteriorShadowMaterial(part.material);
        if (eligible && !insideWheel(part)) {
          if (isBodywork(part)) bodyworkCasters.push(part);
          else fallbackCasters.push(part);
        }
      }
      if (part.name.startsWith("wheel_") && !(part instanceof THREE.Mesh)) {
        part.rotation.order = "YXZ";
        wheels.push(part);
      }
    });
    if (bodyworkCasters.length > 0) {
      const maxTris = Math.max(...bodyworkCasters.map(meshTriangleCount));
      const minTris = maxTris * MIN_SHADOW_SHELL_RATIO;
      for (const mesh of bodyworkCasters) {
        if (meshTriangleCount(mesh) >= minTris) mesh.castShadow = true;
      }
    } else if (fallbackCasters.length > 0) {
      let largest = fallbackCasters[0];
      let largestTris = meshTriangleCount(largest);
      for (let i = 1; i < fallbackCasters.length; i++) {
        const tris = meshTriangleCount(fallbackCasters[i]);
        if (tris > largestTris) {
          largest = fallbackCasters[i];
          largestTris = tris;
        }
      }
      largest.castShadow = true;
    }
    car.userData.parts = {
      wheels,
      fronts: wheels.filter((w) => w.name.includes("front")),
      radius: (Number(wheels[0]?.userData.tire_radius) || 0.43) * scale,
    } satisfies MovingParts;
    car.add(body);
    if (options?.contactShadow !== false) car.add(getContactShadow().clone());
    const mount = PLATE_MOUNTS[model];
    if (mount && options?.numberPlate !== false) {
      const registration = getNumberPlate()?.clone();
      if (registration) {
        registration.position.set(0, mount[0], -mount[1]);
        car.add(registration);
      }
    }
  } else {
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(1.9, 0.65, 4.2),
      new THREE.MeshStandardMaterial({
        color: COLORS[hashString(id) % COLORS.length],
      }),
    );
    body.position.y = 0.6;
    body.userData.owned = true;
    car.add(body);
  }
  if (name)
    car.add(
      labelSprite(name.slice(0, 14), {
        background: "rgba(21,32,32,.86)",
        radius: 8,
        font: "600 26px sans-serif",
        color: "#f4f0e5",
        y: 2.8,
      }),
    );
  return car;
}
export function animateCar(car: THREE.Group, speed: number, steer: number, dt: number): void {
  const parts = car.userData.parts as MovingParts | undefined;
  if (!parts) return;
  for (const wheel of parts.wheels) wheel.rotation.x += (speed * dt) / parts.radius;
  for (const wheel of parts.fronts) wheel.rotation.y = steer * 0.45;
}
/** Releases the name tag and any fallback box; Blender geometry is shared. */
export function disposeCarMesh(car: THREE.Group): void {
  car.traverse((part) => {
    if (part instanceof THREE.Sprite) {
      part.material.map?.dispose();
      part.material.dispose();
    }
    if (part instanceof THREE.Mesh && part.userData.owned) {
      part.geometry.dispose();
      disposeMaterials(part.material);
    }
  });
}
export function disposeMaterials(material: THREE.Material | THREE.Material[]): void {
  if (Array.isArray(material)) material.forEach((m) => m.dispose());
  else material.dispose();
}
/** A canvas-textured pill floating above a car. */
export function labelSprite(
  text: string,
  style: {
    background: string;
    radius: number;
    font: string;
    color: string;
    y: number;
  },
): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = style.background;
  ctx.beginPath();
  ctx.roundRect(8, 8, 240, 48, style.radius);
  ctx.fill();
  ctx.font = style.font;
  ctx.fillStyle = style.color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, 128, 34);
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: new THREE.CanvasTexture(canvas),
      depthTest: false,
      fog: false,
      toneMapped: false,
    }),
  );
  sprite.layers.set(LABEL_LAYER);
  sprite.position.y = style.y;
  sprite.scale.set(4.4, 1.1, 1);
  return sprite;
}
