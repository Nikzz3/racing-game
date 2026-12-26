import * as THREE from "three";
import { ROAD_HALF_WIDTH, type ScenePreset, type TrackSample } from "@racing/shared";
import { createRidges, createSky, reflectionMap, type SkyColors } from "./atmosphere";
import { disposeMaterials } from "./car";
import { getModel, instancedFromModel, setTextureAnisotropy } from "./models";
import { orderPacers } from "./pacer";
import { treeline } from "./forest";
import { verge } from "./grass";
import { finishSurfaces } from "./surfaces";
import { clearance, valley } from "./valley";
import { LABEL_LAYER, Pipeline, type Air } from "./pipeline";
import { capPixelRatio, renderQuality, type RenderQuality } from "./quality";
import { circuitSun, installLight, NEAR_SHADOW_DEPTH, NEAR_SHADOW_EXTENT } from "./sunlight";

export interface SceneBundle {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  sun: THREE.DirectionalLight;
  /** Where the sun stays relative to the car it follows. */
  sunOffset: THREE.Vector3;
  /** Whether the context draws many placements in one call (WEBGL_multi_draw). */
  multiDraw: boolean;
  /** Everything after the scene's own draw; null on the low tier, which draws to the canvas. */
  pipeline: Pipeline | null;
  /** The baked light of a world: its probe, and the sun's shadows of all that stands still. */
  baked: BakedLight | null;
}

interface BakedLight {
  /** What stands still and casts a shadow. On medium only the circuit's map ever draws it. */
  casters: THREE.Object3D[];
  probe: THREE.WebGLRenderTarget;
  circuit: THREE.DirectionalLight;
  /** The start line, where the probe stands. */
  start: TrackSample;
  done: boolean;
  /** Bakes again after the GPU lost it all: nothing on the CPU remembers a drawn texture. */
  handleEvent(): void;
}

/** How a Scene Preset colours and lights the world. */
interface SceneLook {
  /** The sky draws the sun's disk in the direction of the light's offset. */
  sun: { offset: THREE.Vector3; color: number; intensity: number };
  /** `horizon` is also the fog, so distant scenery fades into the sky. */
  sky: SkyColors;
  fog: { near: number; far: number };
  hemisphere: { sky: number; ground: number; intensity: number };
  /** Strength of the light the pipeline takes from the sky itself, in place of `hemisphere`. */
  skylight: number;
}

const LOOKS: Record<ScenePreset, SceneLook> = {
  sunset: {
    // A low sun casts tree silhouettes across the verge and lights the starting straight.
    sun: { offset: new THREE.Vector3(150, 30, -65), color: 0xffb45f, intensity: 3.8 },
    sky: { zenith: 0x355784, horizon: 0xe4ad80, glow: 0xff9445, disk: [5, 1.9, 0.35] },
    fog: { near: 190, far: 820 },
    hemisphere: { sky: 0xc1ccea, ground: 0x94828b, intensity: 1.25 },
    skylight: 1.25,
  },
  "golden-hour": {
    sun: { offset: new THREE.Vector3(150, 70, -65), color: 0xffc35c, intensity: 4.8 },
    sky: { zenith: 0x7aa6dc, horizon: 0xf6cf8e, glow: 0xffc65a, disk: [4.5, 3.2, 1.4] },
    fog: { near: 230, far: 960 },
    hemisphere: { sky: 0xa9bde0, ground: 0x7a5a3a, intensity: 1.1 },
    skylight: 0.9,
  },
  dusk: {
    // Half set: the light only grazes the ground, so the sky lights the road.
    sun: { offset: new THREE.Vector3(150, 1.5, -65), color: 0xff7a4a, intensity: 2 },
    sky: { zenith: 0x283463, horizon: 0x8c6b91, glow: 0xff6a3a, disk: [2, 0.32, 0.08] },
    fog: { near: 150, far: 640 },
    hemisphere: { sky: 0x9aa0d8, ground: 0x5a4050, intensity: 2 },
    skylight: 1.15,
  },
  "foggy-morning": {
    // Corners loom out of the fog late; the low eastern sun only whitens it.
    sun: { offset: new THREE.Vector3(-150, 55, 65), color: 0xfff1dc, intensity: 1.2 },
    sky: { zenith: 0xb9c3cc, horizon: 0xd3d8dc, glow: 0xfff6e0, disk: [1.8, 1.75, 1.6] },
    fog: { near: 40, far: 240 },
    hemisphere: { sky: 0xe0e6ee, ground: 0x8c8a7c, intensity: 2 },
    skylight: 1,
  },
};
const EXPOSURE = 1.55;
const FOLLOW_DISTANCE = 10;
const EYE_HEIGHT = 4.6;
const look = new THREE.Vector3();
const eye = new THREE.Vector3();
const sunForward = new THREE.Vector3();
const sunRight = new THREE.Vector3();
const sunUp = new THREE.Vector3();
const sunTarget = new THREE.Vector3();

export function createScene(
  container: HTMLElement,
  samples: TrackSample[],
  preset: ScenePreset = "sunset",
): SceneBundle {
  const { sun: light, sky, fog, hemisphere, skylight } = LOOKS[preset];
  const quality = renderQuality();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(sky.horizon);
  scene.fog = new THREE.Fog(sky.horizon, fog.near, fog.far);
  const heavens = createSky(sky, light.offset, quality.tier);
  scene.add(heavens);
  scene.environment = reflectionMap(sky, light.offset);
  scene.environmentIntensity = 0.62;
  const camera = new THREE.PerspectiveCamera(
    64,
    container.clientWidth / Math.max(1, container.clientHeight),
    0.5,
    fog.far < 300 ? fog.far + 40 : 2200,
  );
  const { renderer, pipeline } = raceRenderer(quality);
  renderer.setPixelRatio(
    capPixelRatio(
      devicePixelRatio,
      quality,
      container.clientWidth,
      Math.max(1, container.clientHeight),
    ),
  );
  renderer.setSize(container.clientWidth, container.clientHeight);
  renderer.info.reset();
  container.append(renderer.domElement);
  const multiDraw = renderer.extensions.has("WEBGL_multi_draw");
  if (!pipeline)
    scene.add(new THREE.HemisphereLight(hemisphere.sky, hemisphere.ground, hemisphere.intensity));
  const sun = new THREE.DirectionalLight(light.color, light.intensity);
  sun.position.copy(light.offset);
  sun.castShadow = quality.shadows;
  const shadowSize = quality.tier === "high" ? 2048 : 1024;
  sun.shadow.mapSize.set(shadowSize, shadowSize);
  Object.assign(sun.shadow.camera, {
    left: -NEAR_SHADOW_EXTENT,
    right: NEAR_SHADOW_EXTENT,
    top: NEAR_SHADOW_EXTENT,
    bottom: -NEAR_SHADOW_EXTENT,
    near: 1,
    far: NEAR_SHADOW_DEPTH,
  });
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.08;
  scene.add(sun, sun.target);
  // Textures upload per context, so a new race picks up a lowered tier's filtering.
  setTextureAnisotropy(quality.anisotropy);
  const terrain = valley(samples, undefined, quality.tier);
  const ridges = createRidges(sky, light.offset, scene.fog, quality.tier);
  // Group static terrain, forest and ridges under a plain Object3D container so
  // scene-level Group lookups (e.g. car meshes) keep seeing only dynamic actors.
  const scenery = new THREE.Object3D();
  scenery.name = "scenery";
  scenery.add(terrain.ground, treeline(terrain, sun, quality.tier));
  if (ridges) scenery.add(ridges);
  scene.add(scenery);
  if (pipeline && quality.tier === "high") scenery.add(verge(samples, terrain));
  scatterEnvironment(scene, samples, multiDraw, terrain.heightAt, pipeline !== null);
  let baked: BakedLight | null = null;
  if (pipeline) {
    // The pipeline fogs the finished picture by depth, so no surface has to do it.
    scene.fog = null;
    const circuit = circuitSun(
      light.offset,
      circuitBounds(samples),
      4096,
      quality.tier === "medium",
    );
    scene.add(circuit, circuit.target);
    pipeline.enter(air(sky, light, fog), circuit);
    const horizon = new THREE.Scene();
    horizon.add(heavens.clone());
    if (ridges) horizon.add(ridges.clone());
    baked = {
      probe: captureSky(renderer, horizon, heavens),
      circuit,
      start: samples[0],
      casters: [],
      done: false,
      handleEvent() {
        this.done = false;
        circuit.shadow.needsUpdate = true;
      },
    };
    renderer.domElement.addEventListener("webglcontextrestored", baked);
    scene.environment = baked.probe.texture;
    scene.environmentIntensity = skylight;
  }
  // Everything added so far stays put; only the sun and its target follow the car.
  // The root never moves either, so it stops re-forcing every descendant's update.
  for (const child of scene.children)
    if (child !== sun && child !== sun.target) freezeStatic(child);
  scene.matrixAutoUpdate = false;
  // The pipeline draws name tags itself, over the finished picture.
  if (!pipeline) camera.layers.enable(LABEL_LAYER);
  return {
    scene,
    camera,
    renderer,
    sun,
    sunOffset: light.offset,
    multiDraw,
    pipeline,
    baked,
  };
}

/** Everything whose shadow can reach the road. */
function circuitBounds(samples: TrackSample[]): THREE.Box3 {
  const bounds = new THREE.Box3();
  for (const { x, z } of samples) bounds.expandByPoint(sunTarget.set(x, 0, z));
  bounds.expandByVector(sunTarget.set(110, 0, 110));
  bounds.max.y = 40;
  return bounds;
}

function air(sky: SkyColors, sun: SceneLook["sun"], fog: SceneLook["fog"]): Air {
  const horizon = new THREE.Color(sky.horizon);
  return {
    sun: sun.offset.clone().normalize(),
    haze: horizon.clone().multiplyScalar(0.55).lerp(new THREE.Color(sky.zenith), 0.4),
    glow: new THREE.Color(sky.glow).multiplyScalar(0.9),
    distance: fog.far * (fog.far < 300 ? 0.42 : 0.72),
    height: fog.far < 300 ? 60 : 30,
  };
}

/**
 * Photograph a scene into a prefiltered HDR light probe. The sun's disk stays out: the
 * directional light already is the sun, and would otherwise shine twice.
 */
function captureSky(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  sky: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>,
  position = new THREE.Vector3(0, 6, 0),
): THREE.WebGLRenderTarget {
  const disk = sky.material.uniforms.disk.value as THREE.Color;
  const { r, g, b } = disk;
  const generator = new THREE.PMREMGenerator(renderer);
  const { background, fog, environment } = scene;
  try {
    disk.copy(sky.material.uniforms.glow.value as THREE.Color).multiplyScalar(0.2);
    return generator.fromScene(scene, 0, 0.5, 2200, { size: 256, position });
  } finally {
    disk.setRGB(r, g, b);
    Object.assign(scene, { background, fog, environment });
    generator.dispose();
  }
}

const APRON = new THREE.Color(0.24, 0.22, 0.21);
/** Roughly the light the whole sky sheds on level ground. */
function skyColor({ material }: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>) {
  const { zenith, horizon, glow } = material.uniforms as Record<string, { value: THREE.Color }>;
  return zenith.value.clone().add(horizon.value).lerp(glow.value, 0.35);
}

function staticCasters(scene: THREE.Scene): THREE.Object3D[] {
  const casters: THREE.Object3D[] = [];
  for (const child of scene.children)
    if (!child.userData.actor)
      child.traverse((part) => {
        if (part instanceof THREE.Mesh && part.castShadow) casters.push(part);
      });
  return casters;
}

/**
 * Bake what never changes: the circuit's shadows, then a probe of the finished valley, whose
 * hills, firs and sunlit grass light the cars and the undersides of everything.
 */
function bake({ scene, camera, renderer, pipeline, baked }: SceneBundle): void {
  if (!pipeline || !baked || baked.done) return;

  const sky = scene.getObjectByName("sky") as THREE.Mesh<
    THREE.BufferGeometry,
    THREE.ShaderMaterial
  >;
  const hide = (kept: (child: THREE.Object3D) => boolean) => {
    const hidden = scene.children.filter((child) => child.visible && !kept(child));
    for (const child of hidden) child.visible = false;
    return () => {
      for (const child of hidden) child.visible = true;
    };
  };
  const showCars = hide((child) => !child.userData.actor);
  const previous = baked.casters.map((caster) => caster.castShadow);
  try {
    for (const caster of baked.casters) caster.castShadow = true;
    pipeline.render(scene, camera);
  } finally {
    showCars();
    baked.casters.forEach((caster, i) => (caster.castShadow = previous[i]));
  }
  // Only the land: from its fixed spot the road would throw the sun's glare into every car.
  // In its place, the asphalt and gravel every car stands on, at their average brightness.
  const { x, z } = baked.start;
  const apron = new THREE.Mesh(
    new THREE.CircleGeometry(60, 48).rotateX(-Math.PI / 2).translate(x, 0.5, z),
    new THREE.MeshBasicMaterial({ color: APRON.clone().multiply(skyColor(sky)) }),
  );
  const showAll = hide(
    (child) => child === sky || child.name === "scenery" || child instanceof THREE.Light,
  );
  let probe: THREE.WebGLRenderTarget;
  try {
    scene.add(apron);
    probe = captureSky(renderer, scene, sky, new THREE.Vector3(x, 5, z));
  } finally {
    showAll();
    apron.removeFromParent();
    apron.geometry.dispose();
    apron.material.dispose();
  }
  if (renderQuality().tier === "medium") {
    baked.casters = Array.from(new Set([...baked.casters, ...staticCasters(scene)]));
    for (const caster of baked.casters) caster.castShadow = false;
  }
  scene.environment = probe.texture;
  baked.probe.dispose();
  baked.probe = probe;
  baked.done = true;
}

/** Draw a world. Its cars are the scene's own children marked as actors by createCarMesh. */
export function renderWorld(bundle: SceneBundle): void {
  const { scene, camera, renderer, pipeline, sun } = bundle;
  orderPacers(scene, camera.position);
  if (!pipeline) {
    renderer.render(scene, camera);
    return;
  }
  bake(bundle);
  const actors = scene.children.filter((child) => child.userData.actor);
  // The shadow filter's noise turns with this every frame (sunlight.ts).
  sun.shadow.radius = (sun.shadow.radius + 0.61803399) % 1;
  pipeline.render(scene, camera, actors);
}

/** Link the shaders of `object`, or of the whole world, as renderWorld will use them. */
export function compileWorld(bundle: SceneBundle, object: THREE.Object3D = bundle.scene): void {
  const { scene, camera, renderer, pipeline } = bundle;
  const parent = object === scene ? undefined : scene;
  if (pipeline) pipeline.compile(object, camera, parent);
  else renderer.compile(object, camera, parent);
}

/**
 * Bake the transforms of scenery that never moves again. Three otherwise
 * recomposes every object's matrix each frame, and the scattered nature alone
 * is hundreds of instanced batches. Call once the subtree is fully placed.
 */
export function freezeStatic(root: THREE.Object3D): void {
  root.updateMatrixWorld(true);
  root.traverse((part) => {
    part.matrixAutoUpdate = false;
  });
}

interface RaceRenderer {
  renderer: THREE.WebGLRenderer;
  pipeline: Pipeline | null;
  quality: RenderQuality;
  lost: boolean;
}
let kept: RaceRenderer | null = null;

/**
 * Every race and replay draws with the same renderer, so the asset library's textures
 * upload and its shaders link once a session. A renderer is replaced only for what is
 * fixed when it is created (a new quality tier: MSAA, shadows, texture filtering) or
 * once its context was lost. Only one race view exists at a time.
 */
function raceRenderer(quality: RenderQuality): RaceRenderer {
  if (kept && (kept.lost || kept.quality !== quality)) {
    kept.pipeline?.dispose();
    disposeRenderer(kept.renderer);
    kept = null;
  }
  if (kept) return kept;
  installLight();
  const renderer = new THREE.WebGLRenderer({
    antialias: quality.antialias,
    powerPreference: "high-performance",
  });
  renderer.shadowMap.enabled = quality.shadows;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.CustomToneMapping;
  renderer.toneMappingExposure = EXPOSURE;
  const pipeline = quality.tier === "low" ? null : Pipeline.create(renderer, quality.tier);
  const created = { renderer, pipeline, quality, lost: false };
  renderer.domElement.addEventListener("webglcontextlost", () => {
    created.lost = true;
  });
  kept = created;
  return created;
}

export function disposeRenderer(renderer: THREE.WebGLRenderer): void {
  renderer.forceContextLoss();
  renderer.dispose();
}
/** Releases what the world built for itself; the race renderer, cached env maps and asset library stay. */
export function disposeWorld({ scene, renderer, sun, pipeline, baked }: SceneBundle): void {
  scene.traverse((part) => {
    if (part instanceof THREE.InstancedMesh || part instanceof THREE.BatchedMesh) part.dispose();
    if (part instanceof THREE.Mesh && part.userData.owned) {
      part.geometry.dispose();
      disposeMaterials(part.material);
    }
  });
  scene.environment = null;
  sun.shadow.dispose();
  if (baked) {
    renderer.domElement.removeEventListener("webglcontextrestored", baked);
    baked.circuit.shadow.dispose();
    baked.probe.dispose();
  }
  pipeline?.release();
  renderer.renderLists.dispose();
  // Free the full-screen drawing buffer until the next race sizes it again.
  renderer.setSize(1, 1, false);
  scene.clear();
}
export function updateSun({ sun, sunOffset }: SceneBundle, x: number, z: number): void {
  const width = sun.shadow.camera.right - sun.shadow.camera.left;
  const texel = sun.shadow.mapSize.x > 0 && width > 0 ? width / sun.shadow.mapSize.x : 0;
  if (texel > 0) {
    sunForward.copy(sunOffset).normalize();
    sunRight.crossVectors(THREE.Object3D.DEFAULT_UP, sunForward);
    if (sunRight.lengthSq() < 1e-8) sunRight.set(1, 0, 0);
    else sunRight.normalize();
    sunUp.crossVectors(sunForward, sunRight);
    sunTarget.set(x, 0, z);
    const u = Math.round(sunTarget.dot(sunRight) / texel) * texel;
    const v = Math.round(sunTarget.dot(sunUp) / texel) * texel;
    const w = sunTarget.dot(sunForward);
    sunTarget
      .set(0, 0, 0)
      .addScaledVector(sunRight, u)
      .addScaledVector(sunUp, v)
      .addScaledVector(sunForward, w);
    sun.target.position.copy(sunTarget);
    sun.position.copy(sunTarget).add(sunOffset);
    return;
  }
  sun.position.set(x + sunOffset.x, sunOffset.y, z + sunOffset.z);
  sun.target.position.set(x, 0, z);
}
function cameraTargets(x: number, z: number, heading: number): void {
  const dx = Math.sin(heading),
    dz = Math.cos(heading);
  eye.set(x - dx * FOLLOW_DISTANCE, EYE_HEIGHT, z - dz * FOLLOW_DISTANCE);
  look.set(x + dx * 4, 1.4, z + dz * 4);
}
export function snapBehindCar(
  camera: THREE.PerspectiveCamera,
  x: number,
  z: number,
  heading: number,
): void {
  cameraTargets(x, z, heading);
  camera.position.copy(eye);
  camera.lookAt(look);
}
export function followCar(
  camera: THREE.PerspectiveCamera,
  x: number,
  z: number,
  heading: number,
  dt: number,
): void {
  cameraTargets(x, z, heading);
  camera.position.lerp(eye, 1 - Math.exp(-6 * Math.max(0, dt)));
  camera.lookAt(look);
}

const scatterLambert = new Map<string, THREE.MeshLambertMaterial>();

function sharedWhiteLambert(side: THREE.Side, flatShading: boolean): THREE.MeshLambertMaterial {
  const key = `${side}|${flatShading}`;
  const cached = scatterLambert.get(key);
  if (cached) return cached;
  const material = new THREE.MeshLambertMaterial({ color: 0xffffff, side, flatShading });
  scatterLambert.set(key, material);
  return material;
}

function isPlainLambert(material: THREE.Material): material is THREE.MeshLambertMaterial {
  return (
    material instanceof THREE.MeshLambertMaterial &&
    !material.vertexColors &&
    !material.transparent &&
    material.opacity === 1 &&
    material.alphaTest === 0 &&
    material.emissive.getHex() === 0 &&
    !material.map &&
    !material.alphaMap &&
    !material.aoMap &&
    !material.bumpMap &&
    !material.emissiveMap &&
    !material.envMap &&
    !material.lightMap &&
    !material.normalMap &&
    !material.specularMap
  );
}

function batchGeometryKey(geometry: THREE.BufferGeometry): string {
  const attrs = Object.entries(geometry.attributes)
    .map(
      ([name, attr]) =>
        `${name}:${attr.itemSize}:${attr.normalized}:${attr.array.constructor.name}`,
    )
    .sort()
    .join(";");
  return `${Boolean(geometry.index)}|${attrs}`;
}

interface ScatterEntry {
  geometry: THREE.BufferGeometry;
  localMatrix: THREE.Matrix4;
  transforms: THREE.Matrix4[];
  color: THREE.Color;
}

interface ScatterBucket {
  material: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  entries: ScatterEntry[];
}

function addScatteredFallback(
  scene: THREE.Scene,
  model: THREE.Group,
  name: string,
  matrices: THREE.Matrix4[],
  shadow: boolean,
  receiveShadow: boolean,
  tint: THREE.Color,
  multiDraw: boolean,
  physical: boolean,
): void {
  const group = instancedFromModel(model, matrices, shadow, multiDraw);
  group.name = `nature:${name}`;
  if (physical) finishSurfaces(group, name.startsWith("rock") ? "rock" : "leaves");
  // Tint instances only. The Blender surfaces also appear under showroom lighting.
  group.traverse((part) => {
    if (!receiveShadow && part instanceof THREE.Mesh) part.receiveShadow = false;
    if (!(part instanceof THREE.BatchedMesh || part instanceof THREE.InstancedMesh)) return;
    const count = part instanceof THREE.BatchedMesh ? part.instanceCount : part.count;
    for (let i = 0; i < count; i++) part.setColorAt(i, tint);
  });
  scene.add(group);
}

function scatterEnvironment(
  scene: THREE.Scene,
  samples: TrackSample[],
  multiDraw: boolean,
  heightAt: (x: number, z: number) => number,
  physical: boolean,
): void {
  let seed = 7193;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const categories = [
    {
      names: [
        "tree_detailed",
        "tree_default",
        "tree_oak",
        "tree_pineDefaultA",
        "tree_pineDefaultB",
      ],
      count: 95,
      tint: new THREE.Color(0x494c3b),
      clearance: 20,
      min: 2,
      range: 4,
      shadow: true,
      receiveShadow: true,
    },
    {
      names: ["rock_largeA", "rock_largeC", "rock_largeE"],
      count: 65,
      tint: new THREE.Color(0x545557),
      clearance: 28,
      min: 2,
      range: 5,
      shadow: false,
      receiveShadow: false,
    },
    {
      names: ["grass_large", "flower_redA", "flower_yellowA"],
      count: 250,
      tint: new THREE.Color(0x999c78),
      clearance: 9,
      min: 1,
      range: 1,
      shadow: false,
      receiveShadow: false,
    },
  ];
  const position = new THREE.Vector3(),
    rotation = new THREE.Quaternion(),
    scale = new THREE.Vector3();
  const buckets = new Map<string, ScatterBucket>();
  for (const spec of categories) {
    const placements = new Map(spec.names.map((name) => [name, [] as THREE.Matrix4[]]));
    for (let placed = 0, attempt = 0; placed < spec.count && attempt < spec.count * 25; attempt++) {
      const x = (random() - 0.5) * 820,
        z = (random() - 0.5) * 820;
      if (clearance(x, z, samples) < ROAD_HALF_WIDTH + spec.clearance) continue;
      position.set(x, heightAt(x, z) - 0.02, z);
      rotation.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, random() * Math.PI * 2);
      scale.setScalar(spec.min + random() * spec.range);
      placements
        .get(spec.names[Math.floor(random() * spec.names.length)])!
        .push(new THREE.Matrix4().compose(position, rotation, scale));
      placed++;
    }
    for (const [name, matrices] of placements) {
      const model = getModel(`nature:${name}`);
      if (!model || matrices.length === 0) continue;
      if (!multiDraw) {
        addScatteredFallback(
          scene,
          model,
          name,
          matrices,
          spec.shadow,
          spec.receiveShadow,
          spec.tint,
          false,
          physical,
        );
        continue;
      }
      model.updateMatrixWorld(true);
      const parts: THREE.Mesh[] = [];
      model.traverse((part) => {
        if (part instanceof THREE.Mesh) parts.push(part);
      });
      if (parts.length === 0) continue;
      if (parts.some((part) => Array.isArray(part.material))) {
        addScatteredFallback(
          scene,
          model,
          name,
          matrices,
          spec.shadow,
          spec.receiveShadow,
          spec.tint,
          true,
          physical,
        );
        continue;
      }
      for (const part of parts) {
        if (!part.geometry.getAttribute("position")) continue;
        const source = part.material as THREE.Material;
        const plain = isPlainLambert(source);
        const material = plain ? sharedWhiteLambert(source.side, source.flatShading) : source;
        const color = plain ? source.color.clone().multiply(spec.tint) : spec.tint;
        const key = `${spec.shadow}|${spec.receiveShadow}|${material.uuid}|${batchGeometryKey(part.geometry)}`;
        let bucket = buckets.get(key);
        if (!bucket) {
          bucket = {
            material,
            castShadow: spec.shadow,
            receiveShadow: spec.receiveShadow,
            entries: [],
          };
          buckets.set(key, bucket);
        }
        bucket.entries.push({
          geometry: part.geometry,
          localMatrix: part.matrixWorld.clone(),
          transforms: matrices,
          color,
        });
      }
    }
  }
  const worldMatrix = new THREE.Matrix4();
  for (const bucket of buckets.values()) {
    const uniqueGeometries = new Set<THREE.BufferGeometry>();
    let maxInstances = 0;
    for (const entry of bucket.entries) {
      uniqueGeometries.add(entry.geometry);
      maxInstances += entry.transforms.length;
    }
    let maxVertices = 0;
    let maxIndices = 0;
    for (const geometry of uniqueGeometries) {
      maxVertices += geometry.getAttribute("position").count;
      maxIndices += geometry.index?.count ?? 0;
    }
    const batch = new THREE.BatchedMesh(maxInstances, maxVertices, maxIndices, bucket.material);
    if (!bucket.material.transparent) batch.sortObjects = false;
    batch.castShadow = bucket.castShadow;
    batch.receiveShadow = bucket.receiveShadow;
    batch.name = bucket.castShadow ? "nature:shadow-batch" : "nature:batch";
    const geometryIds = new Map<THREE.BufferGeometry, number>();
    for (const entry of bucket.entries) {
      let geometryId = geometryIds.get(entry.geometry);
      if (geometryId === undefined) {
        geometryId = batch.addGeometry(entry.geometry);
        geometryIds.set(entry.geometry, geometryId);
      }
      for (const transform of entry.transforms) {
        const instanceId = batch.addInstance(geometryId);
        batch.setMatrixAt(instanceId, worldMatrix.multiplyMatrices(transform, entry.localMatrix));
        batch.setColorAt(instanceId, entry.color);
      }
    }
    batch.computeBoundingSphere();
    // Rocks share the one opaque batch that casts no shadow; everything else there grows.
    if (physical) {
      const rocks = !bucket.castShadow && bucket.material.side === THREE.FrontSide;
      finishSurfaces(batch, rocks ? "rock" : "leaves");
    }
    scene.add(batch);
  }
}
