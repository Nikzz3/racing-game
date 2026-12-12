import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { getModel, instancedFromModel, preloadModels, registerLibrary } from "./models";

function meshesOf(object: THREE.Object3D): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = [];
  object.traverse((part) => {
    if (part instanceof THREE.Mesh) meshes.push(part);
  });
  return meshes;
}

describe("preloadModels", () => {
  it("resolves when the library cannot be fetched, leaving every model absent", async () => {
    // The Node test environment has no server, so the GLTFLoader request fails.
    await expect(preloadModels()).resolves.toBeUndefined();
    expect(getModel("car:race")).toBeNull();
    expect(getModel("nature:tree_detailed")).toBeNull();
  });
});

it("reports cached failure to later callers without retrying or leaving them loading", async () => {
  await preloadModels();
  const progress: string[] = [];
  await preloadModels((state) => progress.push(state.phase));
  expect(progress).toEqual(["error"]);
});

it("batches static nature surfaces without changing their world positions or linear colors", () => {
  const root = new THREE.Group();
  const model = new THREE.Group();
  model.name = "nature:batch-fixture";
  root.add(model);
  const geometry = new THREE.BoxGeometry();
  const colors = [new THREE.Color(0.1, 0.3, 0.2), new THREE.Color(0.6, 0.4, 0.1)];
  for (const [index, color] of colors.entries()) {
    const branch = new THREE.Group();
    branch.position.set(index * 3, 1, 2);
    branch.rotation.y = (index * Math.PI) / 4;
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color }));
    mesh.scale.set(1, 2, 3);
    branch.add(mesh);
    model.add(branch);
  }
  const originalBounds = new THREE.Box3().setFromObject(model, true);
  registerLibrary(root);
  const batched = getModel(model.name)!;
  const meshes = meshesOf(batched);
  expect(meshes).toHaveLength(1);
  const bounds = new THREE.Box3().setFromObject(batched, true);
  expect(bounds.min.distanceTo(originalBounds.min)).toBeLessThan(1e-6);
  expect(bounds.max.distanceTo(originalBounds.max)).toBeLessThan(1e-6);
  expect(meshes[0].geometry.index!.count).toBe(geometry.index!.count * 2);
  const attributes = meshes[0].geometry.attributes;
  expect(attributes.position.count).toBe(geometry.attributes.position.count * 2);
  const material = meshes[0].material as THREE.MeshLambertMaterial;
  expect(material).toBeInstanceOf(THREE.MeshLambertMaterial);
  expect(material.vertexColors).toBe(true);
  expect(material.color.getHex()).toBe(0xffffff);
  for (let index = 0; index < attributes.color.count; index++) {
    const expected = colors[Math.floor(index / geometry.attributes.position.count)];
    expect(attributes.color.getX(index)).toBeCloseTo(expected.r, 6);
    expect(attributes.color.getY(index)).toBeCloseTo(expected.g, 6);
    expect(attributes.color.getZ(index)).toBeCloseTo(expected.b, 6);
  }
  expect(geometry.attributes.color).toBeUndefined();
});

it("shares converted MeshLambertMaterials across separate nature models", () => {
  const root = new THREE.Group();
  for (const suffix of ["a", "b"]) {
    const model = new THREE.Group();
    model.name = `nature:shared-fixture-${suffix}`;
    model.add(
      new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x226633 })),
      new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x443322 })),
    );
    root.add(model);
  }
  registerLibrary(root);
  const first = meshesOf(getModel("nature:shared-fixture-a")!)[0].material;
  const second = meshesOf(getModel("nature:shared-fixture-b")!)[0].material;
  expect(first).toBeInstanceOf(THREE.MeshLambertMaterial);
  expect(first).toBe(second);
});

it("keeps nature materials with different lighting or transparency separate", () => {
  const root = new THREE.Group();
  const model = new THREE.Group();
  model.name = "nature:material-fixture";
  root.add(model);
  const map = new THREE.Texture();
  const materials = [
    new THREE.MeshStandardMaterial({ roughness: 0.3, map }),
    new THREE.MeshStandardMaterial({ roughness: 0.8, map }),
    new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.5 }),
  ];
  for (const material of materials) model.add(new THREE.Mesh(new THREE.BoxGeometry(), material));
  registerLibrary(root);
  expect(meshesOf(getModel(model.name)!).map((mesh) => mesh.material)).toEqual(materials);
});

it("disables per-frame CPU sorting on opaque BatchedMesh instances", () => {
  const model = new THREE.Group();
  model.add(
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial()),
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ transparent: true })),
  );
  const transforms = [new THREE.Matrix4(), new THREE.Matrix4().makeTranslation(5, 0, 0)];
  const instanced = instancedFromModel(model, transforms, true, true);
  const batches = instanced.children.filter((child) => child instanceof THREE.BatchedMesh);
  expect(batches).toHaveLength(2);
  expect(batches[0].sortObjects).toBe(false);
  expect(batches[1].sortObjects).toBe(true);
});

it("vertex-color batches untextured car body meshes and merges multi-part wheels per pivot", () => {
  const root = new THREE.Group();
  const car = new THREE.Group();
  car.name = "car:batch-fixture";
  const bodyA = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ color: 0xaa2222, roughness: 0.4, metalness: 0.1 }),
  );
  const bodyB = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ color: 0x2222aa, roughness: 0.4, metalness: 0.1 }),
  );
  bodyB.position.x = 1;
  const wheel = new THREE.Group();
  wheel.name = "wheel_front_left";
  wheel.userData.tire_radius = 0.35;
  wheel.add(
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x111111 })),
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0xcccccc })),
  );
  car.add(bodyA, bodyB, wheel);
  root.add(car);
  registerLibrary(root);
  const registered = getModel("car:batch-fixture")!;
  const wheelPivot = registered.getObjectByName("wheel_front_left")!;
  expect(meshesOf(wheelPivot)).toHaveLength(1);
  expect(wheelPivot.userData.tire_radius).toBe(0.35);
  const bodyMeshes = registered.children.filter((child) => child instanceof THREE.Mesh);
  expect(bodyMeshes).toHaveLength(1);
  expect((bodyMeshes[0].material as THREE.MeshStandardMaterial).vertexColors).toBe(true);
});

it("preserves non-white material tint on a single untextured vertex-colored nature mesh", () => {
  const root = new THREE.Group();
  const rock = new THREE.Group();
  rock.name = "nature:tinted-rock";
  const geometry = new THREE.BoxGeometry();
  const count = geometry.getAttribute("position").count;
  geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(count * 3).fill(1), 3));
  const mesh = new THREE.Mesh(
    geometry,
    new THREE.MeshStandardMaterial({ color: 0x336699, vertexColors: true }),
  );
  rock.add(mesh);
  root.add(rock);
  registerLibrary(root);
  const registered = getModel("nature:tinted-rock")!;
  const mat = meshesOf(registered)[0].material as THREE.MeshLambertMaterial;
  expect(mat.vertexColors).toBe(true);
  expect(mat.color.getHex()).toBe(0x336699);
});

it("quantizes roughness and metalness in 0.25 steps for untextured car trim while keeping bodywork and headlights untouched", () => {
  const root = new THREE.Group();
  const car = new THREE.Group();
  car.name = "car:quantize-fixture";
  const trimA = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.65, metalness: 0.0 }),
  );
  const trimB = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ color: 0x881111, roughness: 0.8, metalness: 0.05 }),
  );
  trimB.position.x = 1;
  const bodyA = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ color: 0x336699, roughness: 0.65, metalness: 0.0 }),
  );
  bodyA.userData.authored_bodywork = true;
  const bodyB = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ color: 0x4477aa, roughness: 0.8, metalness: 0.0 }),
  );
  bodyB.userData.authored_bodywork = true;
  const headlight = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ color: 0xffeecc, roughness: 0.65, metalness: 0.0 }),
  );
  headlight.name = "Warm_headlights_fixture";
  car.add(trimA, trimB, bodyA, bodyB, headlight);
  root.add(car);
  registerLibrary(root);

  const registered = getModel("car:quantize-fixture")!;
  const meshes = meshesOf(registered);
  // trimA + trimB merge into 1 quantized batch; bodyA, bodyB, and headlight stay separate.
  expect(meshes).toHaveLength(4);
  const mergedTrim = meshes.find(
    (mesh) => (mesh.material as THREE.MeshStandardMaterial).vertexColors,
  )!;
  expect(mergedTrim).toBeDefined();
  const mat = mergedTrim.material as THREE.MeshStandardMaterial;
  expect(mat.roughness).toBe(0.75);
  expect(mat.metalness).toBe(0);
});

it("batches untextured static prop surfaces across roughness differences into one Lambert mesh", () => {
  const root = new THREE.Group();
  const barrier = new THREE.Group();
  barrier.name = "prop:barrier-fixture";
  const stripe = new THREE.Mesh(
    new THREE.BoxGeometry(0.3, 0.2, 1),
    new THREE.MeshStandardMaterial({ color: 0xd91f0e, roughness: 0.55, metalness: 0 }),
  );
  stripe.position.y = 0.7;
  const concrete = new THREE.Mesh(
    new THREE.BoxGeometry(0.6, 0.9, 1),
    new THREE.MeshStandardMaterial({ color: 0xe8e0c2, roughness: 0.65, metalness: 0 }),
  );
  barrier.add(stripe, concrete);
  root.add(barrier);
  const originalBounds = new THREE.Box3().setFromObject(barrier, true);
  registerLibrary(root);

  const registered = getModel("prop:barrier-fixture")!;
  const meshes = meshesOf(registered);
  expect(meshes).toHaveLength(1);
  const bounds = new THREE.Box3().setFromObject(registered, true);
  expect(bounds.min.distanceTo(originalBounds.min)).toBeLessThan(1e-6);
  expect(bounds.max.distanceTo(originalBounds.max)).toBeLessThan(1e-6);
  const mat = meshes[0].material as THREE.MeshLambertMaterial;
  expect(mat).toBeInstanceOf(THREE.MeshLambertMaterial);
  expect(mat.vertexColors).toBe(true);
});

it("keeps batched nature and prop Lambert materials distinct so BatchedMesh color programs do not collide", () => {
  const root = new THREE.Group();
  const tree = new THREE.Group();
  tree.name = "nature:tree-scope-fixture";
  tree.add(
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x336622 })),
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x553311 })),
  );
  const prop = new THREE.Group();
  prop.name = "prop:barrier-scope-fixture";
  prop.add(
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0xe8e0c2 })),
    new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0xd91f0e })),
  );
  root.add(tree, prop);
  registerLibrary(root);
  const treeMat = meshesOf(getModel("nature:tree-scope-fixture")!)[0].material;
  const propMat = meshesOf(getModel("prop:barrier-scope-fixture")!)[0].material;
  expect(treeMat).not.toBe(propMat);
});
