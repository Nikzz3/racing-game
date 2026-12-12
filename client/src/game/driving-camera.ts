import * as THREE from "three";
import { followCar, snapBehindCar } from "./scene";

/** The same parking spot relative to the timing line on each circuit. */
export const START_SAMPLE = -14;

const direction = new THREE.Vector3();
const showcase = new THREE.Vector3();
const focalPoint = new THREE.Vector3();

/** Lens framing (FOV + view offset) for the opening portrait and pullback. */
export function gridLens(camera: THREE.PerspectiveCamera, release: number): void {
  const aspect = camera.aspect;
  const landscape = THREE.MathUtils.smoothstep(aspect, 0.86, 1.28);
  const portraitFov = THREE.MathUtils.radToDeg(2 * Math.atan((0.42 + landscape * 0.18) / aspect));
  camera.fov = THREE.MathUtils.lerp(Math.max(40, portraitFov), 64, release);
  if (release < 1) {
    const shift = 1 - release;
    camera.setViewOffset(aspect, 1, -0.205 * aspect * landscape * shift, -0.072 * shift, aspect, 1);
  } else camera.clearViewOffset();
}

/** A low rear three-quarter portrait pulls out to the exact chase framing. */
export function gridCamera(
  camera: THREE.PerspectiveCamera,
  x: number,
  z: number,
  heading: number,
  release: number,
): void {
  const dx = Math.sin(heading);
  const dz = Math.cos(heading);
  snapBehindCar(camera, x, z, heading);
  camera.getWorldDirection(direction);
  focalPoint.copy(camera.position).addScaledVector(direction, 14);
  showcase.set(x - 5.2 * dx - 2.45 * dz, 1.36, z - 5.2 * dz + 2.45 * dx);
  camera.position.lerp(showcase, 1 - release);
  showcase.set(x, 0.9, z);
  camera.lookAt(focalPoint.lerp(showcase, 1 - release));
  gridLens(camera, release);
}

/** Match the opening shot while keeping the car drivable throughout the pullback. */
export class DrivingCamera {
  private elapsed = 0;
  private previousX = 0;
  private previousZ = 0;
  private tracking = false;
  private readonly motion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");

  constructor(private readonly camera: THREE.PerspectiveCamera) {}

  start(x: number, z: number, heading: number): void {
    if (!this.motion || this.motion.matches) return;
    this.elapsed = 0;
    gridCamera(this.camera, x, z, heading, 0);
  }

  private get pullingBack(): boolean {
    return this.camera.view?.enabled === true;
  }

  reset(): void {
    this.tracking = false;
    if (!this.pullingBack && this.camera.fov === 64) return;
    this.camera.fov = 64;
    this.camera.clearViewOffset();
  }

  update(x: number, z: number, heading: number, speed: number, dt: number): void {
    // Carry the boom with the car before damping its swing. Damping translation
    // too would leave the camera a further 12 metres back at racing speed.
    if (this.tracking) {
      this.camera.position.x += x - this.previousX;
      this.camera.position.z += z - this.previousZ;
    }
    this.tracking = true;
    this.previousX = x;
    this.previousZ = z;
    if (this.pullingBack) {
      this.elapsed += dt;
      const t = this.motion?.matches ? 1 : THREE.MathUtils.smoothstep(this.elapsed, 0, 1.15);
      gridCamera(this.camera, x, z, heading, t);
      return;
    }
    // A restrained lens change opens up the periphery as speed builds.
    const target = this.motion?.matches ? 64 : 64 + 9 * THREE.MathUtils.smoothstep(speed, 8, 70);
    const diff = target - this.camera.fov;
    if (Math.abs(diff) > 0.01) {
      this.camera.fov += diff * (1 - Math.exp(-4 * dt));
      this.camera.updateProjectionMatrix();
    }
    followCar(this.camera, x, z, heading, dt);
  }
}
