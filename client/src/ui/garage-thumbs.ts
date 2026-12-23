import * as THREE from "three";
import type { Variant } from "@racing/shared";
import { getModel, workshopLight } from "../game/models";
import { createCarMesh, disposeCarMesh } from "../game/car";
import { disposeRenderer } from "../game/scene";
import { renderQuality } from "../game/quality";
import { installLight } from "../game/sunlight";

/**
 * Render the same Blender cars used on the track, sharing a single temporary context.
 * Creating the context and drawing each car are separate `defer` steps, so the work can
 * wait for idle time. Each image reaches `onImage` as an object URL once the browser has
 * encoded it.
 */
export function renderVariantThumbnails(
  variants: readonly Variant[],
  onImage: (variant: Variant, url: string) => void,
  defer: (step: () => void) => void,
  { width = 720, height = 420 }: { width?: number; height?: number } = {},
): () => boolean {
  const queue = variants.filter((variant) => getModel(`car:${variant}`));
  if (queue.length === 0) return () => false;
  let renderer: THREE.WebGLRenderer | undefined;
  let done = false;
  const dispose = (): void => {
    if (done) return;
    done = true;
    if (renderer) {
      disposeRenderer(renderer);
      renderer = undefined;
    }
  };
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, width / height, 0.1, 100);
  const setup = (): void => {
    if (done) return;
    installLight();
    try {
      // Eight still frames: MSAA is worth it on any GPU, just not in software.
      renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: renderQuality().tier !== "low",
        powerPreference: "high-performance",
        preserveDrawingBuffer: true,
      });
    } catch {
      done = true;
      return;
    }
    renderer.setSize(width, height);
    renderer.setPixelRatio(1);
    renderer.toneMapping = THREE.CustomToneMapping;
    renderer.toneMappingExposure = 1.5;
    scene.environment = workshopLight();
    scene.environmentIntensity = 0.5;
    scene.add(new THREE.HemisphereLight(0xffffff, 0x788472, scene.environment ? 0.35 : 2.4));
    const key = new THREE.DirectionalLight(0xfff1d5, 4);
    key.position.set(-4, 7, 5);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0xbce0ff, 2);
    fill.position.set(4, 3, -4);
    scene.add(fill);
    camera.position.set(4.4, 1.95, 3.3);
    camera.lookAt(0, 0.8, 0);
    defer(next);
  };
  const next = (): void => {
    if (done || !renderer) return;
    const variant = queue.shift();
    if (!variant) {
      dispose();
      return;
    }
    try {
      const car = createCarMesh("garage", undefined, variant);
      scene.add(car);
      renderer.render(scene, camera);
      scene.remove(car);
      disposeCarMesh(car);
      // toBlob copies the canvas now; only the PNG encoding happens later.
      renderer.domElement.toBlob((blob) => {
        if (blob) onImage(variant, URL.createObjectURL(blob));
      });
    } catch (error) {
      console.error("Car previews could not render", error);
      dispose();
      return;
    }
    if (queue.length === 0) dispose();
    else defer(next);
  };
  defer(setup);
  return () => {
    const hadRemaining = !done;
    dispose();
    return hadRemaining;
  };
}
