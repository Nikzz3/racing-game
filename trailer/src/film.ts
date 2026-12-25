import * as THREE from "three";
import { CAR_VARIANTS, resolveTrack, type ScenePreset } from "@racing/shared";
import { createCarMesh } from "../../client/src/game/car";
import { preloadModels } from "../../client/src/game/models";
import { createScene, updateSun, type SceneBundle } from "../../client/src/game/scene";
import { buildTrack } from "../../client/src/game/trackMesh";
import { GarageStage } from "../../client/src/ui/garage-stage";
import { GRADE, HEIGHT, Post, WIDTH, type Grade } from "./post";
import type { Pose, Take } from "./sim";
import { solidify } from "./solid";

export const FPS = 60;

export interface Lens {
  eye: THREE.Vector3;
  aim: THREE.Vector3;
  fov: number;
  roll?: number;
  /** Set instead of `aim` to copy the game's own camera exactly. */
  quaternion?: THREE.Quaternion;
  /** Distance in focus (defaults to the aim) and lens radius, both in metres. */
  focus?: number;
  aperture?: number;
}

export interface Shot {
  id: string;
  /** Length in 60 fps frames; the score runs at 120 BPM, so a beat is 30. */
  frames: number;
  world: { track: string; preset?: ScenePreset } | "garage";
  /** Sub-frames per frame, and the share of the frame the shutter is open. */
  samples?: number;
  shutter?: number;
  near?: number;
  /** Half-width of the shadowed square around the camera's subject, metres. */
  shadow?: number;
  grade?: Partial<Grade>;
  setup(stage: Stage): (t: number) => Lens;
  /** Changes the grade over the shot. */
  light?(t: number): Partial<Grade>;
  /** Draws the game's HUD for this time; its overlay is captured in a pass of its own. */
  hud?: (host: HTMLElement) => (t: number) => void;
}

/** What a shot sees of the world it is staged in. */
export class Stage {
  /** Where shadows are centred; follows the first car unless a shot moves it. */
  readonly subject = new THREE.Vector3();
  readonly heard: { id: string; take: Take; clock: (t: number) => number }[] = [];
  constructor(
    readonly scene: THREE.Scene,
    readonly garage: GarageRig | null,
  ) {}

  /** Puts a simulated car in the scene; call the result every sub-frame. */
  cast(take: Take, options: { label?: boolean; clock?: (t: number) => number } = {}) {
    const { variant, name } = take.driver;
    const mesh = createCarMesh(name ?? variant, options.label ? name : undefined, variant);
    if (variant === "race-future") solidify(mesh);
    mesh.userData.actor = true;
    this.scene.add(mesh);
    const clock = options.clock ?? ((t: number) => t);
    this.heard.push({ id: `${this.heard.length}`, take, clock });
    return (t: number): Pose => {
      const pose = take.at(clock(t));
      pose3d(mesh, pose);
      return pose;
    };
  }
}

function pose3d(mesh: THREE.Group, pose: Pose): void {
  mesh.position.set(pose.x, 0, pose.z);
  mesh.rotation.y = pose.heading;
  const parts = mesh.userData.parts as
    | { wheels: THREE.Object3D[]; fronts: THREE.Object3D[]; radius: number }
    | undefined;
  if (!parts) return;
  for (const wheel of parts.wheels) wheel.rotation.x = pose.rolled / parts.radius;
  for (const wheel of parts.fronts) wheel.rotation.y = pose.steer * 0.45;
}

interface GarageRig {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  lighting: THREE.Group;
  key: THREE.SpotLight;
  cars: THREE.Group;
}

const host = () => document.querySelector<HTMLElement>("#stage")!;
const worlds = new Map<string, SceneBundle>();
let garage: GarageRig | null = null;
const posts = new Map<THREE.WebGLRenderer, Post>();

/** Every shot renders at the game's highest quality, whatever this machine would be given. */
export async function load(): Promise<void> {
  sessionStorage.setItem("racer-quality", JSON.stringify({ gpu: "film", tier: "high" }));
  await preloadModels();
  await document.fonts.ready;
}

function openWorld(shot: Shot): {
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  bundle: SceneBundle | null;
} {
  if (shot.world === "garage") {
    if (!garage) {
      const stage = new GarageStage(host(), host());
      stage.setVariant(CAR_VARIANTS[0]);
      garage = stage as unknown as GarageRig;
      garage.key.shadow.mapSize.set(2048, 2048);
      solidify(garage.cars.children[CAR_VARIANTS.indexOf("race-future")] as THREE.Group);
    }
    return { scene: garage.scene, renderer: garage.renderer, bundle: null };
  }
  const { track: slug, preset = "sunset" } = shot.world;
  const key = `${slug}/${preset}`;
  let bundle = worlds.get(key);
  if (!bundle) {
    const track = resolveTrack(slug);
    bundle = createScene(host(), track.samples, preset);
    buildTrack(bundle.scene, track, bundle.multiDraw);
    bundle.sun.shadow.mapSize.set(4096, 4096);
    bundle.scene.traverse((part) => {
      // Clouds drift by the film's clock instead of the wall clock.
      if (part.name === "sky") part.onBeforeRender = () => {};
    });
    worlds.set(key, bundle);
  }
  return { scene: bundle.scene, renderer: bundle.renderer, bundle };
}

/** Sub-frames that share one shadow map: nothing moves far enough between them to show. */
const SHADOW_EVERY = 4;

const fract = (v: number) => v - Math.floor(v);

/** A shot ready to render any of its frames, in any order. */
export class Reel {
  private readonly camera = new THREE.PerspectiveCamera(40, WIDTH / HEIGHT, 0.3, 2200);
  readonly stage: Stage;
  private readonly look: (t: number) => Lens;
  private readonly post: Post;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly bundle: SceneBundle | null;
  private readonly sky: THREE.ShaderMaterial | null = null;

  constructor(readonly shot: Shot) {
    const { scene, renderer, bundle } = openWorld(shot);
    for (const child of scene.children.slice()) if (child.userData.actor) scene.remove(child);
    this.renderer = renderer;
    this.bundle = bundle;
    this.stage = new Stage(scene, bundle ? null : garage);
    if (!posts.has(renderer)) posts.set(renderer, new Post(renderer));
    this.post = posts.get(renderer)!;
    this.camera.near = shot.near ?? 0.3;
    if (bundle) {
      this.camera.far = bundle.camera.far;
      const extent = shot.shadow ?? 60;
      Object.assign(bundle.sun.shadow.camera, {
        left: -extent,
        right: extent,
        top: extent,
        bottom: -extent,
      });
      bundle.sun.shadow.camera.updateProjectionMatrix();
      const sky = scene.getObjectByName("sky") as THREE.Mesh | undefined;
      this.sky = (sky?.material as THREE.ShaderMaterial) ?? null;
    }
    this.look = shot.setup(this.stage);
  }

  private aim(t: number): Lens {
    const lens = this.look(t);
    const { camera } = this;
    camera.position.copy(lens.eye);
    camera.up.set(0, 1, 0);
    if (lens.quaternion) camera.quaternion.copy(lens.quaternion);
    else camera.lookAt(lens.aim);
    if (lens.roll) camera.rotateZ(lens.roll);
    camera.fov = lens.fov;
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    return lens;
  }

  frame(index: number, quality = 1): Uint8Array {
    const { shot, camera, renderer, bundle, stage } = this;
    const samples = Math.max(1, Math.round((shot.samples ?? 16) * quality));
    const shutter = shot.shutter ?? 0.5;
    const right = new THREE.Vector3();
    const up = new THREE.Vector3();
    this.post.begin();
    for (let k = 0; k < samples; k++) {
      // The shutter is centred on the frame, so a cut lands exactly on its beat.
      const t = (index + 0.5 + shutter * ((k + 0.5) / samples - 0.5)) / FPS;
      const lens = this.aim(t);
      if (bundle) updateSun(bundle, stage.subject.x, stage.subject.z);
      if (this.sky) this.sky.uniforms.drift.value = 0.35 + t * 0.012;
      const p = camera.projectionMatrix.elements;
      p[8] += ((fract(0.5 + (k + 1) * 0.7548776662) - 0.5) * 2.2) / WIDTH;
      p[9] += ((fract(0.5 + (k + 1) * 0.569840291) - 0.5) * 2.2) / HEIGHT;
      if (lens.aperture) {
        const radius = lens.aperture * Math.sqrt((k + 0.5) / samples);
        const angle = ((k * 7) % samples) * 2.399963;
        const dx = radius * Math.cos(angle);
        const dy = radius * Math.sin(angle);
        const focus = lens.focus ?? lens.eye.distanceTo(lens.aim);
        right.setFromMatrixColumn(camera.matrixWorld, 0);
        up.setFromMatrixColumn(camera.matrixWorld, 1);
        camera.position.addScaledVector(right, dx).addScaledVector(up, dy);
        camera.updateMatrixWorld(true);
        p[8] -= (p[0] * dx) / focus;
        p[9] -= (p[5] * dy) / focus;
      }
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      renderer.shadowMap.autoUpdate = false;
      if (k % SHADOW_EVERY === 0) renderer.shadowMap.needsUpdate = true;
      this.post.expose(stage.scene, camera, 1 / samples);
    }
    const middle = (index + 0.5) / FPS;
    this.aim(middle);
    let sun: THREE.Vector2 | null = null;
    if (bundle) {
      const far = bundle.sunOffset.clone().normalize().multiplyScalar(1000).add(camera.position);
      const seen = far.clone().applyMatrix4(camera.matrixWorldInverse).z < 0;
      far.project(camera);
      if (seen) sun = new THREE.Vector2(far.x / 2 + 0.5, far.y / 2 + 0.5);
    }
    return this.post.develop(
      { ...GRADE, ...(bundle ? {} : { exposure: 1 }), ...shot.grade, ...shot.light?.(middle) },
      sun,
      index,
    );
  }

  /** What the microphone at the camera would hear, frame by frame. */
  log() {
    const rows = [];
    const forward = new THREE.Vector3();
    for (let i = 0; i < this.shot.frames; i++) {
      const t = (i + 0.5) / FPS;
      this.aim(t);
      this.camera.getWorldDirection(forward);
      rows.push({
        eye: this.camera.position.toArray(),
        forward: [forward.x, forward.z],
        cars: this.stage.heard.map(({ take, clock }) => {
          const p = take.at(clock(t));
          return [p.x, p.z, p.speed, p.throttle];
        }),
      });
    }
    return rows;
  }
}
