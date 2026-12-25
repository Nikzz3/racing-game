import * as THREE from "three";

const solid = new WeakMap<THREE.Material, THREE.Material>();
const lining = new THREE.MeshStandardMaterial({
  color: 0x050608,
  roughness: 1,
  envMapIntensity: 0,
});

/**
 * The Hyper's (`race-future`) mirrored right half is built inside-out and its shell is hollow, so
 * with the game's single-sided materials the road shows through its tail. Draws its panels from both
 * sides, lines the shell with darkness and lets every part of it cast a shadow.
 */
export function solidify(car: THREE.Group): void {
  const both = (source: THREE.Material): THREE.Material => {
    if (source.transparent || source.side === THREE.DoubleSide) return source;
    let material = solid.get(source);
    if (!material) {
      material = source.clone();
      material.side = THREE.DoubleSide;
      // Cloning a material leaves its shader hook behind.
      // oxlint-disable-next-line typescript/unbound-method -- copied from one material to another, never called here
      material.onBeforeCompile = source.onBeforeCompile;
      solid.set(source, material);
    }
    return material;
  };
  car.traverse((part) => {
    if (!(part instanceof THREE.Mesh) || part.name === "contact-shadow") return;
    part.material = Array.isArray(part.material) ? part.material.map(both) : both(part.material);
    if (![part.material].flat().every((m) => m.transparent)) part.castShadow = true;
  });
  // [width, height, length, height of its middle, metres ahead of the car's middle]
  for (const [w, h, l, y, z] of [
    [1.12, 0.46, 1.95, 0.44, -0.68],
    [1.62, 0.36, 0.06, 0.52, -1.72],
    [1.04, 0.24, 1.36, 0.27, 0.96],
    [1.66, 0.26, 0.05, 0.25, 1.64],
  ]) {
    const block = new THREE.Mesh(new THREE.BoxGeometry(w, h, l), lining);
    block.name = "lining";
    block.position.set(0, y, z);
    block.castShadow = true;
    car.add(block);
  }
}
