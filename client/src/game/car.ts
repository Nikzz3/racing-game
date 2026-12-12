import * as THREE from "three";
import { CAR_VARIANTS, type Variant } from "@racing/shared";
import { hashString } from "../util";
import { getModel } from "./models";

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
// Exact bounds visit every vertex, which takes milliseconds per car and far
// longer for the densest models. Library models never change, so fit each once
// instead of stalling a frame whenever a car spawns mid-race.
const bodyFits = new WeakMap<THREE.Object3D, BodyFit>();

// Keep the library untouched. Cars of one model (including the precompile
// template) can all use the same finish, but the front and rear share an
// optics atlas and need different illumination.
const finishes = new WeakMap<THREE.Material, THREE.Material>();
const headlamps = new WeakMap<THREE.Material, THREE.Material>();
function carFinish(source: THREE.Material, front: boolean): THREE.Material {
  if (!(source instanceof THREE.MeshStandardMaterial)) return source;
  const cache = front ? headlamps : finishes;
  const cached = cache.get(source);
  if (cached) return cached;
  const material = source.clone();
  if (material.name.endsWith(" Optics")) {
    // The atlas includes reversing and indicator lenses. Only light the red
    // channel at the back, leaving the other lenses to catch ambient light.
    if (front) material.emissive.setRGB(1.2, 1.3, 1.45);
    else material.emissive.setRGB(1.45, 0.08, 0.03);
  } else if (/Brakelight|StopLightRed/.test(material.name)) {
    material.emissiveIntensity = 5;
  } else if (/ (Glass|WindowGlassMat)$/.test(material.name)) {
    material.color.setHex(0x587281);
    material.roughness = 0.055;
    material.metalness = 0.86;
  } else if (material instanceof THREE.MeshPhysicalMaterial && material.clearcoat > 0) {
    material.clearcoat = 1;
    material.clearcoatRoughness = 0.09;
    if (material.name === "hatchback-sports Body") {
      material.color.setHex(0xffad59);
      material.metalness = 0.42;
    }
  } else {
    cache.set(source, source);
    return source;
  }
  cache.set(source, material);
  return material;
}

/** Occlusion under the chassis and tires, including when shadow maps are off. */
function contactShadow(): THREE.Mesh {
  const geometry = new THREE.PlaneGeometry(3.4, 4.2, 20, 24);
  const position = geometry.getAttribute("position");
  const colors = [];
  for (let i = 0; i < position.count; i++) {
    const x = Math.abs(position.getX(i));
    const z = Math.abs(position.getY(i));
    const chassis =
      (1 - THREE.MathUtils.smoothstep(x, 0.45, 1.65)) *
      (1 - THREE.MathUtils.smoothstep(z, 1.2, 2.1));
    const tire = 1 - THREE.MathUtils.smoothstep(Math.hypot(x - 0.8, z - 1.34), 0.1, 0.45);
    colors.push(0.003, 0.004, 0.006, Math.min(0.93, 0.81 * chassis + 0.45 * tire));
  }
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 4));
  const shadow = new THREE.Mesh(
    geometry,
    new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }),
  );
  shadow.rotation.x = -Math.PI / 2;
  // Clear the raised paint on the grid and the curbs.
  shadow.position.y = 0.085;
  return shadow;
}
const shadow = contactShadow();

// Centre of each flat plate recess after fitting the car. The two racing
// bodies and the SUV with its rear spare have no mount.
const PLATE_MOUNTS: Partial<Record<Variant, [height: number, depth: number]>> = {
  "hatchback-sports": [0.705, 2.04],
  "sedan-sports": [0.652, 1.97],
  taxi: [0.675, 2.06],
  police: [0.815, 2.031],
  van: [0.55, 2.017],
};
let plate: THREE.Mesh | undefined;
function numberPlate(): THREE.Mesh {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 136;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#10151b";
  ctx.fillRect(0, 0, 512, 136);
  ctx.strokeStyle = "#b4bbba";
  ctx.lineWidth = 4;
  ctx.strokeRect(8, 8, 496, 120);
  ctx.fillStyle = "#ff5320";
  ctx.fillRect(18, 18, 56, 100);
  ctx.fillStyle = "#fff8e7";
  ctx.font = "bold 108px monospace";
  ctx.fillText("SR·001", 96, 106);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.5, 0.133),
    new THREE.MeshStandardMaterial({ map, roughness: 0.42, emissiveMap: map, emissive: 0x696969 }),
  );
  mesh.rotation.y = Math.PI;
  return mesh;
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

export function createCarMesh(id: string, name?: string, variant?: Variant): THREE.Group {
  const car = new THREE.Group();
  const model = resolveVariant(id, variant);
  const source = getModel(`car:${model}`);
  if (source) {
    const body = source.clone(true);
    const { scale, lift } = bodyFit(source, body);
    body.scale.setScalar(scale);
    body.position.y = lift;
    const wheels: THREE.Object3D[] = [];
    body.traverse((part) => {
      if (part instanceof THREE.Mesh) {
        part.castShadow = true;
        part.receiveShadow = true;
        const front = part.name.includes("Warm_headlights");
        part.material = Array.isArray(part.material)
          ? part.material.map((m) => carFinish(m, front))
          : carFinish(part.material, front);
      }
      if (part.name.startsWith("wheel_") && !(part instanceof THREE.Mesh)) {
        part.rotation.order = "YXZ";
        wheels.push(part);
      }
    });
    car.userData.parts = {
      wheels,
      fronts: wheels.filter((w) => w.name.includes("front")),
      radius: (Number(wheels[0]?.userData.tire_radius) || 0.43) * scale,
    } satisfies MovingParts;
    car.add(body, shadow.clone());
    const mount = PLATE_MOUNTS[model];
    if (mount && typeof document !== "undefined") {
      const registration = (plate ??= numberPlate()).clone();
      registration.position.set(0, mount[0], -mount[1]);
      car.add(registration);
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
    }),
  );
  sprite.position.y = style.y;
  sprite.scale.set(4.4, 1.1, 1);
  return sprite;
}
