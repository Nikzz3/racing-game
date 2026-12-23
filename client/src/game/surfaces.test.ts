import { expect, it } from "vitest";
import * as THREE from "three";
import { physical } from "./surfaces";

it("shares one physical material per surface and finish", () => {
  const source = new THREE.MeshLambertMaterial({ color: 0x808080 });
  const painted = physical(source, "painted");
  expect(painted).toBeInstanceOf(THREE.MeshStandardMaterial);
  expect(physical(source, "painted")).toBe(painted);
  expect(physical(source, "cloth")).not.toBe(painted);
  expect(physical(source.clone(), "painted")).not.toBe(painted);
});
