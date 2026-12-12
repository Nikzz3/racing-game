import { SUNSET_RIDGE } from "@racing/shared";
import { PerspectiveCamera } from "three";
import { describe, expect, it } from "vitest";
import { DrivingCamera, gridCamera, START_SAMPLE } from "./driving-camera";
import { flyoverCamera } from "./intro-flight";
import { snapBehindCar } from "./scene";

const start = SUNSET_RIDGE.samples.at(START_SAMPLE)!;
const heading = Math.atan2(start.dirX, start.dirZ);

function expectSameShot(actual: PerspectiveCamera, expected: PerspectiveCamera) {
  expect(actual.position.distanceTo(expected.position)).toBeLessThan(0.0001);
  expect(actual.quaternion.angleTo(expected.quaternion)).toBeLessThan(0.0001);
  expect(actual.projectionMatrix.elements).toEqual(
    expected.projectionMatrix.elements.map((value) => expect.closeTo(value, 6)),
  );
}

describe("opening camera", () => {
  it.each([16 / 9, 390 / 844])("preserves framing at both handoffs at aspect %f", (aspect) => {
    const flight = new PerspectiveCamera(64, aspect);
    const game = new PerspectiveCamera(64, aspect);
    flyoverCamera(flight, 0);
    expect(flight.position.y).toBeGreaterThan(100);
    flyoverCamera(flight, 1);
    gridCamera(game, start.x, start.z, heading, 0);
    expectSameShot(flight, game);

    gridCamera(game, start.x, start.z, heading, 1);
    const chase = new PerspectiveCamera(64, aspect);
    snapBehindCar(chase, start.x, start.z, heading);
    expectSameShot(game, chase);
  });

  it("keeps the boom length steady at speed and clears the speed effect on respawn", () => {
    const camera = new PerspectiveCamera(64);
    const chase = new DrivingCamera(camera);
    snapBehindCar(camera, 0, 0, 0);
    const initialZ = camera.position.z;
    for (let frame = 0; frame <= 60; frame++) chase.update(0, frame, 0, 60, 1 / 60);
    expect(camera.position.z - 60).toBeCloseTo(initialZ);
    expect(camera.fov).toBeGreaterThan(64);
    chase.reset();
    snapBehindCar(camera, 0, 0, 0);
    chase.update(0, 0, 0, 0, 1 / 60);
    expect(camera.position.z).toBeCloseTo(initialZ);
    expect(camera.fov).toBe(64);
  });
});
