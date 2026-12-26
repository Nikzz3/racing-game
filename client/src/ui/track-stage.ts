import * as THREE from "three";
import { resolveTrack, type TrackSlug } from "@racing/shared";
import { disposeMaterials } from "../game/car";
import { treeline } from "../game/forest";
import { valley } from "../game/valley";
import { getModel, workshopLight } from "../game/models";
import { renderQuality } from "../game/quality";
import { installLight } from "../game/sunlight";

/** Displays the miniature circuit authored in Blender. Cached geometry stays shared. */
export class TrackStage {
  private readonly quality = renderQuality();
  // Like the garage, the circuit only redraws while it slides in, so it keeps MSAA on medium.
  private readonly renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: this.quality.tier !== "low",
    powerPreference: "high-performance",
  });
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(34, 1, 0.1, 80);
  private readonly observer: ResizeObserver;
  private readonly motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  private readonly light = new THREE.DirectionalLight(0xffd2a2, 3.2);
  private model?: THREE.Group;
  private slug?: TrackSlug;
  private active = true;
  private disposed = false;
  private animation = 0;
  private started = 0;
  private direction = 1;

  constructor(private readonly host: HTMLElement) {
    installLight();
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, this.quality.maxPixelRatio, 1.5));
    this.renderer.setClearColor(0, 0);
    this.renderer.toneMapping = THREE.CustomToneMapping;
    this.renderer.toneMappingExposure = 1.35;
    this.renderer.shadowMap.enabled = this.quality.shadows;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    const canvas = this.renderer.domElement;
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
    try {
      host.append(canvas);
      this.camera.position.set(0, 7.5, 9.5);
      this.camera.lookAt(0, 0, 0);
      this.light.position.set(-6, 5, -3);
      this.light.castShadow = this.quality.shadows;
      this.light.shadow.mapSize.set(1024, 1024);
      this.light.shadow.normalBias = 0.04;
      Object.assign(this.light.shadow.camera, {
        left: -5,
        right: 5,
        top: 5,
        bottom: -5,
        near: 0.1,
        far: 30,
      });
      // The circuit is a model on a table in the garage, so the garage's light falls on it.
      this.scene.environment = workshopLight();
      this.scene.environmentIntensity = 0.42;
      this.scene.add(this.light);
      if (this.quality.tier === "low" || !this.scene.environment)
        this.scene.add(new THREE.HemisphereLight(0xe5e7fa, 0x342319, 1.3));
      this.observer = new ResizeObserver(this.resize);
      this.observer.observe(host);
      document.addEventListener("visibilitychange", this.visibility);
      this.motion.addEventListener("change", this.resize);
      this.resize();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  setTrack(slug: TrackSlug, direction = 1): void {
    if (this.disposed || this.slug === slug) return;
    const source = getModel(`preview:${slug}`);
    if (!source) return;
    this.clearModel();
    const contents = source.clone(true);
    const bounds = new THREE.Box3().setFromObject(contents, true);
    const terrain = valley(resolveTrack(slug).samples, bounds, this.quality.tier);
    // The road and plinth stay as authored. Replace the oversized placeholder
    // trees with the same hills and firs the driver sees on the circuit.
    for (const part of contents.children.slice()) {
      if (part.name.startsWith("nature_")) part.removeFromParent();
    }
    contents.add(
      terrain.ground,
      treeline(terrain, this.light, this.quality.tier === "low" ? "low" : "medium"),
    );
    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    contents.position.sub(center);
    const model = new THREE.Group();
    model.add(contents);
    model.scale.setScalar(6.2 / Math.max(size.x, size.z, 1));
    this.scene.add(model);
    this.model = model;
    this.slug = slug;
    this.direction = Math.sign(direction || 1);
    this.started = performance.now();
    this.host.classList.add("has-live-track");
    this.resize();
  }

  private clearModel(): void {
    if (!this.model) return;
    this.model.traverse((part) => {
      if (part instanceof THREE.Mesh && part.userData.owned) {
        part.geometry.dispose();
        disposeMaterials(part.material);
      }
    });
    this.scene.remove(this.model);
  }

  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    cancelAnimationFrame(this.animation);
    this.animation = 0;
    if (active) this.resize();
  }

  /**
   * Deactivates and frees the drawing buffer while the lobby is hidden. Leaving the
   * circuit screen only deactivates, since the canvas stays visible as it slides out.
   * `setActive(true)` restores the buffer.
   */
  release(): void {
    this.setActive(false);
    if (!this.disposed) this.renderer.setSize(1, 1, false);
  }

  private resize = (): void => {
    if (!this.active || this.disposed || !this.host.clientWidth || !this.host.clientHeight) return;
    this.renderer.setSize(this.host.clientWidth, this.host.clientHeight, false);
    this.camera.aspect = this.host.clientWidth / this.host.clientHeight;
    this.camera.fov = Math.max(
      32,
      THREE.MathUtils.radToDeg(2 * Math.atan(0.38 / this.camera.aspect)),
    );
    this.camera.updateProjectionMatrix();
    this.draw(performance.now());
  };

  private draw = (now: number): void => {
    cancelAnimationFrame(this.animation);
    this.animation = 0;
    if (!this.active || this.disposed || document.hidden) return;
    const progress = this.motion.matches ? 1 : Math.min(1, (now - this.started) / 750);
    const remaining = Math.pow(1 - progress, 3);
    if (this.model) {
      this.model.position.x = remaining * 7 * this.direction;
      this.model.rotation.y = -0.14 + remaining * 0.2 * this.direction;
    }
    this.renderer.render(this.scene, this.camera);
    if (progress < 1) this.animation = requestAnimationFrame(this.draw);
  };
  private visibility = (): void => {
    if (!document.hidden) this.resize();
  };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.animation);
    this.observer?.disconnect();
    document.removeEventListener("visibilitychange", this.visibility);
    this.motion.removeEventListener("change", this.resize);
    this.clearModel();
    this.light.shadow.dispose();
    this.renderer.forceContextLoss();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.host.classList.remove("has-live-track");
  }
}
