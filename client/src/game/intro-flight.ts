import * as THREE from "three";
import { SUNSET_RIDGE, type Variant } from "@racing/shared";
import { createCarMesh, disposeCarMesh } from "./car";
import { createScene, disposeWorld, renderWorld, updateSun, type SceneBundle } from "./scene";
import { Pipeline } from "./pipeline";
import { capPixelRatio, renderQuality } from "./quality";
import { buildTrack } from "./trackMesh";
import { gridCamera, gridLens, START_SAMPLE } from "./driving-camera";

const start = SUNSET_RIDGE.samples.at(START_SAMPLE)!;
const heading = Math.atan2(start.dirX, start.dirZ);
export const FLIGHT_MS = 8500;

// Equal time between knots, not equal distance. The dolly slows from a wide
// survey of the valley into a close tracking shot along the last corner.
const parked = new THREE.PerspectiveCamera();
gridCamera(parked, start.x, start.z, heading, 0);
const eye = new THREE.CatmullRomCurve3([
  new THREE.Vector3(-346, 134, 294),
  new THREE.Vector3(-333, 113, 187),
  new THREE.Vector3(-318, 90, 66),
  new THREE.Vector3(-285, 63, -40),
  new THREE.Vector3(-239, 37, -122),
  new THREE.Vector3(-191, 18, -166),
  new THREE.Vector3(-149, 7.4, -185),
  new THREE.Vector3(-119, 3, -194),
  new THREE.Vector3(-108.5, 1.65, -196.9),
  parked.position,
]);
const aim = new THREE.CatmullRomCurve3([
  new THREE.Vector3(22, 9, 8),
  new THREE.Vector3(-24, 6, -23),
  new THREE.Vector3(-72, 2, -83),
  new THREE.Vector3(-126, 1, -150),
  new THREE.Vector3(-157, 0, -187),
  new THREE.Vector3(-132, 1, -195),
  new THREE.Vector3(-109, 1, -201),
  new THREE.Vector3(start.x, 1, start.z),
  new THREE.Vector3(start.x, 0.95, start.z),
  new THREE.Vector3(start.x, 0.9, start.z),
]);
const target = new THREE.Vector3();

export function flyoverCamera(camera: THREE.PerspectiveCamera, progress: number): void {
  const t = THREE.MathUtils.clamp(progress, 0, 1);
  // Ease to rest without a visibly stationary first shot.
  const u = t < 0.8 ? t / 0.9 : 1 - (1 - t) ** 2 / 0.36;
  const close = THREE.MathUtils.smoothstep(u, 0.57, 1);
  gridLens(camera, 1 - close);
  eye.getPoint(u, camera.position);
  camera.lookAt(aim.getPoint(u, target));
  camera.rotateZ(0.045 * Math.sin(2 * Math.PI * u) * (1 - close));
}

/** The film and quick start share the circuit, light, shaders and drawing buffer. */
export class IntroFlight {
  private readonly world: SceneBundle;
  private readonly car: THREE.Group;
  private animation = 0;
  private resizeFrame = 0;
  private resizePending = false;
  private started: number | null = null;
  private hiddenAt: number | null = null;
  private progress = 0;
  /** Frames drawn since the camera came to rest, while the picture still sharpens. */
  private still = 0;

  constructor(
    private readonly host: HTMLElement,
    variant: Variant,
    private readonly onLand: () => void,
    private readonly onFailure: () => void,
  ) {
    this.world = createScene(host, SUNSET_RIDGE.samples);
    try {
      buildTrack(this.world.scene, SUNSET_RIDGE, this.world.multiDraw);
      this.car = createCarMesh("grid", undefined, variant);
      this.car.position.set(start.x, 0, start.z);
      this.car.rotation.y = heading;
      this.world.scene.add(this.car);
      this.draw();
      this.world.renderer.domElement.addEventListener("webglcontextlost", this.onFailure);
      window.addEventListener("resize", this.resize);
      document.addEventListener("visibilitychange", this.onVisibility);
      this.animation = requestAnimationFrame(this.frame);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private resize = (): void => {
    this.resizePending = true;
    if (this.progress >= 1 && !this.resizeFrame) {
      this.resizeFrame = requestAnimationFrame(() => {
        this.resizeFrame = 0;
        if (!this.resizePending) return;
        this.applyResize();
        this.still = 1;
        cancelAnimationFrame(this.animation);
        this.draw();
        this.next();
      });
    }
  };

  private applyResize(): void {
    this.resizePending = false;
    const { renderer, camera } = this.world;
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    camera.aspect = width / height;
    // The pixel budget is for the whole picture, so a larger window needs a lower ratio.
    renderer.setPixelRatio(capPixelRatio(devicePixelRatio, renderQuality(), width, height));
    renderer.setSize(width, height);
  }

  private onVisibility = (): void => {
    if (document.hidden) {
      this.hiddenAt = performance.now();
      cancelAnimationFrame(this.animation);
      this.animation = 0;
      return;
    }
    if (this.hiddenAt !== null) {
      const away = Math.max(0, performance.now() - this.hiddenAt);
      this.hiddenAt = null;
      if (this.started !== null) this.started += away;
    }
    if (this.animation === 0 && this.still <= Pipeline.SETTLED) {
      this.animation = requestAnimationFrame(this.frame);
    }
  };

  private draw(): void {
    const { camera } = this.world;
    flyoverCamera(camera, this.progress);
    updateSun(this.world, camera.position.x, camera.position.z);
    renderWorld(this.world);
  }

  private frame = (time: number): void => {
    this.animation = 0;
    if (document.hidden) return;
    if (this.resizePending) this.applyResize();
    this.started ??= time;
    this.progress = Math.min(1, (time - this.started) / FLIGHT_MS);
    try {
      this.draw();
    } catch (error) {
      console.warn("Circuit flyover stopped", error);
      this.onFailure();
      return;
    }
    this.next();
  };

  /** Keep flying; once at rest, draw on until the averaged picture has settled. */
  private next(): void {
    if (this.progress >= 1) {
      if (this.still++ === 0) this.onLand();
      if (!this.world.pipeline || this.still > Pipeline.SETTLED) return;
    }
    this.animation = requestAnimationFrame(this.frame);
  }

  skip(): void {
    cancelAnimationFrame(this.animation);
    if (this.resizePending) this.applyResize();
    this.started = Number.NEGATIVE_INFINITY;
    this.progress = 1;
    this.draw();
    this.next();
  }

  takeWorld(): SceneBundle {
    cancelAnimationFrame(this.animation);
    cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = 0;
    window.removeEventListener("resize", this.resize);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.world.renderer.domElement.removeEventListener("webglcontextlost", this.onFailure);
    if (this.car) {
      this.car.removeFromParent();
      disposeCarMesh(this.car);
    }
    return this.world;
  }

  dispose(): void {
    disposeWorld(this.takeWorld());
  }
}
