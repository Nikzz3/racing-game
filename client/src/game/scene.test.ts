import { afterEach, describe, it, expect, vi } from "vitest";
import * as THREE from "three";
import { nearestCenterline, SCENE_PRESETS, SUNSET_RIDGE, type ScenePreset } from "@racing/shared";
import {
  renderWorld,
  createScene,
  disposeRenderer,
  disposeWorld,
  updateSun,
  type SceneBundle,
} from "./scene";
import { buildTrack } from "./trackMesh";
import { registerLibrary } from "./models";
import { capPixelRatio, downgradeQuality, type RenderQuality } from "./quality";
import { LABEL_LAYER } from "./pipeline";
import { NEAR_SHADOW_EXTENT } from "./sunlight";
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
      setPixelRatio = vi.fn();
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

function world(
  preset?: ScenePreset,
  quality?: RenderQuality,
  viewport: { width?: number; height?: number; dpr?: number } = {},
) {
  if (quality) qualityOverride.current = quality;
  vi.stubGlobal("devicePixelRatio", viewport.dpr ?? 1);
  const container = {
    clientWidth: viewport.width ?? 1280,
    clientHeight: viewport.height ?? 720,
    append: vi.fn(),
  };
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
      expect(bundle.sun.shadow.mapSize.x).toBe(2048);
      expect(bundle.sun.shadow.camera.right).toBe(NEAR_SHADOW_EXTENT);
      disposeWorld(bundle);
    },
  );

  it("scales shadow map size and enabled state by quality tier", () => {
    const high = world("sunset", HIGH_QUALITY);
    expect(high.sun.castShadow).toBe(true);
    expect([high.sun.shadow.mapSize.x, high.sun.shadow.camera.right]).toEqual([
      2048,
      NEAR_SHADOW_EXTENT,
    ]);
    disposeWorld(high);

    const medium = world("sunset", MEDIUM_QUALITY);
    expect(medium.sun.castShadow).toBe(true);
    expect([medium.sun.shadow.mapSize.x, medium.sun.shadow.camera.right]).toEqual([
      1024,
      NEAR_SHADOW_EXTENT,
    ]);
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

  it("shows name tags where no pipeline draws them over the picture", () => {
    const bundle = world("sunset", LOW_QUALITY);
    expect(bundle.pipeline).toBeNull();
    expect(bundle.camera.layers.isEnabled(LABEL_LAYER)).toBe(true);
    disposeWorld(bundle);
  });

  it("renders the sunset low sun and long view unless a preset is given", () => {
    const bundle = world();
    const direction = skyOf(bundle).material.uniforms.sunDirection.value as THREE.Vector3;
    expect(direction.y).toBeGreaterThan(0.1);
    expect(direction.y).toBeLessThan(0.25);
    const fog = bundle.scene.fog as THREE.Fog;
    expect([fog.color.getHex(), fog.near, fog.far]).toEqual([0xe4ad80, 190, 820]);
    expect(bundle.camera.far).toBe(2200);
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

  it("caps initial pixel ratio with capPixelRatio on HiDPI viewports", () => {
    const bundle = world("sunset", HIGH_QUALITY, { width: 1920, height: 1080, dpr: 2 });
    const expected = capPixelRatio(2, HIGH_QUALITY, 1920, 1080);
    expect(expected).toBeLessThan(HIGH_QUALITY.maxPixelRatio);
    expect(bundle.renderer.setPixelRatio).toHaveBeenLastCalledWith(expected);
    disposeWorld(bundle);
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
  it("chunks terrain into 3x3 cells, forest into <=4x4 cells that shade the circuit above the low tier, and scales by tier", () => {
    const high = world("sunset", HIGH_QUALITY);
    const medium = world("sunset", MEDIUM_QUALITY);
    const low = world("sunset", LOW_QUALITY);

    const highValley = high.scene.getObjectByName("valley") as THREE.Group;
    const mediumValley = medium.scene.getObjectByName("valley") as THREE.Group;
    const lowValley = low.scene.getObjectByName("valley") as THREE.Group;
    expect(highValley.children).toHaveLength(9);
    expect(
      highValley.children.every(
        (child) => child instanceof THREE.Mesh && child.geometry.boundingSphere !== null,
      ),
    ).toBe(true);
    expect(triangleCount(highValley)).toBeGreaterThan(triangleCount(mediumValley));
    expect(triangleCount(mediumValley)).toBeGreaterThan(triangleCount(lowValley));

    const highForest = high.scene.getObjectByName("forest") as THREE.Group;
    const mediumForest = medium.scene.getObjectByName("forest") as THREE.Group;
    const lowForest = low.scene.getObjectByName("forest") as THREE.Group;
    expect(highForest.children.length).toBeGreaterThan(4);
    expect(highForest.children.length).toBeLessThanOrEqual(16);
    expect(
      highForest.children.every(
        (child) =>
          child instanceof THREE.Mesh && child.castShadow && child.geometry.boundingSphere !== null,
      ),
    ).toBe(true);
    expect(lowForest.children.every((child) => !child.castShadow)).toBe(true);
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
  it("packs compatible multi-species scatter bands into shared BatchedMeshes under multi-draw and preserves placements, shadows, and source geometries on dispose", () => {
    const root = new THREE.Group();
    const sourceGeometries: THREE.BufferGeometry[] = [];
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
      const geo = new THREE.BoxGeometry();
      sourceGeometries.push(geo);
      model.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial()));
      root.add(model);
    }
    registerLibrary(root);
    const sourceDisposers = sourceGeometries.map((geo) => vi.spyOn(geo, "dispose"));

    const scenery = (multiDraw: boolean) => {
      gl.multiDraw = multiDraw;
      const bundle = world("sunset", HIGH_QUALITY);
      const meshes: (THREE.InstancedMesh | THREE.BatchedMesh)[] = [];
      bundle.scene.traverse((part) => {
        if (part instanceof THREE.InstancedMesh || part instanceof THREE.BatchedMesh)
          meshes.push(part);
      });
      const shadowBatches = meshes.filter((mesh) => mesh.castShadow);
      const nonShadowBatches = meshes.filter((mesh) => !mesh.castShadow);
      expect(shadowBatches.length).toBeGreaterThan(0);
      expect(nonShadowBatches.length).toBeGreaterThan(0);
      expect(shadowBatches.every((mesh) => mesh.receiveShadow)).toBe(true);
      expect(nonShadowBatches.every((mesh) => !mesh.receiveShadow)).toBe(true);
      const batchDisposers = meshes.map((mesh) => vi.spyOn(mesh, "dispose"));
      disposeWorld(bundle);
      gl.multiDraw = false;
      for (const spy of batchDisposers) expect(spy).toHaveBeenCalledOnce();
      const placements = meshes.reduce(
        (sum, mesh) => sum + (mesh instanceof THREE.BatchedMesh ? mesh.instanceCount : mesh.count),
        0,
      );
      return { meshes, shadowBatches, nonShadowBatches, placements };
    };
    const cells = scenery(false);
    const batches = scenery(true);
    // All 5 tree species share 1 shadow-casting batch; all 6 rock/grass/flower species share 1 non-shadow batch.
    expect(batches.meshes).toHaveLength(2);
    expect(batches.shadowBatches).toHaveLength(1);
    expect(batches.nonShadowBatches).toHaveLength(1);
    expect(batches.meshes.every((mesh) => mesh instanceof THREE.BatchedMesh)).toBe(true);
    expect(
      batches.meshes.every((mesh) => mesh instanceof THREE.BatchedMesh && !mesh.sortObjects),
    ).toBe(true);
    expect(batches.placements).toBe(cells.placements);
    expect(cells.meshes.length).toBeGreaterThan(100);
    for (const spy of sourceDisposers) expect(spy).not.toHaveBeenCalled();
  });

  it("merges differently colored plain Lambert species via per-instance tint and falls back cleanly for multi-material arrays", () => {
    const root = new THREE.Group();
    const rockColors: Record<string, number> = {
      rock_largeA: 0xadafa4,
      rock_largeC: 0xadafa4,
      rock_largeE: 0xadafa4,
      grass_large: 0xa2b581,
      flower_redA: 0xef6142,
      flower_yellowA: 0xffe59b,
    };
    for (const [name, hex] of Object.entries(rockColors)) {
      const model = new THREE.Group();
      model.name = `nature:${name}`;
      model.add(
        new THREE.Mesh(
          new THREE.BoxGeometry(),
          new THREE.MeshStandardMaterial({
            color: hex,
            side: name === "grass_large" ? THREE.DoubleSide : THREE.FrontSide,
          }),
        ),
      );
      root.add(model);
    }
    // Multi-material tree triggers graceful instancedFromModel fallback instead of throwing.
    const multiMatTree = new THREE.Group();
    multiMatTree.name = "nature:tree_detailed";
    multiMatTree.add(
      new THREE.Mesh(new THREE.BoxGeometry(), [
        new THREE.MeshStandardMaterial({ color: 0x866148 }),
        new THREE.MeshStandardMaterial({ color: 0x6f9576 }),
      ]),
    );
    root.add(multiMatTree);
    for (const name of ["tree_default", "tree_oak", "tree_pineDefaultA", "tree_pineDefaultB"]) {
      const model = new THREE.Group();
      model.name = `nature:${name}`;
      model.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
      root.add(model);
    }
    registerLibrary(root);

    gl.multiDraw = true;
    const bundle = world("sunset", HIGH_QUALITY);
    const batched: THREE.BatchedMesh[] = [];
    const instanced: THREE.InstancedMesh[] = [];
    bundle.scene.traverse((part) => {
      if (part instanceof THREE.BatchedMesh) batched.push(part);
      else if (part instanceof THREE.InstancedMesh) instanced.push(part);
    });
    // 1 tree batch (4 single-mat trees) + 1 FrontSide non-shadow batch (rocks + flowers) + 1 DoubleSide non-shadow batch (grass)
    expect(batched).toHaveLength(3);
    expect(instanced.length).toBeGreaterThan(0);
    // Verify per-instance color preserves material.color * spec.tint on merged plain Lambert batches.
    const nonShadowFront = batched.find(
      (b) => !b.castShadow && b.material.side === THREE.FrontSide,
    )!;
    const sample = new THREE.Color();
    nonShadowFront.getColorAt(0, sample);
    const expectedRock = new THREE.Color(0xadafa4).multiply(new THREE.Color(0x545557));
    expect(sample.r).toBeCloseTo(expectedRock.r, 5);
    expect(sample.g).toBeCloseTo(expectedRock.g, 5);
    expect(sample.b).toBeCloseTo(expectedRock.b, 5);
    disposeWorld(bundle);
    gl.multiDraw = false;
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
  it("instances grandstands and simplifies road materials on the low tier only", () => {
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
    expect(medium.byName.get("Signal vermilion")).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(medium.byName.get("gravel_concrete")).toBeInstanceOf(THREE.MeshStandardMaterial);

    const low = buildTrackForTier("low");
    expect(low.byName.get("Fine asphalt")).toBeInstanceOf(THREE.MeshLambertMaterial);
    expect(low.byName.get("Signal vermilion")).toBeInstanceOf(THREE.MeshLambertMaterial);
    expect(low.byName.get("gravel_concrete")).toBeInstanceOf(THREE.MeshLambertMaterial);
  });

  it("disables castShadow on flat road surfaces while keeping receiveShadow and vertical structure shadows", () => {
    const root = new THREE.Group();
    const trackModel = new THREE.Group();
    trackModel.name = `track:${SUNSET_RIDGE.id}`;

    const asphalt = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 10).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ name: "Fine asphalt" }),
    );
    asphalt.name = "track_sunset-ridge_Fine_asphalt";

    const gravel = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 10).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ name: "gravel_concrete" }),
    );
    gravel.name = "track_sunset-ridge_Gravel_shoulder";

    const curb = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.025, 1),
      new THREE.MeshStandardMaterial({ name: "Signal vermilion" }),
    );
    curb.name = "track_sunset-ridge_Signal_vermilion";

    const marking = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.02, 1),
      new THREE.MeshStandardMaterial({ name: "Rubber / charcoal" }),
    );
    marking.name = "track_sunset-ridge_Rubber";

    const wall = new THREE.Mesh(
      new THREE.BoxGeometry(1, 2.5, 10),
      new THREE.MeshStandardMaterial({ name: "Concrete wall" }),
    );
    wall.name = "track_sunset-ridge_Pit_wall";

    trackModel.add(asphalt, gravel, curb, marking, wall);

    const barrier = new THREE.Group();
    barrier.name = "prop:barrier";
    barrier.add(
      new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.9, 1), new THREE.MeshStandardMaterial()),
    );

    const stand = new THREE.Group();
    stand.name = "prop:grandstand";
    stand.add(new THREE.Mesh(new THREE.BoxGeometry(4, 6, 4), new THREE.MeshStandardMaterial()));

    root.add(trackModel, barrier, stand);
    registerLibrary(root);

    const { scene } = buildTrackForTier("high");
    for (const flatName of [
      "track_sunset-ridge_Fine_asphalt",
      "track_sunset-ridge_Gravel_shoulder",
      "track_sunset-ridge_Signal_vermilion",
      "track_sunset-ridge_Rubber",
    ]) {
      const mesh = scene.getObjectByName(flatName) as THREE.Mesh;
      expect(mesh.castShadow, `${flatName} should not cast shadows`).toBe(false);
      expect(mesh.receiveShadow, `${flatName} should receive shadows`).toBe(true);
    }
    const builtWall = scene.getObjectByName("track_sunset-ridge_Pit_wall") as THREE.Mesh;
    expect(builtWall.castShadow).toBe(true);
    expect(builtWall.receiveShadow).toBe(true);

    const stands = scene.getObjectByName("grandstands")!;
    stands.traverse((part) => {
      if (part instanceof THREE.Mesh) expect(part.castShadow).toBe(true);
    });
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

it.each(["shadow", "probe"])("restores a failed %s bake and retries", (failure) => {
  const bundle = world(undefined, MEDIUM_QUALITY);
  const actor = new THREE.Group();
  actor.userData.actor = true;
  const caster = new THREE.Mesh();
  caster.castShadow = false;
  bundle.scene.add(actor, caster);
  const disk = skyOf(bundle).material.uniforms.disk.value as THREE.Color;
  const original = disk.clone(),
    children = [...bundle.scene.children];
  const render = vi.fn(),
    dispose = vi.fn();
  const fromScene = vi
    .spyOn(THREE.PMREMGenerator.prototype, "fromScene")
    .mockReturnValue(new THREE.WebGLRenderTarget());
  const cleanup = vi.spyOn(THREE.PMREMGenerator.prototype, "dispose").mockImplementation(dispose);
  const baked = {
    done: false,
    casters: [caster],
    start: SUNSET_RIDGE.samples[0],
    probe: new THREE.WebGLRenderTarget(),
    circuit: new THREE.DirectionalLight(),
    handleEvent() {},
  };
  const draw = () =>
    renderWorld({
      ...bundle,
      baked,
      pipeline: { render } as unknown as NonNullable<SceneBundle["pipeline"]>,
    });
  try {
    (failure === "shadow" ? render : fromScene).mockImplementationOnce(() => {
      throw new Error("injected");
    });
    expect(draw).toThrow("injected");
    expect(baked.done).toBe(false);
    expect(actor.visible).toBe(true);
    expect(caster.castShadow).toBe(false);
    expect(bundle.scene.children).toEqual(children);
    expect(disk.equals(original)).toBe(true);
    if (failure === "probe") expect(dispose).toHaveBeenCalledOnce();
    draw();
    expect(baked.done).toBe(true);
  } finally {
    fromScene.mockRestore();
    cleanup.mockRestore();
  }
});
