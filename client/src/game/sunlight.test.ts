import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { circuitSun, installLight } from "./sunlight";

describe("installLight", () => {
  installLight();
  const { lights_fragment_begin, shadowmap_pars_fragment, tonemapping_pars_fragment } =
    THREE.ShaderChunk;

  // The hooks are text replacements: an upgrade of three could turn them into silent no-ops.
  it("reaches the places in three's shaders it hooks into", () => {
    expect(tonemapping_pars_fragment).toContain("AgXToneMapping( color );");
    expect(tonemapping_pars_fragment).not.toContain("CustomToneMapping( vec3 color ) { return");
    expect(shadowmap_pars_fragment).toContain("float sunlight()");
    expect(lights_fragment_begin).toContain("sunVisible = receiveShadow ? sunlight() : 1.0;");
  });

  it("keeps three's own path for scenes without a baked circuit, and patches only once", () => {
    expect(lights_fragment_begin).toContain("getShadow( directionalShadowMap[ i ]");
    installLight();
    expect(THREE.ShaderChunk.shadowmap_pars_fragment).toBe(shadowmap_pars_fragment);
  });
});

describe("circuitSun", () => {
  it.each([
    ["low", new THREE.Vector3(150, 1.5, -65)],
    ["evening", new THREE.Vector3(150, 30, -65)],
    ["morning", new THREE.Vector3(-150, 55, 65)],
  ])("covers the whole circuit from a %s sun and adds no light", (_, offset) => {
    const bounds = new THREE.Box3(
      new THREE.Vector3(-300, 0, -220),
      new THREE.Vector3(280, 40, 310),
    );
    const light = circuitSun(offset, bounds, 4096);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
    light.shadow.camera.updateProjectionMatrix();
    light.shadow.updateMatrices(light);
    const corner = new THREE.Vector3();
    for (const x of [bounds.min.x, bounds.max.x])
      for (const y of [bounds.min.y, bounds.max.y])
        for (const z of [bounds.min.z, bounds.max.z]) {
          corner.set(x, y, z).applyMatrix4(light.shadow.matrix);
          for (const value of corner.toArray()) {
            expect(value).toBeGreaterThanOrEqual(-1e-6);
            expect(value).toBeLessThanOrEqual(1 + 1e-6);
          }
        }
    expect(light.intensity).toBe(0);
    expect(light.shadow.autoUpdate).toBe(false);
    expect(light.shadow.needsUpdate).toBe(true);
  });
});
