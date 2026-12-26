import * as THREE from "three";
import {
  jevDrivingState,
  racingLine,
  resolveTrack,
  type ReplayFrame,
  type Track,
  type TrackSlug,
  type Variant,
} from "@racing/shared";
import { JevPanel } from "../ui/jev-panel";
import { formatMs } from "../util";
import { animateCar, createCarMesh, disposeCarMesh } from "./car";
import { decisionAt, type JevRecording } from "./jev-recording";
import {
  createScene,
  disposeWorld,
  renderWorld,
  updateSun,
  snapBehindCar,
  type SceneBundle,
} from "./scene";
import { DrivingCamera } from "./driving-camera";
import { capPixelRatio, renderQuality } from "./quality";
import { buildTrack } from "./trackMesh";
import { interpolatePose, type Pose } from "./pose-interpolation";

const FINISH_HOLD_MS = 1500;
const TIME_UPDATE_MS = 50;

/**
 * Jev's decisions beside the replay of a lap Jev drove: the decision in force
 * and what Jev was told about the road ahead when it made it.
 */
class JevReplayPanel {
  private panel: JevPanel | null = null;
  private shown = 0;
  /** What Jev saw, per decision index: described once from the pose it judged. */
  private readonly seen: string[] = [];

  constructor(
    private readonly parent: HTMLElement,
    private readonly recording: JevRecording,
    private readonly track: Track,
  ) {
    // The racing line Jev's state describes takes ~20 ms to build on first use;
    // build it now, while the replay sets up, not inside the first frame it shows.
    racingLine(track);
  }

  /** A fresh panel for a new loop, empty until Jev's first decision. */
  restart(): void {
    this.panel?.dispose();
    this.panel = new JevPanel(this.parent, this.recording.model);
    this.shown = 0;
  }

  show(time: number): void {
    const current = decisionAt(this.recording.decisions, time);
    if (!current || current.count === this.shown || !this.panel) return;
    const index = current.count - 1;
    // What Jev was told is rebuilt from the frames at the pose it judged.
    this.seen[index] ??= jevDrivingState(
      interpolatePose(this.recording.frames, current.madeAt),
      this.track,
    ).speed_check;
    this.panel.update({
      decision: current.decision,
      seen: this.seen[index],
      decisions: current.count,
    });
    this.shown = current.count;
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = null;
  }
}

/** Owns a replay scene, its playback clock and all associated browser resources. */
export class ReplayViewer {
  private readonly bundle: SceneBundle;
  private readonly drivingCamera: DrivingCamera;
  private readonly carMesh: THREE.Group;
  private readonly container = document.createElement("div");
  private readonly overlay = document.createElement("div");
  private readonly timeEl: HTMLElement;
  private readonly finishedEl: HTMLElement;
  private readonly jev: JevReplayPanel | null;
  private readonly totalText: string;
  private readonly pose: Pose = { x: 0, z: 0, heading: 0, speed: 0 };
  private animationFrame = 0;
  private retryingDraw = false;
  private running = true;
  private resizePending = false;
  private previous: number | null = null;
  private playStart: number;
  private finishedAt: number | null = null;
  private lastTimeText = "";
  private lastTimeUpdate = Number.NEGATIVE_INFINITY;
  /** When the tab was hidden; playback resumes where it left off, like a race's clock. */
  private hiddenAt: number | null = null;

  constructor(
    parent: HTMLElement,
    name: string,
    trackSlug: TrackSlug,
    timeMs: number,
    private readonly frames: ReplayFrame[],
    variant: Variant | undefined,
    private readonly onClose: () => void,
    /** A lap Jev drove: shows Jev's decisions alongside, in step with playback. */
    jev?: JevRecording,
  ) {
    // Validate before allocating a renderer or attaching any DOM nodes.
    if (frames.length === 0) throw new Error("ReplayViewer: frames must not be empty");
    this.playStart = performance.now();
    this.totalText = formatMs(timeMs);
    this.container.style.cssText = "position:absolute;inset:0;";
    parent.append(this.container);
    try {
      const track = resolveTrack(trackSlug);
      this.bundle = createScene(this.container, track.samples);
      buildTrack(this.bundle.scene, track, this.bundle.multiDraw);
      this.drivingCamera = new DrivingCamera(this.bundle.camera);
      this.carMesh = createCarMesh(name, name, variant);
      this.bundle.scene.add(this.carMesh);
      this.jev = jev ? new JevReplayPanel(this.overlay, jev, track) : null;
    } catch (error) {
      // The caller falls back to the Lobby, which an empty replay view must not cover.
      this.dispose();
      throw error;
    }

    this.overlay.className = "replay-hud";
    this.overlay.innerHTML = `
      <div class="replay-panel">
        <div class="replay-label">REPLAY</div>
        <div class="replay-name"></div>
        <div class="replay-time"></div>
        <button class="replay-exit" type="button">Exit replay</button>
      </div>
      <div class="replay-finished" hidden>Lap complete</div>
    `;
    this.overlay.querySelector<HTMLElement>(".replay-name")!.textContent = name;
    this.timeEl = this.overlay.querySelector<HTMLElement>(".replay-time")!;
    this.setTimeText(`--:--.--- / ${this.totalText}`);
    this.finishedEl = this.overlay.querySelector<HTMLElement>(".replay-finished")!;
    this.overlay.querySelector(".replay-exit")!.addEventListener("click", () => {
      this.dispose();
      this.onClose();
    });
    parent.append(this.overlay);
    window.addEventListener("resize", this.onResize);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.restart(this.playStart);
    if (document.hidden) this.hiddenAt = this.playStart;
    else this.animationFrame = requestAnimationFrame(this.frame);
  }

  private setTimeText(text: string): void {
    if (text === this.lastTimeText) return;
    this.lastTimeText = text;
    this.timeEl.textContent = text;
  }

  private onResize = (): void => {
    this.resizePending = true;
  };

  private applyResize(): void {
    this.resizePending = false;
    const { camera, renderer } = this.bundle;
    const width = window.innerWidth;
    const height = Math.max(1, window.innerHeight);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    // The pixel budget is for the whole picture, so a larger window needs a lower ratio.
    renderer.setPixelRatio(capPixelRatio(devicePixelRatio, renderQuality(), width, height));
    renderer.setSize(width, height);
  }

  private onVisibility = (): void => {
    if (document.hidden) {
      this.hiddenAt = performance.now();
      cancelAnimationFrame(this.animationFrame);
      this.animationFrame = 0;
      return;
    }
    if (this.hiddenAt !== null) {
      const away = Math.max(0, performance.now() - this.hiddenAt);
      this.hiddenAt = null;
      this.previous = null;
      this.playStart += away;
      if (this.finishedAt !== null) this.finishedAt += away;
    }
    if (this.running && this.animationFrame === 0) {
      this.animationFrame = requestAnimationFrame(this.frame);
    }
  };

  private frame = (now: number): void => {
    this.animationFrame = 0;
    if (!this.running || document.hidden) return;
    if (this.resizePending) this.applyResize();
    const dt =
      this.previous === null ? 0 : Math.max(0, Math.min((now - this.previous) / 1000, 0.05));
    this.previous = now;
    const finalTime = this.frames[this.frames.length - 1][0];
    const elapsed = now - this.playStart;
    if (elapsed >= finalTime) {
      this.applyFrameAt(finalTime, dt);
      this.setTimeText(`${this.totalText} / ${this.totalText}`);
      if (this.finishedAt === null) {
        this.finishedAt = now;
        this.finishedEl.hidden = false;
      } else if (now - this.finishedAt >= FINISH_HOLD_MS) {
        this.restart(now);
      }
    } else {
      this.applyFrameAt(elapsed, dt);
      if (now - this.lastTimeUpdate >= TIME_UPDATE_MS) {
        this.lastTimeUpdate = now;
        this.setTimeText(`${formatMs(elapsed)} / ${this.totalText}`);
      }
    }
    const { x, z } = this.carMesh.position;
    updateSun(this.bundle, x, z);
    try {
      renderWorld(this.bundle);
      this.retryingDraw = false;
    } catch (error) {
      // A failed lighting bake leaves the scene ready to retry on the next frame.
      console.warn("Replay draw failed", error);
      if (this.retryingDraw) {
        this.dispose();
        this.onClose();
        return;
      }
      this.retryingDraw = true;
    }
    this.animationFrame = requestAnimationFrame(this.frame);
  };

  private restart(now: number): void {
    this.playStart = now;
    this.finishedAt = null;
    this.lastTimeUpdate = Number.NEGATIVE_INFINITY;
    this.finishedEl.hidden = true;
    this.jev?.restart();
    this.drivingCamera.reset();
    this.applyFrameAt(0, 0);
    const { x, z } = this.carMesh.position;
    snapBehindCar(this.bundle.camera, x, z, this.carMesh.rotation.y);
  }

  private applyFrameAt(time: number, dt: number): void {
    const pose = interpolatePose(this.frames, time, this.pose);
    this.carMesh.position.set(pose.x, 0, pose.z);
    this.carMesh.rotation.y = pose.heading;
    animateCar(this.carMesh, pose.speed, 0, dt);
    this.drivingCamera.update(pose.x, pose.z, pose.heading, pose.speed, dt);
    this.jev?.show(time);
  }

  dispose(): void {
    if (!this.running) return;
    this.running = false;
    cancelAnimationFrame(this.animationFrame);
    window.removeEventListener("resize", this.onResize);
    document.removeEventListener("visibilitychange", this.onVisibility);
    // Also unwinds a constructor that threw part-way, so any part may not exist yet.
    this.jev?.dispose();
    if (this.carMesh) {
      this.carMesh.removeFromParent();
      disposeCarMesh(this.carMesh);
    }
    if (this.bundle) disposeWorld(this.bundle);
    this.container.remove();
    this.overlay.remove();
  }
}
