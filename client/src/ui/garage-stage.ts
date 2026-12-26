import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { RectAreaLightUniformsLib } from "three/addons/lights/RectAreaLightUniformsLib.js";
import { CAR_VARIANTS, type Variant } from "@racing/shared";
import { createCarMesh, disposeCarMesh } from "../game/car";
import { getModel, workshopLight } from "../game/models";
import { ALPHA_REFLECTIVE, Pipeline } from "../game/pipeline";
import { renderQuality } from "../game/quality";
import { installLight } from "../game/sunlight";
import { GarageCamera, garageBayX } from "./garage-camera";

/** Persistent Blender workshop behind the lobby's car and circuit controls. */
export class GarageStage {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(32, 1, 0.1, 60);
  private readonly lighting = new THREE.Group();
  private readonly key = new THREE.SpotLight(0xfff2df, 112, 12, 0.68, 0.85);
  private readonly finishes: THREE.Material[] = [];
  private readonly floor = new THREE.Mesh(
    new THREE.PlaneGeometry(50, 30),
    new THREE.ShadowMaterial({ color: 0x080604, opacity: 0.42 }),
  );
  private readonly observer: ResizeObserver;
  private readonly reflection: THREE.WebGLRenderTarget;
  private readonly pipeline: Pipeline | null;
  /** Frames drawn since something last moved, while the picture still sharpens. */
  private still = 0;
  private readonly rig = new GarageCamera();
  private readonly cars = new THREE.Group();
  private screen: "garage" | "track" | "settings" = "garage";
  private readonly motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  private variant?: Variant;
  private active = true;
  private disposed = false;
  private animation = 0;
  private lastDraw = 0;
  private lastShadowX = Number.NaN;
  private lastCarsVisible = true;
  private travelling = false;
  private orbitDirty = false;
  private drag: { pointerId: number; x: number; width: number } | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly interactionHost: HTMLElement,
  ) {
    // The lobby only redraws while something moves, so it can afford the race's whole pipeline
    // on medium too; software rendering draws straight to the canvas, without shadows.
    installLight();
    const quality = renderQuality();
    const garage = getModel("environment:garage");
    const hasEnv = garage !== null;
    this.renderer = new THREE.WebGLRenderer({
      alpha: !hasEnv,
      antialias: false,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, quality.maxPixelRatio, 1.5));
    if (hasEnv) this.renderer.setClearColor(0x0a1019, 1);
    else this.renderer.setClearColor(0, 0);
    this.renderer.toneMapping = THREE.CustomToneMapping;
    this.renderer.toneMappingExposure = 1.5;
    // The canvas shows the page behind it where there is no workshop to draw.
    this.pipeline =
      quality.tier === "low" || !hasEnv
        ? null
        : Pipeline.create(this.renderer, quality.tier, false);
    this.renderer.shadowMap.enabled = quality.shadows;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = quality.shadows;
    const canvas = this.renderer.domElement;
    canvas.className = "garage-stage-canvas";
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";
    this.camera.position.set(5, 2.8, 7.6);
    this.camera.lookAt(0, 1, 0);
    this.reflection = this.captureStudio();
    this.scene.environment = this.reflection.texture;
    this.scene.environmentIntensity = 0.27;
    // The active bay has a pool of warm key light and a cool fill and an amber rim.
    // Moving the whole rig with the dolly keeps adjacent cars in the shade.
    this.key.position.set(-1.6, 5.6, 2.8);
    this.key.castShadow = quality.shadows;
    this.key.shadow.mapSize.set(2048, 2048);
    this.key.shadow.normalBias = 0.015;
    this.key.shadow.bias = -0.0003;
    RectAreaLightUniformsLib.init();
    const side = new THREE.RectAreaLight(0xd4ebff, 9, 5, 1.2);
    side.position.set(3.6, 2.8, 0.8);
    side.lookAt(0, 0.5, 0);
    const rim = new THREE.RectAreaLight(0xff8548, 21, 4.5, 0.5);
    rim.position.set(-1, 2.6, -3.5);
    rim.lookAt(0, 0.9, 0);
    this.lighting.add(this.key, this.key.target, side, rim);
    this.scene.add(this.lighting, new THREE.HemisphereLight(0xc3dbff, 0x392c26, 0.5));
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.position.y = -0.02;
    this.floor.receiveShadow = true;
    if (garage) {
      const workshop = garage.clone(true);
      // Local finishes leave the authored materials shared by the fleet untouched.
      workshop.traverse((mesh) => {
        if (!(mesh instanceof THREE.Mesh && mesh.material instanceof THREE.MeshStandardMaterial))
          return;
        const material = mesh.material.clone();
        this.finishes.push(material);
        mesh.material = material;
        if (material.name === "concrete_floor_worn_001") {
          material.color.set(0x8997ab);
          material.roughness = 0.42;
          // Sealed concrete mirrors the car standing on it (pipeline.ts).
          material.onBeforeCompile = (shader) => {
            shader.fragmentShader = shader.fragmentShader.replace(
              "#include <opaque_fragment>",
              `#include <opaque_fragment>
              gl_FragColor.a = ${ALPHA_REFLECTIVE.toFixed(1)};`,
            );
          };
        } else if (material.name === "painted_metal_shutter") {
          material.color.set(0x5d6c80);
        } else if (material.name === "painted_plaster_wall") {
          material.color.set(0x46576e);
        } else if (material.name === "Warm headlights") {
          material.emissive.set(0xffdea3);
          material.emissiveIntensity = 5;
        } else if (material.name === "taxi enamel") {
          material.color.set(0xd6cabc);
        }
      });
      this.scene.add(workshop);
      this.scene.background = new THREE.Color(0x0a1019);
      const bench = new THREE.PointLight(0xffa350, 16, 6, 2);
      bench.position.set(-5.7, 2.1, -5.65);
      this.scene.add(bench);
    } else {
      this.scene.add(this.floor);
    }
    for (const variant of CAR_VARIANTS) {
      if (!getModel(`car:${variant}`)) continue;
      const car = createCarMesh(`garage-${variant}`, undefined, variant);
      car.position.x = garageBayX(variant);
      this.cars.add(car);
    }
    this.scene.add(this.cars);
    // Touch the DOM last so a failed GPU setup leaves nothing behind for the
    // still-preview fallback to clean up.
    try {
      host.append(canvas);
      if (garage) host.classList.add("has-garage-environment");
      this.observer = new ResizeObserver(this.resize);
      this.observer.observe(host);
      document.addEventListener("visibilitychange", this.visibility);
      this.motion.addEventListener("change", this.motionChanged);
      host.classList.add("has-live-car");
      interactionHost.classList.add("can-rotate-car");
      interactionHost.addEventListener("pointerdown", this.pointerDown);
      interactionHost.addEventListener("pointermove", this.pointerMove);
      interactionHost.addEventListener("pointerup", this.pointerEnd);
      interactionHost.addEventListener("pointercancel", this.pointerEnd);
      interactionHost.addEventListener("lostpointercapture", this.pointerEnd);
      this.resize();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /** The light the paint and glass mirror: the photographed workshop, or a synthetic studio. */
  private captureStudio(): THREE.WebGLRenderTarget {
    const generator = new THREE.PMREMGenerator(this.renderer);
    const photo = workshopLight();
    let studio: THREE.WebGLRenderTarget;
    if (photo) studio = generator.fromEquirectangular(photo);
    else {
      const room = new RoomEnvironment();
      studio = generator.fromScene(room, 0.012);
      room.dispose();
    }
    generator.dispose();
    return studio;
  }

  setVariant(variant: Variant): void {
    if (this.disposed || this.variant === variant || !getModel(`car:${variant}`)) return;
    this.variant = variant;
    this.still = 0;
    this.endDrag();
    const now = performance.now();
    this.rig.focus(variant, now, this.motion.matches);
    this.draw(now);
    this.schedule();
  }

  setActive(active: boolean): void {
    this.active = active;
    cancelAnimationFrame(this.animation);
    this.animation = 0;
    this.orbitDirty = false;
    if (active) {
      this.resize();
      this.schedule();
    } else {
      this.endDrag();
      // The lobby is hidden behind a race or replay. Free the full-screen
      // multisampled drawing buffer until resize() restores it on return.
      if (this.disposed) return;
      this.pipeline?.release();
      this.renderer.setSize(1, 1, false);
    }
  }

  setScreen(screen: "garage" | "track" | "settings"): void {
    this.endDrag();
    this.screen = screen;
    this.resize();
  }

  private pointerDown = (event: PointerEvent): void => {
    if (
      !this.active ||
      this.screen !== "garage" ||
      this.disposed ||
      this.drag ||
      event.button !== 0 ||
      (event.target instanceof Element && event.target.closest("button"))
    )
      return;
    if (!this.variant) return;
    this.drag = {
      pointerId: event.pointerId,
      x: event.clientX,
      width: Math.max(this.interactionHost.clientWidth, 1),
    };
    this.interactionHost.setPointerCapture(event.pointerId);
    this.interactionHost.classList.add("is-rotating-car");
  };

  private pointerMove = (event: PointerEvent): void => {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    this.rig.orbit(((event.clientX - this.drag.x) * 2) / this.drag.width);
    this.drag.x = event.clientX;
    this.orbitDirty = true;
    this.schedule();
  };

  private pointerEnd = (event: PointerEvent): void => {
    if (event.pointerId === this.drag?.pointerId) this.endDrag();
  };

  private endDrag(): void {
    const drag = this.drag;
    this.drag = null;
    this.interactionHost.classList.remove("is-rotating-car");
    if (drag && this.interactionHost.hasPointerCapture(drag.pointerId))
      this.interactionHost.releasePointerCapture(drag.pointerId);
  }

  private resize = (): void => {
    if (this.disposed || !this.active) return;
    const width = this.host.clientWidth,
      height = this.host.clientHeight;
    if (!width || !height) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    // Frame the car above the Room controls beside the difficulty picker on wide screens.
    const besideSetup = this.screen === "settings" && width > 900;
    this.camera.fov = Math.max(
      besideSetup ? 40 : 36,
      THREE.MathUtils.radToDeg(
        2 *
          Math.atan(Math.tan(THREE.MathUtils.degToRad(besideSetup ? 33 : 24)) / this.camera.aspect),
      ),
    );
    this.camera.setViewOffset(
      width,
      height,
      besideSetup ? -width * 0.26 : 0,
      height * (besideSetup ? 0.135 : width < 700 ? 0 : 0.075),
      width,
      height,
    );
    this.still = 0;
    this.draw(performance.now());
    this.schedule();
  };

  private draw(now: number): void {
    if (!this.active || this.disposed || document.hidden) return;
    this.travelling = this.rig.update(now);
    this.camera.position.copy(this.rig.position);
    this.camera.lookAt(this.rig.target);
    this.cars.visible = this.screen !== "track";
    const lightX = this.rig.target.x;
    this.lighting.position.x = lightX;
    if (
      this.cars.visible !== this.lastCarsVisible ||
      (this.cars.visible && lightX !== this.lastShadowX)
    ) {
      this.lastCarsVisible = this.cars.visible;
      if (this.cars.visible) this.lastShadowX = lightX;
      if (this.renderer.shadowMap.enabled) this.renderer.shadowMap.needsUpdate = true;
    }
    if (this.pipeline) {
      if (this.travelling || this.orbitDirty) this.still = 0;
      this.pipeline.render(this.scene, this.camera);
      this.still++;
    } else this.renderer.render(this.scene, this.camera);
    this.lastDraw = now;
  }

  private frame = (now: number): void => {
    this.animation = 0;
    if (!this.active || this.disposed || document.hidden) return;
    if (this.orbitDirty || this.settling || now - this.lastDraw >= 1000 / 30) {
      this.draw(now);
      this.orbitDirty = false;
    }
    this.schedule();
  };
  /** The pipeline averages frames, so a picture that came to rest needs a few more. */
  private get settling(): boolean {
    return this.pipeline !== null && this.still < Pipeline.SETTLED;
  }
  private schedule(): void {
    if (
      !this.animation &&
      this.active &&
      !this.disposed &&
      !document.hidden &&
      (this.orbitDirty || this.settling || (this.travelling && !this.motion.matches))
    )
      this.animation = requestAnimationFrame(this.frame);
  }
  private visibility = (): void => {
    if (document.hidden) this.endDrag();
    cancelAnimationFrame(this.animation);
    this.animation = 0;
    if (!document.hidden) {
      this.resize();
      this.schedule();
    }
  };
  private motionChanged = (): void => {
    if (this.motion.matches) this.rig.finish();
    this.setActive(this.active);
  };
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.endDrag();
    this.interactionHost.removeEventListener("pointerdown", this.pointerDown);
    this.interactionHost.removeEventListener("pointermove", this.pointerMove);
    this.interactionHost.removeEventListener("pointerup", this.pointerEnd);
    this.interactionHost.removeEventListener("pointercancel", this.pointerEnd);
    this.interactionHost.removeEventListener("lostpointercapture", this.pointerEnd);
    this.interactionHost.classList.remove("can-rotate-car");
    cancelAnimationFrame(this.animation);
    this.observer?.disconnect();
    document.removeEventListener("visibilitychange", this.visibility);
    this.motion.removeEventListener("change", this.motionChanged);
    for (const car of this.cars.children) {
      if (car instanceof THREE.Group) disposeCarMesh(car);
    }
    this.floor.geometry.dispose();
    this.floor.material.dispose();
    for (const finish of this.finishes) finish.dispose();
    this.reflection.dispose();
    this.pipeline?.dispose();
    this.key.shadow.dispose();
    this.renderer.forceContextLoss();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.host.classList.remove("has-live-car");
    this.host.classList.remove("has-garage-environment");
  }
}
