import {
  asVariant,
  bestMedal,
  driverName,
  CAR_VARIANTS,
  DEFAULT_DIFFICULTY,
  DEFAULT_TRACK_SLUG,
  DIFFICULTIES,
  DIFFICULTY_LABELS,
  TRACKS,
  VARIANT_LABELS,
  VARIANT_UNLOCKS,
  medalFor,
  medalTimes,
  resolveTrack,
  trackBounds,
  trackPath,
  variantUnlocked,
  type DailyBoard,
  type Difficulty,
  type LeaderboardEntry,
  type Medal,
  type ReplayFrame,
  type RoomInfo,
  type Standing,
  type Track,
  type TrackSlug,
  type Variant,
} from "@racing/shared";
import { DailyBanner } from "./daily-banner";
import { renderVariantThumbnails } from "./garage-thumbs";
import { GarageStage } from "./garage-stage";
import { topSpeed } from "../game/physics";
import { CHEAP_RENDER } from "../game/quality";
import { TrackStage } from "./track-stage";
import { buildReferenceLap, type ReferenceLap } from "../game/reference-lap";
import { asSteeringMode, DEFAULT_STEERING, STEERING_MODES, type SteeringMode } from "../game/touch";
import { VOLUME_STEP, type SoundSettings } from "../game/sound-settings";
import type { ConnectionState } from "../net";
import policy from "../../../rl/policy.json";
import { displayKmh, escapeHtml as html, formatMs, whenIdle } from "../util";
import { medalBadge } from "./medal-art";
import { loadSetting, saveSetting } from "../storage";
import { LOCK_ICON, medalSummary, medalTargets, unlockCopy } from "./lobby-medals";

export interface LobbyCallbacks {
  onCreate(roomName: string, track: TrackSlug, difficulty: Difficulty): void;
  onJoin(roomId: string): void;
  onReplay(name: string, track: TrackSlug, difficulty: Difficulty): void;
  onReferenceLap(): void;
  /** Replay the recorded Jev Lap (ADR-0009). */
  onJevLap(): void;
  /** Join today's Daily Room straight from the Garage (ADR-0013). */
  onDaily(): void;
  onVariantChange(): void;
  /** The driver name changed, so its Standings must be fetched again. */
  onNameChange(): void;
}
export type ArmedPacer =
  | {
      kind: "replay";
      name: string;
      track: TrackSlug;
      difficulty: Difficulty;
    }
  | {
      kind: "ai";
      name: "AI Record";
      track: TrackSlug;
      difficulty: "medium";
      variant: "police";
      frames: ReplayFrame[];
    };
type Screen = "garage" | "track" | "settings";
type SetupTab = "race" | "records";
const TRACK_IDS = TRACKS.map((t) => t.id);
const SETUP_TABS: readonly SetupTab[] = ["race", "records"];
const CAR_COUNT = String(CAR_VARIANTS.length).padStart(2, "0");
/** Where first-time visitors start, and what a locked browsed car races as instead. */
const FREE_VARIANT = CAR_VARIANTS.find((variant) => variantUnlocked(variant, null))!;
const STEERING_LABELS: Record<SteeringMode, string> = {
  slider: "Slider",
  buttons: "Buttons",
};
/** GitHub releases page where the desktop installers (`v*` tags) are published. */
export const DESKTOP_DOWNLOAD_URL = "https://github.com/Nikzz3/racing-game/releases";

/**
 * Link to the desktop installers, shown only in the browser build: inside the Electron
 * app `window.desktop` is present and the notice would be noise.
 */
function desktopNotice(): string {
  if (window.desktop !== undefined) return "";
  return `<a class="desktop-notice" href="${DESKTOP_DOWNLOAD_URL}" target="_blank" rel="noopener noreferrer" aria-label="Download the desktop app for macOS, Windows and Linux"><svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="1.5" y="2.5" width="13" height="8.5" rx="1.2"/><path d="M5.5 14h5M8 11v3M8 4.5v4M6.3 7l1.7 1.7L9.7 7"/></svg><span>Download for macOS, Windows &amp; Linux</span></a>`;
}
/**
 * In-app update control, rendered only inside the Electron app (the preload exposes
 * `window.desktop.updates`). Always visible there: it reports the installed version
 * while idle and the updater's progress otherwise.
 */
function updateNotice(): string {
  if (window.desktop?.updates === undefined) return "";
  return `<button type="button" class="update-notice" data-status="unchecked" aria-live="polite"><svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 0 1-9.6 3.65M2.5 8a5.5 5.5 0 0 1 9.6-3.65"/><path d="M12.5 1.8v2.9h-2.9M3.5 14.2v-2.9h2.9"/></svg><span></span></button>`;
}
function installedVersion(): string {
  return window.desktop?.version ?? "0.0.0";
}
function updateLabel(state: DesktopUpdateState): {
  text: string;
  busy: boolean;
} {
  switch (state.status) {
    case "checking":
      return { text: "Checking for updates…", busy: true };
    case "available":
      return {
        text: `${state.canInstall ? "Update to" : "Download"} v${state.version}`,
        busy: false,
      };
    case "downloading":
      return { text: `Updating… ${state.percent}%`, busy: true };
    case "downloaded":
      return { text: "Restart to update", busy: false };
    case "error":
      return { text: "Update check failed · Retry", busy: false };
    case "unsupported":
      return { text: `v${installedVersion()} · Get updates`, busy: false };
    case "idle":
      return { text: `v${installedVersion()} · Up to date`, busy: false };
    default:
      return {
        text: `v${installedVersion()} · Check for updates`,
        busy: false,
      };
  }
}
function outline(track: Track, className: string): string {
  const { minX, maxX, minZ, maxZ } = trackBounds(track);
  return `<svg class="${className}" viewBox="${minX - 20} ${minZ - 20} ${maxX - minX + 40} ${maxZ - minZ + 40}" aria-hidden="true"><path d="${trackPath(track)}" fill="none" stroke="currentColor" stroke-width="9" stroke-linejoin="round"/></svg>`;
}
const ARROWS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowUp: -1,
  ArrowRight: 1,
  ArrowDown: 1,
};
/** A roving-tabindex radio (or tab) button; see `check()` for the checked-state sync. */
function radio(className: string, attrs: string, body: string, aria = "aria-checked"): string {
  return `<button type="button" role="${aria === "aria-selected" ? "tab" : "radio"}" ${aria}="false" tabindex="-1" class="${className}" ${attrs}>${body}</button>`;
}
function difficultyOption(difficulty: Difficulty): string {
  const label = DIFFICULTY_LABELS[difficulty];
  const speed = displayKmh(topSpeed(difficulty));
  return radio(
    `diff-opt diff-${difficulty}`,
    `data-diff="${difficulty}" aria-label="${label}" aria-describedby="speed-${difficulty} badge-${difficulty}"`,
    `<span class="diff-medal" id="badge-${difficulty}"></span>
     <span class="diff-name">${label}</span>
     <span class="diff-speed" id="speed-${difficulty}">
       <svg aria-hidden="true" viewBox="0 0 20 16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.8"><path d="M2 13a8.6 8.6 0 1 1 16 0M10 11l4-5"/><circle cx="10" cy="11" r="1" fill="currentColor"/></svg>
       <span class="lobby-sr">Top speed</span> ${speed} km/h
     </span>`,
  );
}

const SETUP_ICONS: Record<SetupTab, string> = {
  race: '<path fill="currentColor" d="M3 2h2v18H3zM6 2h15v12H6zm0 0v4h5V2zm10 0v4h5V2zm-5 4v4h5V6zm-5 4v4h5v-4zm10 0v4h5v-4z" fill-rule="evenodd"/>',
  records:
    '<path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M7 3h10v6a5 5 0 0 1-10 0zM7 5H3v2q0 5 5 5M17 5h4v2q0 5-5 5M12 14v5m-5 1h10"/>',
};

function racePanel(): string {
  return `<section class="setup-panel panel-rooms" role="tabpanel" id="setup-race-panel" aria-labelledby="setup-race-tab" data-setup-panel="race">
    <div class="race-challenge">
      <div class="diff-picker" role="radiogroup" aria-label="Difficulty">
        <h2>Difficulty</h2>
        <div class="diff-options">${DIFFICULTIES.map(difficultyOption).join("")}</div>
      </div>
      <div class="medal-field medal-panel">
        <div class="medal-heading"><h2>Medal targets</h2><p class="medal-best" aria-live="polite"></p></div>
        <ol class="medal-targets" aria-label="Medal targets"></ol>
      </div>
    </div>
    <div class="driver-controls">
      <label class="name-row setup-field"><span>Driver</span><input id="driver-name" aria-label="Driver" maxlength="16" placeholder="Your name" autocomplete="off"></label>
      <label class="pacer-picker setup-field"><span>Pacer</span><select class="pacer-select" aria-label="Pacer"></select></label>
      <div class="steering-picker setup-field" role="radiogroup" aria-label="Steering">
        <span>Steering</span>
        <div class="steering-options">${STEERING_MODES.map((m) => radio("steering-opt", `data-steering="${m}"`, STEERING_LABELS[m])).join("")}</div>
      </div>
      <div class="sound-field setup-field" role="group" aria-labelledby="sound-field-label">
        <span id="sound-field-label">Sound</span>
        <div class="sound-controls">
          <button type="button" class="sound-mute" aria-pressed="false" data-sound-mute><svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M2 7h4l4-4v14l-4-4H2Z"/><path class="volume-on" d="M13 7q2 3 0 6m3-8q4 5 0 10"/><path class="volume-off" d="M14 8l4 4m0-4-4 4"/></svg>Mute</button>
          <input type="range" class="sound-volume" min="0" max="100" step="${VOLUME_STEP}" aria-label="Volume">
          <output class="sound-volume-value" aria-hidden="true"></output>
        </div>
      </div>
    </div>
    <form class="create-form">
      <div class="room-field">
        <div class="room-heading"><h2 id="room-field-label">Room</h2><small class="room-total"></small></div>
        <div class="room-list" role="radiogroup" aria-labelledby="room-field-label"></div>
      </div>
      <label class="setup-field room-name-field"><span class="lobby-sr">Room name</span><input maxlength="24" placeholder="New room name" aria-label="New room name"></label>
      <button type="submit" class="primary-action"><span class="primary-action-label">Create &amp; Race</span><svg aria-hidden="true" viewBox="0 0 32 20" fill="none" stroke="currentColor" stroke-width="3"><path d="m2 2 8 8-8 8" opacity=".4"/><path d="m12 2 8 8-8 8" opacity=".7"/><path d="m22 2 8 8-8 8"/></svg></button>
    </form>
  </section>`;
}

/** A Garage card's lock, shown while its Variant is locked. */
function cardLock(variant: Variant): string {
  const medal = VARIANT_UNLOCKS[variant];
  return medal
    ? `<span class="garage-card-lock" hidden>${LOCK_ICON}${medalBadge(medal, "garage-card-badge", { decorative: true })}<span class="lobby-sr">Locked. ${unlockCopy(medal)}</span></span>`
    : "";
}
/** One entry in the room list; an empty value stands for "open a new room". */
function row(value: string, body: string): string {
  return `<label class="room-row"><input type="radio" name="room-choice" value="${html(value)}">${body}</label>`;
}
const painted = new WeakMap<Element, string>();
/**
 * Replaces `element`'s markup only when it changed. Broadcasts repeat unchanged lists,
 * and a rebuild drops keyboard focus, a click landing mid-rebuild and an open dropdown.
 */
function paintHtml(element: Element, key: string, render?: () => string): void {
  if (painted.get(element) === key) return;
  painted.set(element, key);
  element.innerHTML = render ? render() : key;
}
/** Index an arrow/Home/End key moves to from `index`; -1 for any other key. */
function step(key: string, index: number, length: number, wrap = true): number {
  if (key === "Home") return 0;
  if (key === "End") return length - 1;
  const delta = ARROWS[key];
  if (!delta) return -1;
  const next = index + delta;
  return wrap ? (next + length) % length : Math.max(0, Math.min(length - 1, next));
}

export class Lobby {
  private readonly root = document.createElement("div");
  /**
   * The car the Garage shows, saved as `racer-variant` even while locked: a saved
   * car stays the driver's preference until they browse away, and races again as
   * soon as Standings unlock it. `selectedVariant` derives the car actually driven.
   */
  private browsed: Variant;
  private track: TrackSlug = DEFAULT_TRACK_SLUG;
  private difficulty: Difficulty = DEFAULT_DIFFICULTY;
  /** Touch steering preference; the picker only shows on touch screens (CSS). */
  private steeringMode: SteeringMode =
    asSteeringMode(loadSetting("racer-steering")) ?? DEFAULT_STEERING;
  // Records-panel browse filters. They follow the race selection whenever it
  // changes, but changing them never touches the race selection.
  private boardTrack: TrackSlug = DEFAULT_TRACK_SLUG;
  private boardDifficulty: Difficulty = DEFAULT_DIFFICULTY;
  private entries: LeaderboardEntry[] = [];
  private standingsList: Standing[] = [];
  /** The best Medal on any board, which unlocks Variants; none until Standings arrive. */
  private medal: Medal | null = null;
  /** The driver name the Standings were requested for. */
  private standingsName: string;
  private eligible: LeaderboardEntry[] = [];
  private pacer: ArmedPacer | null = null;
  private updateState: DesktopUpdateState = { status: "unchecked" };
  private reference: ReferenceLap | null | undefined;
  private images = new Map<Variant, string>();
  private previewsStarted = false;
  private cancelPreviews: (() => boolean) | null = null;
  private readonly nameInput: HTMLInputElement;
  private readonly picker: HTMLSelectElement;
  private readonly boardTrackMenuEl: HTMLElement;
  private readonly boardTrackListEl: HTMLElement;
  private readonly boardTrackSelectEl: HTMLElement;
  private readonly daily: DailyBanner;
  private screen: Screen = "garage";
  private setupTab: SetupTab = "race";
  private rooms: RoomInfo[] = [];
  /** Open room the player intends to join; null means "create a new room". */
  private roomChoice: string | null = null;
  private stage: GarageStage | null = null;
  private trackStage: TrackStage | null = null;
  private garagePrepared = false;
  private hidden = false;
  private boardMenuOpen = false;
  private roomsDirty = false;
  private leaderboardDirty = false;
  private cancelIdleBoard: (() => void) | null = null;
  private standingsDirty = false;
  private dailyDirty = false;
  private soundDirty = false;
  private dailyBoard: DailyBoard | undefined;
  private jevLapLoaded = false;
  private pointerStart: { x: number; y: number } | null = null;
  /** The Pacer picker only shows on Race Setup, so it repaints when that screen opens. */
  private pickerStale = false;

  constructor(
    parent: HTMLElement,
    private readonly callbacks: LobbyCallbacks,
    private readonly sound: SoundSettings,
  ) {
    const saved = loadSetting("racer-variant");
    this.browsed = asVariant(saved) ?? FREE_VARIANT;
    if (saved !== null && saved !== this.browsed) saveSetting("racer-variant", this.browsed);
    this.root.className = "lobby-backdrop";
    this.root.innerHTML = `
      <main class="lobby">
        <header class="lobby-nav"><a class="brand" href="#" aria-label="Sunset Ridge home"><img class="brand-mark" src="${import.meta.env.BASE_URL}favicon.svg" alt="" width="40" height="40" /><span>SUNSET RIDGE</span></a><nav class="menu-progress" aria-label="Race setup progress"><button type="button" class="progress-car active" data-progress-screen="garage" aria-current="step" disabled>01 <b>GARAGE</b></button><i aria-hidden="true"></i><button type="button" class="progress-track" data-progress-screen="track" disabled>02 <b>CIRCUIT</b></button><i aria-hidden="true"></i><button type="button" class="progress-settings" data-progress-screen="settings" disabled>03 <b>RACE SETUP</b></button></nav><div class="lobby-nav-aside"><a class="asset-credits" href="${import.meta.env.BASE_URL}credits.html">Credits</a>${desktopNotice()}${updateNotice()}<span class="connection-status" role="status">CONNECTING</span></div></header>
        <div class="lobby-deck" data-screen="garage">
          <div class="live-car-stage" aria-hidden="true"></div>
          <section class="garage-screen menu-screen" aria-label="Choose your car">
            <div class="garage-heading"><h1>CHOOSE YOUR CAR<span>.</span></h1></div>
            <div class="car-stage" role="region" aria-roledescription="carousel" aria-label="Cars" tabindex="0">
              <div class="stage-sun"></div><div class="stage-horizon"></div><div class="stage-grid"></div><span class="stage-watermark" aria-hidden="true"></span><div class="stage-platform"></div>
              <div class="car-slides">${CAR_VARIANTS.map((v) => `<div class="car-slide" data-slide="${v}" role="group" aria-roledescription="slide" aria-label="${VARIANT_LABELS[v]}" aria-hidden="true"><img class="stage-car" alt="${VARIANT_LABELS[v]}" draggable="false" hidden></div>`).join("")}</div>
              <div class="car-lock" aria-hidden="true" hidden>${LOCK_ICON}</div>
              <div class="showroom-loading">Preparing your garage<span></span></div>
              <button class="carousel-arrow carousel-previous" type="button" data-carousel="previous" aria-label="Previous car"><span>←</span></button>
              <button class="carousel-arrow carousel-next" type="button" data-carousel="next" aria-label="Next car"><span>→</span></button>
            </div>
            <div class="garage-selection"><div class="selected-car-copy" aria-live="polite" aria-atomic="true"><span class="showroom-number"></span><div><h2 class="hero-car-name"></h2><p class="car-lock-note" hidden></p></div></div><button class="select-car primary-action" type="button" data-select-car aria-label="Select car">Select car <span>→</span></button></div>
            <div class="garage-navigation"><div class="garage" role="radiogroup" aria-label="Car models">${CAR_VARIANTS.map((v, i) => radio("garage-card", `data-variant="${v}"`, `<span class="garage-card-number">${String(i + 1).padStart(2, "0")}</span><img class="garage-card-car" alt="" hidden><span class="garage-card-name">${VARIANT_LABELS[v]}</span>${cardLock(v)}<span class="garage-card-line"></span>`)).join("")}</div></div>
          </section>
          <section class="track-screen menu-screen" aria-label="Choose your track" aria-hidden="true" inert>
            <div class="track-heading"><h1>CHOOSE YOUR CIRCUIT<span>.</span></h1><button class="menu-back" type="button" data-change-car aria-label="Change car">← Change car</button></div>
            <div class="track-stage" role="region" aria-roledescription="carousel" aria-label="Tracks" tabindex="0">
              <div class="stage-sun"></div><div class="stage-horizon"></div><div class="stage-grid"></div><div class="track-slides">${TRACKS.map((t) => `<div class="track-slide" data-track-slide="${t.id}" role="group" aria-roledescription="slide" aria-label="${html(t.name)}" aria-hidden="true">${outline(t, "track-hero-outline")}</div>`).join("")}</div><div class="live-track-stage"></div>
              <button class="carousel-arrow carousel-previous" type="button" data-track-carousel="previous" aria-label="Previous track">←</button><button class="carousel-arrow carousel-next" type="button" data-track-carousel="next" aria-label="Next track">→</button>
            </div>
            <div class="track-selection"><div class="selected-track-copy" aria-live="polite" aria-atomic="true"><span class="track-counter"></span><div><h2 class="hero-track-name"></h2><p class="circuit-specs"></p></div></div><button class="select-track primary-action" type="button" data-select-track aria-label="Select track">Select track <span>→</span></button></div>
            <div class="track-selector" role="radiogroup" aria-label="Track">${TRACKS.map((t, i) => radio("track-card", `data-track="${t.id}"`, `<span class="track-number">0${i + 1}</span>${outline(t, "track-outline")}<span class="track-card-name">${html(t.name)}</span><span class="track-choice-line"></span>`)).join("")}</div>
          </section>
          <section class="settings-screen menu-screen" aria-label="Race settings" aria-hidden="true" inert>
            <div class="setup-scene" aria-hidden="true"><img class="setup-car-image" alt="" hidden></div>
            <div class="settings-inner">
              <h1 class="settings-heading">RACE SETUP<span>.</span></h1>
              <div class="setup-selections">
                <button class="change-selection change-car" type="button" data-change-car aria-label="Change car">
                  <img class="selected-car-thumb" alt="" hidden>
                  <span><span class="selected-car-name"></span><span class="change-label">Change car</span></span>
                </button>
                <button class="change-selection change-track" type="button" data-change-track aria-label="Change track">
                  <span class="setup-circuit-outline"></span>
                  <span><span class="selected-track-name"></span><span class="change-label">Change track</span></span>
                </button>
              </div>
              <nav class="setup-menu" aria-label="Race menu" role="tablist">${SETUP_TABS.map((tab) => radio("setup-menu-item", `aria-controls="setup-${tab}-panel" id="setup-${tab}-tab" data-setup-tab="${tab}"`, `<svg aria-hidden="true" viewBox="0 0 24 24">${SETUP_ICONS[tab]}</svg>${tab === "race" ? "Race" : "Records"}`, "aria-selected")).join("")}</nav>
              ${racePanel()}
              <section class="setup-panel panel-laps" role="tabpanel" id="setup-records-panel" aria-labelledby="setup-records-tab" data-setup-panel="records" hidden><div class="panel-heading board-heading"><h2>RECORDS</h2><div class="board-controls"><div class="board-diff-picker" role="radiogroup" aria-label="Records difficulty">${DIFFICULTIES.map((d) => radio(`board-diff-opt diff-${d}`, `data-board-diff="${d}"`, DIFFICULTY_LABELS[d])).join("")}</div><div class="board-track-menu"><button type="button" class="board-track-select" aria-haspopup="listbox" aria-expanded="false" aria-label="Records track" data-board-track-toggle="1"><span class="board-track-label"></span><span class="board-track-chevron" aria-hidden="true"></span></button><div class="board-track-list" role="listbox" aria-label="Records track" hidden>${TRACKS.map((t, i) => `<button type="button" role="option" class="board-track-opt" aria-selected="false" data-board-track="${t.id}">${outline(t, "board-track-thumb")}<span class="board-track-opt-copy"><small>0${i + 1}</small>${html(t.name)}</span></button>`).join("")}</div></div></div></div><div class="board-note" aria-live="polite" hidden><span class="board-note-text"></span><button type="button" class="board-use-settings" data-board-use-settings="1">Use these settings</button></div><ol class="medal-targets board-medals" aria-label="Medal targets"></ol><ol class="lb-list"></ol><div class="lb-empty" hidden><span class="empty-timer">--:--.---</span><span class="lb-empty-copy">No laps yet.</span></div><div class="lb-ai-record" hidden><button class="lb-ai-record-btn" data-ai-record="1">▶ Watch AI Record</button><button class="lb-ai-record-btn lb-jev-lap-btn" data-jev-lap="1">▶ Watch Jev Lap</button></div></section>
            </div>
          </section>
        </div>
      </main>`;
    parent.append(this.root);
    this.nameInput = this.find<HTMLInputElement>("#driver-name");
    this.picker = this.find<HTMLSelectElement>(".pacer-select");
    this.boardTrackMenuEl = this.find(".board-track-menu");
    this.boardTrackListEl = this.find(".board-track-list");
    this.boardTrackSelectEl = this.find(".board-track-select");
    this.nameInput.value =
      loadSetting("racer-name") ?? `Racer${100 + Math.floor(Math.random() * 900)}`;
    this.standingsName = this.playerName;
    this.nameInput.addEventListener("change", () => this.saveName());
    this.daily = new DailyBanner(this.find(".garage-heading"), () => {
      // Keep a generated name, so the standing still finds this driver next visit.
      this.saveName();
      callbacks.onDaily();
    });
    this.daily.setDriver(this.playerName);
    this.nameInput.addEventListener("input", () => this.daily.setDriver(this.playerName));
    const form = this.find<HTMLFormElement>(".create-form");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.saveName();
      if (this.roomChoice) {
        callbacks.onJoin(this.roomChoice);
        return;
      }
      const input = this.find<HTMLInputElement>(".room-name-field input");
      callbacks.onCreate(
        input.value.trim() || `${this.playerName}'s race`,
        this.track,
        this.difficulty,
      );
      input.value = "";
    });
    form.addEventListener("change", ({ target }) => {
      if (target instanceof HTMLInputElement && target.name === "room-choice")
        this.chooseRoom(target.value || null);
    });
    this.root.addEventListener("click", (event) => this.click(event));
    this.root.addEventListener("keydown", (event) => this.keydown(event));
    this.picker.addEventListener("change", () => this.choosePacer());
    const volume = this.find<HTMLInputElement>(".sound-volume");
    volume.addEventListener("input", () => sound.setVolume(Number(volume.value)));
    sound.subscribe(() => this.paintSound());
    // Every tap lands here, each touch pedal press in a race included.
    document.addEventListener("pointerdown", ({ target }) => {
      if (this.boardMenuOpen && target instanceof Node && !this.boardTrackMenuEl.contains(target))
        this.toggleBoardTrackMenu(false);
    });
    const stage = this.find(".track-stage");
    stage.addEventListener("pointerdown", (event) => {
      if (event.target instanceof Element && event.target.closest("button")) return;
      this.pointerStart = { x: event.clientX, y: event.clientY };
      stage.setPointerCapture?.(event.pointerId);
    });
    stage.addEventListener("pointerup", (event) => {
      if (!this.pointerStart) return;
      const dx = event.clientX - this.pointerStart.x,
        dy = event.clientY - this.pointerStart.y;
      this.pointerStart = null;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) this.cycleTrack(dx < 0 ? 1 : -1);
    });
    stage.addEventListener("pointercancel", () => {
      this.pointerStart = null;
    });
    this.check(".garage-card", "variant", this.browsed);
    this.check(".track-card", "track", this.track);
    this.check(".diff-opt", "diff", this.difficulty);
    this.check(".steering-opt", "steering", this.steeringMode);
    this.paintSound();
    this.check("[data-setup-tab]", "setupTab", this.setupTab, "aria-selected");
    this.paintLocks();
    this.paintMedals();
    this.paintTrack();
    this.setRooms([]);
    this.renderBoard();
    this.setStartable(false);
    this.bindUpdates();
  }
  /** Load the bundled Jev Lap metadata lazily when Race Setup opens. */
  private loadJevLapLabel(): void {
    if (this.jevLapLoaded) return;
    this.jevLapLoaded = true;
    void import("../game/jev-lap").then(({ JEV_LAP }) => {
      const button = this.find(".lb-jev-lap-btn");
      if (JEV_LAP) button.textContent = `▶ Watch Jev Lap · ${formatMs(JEV_LAP.timeMs)}`;
      else button.hidden = true;
    });
  }
  /** Hook the desktop update bridge (no-op in the browser build). */
  private bindUpdates(): void {
    const updates = window.desktop?.updates;
    if (updates === undefined) return;
    this.find(".update-notice").addEventListener("click", () => {
      const { status } = this.updateState;
      if (status === "available" || status === "downloaded" || status === "unsupported")
        void updates.install();
      else if (status === "unchecked" || status === "idle" || status === "error")
        void updates.check();
    });
    updates.onState((state) => this.paintUpdate(state));
    this.paintUpdate(this.updateState);
    // Catch up: the main process may have finished its first check before this
    // renderer subscribed.
    void updates.getState().then((state) => this.paintUpdate(state));
  }
  private paintUpdate(state: DesktopUpdateState): void {
    this.updateState = state;
    const button = this.find<HTMLButtonElement>(".update-notice");
    const { text, busy } = updateLabel(state);
    button.disabled = busy;
    button.dataset.status = state.status;
    button.querySelector("span")!.textContent = text;
    button.setAttribute("aria-label", text);
    button.title = text;
  }
  private find<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }
  /** Roving-tabindex radio/tab group: the node whose `data-<key>` equals `value` is checked. */
  private check(selector: string, key: string, value: string, aria = "aria-checked"): void {
    for (const node of this.root.querySelectorAll<HTMLElement>(selector)) {
      const active = node.dataset[key] === value;
      node.classList.toggle("active", active);
      node.setAttribute(aria, String(active));
      node.tabIndex = active ? 0 : -1;
    }
  }
  /** The Sound field follows the settings, which the race HUD and M key change too. */
  private paintSound(): void {
    if (this.hidden) {
      this.soundDirty = true;
      return;
    }
    this.soundDirty = false;
    const { volume, muted } = this.sound;
    this.find<HTMLInputElement>(".sound-volume").value = String(volume);
    this.find(".sound-volume-value").textContent = `${volume}%`;
    const mute = this.find(".sound-mute");
    mute.setAttribute("aria-pressed", String(muted));
    mute.classList.toggle("active", muted);
  }
  saveName(): void {
    const name = this.playerName;
    saveSetting("racer-name", name);
    if (name === this.standingsName) return;
    this.standingsName = name;
    // Medals belong to a name: the new one has none until its own Standings arrive.
    this.setStandings([]);
    this.callbacks.onNameChange();
  }
  get playerName(): string {
    return driverName(this.nameInput.value);
  }
  /** The car the driver races (and hello carries): never a locked Variant. */
  get selectedVariant(): Variant {
    return this.lockedBy(this.browsed) ? FREE_VARIANT : this.browsed;
  }
  /** The Medal a Variant still needs; null once it is unlocked. */
  private lockedBy(variant: Variant): Medal | null {
    return variantUnlocked(variant, this.medal) ? null : (VARIANT_UNLOCKS[variant] ?? null);
  }
  /** How the on-screen touch controls steer in the next race. */
  get steering(): SteeringMode {
    return this.steeringMode;
  }
  get armedPacer(): ArmedPacer | null {
    return this.pacer;
  }
  private click(event: MouseEvent): void {
    const button =
      event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button") : null;
    if (!button || button.getAttribute("aria-disabled") === "true") return;
    const data = button.dataset;
    // Progress steps are disabled unless they lead somewhere, so a click is always valid.
    if (data.progressScreen) this.setScreen(data.progressScreen as Screen);
    else if (data.carousel) this.cycle(data.carousel === "next" ? 1 : -1);
    else if (data.variant) this.chooseCar(data.variant as Variant);
    else if (data.selectCar !== undefined || data.changeTrack !== undefined)
      this.setScreen("track");
    else if (data.changeCar !== undefined) this.setScreen("garage");
    else if (data.selectTrack !== undefined) this.setScreen("settings");
    else if (data.trackCarousel) this.cycleTrack(data.trackCarousel === "next" ? 1 : -1);
    else if (data.setupTab) this.setSetupTab(data.setupTab as SetupTab);
    else if (data.replay !== undefined)
      this.callbacks.onReplay(data.replay, data.track as TrackSlug, data.diff as Difficulty);
    else if (data.boardDiff) this.chooseBoardDifficulty(data.boardDiff as Difficulty);
    else if (data.boardTrackToggle) this.toggleBoardTrackMenu();
    else if (data.boardTrack) {
      this.chooseBoardTrack(data.boardTrack);
      this.toggleBoardTrackMenu(false);
      this.find(".board-track-select").focus();
    } else if (data.boardUseSettings) this.useBoardSettings();
    else if (data.aiRecord) this.callbacks.onReferenceLap();
    else if (data.jevLap) this.callbacks.onJevLap();
    else if (data.track) this.chooseTrack(data.track);
    else if (data.diff) this.chooseDifficulty(data.diff as Difficulty);
    else if (data.steering) this.chooseSteering(data.steering as SteeringMode);
    else if (data.soundMute !== undefined) this.sound.toggleMuted();
  }
  private chooseSteering(mode: SteeringMode): void {
    this.steeringMode = mode;
    saveSetting("racer-steering", mode);
    this.check(".steering-opt", "steering", mode);
  }
  private chooseDifficulty(difficulty: Difficulty): void {
    this.difficulty = difficulty;
    this.boardDifficulty = difficulty;
    this.check(".diff-opt", "diff", difficulty);
    this.paintMedals();
    this.reconcileRoomChoice();
    this.renderBoard();
  }
  private chooseCar(choice: Variant): void {
    if (choice === this.browsed) return;
    const selected = this.selectedVariant;
    this.browsed = choice;
    saveSetting("racer-variant", choice);
    this.check(".garage-card", "variant", choice);
    this.paintHero();
    if (this.selectedVariant !== selected) this.callbacks.onVariantChange();
  }
  private cycle(direction: number): void {
    const index = CAR_VARIANTS.indexOf(this.browsed);
    this.chooseCar(CAR_VARIANTS[(index + direction + CAR_VARIANTS.length) % CAR_VARIANTS.length]);
  }
  private chooseTrack(track: TrackSlug, direction = 1): void {
    if (track === this.track) return;
    this.track = track;
    this.boardTrack = track;
    this.check(".track-card", "track", track);
    this.paintTrack(direction);
    this.paintMedals();
    this.reconcileRoomChoice();
    this.renderBoard();
  }
  private cycleTrack(direction: number): void {
    const index = TRACK_IDS.indexOf(this.track);
    this.chooseTrack(
      TRACK_IDS[(index + direction + TRACK_IDS.length) % TRACK_IDS.length],
      direction,
    );
  }
  private chooseBoardDifficulty(difficulty: Difficulty): void {
    this.boardDifficulty = difficulty;
    this.paintBoard();
  }
  private chooseBoardTrack(track: TrackSlug): void {
    this.boardTrack = track;
    this.paintBoard();
  }
  private toggleBoardTrackMenu(open = !this.boardMenuOpen): void {
    this.boardMenuOpen = open;
    this.boardTrackListEl.hidden = !open;
    this.boardTrackSelectEl.setAttribute("aria-expanded", String(open));
    if (open) this.find(`.board-track-opt[data-board-track="${this.boardTrack}"]`).focus();
  }
  /** Copy the Records browse filters into the race selection. */
  private useBoardSettings(): void {
    const { boardTrack, boardDifficulty } = this;
    this.chooseTrack(boardTrack);
    this.chooseDifficulty(boardDifficulty);
    // Syncing hides the note that holds the "Use these settings" button, so
    // hand keyboard focus to the checked difficulty radio instead of <body>.
    this.find(`.board-diff-opt[data-board-diff="${boardDifficulty}"]`).focus();
  }
  /** Keyboard support for the Records track listbox. True when consumed. */
  private boardTrackMenu(event: KeyboardEvent, target: Element): boolean {
    const open = this.boardMenuOpen;
    if (event.key === "Escape" && open) {
      this.toggleBoardTrackMenu(false);
      this.find(".board-track-select").focus();
      return true;
    }
    if (
      target.closest(".board-track-select") &&
      (event.key === "ArrowDown" || event.key === "ArrowUp")
    ) {
      this.toggleBoardTrackMenu(true);
      return true;
    }
    if (!open) return false;
    const options = [...this.root.querySelectorAll<HTMLButtonElement>(".board-track-opt")];
    const next = step(
      event.key,
      options.indexOf(document.activeElement as HTMLButtonElement),
      options.length,
      false,
    );
    if (next === -1) return event.key === "Enter" || event.key === " ";
    options[next].focus();
    return true;
  }
  private paintTrack(direction = 1): void {
    const track = resolveTrack(this.track);
    this.find(".hero-track-name").textContent = track.name;
    const length = track.samples.reduce((sum, sample, index, samples) => {
      const next = samples[(index + 1) % samples.length];
      return sum + Math.hypot(next.x - sample.x, next.z - sample.z);
    }, 0);
    this.find(".circuit-specs").textContent =
      `${(length / 1000).toFixed(2)} km · ${track.checkpoints.length} checkpoints`;
    this.find(".selected-track-name").textContent = track.name;
    this.find(".track-counter").textContent =
      `${String(TRACK_IDS.indexOf(this.track) + 1).padStart(2, "0")} / ${String(TRACKS.length).padStart(2, "0")}`;
    this.find(".setup-circuit-outline").innerHTML = outline(track, "setup-track-outline");
    for (const slide of this.root.querySelectorAll<HTMLElement>(".track-slide")) {
      const active = slide.dataset.trackSlide === this.track;
      slide.classList.toggle("active", active);
      slide.setAttribute("aria-hidden", String(!active));
    }
    this.trackStage?.setTrack(this.track, direction);
  }
  private keydown(event: KeyboardEvent): void {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".board-track-menu") && this.boardTrackMenu(event, target)) return;
    if (event.key === "Escape" && this.screen !== "garage") {
      event.preventDefault();
      this.setScreen(this.screen === "settings" ? "track" : "garage");
      return;
    }
    if (target?.closest("input, select, textarea")) return;
    if (this.screen === "settings") {
      if (target?.closest(".board-diff-picker")) {
        const next = step(
          event.key,
          DIFFICULTIES.indexOf(this.boardDifficulty),
          DIFFICULTIES.length,
        );
        if (next === -1) return;
        event.preventDefault();
        this.chooseBoardDifficulty(DIFFICULTIES[next]);
        this.find(`.board-diff-opt[data-board-diff="${DIFFICULTIES[next]}"]`).focus();
      } else if (target?.closest(".diff-picker")) {
        const next = step(event.key, DIFFICULTIES.indexOf(this.difficulty), DIFFICULTIES.length);
        if (next === -1) return;
        event.preventDefault();
        this.chooseDifficulty(DIFFICULTIES[next]);
        this.find(`.diff-opt[data-diff="${DIFFICULTIES[next]}"]`).focus();
      } else if (target?.closest(".steering-picker")) {
        const index = STEERING_MODES.indexOf(this.steeringMode);
        const next = step(event.key, index, STEERING_MODES.length);
        if (next === -1) return;
        event.preventDefault();
        this.chooseSteering(STEERING_MODES[next]);
        this.find(`.steering-opt[data-steering="${STEERING_MODES[next]}"]`).focus();
      } else if (target?.closest(".setup-menu")) {
        const next = step(event.key, SETUP_TABS.indexOf(this.setupTab), SETUP_TABS.length);
        if (next === -1) return;
        event.preventDefault();
        this.setSetupTab(SETUP_TABS[next]);
      }
      return;
    }
    // Carousels only answer to horizontal arrows.
    if (event.key === "ArrowUp" || event.key === "ArrowDown") return;
    if (this.screen === "track") {
      const next = step(event.key, TRACK_IDS.indexOf(this.track), TRACK_IDS.length);
      if (next === -1) return;
      event.preventDefault();
      this.chooseTrack(TRACK_IDS[next], event.key === "ArrowLeft" ? -1 : 1);
      if (target?.closest(".track-selector"))
        this.find(`.track-card[data-track="${this.track}"]`).focus();
    } else {
      const next = step(event.key, CAR_VARIANTS.indexOf(this.browsed), CAR_VARIANTS.length);
      if (next === -1) return;
      event.preventDefault();
      this.chooseCar(CAR_VARIANTS[next]);
      if (target?.closest(".garage"))
        this.find(`.garage-card[data-variant="${this.browsed}"]`).focus();
    }
  }
  private setScreen(screen: Screen): void {
    this.screen = screen;
    if (screen === "settings") {
      if (this.pickerStale) this.paintPicker();
      this.loadJevLapLabel();
    }
    if (screen === "track" && this.garagePrepared && !this.hidden) {
      this.ensureTrackStage();
    }
    this.stage?.setScreen(screen);
    this.trackStage?.setActive(screen === "track");
    this.find(".lobby-deck").dataset.screen = screen;
    for (const page of ["garage", "track", "settings"] as const) {
      const section = this.find(`.${page}-screen`);
      section.toggleAttribute("inert", page !== screen);
      section.setAttribute("aria-hidden", String(page !== screen));
      const stepButton = this.find<HTMLButtonElement>(`[data-progress-screen="${page}"]`);
      stepButton.classList.toggle("active", page === screen);
      stepButton.disabled = page === screen || page === "settings" || screen === "garage";
      if (page === screen) stepButton.setAttribute("aria-current", "step");
      else stepButton.removeAttribute("aria-current");
    }
    this.find(
      screen === "settings"
        ? `[data-setup-tab="${this.setupTab}"]`
        : screen === "track"
          ? "[data-select-track]"
          : "[data-select-car]",
    ).focus({ preventScroll: true });
  }
  private setSetupTab(tab: SetupTab): void {
    this.setupTab = tab;
    this.check("[data-setup-tab]", "setupTab", tab, "aria-selected");
    for (const panel of this.root.querySelectorAll<HTMLElement>("[data-setup-panel]"))
      panel.hidden = panel.dataset.setupPanel !== tab;
    this.find(`[data-setup-tab="${tab}"]`).focus({ preventScroll: true });
  }
  setConnection(state: ConnectionState): void {
    const badge = this.find(".connection-status");
    badge.textContent = state === "connected" ? "LIVE MULTIPLAYER" : state.toUpperCase();
    badge.dataset.state = state;
  }
  /** Create & Race, Join & Race and Race the Daily wait for a connection and a join in flight. */
  setStartable(startable: boolean): void {
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(
      ".create-form [type=submit], .daily-race",
    ))
      button.disabled = !startable;
  }
  private ensureGarageStage(): GarageStage | null {
    if (CHEAP_RENDER || this.hidden) return this.stage;
    if (!this.stage) {
      let candidate: GarageStage | undefined;
      try {
        candidate = new GarageStage(this.find(".live-car-stage"), this.find(".car-stage"));
        candidate.setActive(true);
        candidate.setScreen(this.screen);
        candidate.setVariant(this.browsed);
        this.stage = candidate;
      } catch {
        candidate?.dispose();
        // The still previews also work when a second WebGL context is unavailable.
      }
    }
    return this.stage;
  }
  private ensureTrackStage(): TrackStage | null {
    if (CHEAP_RENDER || this.hidden || !this.garagePrepared) return this.trackStage;
    if (!this.trackStage) {
      let candidate: TrackStage | undefined;
      try {
        candidate = new TrackStage(this.find(".live-track-stage"));
        candidate.setTrack(this.track);
        candidate.setActive(this.screen === "track");
        this.trackStage = candidate;
      } catch {
        candidate?.dispose();
        // Exact circuit outlines remain available without WebGL.
      }
    }
    return this.trackStage;
  }
  prepareGarage(): boolean {
    this.garagePrepared = true;
    if (CHEAP_RENDER) {
      // The e2e build skips the lobby's three WebGL contexts: the car thumbnails,
      // the garage stage, and the circuit stage. Under software WebGL they cost
      // about 8s per page load and over a second per carousel step, and no journey
      // asserts on their pixels. The race scene still renders, so WebGL setup and
      // the shared asset library stay exercised. Production is untouched:
      // CHEAP_RENDER is a build-time constant there.
      this.find(".showroom-loading").hidden = true;
      this.paintTrack();
      this.paintHero();
      return true;
    }
    this.ensureGarageStage();
    if (this.screen === "track") this.ensureTrackStage();
    this.find(".showroom-loading").hidden = true;
    this.paintTrack();
    this.paintHero();
    return this.stage !== null;
  }
  /** The preview context uploads all eight models. Keep it off the GPU during
   * the flyover and, for Drive now, until the driver first visits the Garage. */
  paintGarageThumbnails(): void {
    if (CHEAP_RENDER || this.previewsStarted || this.hidden) return;
    const pending = [
      this.browsed,
      ...CAR_VARIANTS.filter((variant) => variant !== this.browsed),
    ].filter((variant) => !this.images.has(variant));
    if (pending.length === 0) {
      this.previewsStarted = true;
      return;
    }
    this.previewsStarted = true;
    // The strip and Race Setup reuse the same previews. Render one
    // car per idle callback, browsed car first, after the garage's first frame.
    // Without the live garage they are the carousel and render right away.
    const cancel = renderVariantThumbnails(
      pending,
      (variant, url) => this.paintThumbnail(variant, url),
      this.stage ? whenIdle : (task) => task(),
      this.stage ? { width: 320, height: 186 } : undefined,
    );
    this.cancelPreviews = typeof cancel === "function" ? cancel : null;
    // Bake the AI Record before the player reaches the Race Setup picker.
    whenIdle(() => {
      if (!this.hidden && this.aiEligible()) this.getReferenceLap();
    });
  }
  private paintThumbnail(variant: Variant, url: string): void {
    this.images.set(variant, url);
    for (const img of this.root.querySelectorAll<HTMLImageElement>(
      `[data-slide="${variant}"] img, .garage-card[data-variant="${variant}"] img`,
    )) {
      img.src = url;
      img.hidden = false;
    }
    if (variant === this.selectedVariant) this.paintSelectedThumbnail();
  }
  private paintSelectedThumbnail(): void {
    // Thumbnails arrive over idle callbacks; until this car's is ready, show none
    // rather than the previous car's.
    const url = this.images.get(this.selectedVariant);
    for (const selector of [".selected-car-thumb", ".setup-car-image"]) {
      const img = this.find<HTMLImageElement>(selector);
      if (url) img.src = url;
      img.hidden = !url;
    }
  }
  private paintHero(): void {
    const index = CAR_VARIANTS.indexOf(this.browsed);
    const name = VARIANT_LABELS[this.browsed];
    this.find(".hero-car-name").textContent = name;
    this.find(".selected-car-name").textContent = VARIANT_LABELS[this.selectedVariant];
    this.find(".stage-watermark").textContent = name;
    this.find(".showroom-number").textContent =
      `${String(index + 1).padStart(2, "0")} / ${CAR_COUNT}`;
    this.stage?.setVariant(this.browsed);
    // A locked car can be browsed, but never selected.
    const lock = this.lockedBy(this.browsed);
    this.find(".lobby-deck").classList.toggle("car-locked", lock !== null);
    this.find(".car-lock").hidden = lock === null;
    this.find("[data-select-car]").setAttribute("aria-disabled", String(lock !== null));
    const note = this.find(".car-lock-note");
    note.hidden = lock === null;
    note.innerHTML = lock
      ? `${LOCK_ICON}${medalBadge(lock, "car-lock-badge", { decorative: true })}${unlockCopy(lock)}`
      : "";
    this.root.querySelectorAll<HTMLElement>(".car-slide").forEach((slide, i) => {
      let offset = (i - index + CAR_VARIANTS.length) % CAR_VARIANTS.length;
      if (offset > CAR_VARIANTS.length / 2) offset -= CAR_VARIANTS.length;
      slide.dataset.position =
        offset === 0 ? "current" : offset === -1 ? "previous" : offset === 1 ? "next" : "offstage";
      slide.setAttribute("aria-hidden", String(offset !== 0));
    });
    this.paintSelectedThumbnail();
  }
  setRooms(rooms: RoomInfo[]): void {
    this.rooms = rooms;
    if (this.hidden) {
      this.roomsDirty = true;
      return;
    }
    this.paintRooms();
  }
  private paintRooms(): void {
    const rooms = this.rooms;
    this.find(".room-total").textContent = rooms.length
      ? `${rooms.length} open ${rooms.length === 1 ? "room" : "rooms"}`
      : "No open rooms";
    const list = this.find(".room-list");
    list.hidden = rooms.length === 0;
    paintHtml(
      list,
      row("", '<span class="room-name">New room</span>') +
        rooms
          .map((room) => {
            const track = resolveTrack(room.track);
            return row(
              room.id,
              `${outline(track, "room-track-thumb")}<span class="room-name">${html(room.name)}<small class="room-track-name">${html(track.name)}</small></span><span class="room-badge diff-${room.difficulty}">${DIFFICULTY_LABELS[room.difficulty]}</span><span class="room-count">${room.players} racing</span>`,
            );
          })
          .join(""),
    );
    this.reconcileRoomChoice();
  }
  /** Pick an open room to join (its track and difficulty apply) or null for a new room. */
  private chooseRoom(id: string | null): void {
    const room = this.rooms.find((r) => r.id === id) ?? null;
    // Sync settings first: each setter reconciles, and the room only survives
    // reconciliation once both track and difficulty match.
    this.roomChoice = null;
    if (room) {
      this.chooseTrack(room.track);
      this.chooseDifficulty(room.difficulty);
    }
    this.roomChoice = room?.id ?? null;
    this.syncRoomChoice();
  }
  /**
   * A chosen room only stays chosen while it is still open and the race
   * settings still match it; otherwise fall back to creating a new room.
   */
  private reconcileRoomChoice(): void {
    const room = this.rooms.find((r) => r.id === this.roomChoice);
    if (!room || room.track !== this.track || room.difficulty !== this.difficulty)
      this.roomChoice = null;
    this.syncRoomChoice();
  }
  private syncRoomChoice(): void {
    const choice = this.roomChoice ?? "";
    for (const input of this.root.querySelectorAll<HTMLInputElement>('input[name="room-choice"]')) {
      input.checked = input.value === choice;
      input.closest(".room-row")?.classList.toggle("active", input.checked);
    }
    this.find(".room-name-field").hidden = this.roomChoice !== null;
    this.find(".primary-action-label").textContent = this.roomChoice
      ? "Join & Race"
      : "Create & Race";
  }
  /** Today's Daily Board; undefined from servers that predate it hides the banner. */
  setDaily(board: DailyBoard | undefined): void {
    this.dailyBoard = board;
    if (this.hidden) {
      this.dailyDirty = true;
      return;
    }
    this.daily.setBoard(board);
  }
  /** The driver name's Standings on every board: Medals, car unlocks and the Rival. */
  setStandings(standings: Standing[]): void {
    this.standingsList = standings;
    this.medal = bestMedal(standings);
    if (this.hidden) {
      this.standingsDirty = true;
      return;
    }
    this.paintLocks();
    this.paintMedals();
    this.renderBoard();
  }
  get standings(): Standing[] {
    return this.standingsList;
  }
  private standing(track: TrackSlug, difficulty: Difficulty): Standing | undefined {
    return this.standingsList.find((s) => s.track === track && s.difficulty === difficulty);
  }
  private paintLocks(): void {
    for (const card of this.root.querySelectorAll<HTMLElement>(".garage-card")) {
      const locked = this.lockedBy(card.dataset.variant as Variant) !== null;
      card.classList.toggle("locked", locked);
      const lock = card.querySelector<HTMLElement>(".garage-card-lock");
      if (lock) lock.hidden = !locked;
    }
    this.paintHero();
  }
  /** The race board's Medals, and the Medal each Difficulty earned on the race Track. */
  private paintMedals(): void {
    const times = medalTimes(this.track, this.difficulty);
    const bestMs = this.standing(this.track, this.difficulty)?.bestMs ?? null;
    this.find(".medal-field").hidden = times === null;
    this.find(".medal-best").innerHTML = times ? medalSummary(times, bestMs) : "";
    this.find(".medal-field .medal-targets").innerHTML = times ? medalTargets(times, bestMs) : "";
    for (const option of this.root.querySelectorAll<HTMLElement>(".diff-opt")) {
      const difficulty = option.dataset.diff as Difficulty;
      const boardTimes = medalTimes(this.track, difficulty);
      const medal =
        boardTimes && medalFor(boardTimes, this.standing(this.track, difficulty)?.bestMs ?? null);
      const slot = option.querySelector<HTMLElement>(".diff-medal")!;
      slot.dataset.medal = medal ?? "";
      slot.innerHTML = medal ? medalBadge(medal, "diff-medal-badge") : "";
    }
  }
  setLeaderboard(entries: LeaderboardEntry[]): void {
    this.entries = entries;
    if (this.hidden) {
      this.leaderboardDirty = true;
      this.scheduleIdleBoardFlush();
      return;
    }
    this.renderBoard();
  }
  private scheduleIdleBoardFlush(): void {
    if (this.cancelIdleBoard !== null) return;
    const flush = () => {
      this.cancelIdleBoard = null;
      if (!this.leaderboardDirty) return;
      this.leaderboardDirty = false;
      this.renderBoard();
    };
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(flush, { timeout: 500 });
      this.cancelIdleBoard = () => cancelIdleCallback(id);
    } else {
      const id = setTimeout(flush, 250);
      this.cancelIdleBoard = () => clearTimeout(id);
    }
  }
  getReferenceLap(): ReferenceLap | null {
    if (this.reference === undefined) this.reference = buildReferenceLap(policy);
    return this.reference;
  }
  /** The AI reference lap exists only for Sunset Ridge at Medium. */
  private aiEligible(): boolean {
    return this.track === "sunset-ridge" && this.difficulty === "medium";
  }
  private renderBoard(): void {
    this.reconcilePacer();
    this.paintBoard();
  }
  /** The next rung of the Rival ladder on the race board; it may sit outside the top 10. */
  private rival(): Standing["rival"] {
    return this.standing(this.track, this.difficulty)?.rival ?? null;
  }
  /**
   * Pacer eligibility is about the RACE the player is setting up, so it keys
   * off this.track / this.difficulty regardless of what the Records panel is
   * browsing.
   */
  private reconcilePacer(): void {
    this.eligible = this.entries.filter(
      (e) => e.hasReplay && e.track === this.track && e.difficulty === this.difficulty,
    );
    const pacer = this.pacer;
    if (pacer?.kind === "ai") {
      if (!this.aiEligible()) this.pacer = null;
    } else if (pacer) {
      const offered =
        pacer.track === this.track &&
        pacer.difficulty === this.difficulty &&
        (this.rival()?.name === pacer.name || this.eligible.some((e) => e.name === pacer.name));
      if (!offered) this.pacer = null;
    }
    // Painting the picker bakes the AI Record, which is too slow for startup.
    if (this.screen === "settings") this.paintPicker();
    else this.pickerStale = true;
  }
  private paintPicker(): void {
    this.pickerStale = false;
    const ai = this.aiEligible() ? this.getReferenceLap() : null;
    const rival = this.rival();
    // Values index this.eligible; the Rival is listed once, as the Rival.
    const choices = this.eligible
      .map((e, i) => ({ time: e.timeMs, value: String(i), name: e.name }))
      .filter((c) => c.name !== rival?.name);
    if (ai) choices.push({ time: ai.timeMs, value: "ai", name: "AI Record" });
    choices.sort((a, b) => a.time - b.time);
    paintHtml(
      this.picker,
      '<option value="-1">No Pacer — race alone</option>' +
        (rival
          ? `<option value="rival" class="pacer-opt-rival">⚑ Next rival: ${html(rival.name)} — ${formatMs(rival.timeMs)}</option>`
          : "") +
        choices
          .map(
            (c) =>
              `<option value="${c.value}"${c.value === "ai" ? ' class="pacer-opt-ai"' : ""}>⚑ ${html(c.name)} — ${formatMs(c.time)}</option>`,
          )
          .join(""),
    );
    this.picker.disabled = choices.length === 0 && !rival;
    const armed = this.pacer;
    this.picker.value = !armed
      ? "-1"
      : armed.kind === "ai"
        ? "ai"
        : armed.name === rival?.name
          ? "rival"
          : String(this.eligible.findIndex((e) => e.name === armed.name));
  }
  /** The visible Records list follows the board filters, not the race setup. */
  private paintBoard(): void {
    const { boardTrack, boardDifficulty } = this;
    const entries = this.entries.filter(
      (e) => e.track === boardTrack && e.difficulty === boardDifficulty,
    );
    this.check(".board-diff-opt", "boardDiff", boardDifficulty);
    this.find(".board-track-label").textContent = resolveTrack(boardTrack).name;
    for (const option of this.root.querySelectorAll<HTMLElement>(".board-track-opt")) {
      const active = option.dataset.boardTrack === boardTrack;
      option.classList.toggle("active", active);
      option.setAttribute("aria-selected", String(active));
    }
    this.find(".board-note-text").textContent =
      `Browsing only. Your race is still ${resolveTrack(this.track).name}, ${DIFFICULTY_LABELS[this.difficulty]}.`;
    this.find(".board-note").hidden =
      boardTrack === this.track && boardDifficulty === this.difficulty;
    this.find(".lb-empty-copy").textContent =
      `No laps yet on ${resolveTrack(boardTrack).name}, ${DIFFICULTY_LABELS[boardDifficulty]}.`;
    this.find(".lb-empty").hidden = entries.length > 0;
    const times = medalTimes(boardTrack, boardDifficulty);
    const targets = this.find(".board-medals");
    targets.hidden = times === null;
    paintHtml(targets, `${boardTrack}:${boardDifficulty}`, () =>
      times ? medalTargets(times) : "",
    );
    const badge = (timeMs: number): string => {
      const medal = times && medalFor(times, timeMs);
      return medal
        ? `<span class="lb-medal" data-medal="${medal}">${medalBadge(medal, "lb-medal-badge")}</span>`
        : '<span class="lb-medal"></span>';
    };
    // Badge gradients have fresh IDs on every render. Compare the entries before drawing them.
    paintHtml(this.find(".lb-list"), JSON.stringify(entries), () =>
      entries
        .map(
          (e) =>
            `<li><span class="lb-name">${html(e.name)}</span>${badge(e.timeMs)}<span class="lb-time">${formatMs(e.timeMs)}</span>${e.hasReplay ? `<button class="lb-replay" data-replay="${html(e.name)}" data-track="${e.track}" data-diff="${e.difficulty}" title="Watch replay" aria-label="Watch ${html(e.name)} replay">▶</button>` : ""}</li>`,
        )
        .join(""),
    );
    // The AI Record button plays the Sunset Ridge / Medium reference lap, so
    // it belongs to whatever the board is browsing, not to the race setup.
    this.find(".lb-ai-record").hidden = !(
      boardTrack === "sunset-ridge" && boardDifficulty === "medium"
    );
  }
  private choosePacer(): void {
    if (this.picker.value === "ai") {
      const lap = this.getReferenceLap();
      this.pacer =
        lap && this.aiEligible()
          ? {
              kind: "ai",
              name: "AI Record",
              track: this.track,
              difficulty: "medium",
              variant: "police",
              frames: lap.frames,
            }
          : null;
    } else {
      const name =
        this.picker.value === "rival"
          ? this.rival()?.name
          : this.eligible[Number(this.picker.value)]?.name;
      this.pacer = name
        ? { kind: "replay", name, track: this.track, difficulty: this.difficulty }
        : null;
    }
  }
  private flushDirty(): void {
    this.cancelIdleBoard?.();
    this.cancelIdleBoard = null;
    if (this.roomsDirty) {
      this.roomsDirty = false;
      this.paintRooms();
    }
    const needBoard = this.leaderboardDirty || this.standingsDirty;
    if (this.standingsDirty) {
      this.standingsDirty = false;
      this.paintLocks();
      this.paintMedals();
    }
    if (needBoard) {
      this.leaderboardDirty = false;
      this.renderBoard();
    }
    if (this.dailyDirty) {
      this.dailyDirty = false;
      this.daily.setBoard(this.dailyBoard);
    }
    if (this.soundDirty) {
      this.paintSound();
    }
  }
  show(): void {
    // Joining a room passes through here while the lobby is still up. Skip the
    // full garage redraw that the race would cover right away.
    if (!this.hidden) return;
    this.hidden = false;
    this.root.style.display = "";
    this.flushDirty();
    if (this.garagePrepared) {
      this.ensureGarageStage();
      if (this.screen === "track") this.ensureTrackStage();
    }
    this.paintGarageThumbnails();
  }
  hide(): void {
    this.hidden = true;
    this.root.style.display = "none";
    if (this.boardMenuOpen) this.toggleBoardTrackMenu(false);
    if (this.cancelPreviews?.()) {
      this.previewsStarted = false;
    }
    this.cancelPreviews = null;
    if (this.stage) {
      this.stage.dispose();
      this.stage = null;
    }
    if (this.trackStage) {
      this.trackStage.dispose();
      this.trackStage = null;
    }
  }
}
