import { afterEach, describe, it, expect, vi } from "vitest";
import * as THREE from "three";
import { nearestCenterline, SCENE_PRESETS, SUNSET_RIDGE, type ScenePreset } from "@racing/shared";
import { createScene, disposeRenderer, disposeWorld, updateSun, type SceneBundle } from "./scene";
import { buildTrack } from "./trackMesh";
import { registerLibrary } from "./models";
import { downgradeQuality, type RenderQuality } from "./quality";
import { dressStart } from "./starting-grid";
import { clearance } from "./valley";

const gl = vi.hoisted(() => ({ multiDraw: false }));
const qualityOverride = vi.hoisted(() => ({ current: null as RenderQuality | null }));

vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal<typeof THREE>();
  return {
    ...actual,
    WebGLRenderer: class {
      domElement = new EventTarget();
      shadowMap = {};
      extensions = { has: (name: string) => name === "WEBGL_multi_draw" && gl.multiDraw };
      info = { reset() {} };
      renderLists = { dispose() {} };
      setPixelRatio() {}
      setSize() {}
      forceContextLoss = vi.fn();
      dispose = vi.fn();
    },
  };
});

vi.mock("./quality", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./quality")>();
  return {
    ...actual,
    renderQuality: () => qualityOverride.current ?? actual.renderQuality(),
  };
});

const HIGH_QUALITY: RenderQuality = {
  tier: "high",
  antialias: true,
  maxPixelRatio: 1.75,
  minPixelRatio: 1,
  shadows: true,
  anisotropy: 4,
};
const MEDIUM_QUALITY: RenderQuality = {
  tier: "medium",
  antialias: false,
  maxPixelRatio: 1.5,
  minPixelRatio: 1,
  shadows: true,
  anisotropy: 2,
};
const LOW_QUALITY: RenderQuality = {
  tier: "low",
  antialias: false,
  maxPixelRatio: 1,
  minPixelRatio: 0.75,
  shadows: false,
  anisotropy: 1,
};

afterEach(() => {
  qualityOverride.current = null;
  vi.unstubAllGlobals();
});

function world(preset?: ScenePreset, quality?: RenderQuality) {
  if (quality) qualityOverride.current = quality;
  vi.stubGlobal("devicePixelRatio", 1);
  const container = { clientWidth: 1280, clientHeight: 720, append: vi.fn() };
  return createScene(container as unknown as HTMLElement, SUNSET_RIDGE.samples, preset);
}

function skyOf(bundle: SceneBundle) {
  return bundle.scene.getObjectByName("sky") as THREE.Mesh<
    THREE.SphereGeometry,
    THREE.ShaderMaterial
  >;
}

function triangleCount(root: THREE.Object3D): number {
  let total = 0;
  root.traverse((part) => {
    if (!(part instanceof THREE.Mesh)) return;
    const index = part.geometry.getIndex();
    total += index ? index.count / 3 : part.geometry.getAttribute("position").count / 3;
  });
  return total;
}

describe("sky and lighting", () => {
  it.each(SCENE_PRESETS)(
    "%s keeps the visible sun aligned with tree shadows and fades scenery into its horizon",
    (preset) => {
      const bundle = world(preset, HIGH_QUALITY);
      const { uniforms } = skyOf(bundle).material;
      const direction = uniforms.sunDirection.value as THREE.Vector3;
      for (const [x, z] of [
        [0, 0],
        [300, -220],
        [-410, 390],
      ]) {
        updateSun(bundle, x, z);
        const lightDirection = bundle.sun.position
          .clone()
          .sub(bundle.sun.target.position)
          .normalize();
        expect(lightDirection.distanceTo(direction)).toBeLessThan(1e-10);
      }
      const fog = bundle.scene.fog as THREE.Fog;
      expect(fog.color.equals(uniforms.horizon.value as THREE.Color)).toBe(true);
      expect(bundle.renderer.shadowMap.type).toBe(THREE.PCFShadowMap);
      expect(bundle.sun.castShadow).toBe(true);
      expect(bundle.sun.shadow.mapSize.x).toBe(1024);
      expect(bundle.sun.shadow.camera.right).toBe(48);
      disposeWorld(bundle);
    },
  );

  it("scales shadow map size, frustum and enabled state by quality tier", () => {
    const high = world("sunset", HIGH_QUALITY);
    expect(high.sun.castShadow).toBe(true);
    expect([high.sun.shadow.mapSize.x, high.sun.shadow.camera.right]).toEqual([1024, 48]);
    disposeWorld(high);

    const medium = world("sunset", MEDIUM_QUALITY);
    expect(medium.sun.castShadow).toBe(true);
    expect([medium.sun.shadow.mapSize.x, medium.sun.shadow.camera.right]).toEqual([512, 42]);
    disposeWorld(medium);

    const low = world("sunset", LOW_QUALITY);
    expect(low.sun.castShadow).toBe(false);
    disposeWorld(low);
  });

  it("texel-snaps the shadow target to prevent shimmering while staying aligned with the sun", () => {
    const bundle = world("sunset", HIGH_QUALITY);
    const texel =
      (bundle.sun.shadow.camera.right - bundle.sun.shadow.camera.left) /
      bundle.sun.shadow.mapSize.x;
    updateSun(bundle, 10, 20);
    const first = bundle.sun.target.position.clone();
    // Moving well within a single shadow texel should snap to the exact same light-space texel.
    updateSun(bundle, 10 + texel * 0.05, 20 + texel * 0.05);
    const second = bundle.sun.target.position.clone();
    const forward = bundle.sunOffset.clone().normalize();
    const right = new THREE.Vector3().crossVectors(THREE.Object3D.DEFAULT_UP, forward).normalize();
    const up = new THREE.Vector3().crossVectors(forward, right);
    expect(second.dot(right)).toBeCloseTo(first.dot(right), 10);
    expect(second.dot(up)).toBeCloseTo(first.dot(up), 10);
    disposeWorld(bundle);
  });

  it("renders the sunset low sun and long view unless a preset is given", () => {
    const bundle = world();
    const direction = skyOf(bundle).material.uniforms.sunDirection.value as THREE.Vector3;
    expect(direction.y).toBeGreaterThan(0.1);
    expect(direction.y).toBeLessThan(0.25);
    const fog = bundle.scene.fog as THREE.Fog;
    expect([fog.color.getHex(), fog.near, fog.far]).toEqual([0xe4ad80, 190, 820]);
    expect(bundle.camera.far).toBe(1750);
    expect([bundle.sun.color.getHex(), bundle.sun.intensity]).toEqual([0xffb45f, 3.8]);
    disposeWorld(bundle);
  });

  it("closes a foggy morning in, tightens camera.far and omits distant ridges", () => {
    const bundle = world("foggy-morning");
    const fog = bundle.scene.fog as THREE.Fog;
    expect(fog.near).toBeLessThanOrEqual(60);
    expect(fog.far).toBeLessThanOrEqual(260);
    expect(bundle.camera.far).toBe(fog.far + 40);
    expect(bundle.scene.getObjectByName("ridges")).toBeUndefined();
    disposeWorld(bundle);
  });

  it("splits ridges into 8 frustum-cullable sectors drawn at renderOrder 900 and scales by tier", () => {
    const high = world("sunset", HIGH_QUALITY);
    const medium = world("sunset", MEDIUM_QUALITY);
    const low = world("sunset", LOW_QUALITY);
    const highRidges = high.scene.getObjectByName("ridges") as THREE.Group;
    const mediumRidges = medium.scene.getObjectByName("ridges") as THREE.Group;
    const lowRidges = low.scene.getObjectByName("ridges") as THREE.Group;
    expect(highRidges.children).toHaveLength(8);
    expect(highRidges.children.every((child) => child.renderOrder === 900)).toBe(true);
    expect(triangleCount(highRidges)).toBeGreaterThan(triangleCount(mediumRidges));
    expect(triangleCount(mediumRidges)).toBeGreaterThan(triangleCount(lowRidges));
    disposeWorld(high);
    disposeWorld(medium);
    disposeWorld(low);
  });

  it("scales sky shader cloud octaves by tier and early-outs clear sky", () => {
    const high = world("sunset", HIGH_QUALITY);
    const medium = world("sunset", MEDIUM_QUALITY);
    const low = world("sunset", LOW_QUALITY);
    const octaves = (bundle: SceneBundle) =>
      (skyOf(bundle).material.fragmentShader.match(/noiseAt\(/g) ?? []).length;
    expect(skyOf(high).material.fragmentShader).toContain("density >= 0.001");
    expect(octaves(high)).toBeGreaterThan(octaves(medium));
    expect(octaves(medium)).toBeGreaterThan(octaves(low));
    expect(skyOf(high).material.fragmentShader).toContain("vapour");
    expect(skyOf(low).material.fragmentShader).not.toContain("vapour");
    disposeWorld(high);
    disposeWorld(medium);
    disposeWorld(low);
  });

  it("caches reflection env maps across races while still releasing per-scene GPU resources", () => {
    const bundle = world();
    const env = bundle.scene.environment!;
    const disposeEnv = vi.spyOn(env, "dispose");
    const sky = skyOf(bundle);
    const disposeSkyGeometry = vi.spyOn(sky.geometry, "dispose");
    const disposeSkyMaterial = vi.spyOn(sky.material, "dispose");
    const sharedGeometry = new THREE.BoxGeometry();
    const sharedMaterial = new THREE.MeshStandardMaterial();
    bundle.scene.add(new THREE.Mesh(sharedGeometry, sharedMaterial));
    const disposeSharedGeometry = vi.spyOn(sharedGeometry, "dispose");
    const disposeSharedMaterial = vi.spyOn(sharedMaterial, "dispose");
    disposeWorld(bundle);
    expect(disposeEnv).not.toHaveBeenCalled();
    expect(disposeSkyGeometry).toHaveBeenCalledOnce();
    expect(disposeSkyMaterial).toHaveBeenCalledOnce();
    expect(disposeSharedGeometry).not.toHaveBeenCalled();
    expect(disposeSharedMaterial).not.toHaveBeenCalled();

    const next = world();
    expect(next.scene.environment).toBe(env);
    disposeWorld(next);

    sharedGeometry.dispose();
    sharedMaterial.dispose();
  });
});

describe("valley and treeline chunking", () => {
  it("chunks terrain into 16 cells, forest into non-shadow-casting cells, and scales by tier", () => {
    const high = world("sunset", HIGH_QUALITY);
    const medium = world("sunset", MEDIUM_QUALITY);
    const low = world("sunset", LOW_QUALITY);

    const highValley = high.scene.getObjectByName("valley") as THREE.Group;
    const mediumValley = medium.scene.getObjectByName("valley") as THREE.Group;
    const lowValley = low.scene.getObjectByName("valley") as THREE.Group;
    expect(highValley.children).toHaveLength(16);
    expect(triangleCount(highValley)).toBeGreaterThan(triangleCount(mediumValley));
    expect(triangleCount(mediumValley)).toBeGreaterThan(triangleCount(lowValley));

    const highForest = high.scene.getObjectByName("forest") as THREE.Group;
    const mediumForest = medium.scene.getObjectByName("forest") as THREE.Group;
    const lowForest = low.scene.getObjectByName("forest") as THREE.Group;
    expect(highForest.children.length).toBeGreaterThan(4);
    expect(
      highForest.children.every((child) => child instanceof THREE.Mesh && !child.castShadow),
    ).toBe(true);
    expect(triangleCount(highForest)).toBeGreaterThan(triangleCount(mediumForest));
    expect(triangleCount(mediumForest)).toBeGreaterThan(triangleCount(lowForest));

    disposeWorld(high);
    disposeWorld(medium);
    disposeWorld(low);
  });

  it("matches nearestCenterline clearance exactly outside the start stands", () => {
    const { samples } = SUNSET_RIDGE;
    for (const [x, z] of [
      [samples[0].x, samples[0].z],
      [samples[128].x + 15, samples[128].z - 12],
      [samples[256].x - 80, samples[256].z + 40],
      [-500, 480],
      [420, -410],
    ]) {
      expect(clearance(x, z, samples)).toBeCloseTo(nearestCenterline(x, z, samples).dist, 10);
    }
    const start = samples[0];
    const standsX = start.x - start.dirZ * 25;
    const standsZ = start.z + start.dirX * 25;
    expect(clearance(standsX, standsZ, samples)).toBe(0);
  });
});

describe("static scenery", () => {
  it("bakes world transforms once while the sun keeps following the car", () => {
    const bundle = world();
    const ground = bundle.scene.getObjectByName("valley")!;
    // Scenery is placed before freezing, so its baked matrix is already correct.
    const flat = new THREE.Vector3(0, 0, 1).applyMatrix4(ground.matrixWorld);
    expect(flat.y).toBeCloseTo(-0.015 + 1, 10);
    const recompose = vi.spyOn(ground, "updateMatrix");
    updateSun(bundle, 120, -80);
    bundle.scene.updateMatrixWorld();
    expect(recompose).not.toHaveBeenCalled();
    const target = new THREE.Vector3().setFromMatrixPosition(bundle.sun.target.matrixWorld);
    expect(target.distanceTo(new THREE.Vector3(120, 0, -80))).toBeLessThan(0.2);
    expect(new THREE.Vector3().setFromMatrixPosition(bundle.sun.matrixWorld).x).toBeCloseTo(270, 0);
    disposeWorld(bundle);
  });

  it("freezes the circuit once it is built", () => {
    const bundle = world();
    const before = bundle.scene.children.length;
    buildTrack(bundle.scene, SUNSET_RIDGE);
    const circuit = bundle.scene.children.slice(before);
    expect(circuit).toHaveLength(1);
    circuit[0].traverse((part) => expect(part.matrixAutoUpdate).toBe(false));
    disposeWorld(bundle);
  });
});

describe("race renderer", () => {
  it("serves every world until its context is lost or the quality tier changes", () => {
    const first = world();
    disposeWorld(first);
    const second = world();
    expect(second.renderer).toBe(first.renderer);
    expect(first.renderer.dispose).not.toHaveBeenCalled();
    disposeWorld(second);

    first.renderer.domElement.dispatchEvent(new Event("webglcontextlost"));
    const restored = world();
    expect(restored.renderer).not.toBe(first.renderer);
    expect(first.renderer.dispose).toHaveBeenCalledOnce();
    disposeWorld(restored);

    vi.spyOn(console, "info").mockImplementation(() => {});
    downgradeQuality();
    const lowered = world();
    expect(lowered.renderer).not.toBe(restored.renderer);
    expect(restored.renderer.dispose).toHaveBeenCalledOnce();
    disposeWorld(lowered);
  });
});

describe("scattered nature", () => {
  it("draws each surface as one batch of every placement where the context can multi-draw and disables shadows on rocks and ground cover", () => {
    const root = new THREE.Group();
    for (const name of [
      "tree_detailed",
      "tree_default",
      "tree_oak",
      "tree_pineDefaultA",
      "tree_pineDefaultB",
      "rock_largeA",
      "rock_largeC",
      "rock_largeE",
      "grass_large",
      "flower_redA",
      "flower_yellowA",
    ]) {
      const model = new THREE.Group();
      model.name = `nature:${name}`;
      model.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
      root.add(model);
    }
    registerLibrary(root);
    const scenery = (multiDraw: boolean) => {
      gl.multiDraw = multiDraw;
      const bundle = world("sunset", HIGH_QUALITY);
      const meshes: (THREE.InstancedMesh | THREE.BatchedMesh)[] = [];
      bundle.scene.traverse((part) => {
        if (part instanceof THREE.InstancedMesh || part instanceof THREE.BatchedMesh)
          meshes.push(part);
      });
      for (const name of ["rock_largeA", "rock_largeC", "rock_largeE", "grass_large"]) {
        const group = bundle.scene.getObjectByName(`nature:${name}`);
        group?.traverse((part) => {
          if (part instanceof THREE.Mesh) {
            expect(part.castShadow).toBe(false);
            expect(part.receiveShadow).toBe(false);
          }
        });
      }
      const treeGroup = bundle.scene.getObjectByName("nature:tree_detailed");
      treeGroup?.traverse((part) => {
        if (part instanceof THREE.Mesh) {
          expect(part.castShadow).toBe(true);
          expect(part.receiveShadow).toBe(true);
        }
      });
      disposeWorld(bundle);
      gl.multiDraw = false;
      const placements = meshes.reduce(
        (sum, mesh) => sum + (mesh instanceof THREE.BatchedMesh ? mesh.instanceCount : mesh.count),
        0,
      );
      return { meshes, placements };
    };
    const cells = scenery(false);
    const batches = scenery(true);
    expect(batches.meshes).toHaveLength(11);
    expect(batches.meshes.every((mesh) => mesh instanceof THREE.BatchedMesh)).toBe(true);
    expect(batches.placements).toBe(cells.placements);
    expect(cells.meshes.length).toBeGreaterThan(100);
  });
});

function buildTrackForTier(tier: "high" | "medium" | "low") {
  const scene = new THREE.Scene();
  buildTrack(scene, SUNSET_RIDGE, true, tier);
  const byName = new Map<string, THREE.Material>();
  scene.traverse((part) => {
    if (part instanceof THREE.Mesh && part.material instanceof THREE.Material) {
      if (part.material.name) byName.set(part.material.name, part.material);
    }
  });
  return { scene, byName };
}

describe("track and starting grid optimizations", () => {
  it("instances grandstands and simplifies road materials on medium and low tiers", () => {
    const map = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    const normalMap = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    const gravel = new THREE.MeshStandardMaterial({ name: "gravel_concrete", map, normalMap });
    const asphalt = new THREE.MeshStandardMaterial({ name: "Fine asphalt" });
    const curb = new THREE.MeshStandardMaterial({ name: "Signal vermilion" });

    const root = new THREE.Group();
    const trackModel = new THREE.Group();
    trackModel.name = `track:${SUNSET_RIDGE.id}`;
    trackModel.add(
      new THREE.Mesh(new THREE.BoxGeometry(), gravel),
      new THREE.Mesh(new THREE.BoxGeometry(), asphalt),
      new THREE.Mesh(new THREE.BoxGeometry(), curb),
    );
    const stand = new THREE.Group();
    stand.name = "prop:grandstand";
    stand.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
    root.add(trackModel, stand);
    registerLibrary(root);

    const high = buildTrackForTier("high");
    const stands = high.scene.getObjectByName("grandstands")!;
    expect(stands.children).toHaveLength(1);
    expect(stands.children[0]).toBeInstanceOf(THREE.BatchedMesh);
    expect((stands.children[0] as THREE.BatchedMesh).instanceCount).toBe(4);
    expect(high.byName.get("Fine asphalt")).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(high.byName.get("Signal vermilion")).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(high.byName.get("gravel_concrete")).toBeInstanceOf(THREE.MeshStandardMaterial);

    const medium = buildTrackForTier("medium");
    expect(medium.byName.get("Fine asphalt")).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(medium.byName.get("Signal vermilion")).toBeInstanceOf(THREE.MeshLambertMaterial);
    expect(medium.byName.get("gravel_concrete")).toBeInstanceOf(THREE.MeshLambertMaterial);

    const low = buildTrackForTier("low");
    expect(low.byName.get("Fine asphalt")).toBeInstanceOf(THREE.MeshLambertMaterial);
    expect(low.byName.get("Signal vermilion")).toBeInstanceOf(THREE.MeshLambertMaterial);
    expect(low.byName.get("gravel_concrete")).toBeInstanceOf(THREE.MeshLambertMaterial);
  });

  it("splits corner chevrons from the start bridge, uses Lambert materials and shrinks the signboard canvas", () => {
    const createdCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        scale: vi.fn(),
        fillRect: vi.fn(),
        transform: vi.fn(),
        fillText: vi.fn(),
        fillStyle: "",
        font: "",
        textAlign: "",
      }),
    };
    vi.stubGlobal("document", { createElement: () => createdCanvas });
    const gate = new THREE.Group();
    dressStart(gate, SUNSET_RIDGE);

    const structure = gate.getObjectByName("start-structure") as THREE.InstancedMesh;
    const chevrons = gate.getObjectByName("corner-chevrons") as THREE.InstancedMesh;
    const flags = gate.getObjectByName("start-flags") as THREE.InstancedMesh;
    expect(structure).toBeInstanceOf(THREE.InstancedMesh);
    expect(chevrons).toBeInstanceOf(THREE.InstancedMesh);
    expect(structure.material).toBeInstanceOf(THREE.MeshLambertMaterial);
    expect(chevrons.material).toBeInstanceOf(THREE.MeshLambertMaterial);
    expect(flags.material).toBeInstanceOf(THREE.MeshLambertMaterial);
    expect(flags.receiveShadow).toBe(false);
    // Start structure only covers the start straight, much tighter than circuit-wide corner chevrons.
    expect(structure.boundingSphere!.radius).toBeLessThan(chevrons.boundingSphere!.radius);
    expect([createdCanvas.width, createdCanvas.height]).toEqual([1024, 128]);
  });
});

describe("disposeRenderer", () => {
  it("calls forceContextLoss before dispose", () => {
    const calls: string[] = [];
    const renderer = {
      forceContextLoss: vi.fn(() => {
        calls.push("forceContextLoss");
      }),
      dispose: vi.fn(() => {
        calls.push("dispose");
      }),
    };
    disposeRenderer(renderer as never);
    expect(calls).toEqual(["forceContextLoss", "dispose"]);
  });

  it("calls both forceContextLoss and dispose exactly once", () => {
    const renderer = {
      forceContextLoss: vi.fn(),
      dispose: vi.fn(),
    };
    disposeRenderer(renderer as never);
    expect(renderer.forceContextLoss).toHaveBeenCalledOnce();
    expect(renderer.dispose).toHaveBeenCalledOnce();
  });
});
