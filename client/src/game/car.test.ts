import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { CAR_VARIANTS } from "@racing/shared";

vi.mock("./models", async (importOriginal) => {
  const original = await importOriginal<typeof import("./models")>();
  return { ...original, getModel: vi.fn(() => null) };
});

vi.mock("./quality", async (importOriginal) => {
  const original = await importOriginal<typeof import("./quality")>();
  return { ...original, renderQuality: vi.fn(original.renderQuality) };
});

import { getModel } from "./models";
import { renderQuality } from "./quality";
import { createCarMesh, resolveVariant } from "./car";
import { hashString } from "../util";

describe("resolveVariant", () => {
  it("lets an explicit Variant win over the hash", () => {
    expect(resolveVariant("anyone", "taxi")).toBe("taxi");
  });

  it("falls back to the stable hash-of-player-id when absent", () => {
    const expected = CAR_VARIANTS[hashString("p1") % CAR_VARIANTS.length];
    expect(resolveVariant("p1")).toBe(expected);
    expect(resolveVariant("p1", undefined)).toBe(expected);
  });
});

describe("createCarMesh", () => {
  it("looks up the explicit Variant's model, not the hashed one", () => {
    vi.mocked(getModel).mockClear();
    createCarMesh("p1", undefined, "taxi");
    expect(getModel).toHaveBeenCalledWith("car:taxi");
  });

  it("looks up the hashed Variant's model when no Variant is given", () => {
    vi.mocked(getModel).mockClear();
    createCarMesh("p1");
    expect(getModel).toHaveBeenCalledWith(`car:${resolveVariant("p1")}`);
  });
});

describe("createCarMesh fitting", () => {
  it("fits each library model once and gives every car the same fit", () => {
    const source = new THREE.Group();
    const shell = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 8), new THREE.MeshStandardMaterial());
    shell.position.y = -0.5;
    source.add(shell);
    vi.mocked(getModel).mockReturnValue(source);
    const measure = vi.spyOn(THREE.Box3.prototype, "setFromObject");
    try {
      const [first, second] = [createCarMesh("a", undefined, "taxi"), createCarMesh("b")];
      expect(measure).toHaveBeenCalledOnce();
      for (const car of [first, second]) {
        const body = car.children[0];
        expect(body.scale.x).toBeCloseTo(4.2 / 8, 12);
        expect(body.position.y).toBeCloseTo(1 * (4.2 / 8), 12);
      }
    } finally {
      measure.mockRestore();
      vi.mocked(getModel).mockReset().mockReturnValue(null);
    }
  });

  it("uses a 2-triangle contact shadow, disables shadow casting on transparent lenses, and omits decorations for pacers", async () => {
    vi.resetModules();
    const { createCarMesh: makeCar } = await import("./car");
    const { getModel: model } = await import("./models");
    vi.stubGlobal("document", {
      createElement: () => ({
        getContext: () => ({ fillRect() {}, strokeRect() {}, fillText() {} }),
      }),
    });
    const source = new THREE.Group();
    const opaque = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4), new THREE.MeshStandardMaterial());
    const lens = new THREE.Mesh(
      new THREE.BoxGeometry(0.4, 0.2, 0.1),
      new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.2 }),
    );
    source.add(opaque, lens);
    vi.mocked(model).mockReturnValue(source);
    try {
      const car = makeCar("a", undefined, "taxi");
      const contact = car.getObjectByName("contact-shadow") as THREE.Mesh;
      expect(contact).toBeInstanceOf(THREE.Mesh);
      expect(contact.geometry.index!.count / 3).toBe(2);
      expect(contact.castShadow).toBe(false);
      expect(contact.receiveShadow).toBe(false);
      const body = car.children[0];
      expect((body.children[0] as THREE.Mesh).castShadow).toBe(true);
      expect((body.children[1] as THREE.Mesh).castShadow).toBe(false);

      expect(car.getObjectByName("number-plate")).toBeDefined();
      const pacerCar = makeCar("a", undefined, "taxi", {
        contactShadow: false,
        numberPlate: false,
      });
      expect(pacerCar.getObjectByName("contact-shadow")).toBeUndefined();
      expect(pacerCar.getObjectByName("number-plate")).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.mocked(model).mockReset().mockReturnValue(null);
    }
  });

  it("downgrades clearcoat MeshPhysicalMaterial to MeshStandardMaterial on medium/low tiers and keeps clearcoat on high", () => {
    const source = new THREE.Group();
    const paint = new THREE.MeshPhysicalMaterial({
      name: "hatchback-sports Body",
      clearcoat: 0.8,
      roughness: 0.3,
    });
    source.add(new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4), paint));
    vi.mocked(getModel).mockReturnValue(source);
    try {
      vi.mocked(renderQuality).mockReturnValue({
        tier: "medium",
        antialias: false,
        maxPixelRatio: 1.5,
        minPixelRatio: 1,
        shadows: true,
        anisotropy: 2,
      });
      const mediumCar = createCarMesh("m", undefined, "hatchback-sports");
      const mediumMat = (mediumCar.children[0].children[0] as THREE.Mesh).material;
      expect(mediumMat).toBeInstanceOf(THREE.MeshStandardMaterial);
      expect(mediumMat).not.toBeInstanceOf(THREE.MeshPhysicalMaterial);
      expect((mediumMat as THREE.MeshStandardMaterial).color.getHex()).toBe(0xffad59);

      vi.mocked(renderQuality).mockReturnValue({
        tier: "high",
        antialias: true,
        maxPixelRatio: 1.75,
        minPixelRatio: 1,
        shadows: true,
        anisotropy: 4,
      });
      const highCar = createCarMesh("h", undefined, "hatchback-sports");
      const highMat = (highCar.children[0].children[0] as THREE.Mesh).material;
      expect(highMat).toBeInstanceOf(THREE.MeshPhysicalMaterial);
      expect((highMat as THREE.MeshPhysicalMaterial).clearcoat).toBe(1);
    } finally {
      vi.mocked(getModel).mockReset().mockReturnValue(null);
      vi.mocked(renderQuality).mockRestore();
    }
  });

  it("casts shadows only from exterior bodywork shells, skipping wheels, glass, optics, trim, and tiny accents", () => {
    const source = new THREE.Group();
    const shell = new THREE.Mesh(
      new THREE.BoxGeometry(2, 1, 4, 4, 4, 4),
      new THREE.MeshStandardMaterial({ name: "race Paint" }),
    );
    shell.name = "shell";
    shell.userData.authored_bodywork = true;

    const secondaryShell = new THREE.Mesh(
      new THREE.BoxGeometry(1.8, 0.5, 2, 2, 2, 2),
      new THREE.MeshStandardMaterial({ name: "race TrimBody" }),
    );
    secondaryShell.name = "secondary-shell";
    secondaryShell.userData.authored_bodywork = true;

    const tinyAccent = new THREE.Mesh(
      new THREE.BoxGeometry(0.1, 0.1, 0.1),
      new THREE.MeshStandardMaterial({ name: "race Bolt" }),
    );
    tinyAccent.name = "tiny-accent";
    tinyAccent.userData.authored_bodywork = true;

    const glass = new THREE.Mesh(
      new THREE.BoxGeometry(1.5, 0.6, 1.5, 4, 4, 4),
      new THREE.MeshStandardMaterial({ name: "race Glass" }),
    );
    glass.name = "glass";
    glass.userData.authored_bodywork = true;

    const optics = new THREE.Mesh(
      new THREE.BoxGeometry(0.5, 0.2, 0.2, 4, 4, 4),
      new THREE.MeshStandardMaterial({ name: "race Optics" }),
    );
    optics.name = "optics";
    optics.userData.authored_bodywork = true;

    const interior = new THREE.Mesh(
      new THREE.BoxGeometry(1.4, 0.7, 2, 4, 4, 4),
      new THREE.MeshStandardMaterial({ name: "race Interior" }),
    );
    interior.name = "interior";

    const wheelPivot = new THREE.Group();
    wheelPivot.name = "wheel_front_left";
    const wheelMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.3, 0.6, 0.6, 4, 4, 4),
      new THREE.MeshStandardMaterial({ name: "race Wheel" }),
    );
    wheelMesh.name = "wheel-mesh";
    wheelMesh.userData.authored_bodywork = true;
    wheelPivot.add(wheelMesh);

    source.add(shell, secondaryShell, tinyAccent, glass, optics, interior, wheelPivot);
    vi.mocked(getModel).mockReturnValue(source);
    try {
      const car = createCarMesh("s1", undefined, "race");
      const castOf = (name: string) => (car.getObjectByName(name) as THREE.Mesh).castShadow;
      expect(castOf("shell")).toBe(true);
      expect(castOf("secondary-shell")).toBe(true);
      expect(castOf("tiny-accent")).toBe(false);
      expect(castOf("glass")).toBe(false);
      expect(castOf("optics")).toBe(false);
      expect(castOf("interior")).toBe(false);
      expect(castOf("wheel-mesh")).toBe(false);
    } finally {
      vi.mocked(getModel).mockReset().mockReturnValue(null);
    }
  });

  it("falls back to casting shadows only from the largest non-wheel mesh when authored_bodywork is absent", () => {
    const source = new THREE.Group();
    const chassis = new THREE.Mesh(
      new THREE.BoxGeometry(2, 1, 4, 3, 3, 3),
      new THREE.MeshStandardMaterial(),
    );
    chassis.name = "chassis";
    const spoiler = new THREE.Mesh(
      new THREE.BoxGeometry(1.5, 0.1, 0.3),
      new THREE.MeshStandardMaterial(),
    );
    spoiler.name = "spoiler";
    const wheelPivot = new THREE.Group();
    wheelPivot.name = "wheel_rear_right";
    const wheel = new THREE.Mesh(
      new THREE.BoxGeometry(0.4, 0.6, 0.6, 4, 4, 4),
      new THREE.MeshStandardMaterial(),
    );
    wheel.name = "wheel";
    wheelPivot.add(wheel);
    source.add(chassis, spoiler, wheelPivot);
    vi.mocked(getModel).mockReturnValue(source);
    try {
      const car = createCarMesh("s2", undefined, "taxi");
      expect((car.getObjectByName("chassis") as THREE.Mesh).castShadow).toBe(true);
      expect((car.getObjectByName("spoiler") as THREE.Mesh).castShadow).toBe(false);
      expect((car.getObjectByName("wheel") as THREE.Mesh).castShadow).toBe(false);
    } finally {
      vi.mocked(getModel).mockReset().mockReturnValue(null);
    }
  });
});
