// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Lobby } from "./lobby";
import { SoundSettings } from "../game/sound-settings";

const stage = vi.hoisted(() => ({
  created: vi.fn(),
  setActive: vi.fn(),
  setScreen: vi.fn(),
  setVariant: vi.fn(),
  dispose: vi.fn(),
}));
const trackStage = vi.hoisted(() => ({
  created: vi.fn(),
  setActive: vi.fn(),
  setTrack: vi.fn(),
  release: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("./garage-stage", () => ({
  GarageStage: class {
    constructor() {
      stage.created();
    }
    setActive = stage.setActive;
    setScreen = stage.setScreen;
    setVariant = stage.setVariant;
    dispose = stage.dispose;
  },
}));
vi.mock("./track-stage", () => ({
  TrackStage: class {
    constructor() {
      trackStage.created();
    }
    setActive = trackStage.setActive;
    setTrack = trackStage.setTrack;
    release = trackStage.release;
    dispose = trackStage.dispose;
  },
}));
const renderPreviews = vi.hoisted(() => vi.fn());
vi.mock("./garage-thumbs", () => ({ renderVariantThumbnails: renderPreviews }));

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
});

function createLobby(): Lobby {
  return new Lobby(
    document.body,
    {
      onCreate: vi.fn(),
      onJoin: vi.fn(),
      onReplay: vi.fn(),
      onReferenceLap: vi.fn(),
      onJevLap: vi.fn(),
      onDaily: vi.fn(),
      onVariantChange: vi.fn(),
      onNameChange: vi.fn(),
    },
    new SoundSettings(),
  );
}

describe("persistent lobby garage", () => {
  it("keeps the background mounted through lobby screens, lazily creates TrackStage, and disposes WebGL contexts while hidden", () => {
    const lobby = createLobby();
    lobby.prepareGarage();
    expect(stage.created).toHaveBeenCalledTimes(1);
    expect(trackStage.created).not.toHaveBeenCalled();
    expect(renderPreviews).not.toHaveBeenCalled();
    const background = document.querySelector(".live-car-stage");
    expect(background?.parentElement?.className).toBe("lobby-deck");
    expect(stage.setActive).toHaveBeenLastCalledWith(true);
    stage.setActive.mockClear();
    for (const [selector, screen] of [
      ["[data-select-car]", "track"],
      ["[data-select-track]", "settings"],
      ["[data-change-car]", "garage"],
    ]) {
      document.querySelector<HTMLButtonElement>(selector)!.click();
      expect(stage.setScreen).toHaveBeenLastCalledWith(screen);
      expect(document.querySelector(".live-car-stage")).toBe(background);
      expect(stage.setActive).not.toHaveBeenCalled();
    }
    expect(trackStage.created).toHaveBeenCalledTimes(1);
    lobby.hide();
    lobby.paintGarageThumbnails();
    expect(renderPreviews).not.toHaveBeenCalled();
    expect(stage.dispose).toHaveBeenCalledTimes(1);
    expect(trackStage.dispose).toHaveBeenCalledTimes(1);
    lobby.show();
    expect(stage.created).toHaveBeenCalledTimes(2);
    // TrackStage stays unallocated on return to the Garage screen until Track is visited again.
    expect(trackStage.created).toHaveBeenCalledTimes(1);
    expect(renderPreviews).toHaveBeenCalledOnce();
    expect(renderPreviews).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Function),
      expect.any(Function),
      { width: 320, height: 186 },
    );
    expect(stage.setActive).toHaveBeenLastCalledWith(true);
  });

  it("does not redraw the garage when shown while already visible", () => {
    const lobby = createLobby();
    lobby.prepareGarage();
    stage.setActive.mockClear();
    lobby.show();
    expect(stage.setActive).not.toHaveBeenCalled();
    expect(stage.created).toHaveBeenCalledTimes(1);
  });
});
