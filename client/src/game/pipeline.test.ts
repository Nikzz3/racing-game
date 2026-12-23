import { expect, it } from "vitest";
import * as THREE from "three";
import { followedActors, MAX_ACTORS } from "./pipeline";

function car(z: number, visible = true): THREE.Object3D {
  const actor = new THREE.Object3D();
  actor.position.z = z;
  actor.visible = visible;
  return actor;
}

it("follows every visible car of a race", () => {
  const cars = [car(30), car(10), car(20, false)];
  expect(followedActors(cars, new THREE.Vector3())).toEqual([cars[0], cars[1]]);
});

it("follows the nearest cars of a crowded Room, wherever they joined", () => {
  const cars = Array.from({ length: MAX_ACTORS + 6 }, (_, i) => car(500 - i * 10));
  const followed = followedActors(cars, new THREE.Vector3());
  expect(followed).toHaveLength(MAX_ACTORS);
  expect(followed).toContain(cars.at(-1));
  expect(followed).not.toContain(cars[0]);
});
