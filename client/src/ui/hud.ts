import {
  CHECKPOINT_PENALTY_MS,
  COUNTDOWN_MS,
  MEDAL_LABELS,
  medalFor,
  nextMedal,
  trackBounds,
  trackPath,
  type Medal,
  type MedalTimes,
  type PlayerSnapshot,
  type RaceEntrant,
  type RaceFormat,
  type RaceState,
  type Track,
  type Variant,
} from "@racing/shared";
import type { RemotePosition } from "../game/remote";
import { displayKmh, escapeHtml, formatMs } from "../util";
import { medalBadge } from "./medal-art";
import { AWARD_MS, medalAward } from "./medal-award";

const DIAL_MAX_KMH = 200;
// The lap time redraws at most this often (20 Hz): every new string re-rasters the
// 48px digits, and nobody reads milliseconds at 60 Hz anyway.
const LAP_TIMER_STEP_MS = 50;
const PENALTY_FLASH_MS = 2500;

const penaltyText = (penaltyMs: number) => `+${penaltyMs / 1000}s penalty`;
const RIVAL_PROMPT_MS = 9000;
/** How long "GO!" stays up once the countdown ends. */
const GO_SHOWN_MS = 1000;

/** What the HUD's race controls ask the Room for. */
export interface RaceControls {
  start(format: RaceFormat): void;
  /** Watch the previous (-1) or next (1) car still racing. */
  cycle(step: 1 | -1): void;
}

/** The countdown overlay: whole seconds to GO, then "GO!" for a second; null otherwise. */
function countdownLabel(race: RaceState | null, serverNow: number): string | null {
  if (!race || race.phase === "results") return null;
  const toGo = race.goT - serverNow;
  // The clock trails the server's by the network delay, so it can read past a full countdown.
  if (toGo > 0) return String(Math.min(Math.ceil(toGo / 1000), COUNTDOWN_MS / 1000));
  return toGo > -GO_SHOWN_MS ? "GO!" : null;
}

/** A standings or results row's last column: laps while racing, the finish time, or how it ended. */
function entrantStatus(entrant: RaceEntrant, race: RaceState): string {
  if (entrant.status === "racing") return `L${entrant.laps}/${race.laps}`;
  if (entrant.status === "finished") return formatMs(entrant.finishMs);
  return race.format === "knockout" ? "OUT" : "DNF";
}

function entrantClass(entrant: RaceEntrant, myId: string): string {
  return [entrant.status, entrant.id === myId && "me", entrant.pacer && "pacer"]
    .filter(Boolean)
    .join(" ");
}

/** A car as the circuit map needs it: where it is. */
type MapCar = Pick<RemotePosition, "id" | "x" | "z">;

/** The stroke and scale share the same 260-degree sweep, from 0 to 200 km/h. */
const DIAL_ARC = "M35.65 154 A84 84 0 1 1 164.35 154";
const DIAL_TICKS = Array.from(
  { length: 41 },
  (_, i) =>
    `<path transform="rotate(${-130 + 6.5 * i} 100 100)" d="M100 6v${i % 4 === 0 ? 8 : 4}"/>`,
).join("");

/** A speaker that loses its sound waves for a cross while muted (CSS swaps them on aria-pressed). */
const MUTE_BUTTON = `<button class="hud-mute" aria-pressed="false" aria-label="Mute" title="Mute (M)"><svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6h2.5L8 3v10L4.5 10H2z" fill="currentColor"/><path class="hud-mute-waves" d="M10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6 6 0 0 1 0 9"/><path class="hud-mute-cross" d="M10.5 6l4 4M14.5 6l-4 4"/></svg></button>`;

/**
 * The circuit map's panel in map units (`--map-unit` in style.css), and the margin that keeps
 * the line's shadow and a marker running wide inside it.
 */
const MAP_WIDTH = 530;
const MAP_HEIGHT = 500;
const MAP_MARGIN = 35;

/** The circuit map: the whole Track, centred and as large as the panel allows. */
function circuitMap(track: Track): string {
  const { minX, maxX, minZ, maxZ } = trackBounds(track);
  const metresPerUnit = Math.max(
    (maxX - minX) / (MAP_WIDTH - 2 * MAP_MARGIN),
    (maxZ - minZ) / (MAP_HEIGHT - 2 * MAP_MARGIN),
  );
  const width = MAP_WIDTH * metresPerUnit;
  const height = MAP_HEIGHT * metresPerUnit;
  const left = (minX + maxX - width) / 2;
  const top = (minZ + maxZ - height) / 2;
  const path = trackPath(track, 12 * metresPerUnit);
  return `<div class="hud-map"><div class="hud-map-plot" style="--map-left:${left};--map-top:${top};--map-metres-per-unit:${metresPerUnit}"><svg viewBox="${left} ${top} ${width} ${height}" aria-label="Circuit map"><path class="hud-map-shadow" d="${path}"/><path d="${path}"/></svg><div class="hud-map-remotes"></div><i class="hud-map-dot hud-map-driver"></i></div><span>${escapeHtml(track.name.replace(" Circuit", ""))}</span></div>`;
}

/** A cached circuit-map marker and its last written whole-unit coordinates. */
interface MapDot {
  el: HTMLElement;
  x: number;
  z: number;
}

/**
 * Places a circuit-map marker, in whole metres (at most about a third of a pixel
 * on the full-size map). Comparing cached integer coordinates avoids style lookups and
 * writes entirely whenever the rounded position has not changed.
 */
function placeMapDot(dot: MapDot, x: number, z: number): void {
  const mx = Math.round(x),
    mz = Math.round(z);
  if (mx !== dot.x) {
    dot.x = mx;
    dot.el.style.setProperty("--x", String(mx));
  }
  if (mz !== dot.z) {
    dot.z = mz;
    dot.el.style.setProperty("--z", String(mz));
  }
}

function setText(element: HTMLElement, value: string): void {
  if (element.textContent !== value) element.textContent = value;
}

export class Hud {
  private readonly root = document.createElement("div");
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly lapEl: HTMLElement;
  private readonly cpEl: HTMLElement;
  private readonly checkpointBarFillEl: HTMLElement;
  private readonly curLapEl: HTMLElement;
  private readonly lastLapEl: HTMLElement;
  private readonly bestLapEl: HTMLElement;
  private readonly standingsEl: HTMLElement;
  private readonly standingsBodyEl: HTMLElement;
  private readonly raceStandingsEl: HTMLElement;
  private readonly raceStandingsTitleEl: HTMLElement;
  private readonly raceStandingsBodyEl: HTMLElement;
  private readonly racePositionEl: HTMLElement;
  private readonly raceCountdownEl: HTMLElement;
  private readonly raceResultsEl: HTMLElement;
  private readonly raceResultsTitleEl: HTMLElement;
  private readonly raceResultsListEl: HTMLElement;
  private readonly raceResultsReturnEl: HTMLElement;
  private readonly speedValueEl: HTMLElement;
  private readonly speedDialFillEl: SVGPathElement;
  private readonly startRaceBtn: HTMLElement;
  private readonly startKnockoutBtn: HTMLElement;
  private readonly respawnBtn: HTMLButtonElement | null;
  private readonly muteBtn: HTMLButtonElement | null;
  private readonly offtrackWarnEl: HTMLElement;
  private readonly cpMissWarnEl: HTMLElement;
  private readonly cpMissSpanEl: HTMLElement;
  private readonly spectatorBannerEl: HTMLElement;
  private readonly spectatorTargetEl: HTMLElement;
  private readonly pacerChipEl: HTMLElement;
  private readonly pacerChipNameEl: HTMLElement;
  private readonly pacerChipDismissBtn: HTMLButtonElement;
  private readonly medalChipEl: HTMLElement;
  private readonly medalBadgeEl: HTMLElement;
  private readonly medalLabelEl: HTMLElement;
  private readonly medalTimeEl: HTMLElement;
  private readonly medalAwardSlotEl: HTMLElement;
  private readonly toastsEl: HTMLElement;
  private readonly mapDriverDot: MapDot | null;
  private readonly mapRemotesEl: HTMLElement | null;
  private standings = "";
  private race: RaceState | null = null;
  private raceRows = "";
  private resultRows = "";
  /** While the driver is an entrant, the lap of the race they are on, over the session's lap count. */
  private raceLap: string | null = null;
  private lastKmh = 0;
  private dial = "0 100";
  private lapShown: number | null = null;
  private checkpointFill = "";
  private offTrack = false;
  private driverShown = true;
  private respawnEnabled = true;
  private muted: boolean | null = null;
  private spectating: string | null = null;
  private lastCountdown: string | null = null;
  private lastReturnSec = -1;
  private lastProgressLaps = -1;
  private lastProgressCp = -1;
  private lastProgressLastMs: number | null | undefined;
  private lastProgressBestMs: number | null | undefined;
  private penaltyTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly remoteDots = new Map<string, MapDot>();
  private readonly seenRemotes = new Set<string>();
  private medalKey = "";
  private rivalPrompt: {
    element: HTMLElement;
    race: () => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  constructor(
    parent: HTMLElement,
    roomName: string,
    onLeave: () => void,
    private readonly checkpointCount: number,
    onRespawn?: () => void,
    track?: Track,
    race?: RaceControls,
    onToggleMute?: () => void,
  ) {
    this.root.className = "hud";
    this.root.innerHTML = `<div class="hud-panel hud-top-left"><div class="hud-room">${escapeHtml(roomName)}</div><div class="hud-progress"><div class="hud-lap">LAP 0</div><div class="hud-cp">CP 0/${checkpointCount}</div></div><div class="hud-checkpoint-bar" style="--gates:${checkpointCount}"><i></i></div><div class="race-position" hidden></div><div class="hud-medal" hidden><span class="hud-medal-badge"></span><span class="hud-medal-text"><span class="hud-medal-label"></span> <b class="hud-medal-time"></b></span></div><div class="pacer-chip"><span class="pacer-chip-label">PACER</span><span class="pacer-chip-name"></span><button class="pacer-chip-dismiss" title="Dismiss Pacer" aria-label="Dismiss Pacer">✕</button></div></div>
    <div class="hud-panel hud-timer"><div class="hud-timer-label">LAP TIME</div><div class="hud-cur-lap">--:--.---</div><div class="hud-lap-small"><span>LAST <b class="hud-last">--:--.---</b></span><span>BEST <b class="hud-best">--:--.---</b></span></div></div>
    <div class="hud-panel hud-standings"><h3>BEST LAPS</h3><table><tbody></tbody></table></div>
    <div class="hud-panel race-standings" hidden><h3>RACE</h3><table><tbody></tbody></table></div>
    <div class="hud-panel hud-speed"><svg class="speed-dial speed-dial-bg" viewBox="0 0 200 200" aria-hidden="true"><g class="speed-dial-ticks">${DIAL_TICKS}</g><path class="speed-dial-track" d="${DIAL_ARC}"/></svg><svg class="speed-dial speed-dial-fg" viewBox="0 0 200 200" aria-hidden="true"><path class="speed-dial-fill" d="${DIAL_ARC}" pathLength="100"/></svg><span class="speed-value">0</span><span class="speed-unit">KM/H</span></div>
    ${track ? circuitMap(track) : ""}
    <div class="hud-actions"><button class="hud-leave">Leave race</button>${onRespawn ? '<button class="hud-respawn">Respawn</button>' : ""}<button class="hud-start-race">Start race</button><button class="hud-start-knockout">Start knockout</button>${onToggleMute ? MUTE_BUTTON : ""}</div>
    <div class="offtrack-warn">OFF TRACK</div><div class="cp-miss-warn">CHECKPOINT MISSED<span>${penaltyText(CHECKPOINT_PENALTY_MS)}</span></div>
    <div class="race-countdown"></div>
    <div class="spectator-banner"><button class="spectator-prev" aria-label="Previous car">‹</button><div class="spectator-info"><span class="spectator-label">SPECTATING</span><span class="spectator-target"></span></div><button class="spectator-next" aria-label="Next car">›</button></div>
    <div class="race-results"><h2></h2><ol class="race-results-list"></ol><div class="race-results-return"></div></div>
    <div class="hud-notices">
      <div class="medal-award-slot" aria-live="polite"></div>
      <div class="toasts" role="status" aria-live="polite"></div>
    </div>`;
    parent.append(this.root);
    const find = <T extends Element = HTMLElement>(selector: string): T =>
      this.root.querySelector<T>(selector)!;
    this.lapEl = find(".hud-lap");
    this.cpEl = find(".hud-cp");
    this.checkpointBarFillEl = find(".hud-checkpoint-bar i");
    this.curLapEl = find(".hud-cur-lap");
    this.lastLapEl = find(".hud-last");
    this.bestLapEl = find(".hud-best");
    this.standingsEl = find(".hud-standings");
    this.standingsBodyEl = find(".hud-standings tbody");
    this.raceStandingsEl = find(".race-standings");
    this.raceStandingsTitleEl = find(".race-standings h3");
    this.raceStandingsBodyEl = find(".race-standings tbody");
    this.racePositionEl = find(".race-position");
    this.raceCountdownEl = find(".race-countdown");
    this.raceResultsEl = find(".race-results");
    this.raceResultsTitleEl = find(".race-results h2");
    this.raceResultsListEl = find(".race-results-list");
    this.raceResultsReturnEl = find(".race-results-return");
    this.speedValueEl = find(".speed-value");
    this.speedDialFillEl = find<SVGPathElement>(".speed-dial-fill");
    this.startRaceBtn = find(".hud-start-race");
    this.startKnockoutBtn = find(".hud-start-knockout");
    this.respawnBtn = this.root.querySelector<HTMLButtonElement>(".hud-respawn");
    this.muteBtn = this.root.querySelector<HTMLButtonElement>(".hud-mute");
    this.offtrackWarnEl = find(".offtrack-warn");
    this.cpMissWarnEl = find(".cp-miss-warn");
    this.cpMissSpanEl = find(".cp-miss-warn span");
    this.spectatorBannerEl = find(".spectator-banner");
    this.spectatorTargetEl = find(".spectator-target");
    this.pacerChipEl = find(".pacer-chip");
    this.pacerChipNameEl = find(".pacer-chip-name");
    this.pacerChipDismissBtn = find<HTMLButtonElement>(".pacer-chip-dismiss");
    this.medalChipEl = find(".hud-medal");
    this.medalBadgeEl = find(".hud-medal-badge");
    this.medalLabelEl = find(".hud-medal-label");
    this.medalTimeEl = find(".hud-medal-time");
    this.medalAwardSlotEl = find(".medal-award-slot");
    this.toastsEl = find(".toasts");
    const driverEl = this.root.querySelector<HTMLElement>(".hud-map-driver");
    this.mapDriverDot = driverEl ? { el: driverEl, x: Number.NaN, z: Number.NaN } : null;
    this.mapRemotesEl = this.root.querySelector<HTMLElement>(".hud-map-remotes");
    find<HTMLButtonElement>(".hud-leave").onclick = onLeave;
    if (this.respawnBtn && onRespawn) this.respawnBtn.onclick = onRespawn;
    if (this.muteBtn && onToggleMute) this.muteBtn.onclick = onToggleMute;
    if (race) {
      this.startRaceBtn.onclick = () => race.start("race");
      this.startKnockoutBtn.onclick = () => race.start("knockout");
      find<HTMLButtonElement>(".spectator-prev").onclick = () => race.cycle(-1);
      find<HTMLButtonElement>(".spectator-next").onclick = () => race.cycle(1);
    }
    if (track && this.mapDriverDot)
      placeMapDot(this.mapDriverDot, track.samples[0].x, track.samples[0].z);
  }
  setSpeed(speed: number): void {
    const kmh = displayKmh(speed);
    if (kmh === this.lastKmh) return;
    this.lastKmh = kmh;
    this.speedValueEl.textContent = String(kmh);
    const dial = `${Math.min(100, (kmh / DIAL_MAX_KMH) * 100)} 100`;
    if (dial === this.dial) return;
    this.dial = dial;
    this.speedDialFillEl.style.strokeDasharray = dial;
  }
  setPosition(x: number, z: number): void {
    if (this.mapDriverDot) placeMapDot(this.mapDriverDot, x, z);
  }
  /** The local driver's circuit-map marker; a Spectator has no car to mark. */
  setDriverShown(shown: boolean): void {
    if (shown === this.driverShown) return;
    this.driverShown = shown;
    if (this.mapDriverDot) this.mapDriverDot.el.hidden = !shown;
  }
  /** Mirror the other drivers in the room, and a race's grid Pacers, onto the circuit map. */
  setRemotePositions(positions: readonly MapCar[], pacers: readonly MapCar[] = []): void {
    const group = this.mapRemotesEl;
    if (!group) return;
    if (positions.length === 0 && pacers.length === 0 && this.remoteDots.size === 0) return;
    this.seenRemotes.clear();
    this.placeRemoteList(group, positions, "hud-map-dot hud-map-remote");
    this.placeRemoteList(group, pacers, "hud-map-dot hud-map-remote hud-map-pacer");
    for (const [id, dot] of this.remoteDots) {
      if (this.seenRemotes.has(id)) continue;
      dot.el.remove();
      this.remoteDots.delete(id);
    }
  }
  private placeRemoteList(group: HTMLElement, list: readonly MapCar[], className: string): void {
    for (let i = 0; i < list.length; i++) {
      const { id, x, z } = list[i];
      this.seenRemotes.add(id);
      let dot = this.remoteDots.get(id);
      if (!dot) {
        const el = document.createElement("i");
        el.className = className;
        dot = { el, x: Number.NaN, z: Number.NaN };
        this.remoteDots.set(id, dot);
        group.append(el);
      }
      placeMapDot(dot, x, z);
    }
  }
  setCurrentLap(time: number | null): void {
    const shown = this.lapShown;
    if (time === null && shown === null) return;
    // A reset (respawn, new lap) or a cleared clock shows at once; ticking waits a step.
    if (time !== null && shown !== null && time >= shown && time - shown < LAP_TIMER_STEP_MS)
      return;
    this.lapShown = time;
    setText(this.curLapEl, formatMs(time));
  }
  /** Shows whether sound is muted on the Mute toggle, when the HUD has one. */
  setMuted(muted: boolean): void {
    if (muted === this.muted) return;
    this.muted = muted;
    this.muteBtn?.setAttribute("aria-pressed", String(muted));
  }
  setOffTrack(off: boolean): void {
    if (off === this.offTrack) return;
    this.offTrack = off;
    this.offtrackWarnEl.classList.toggle("visible", off);
  }
  /** Briefly flags Checkpoint Penalties the lap just collected. */
  flashCheckpointPenalty(penaltyMs: number): void {
    setText(this.cpMissSpanEl, penaltyText(penaltyMs));
    this.cpMissWarnEl.classList.add("visible");
    clearTimeout(this.penaltyTimer);
    this.penaltyTimer = setTimeout(
      () => this.cpMissWarnEl.classList.remove("visible"),
      PENALTY_FLASH_MS,
    );
  }
  setMyProgress(player: PlayerSnapshot): void {
    if (this.raceLap !== null) {
      setText(this.lapEl, this.raceLap);
      this.lastProgressLaps = -1;
    } else if (player.laps !== this.lastProgressLaps) {
      this.lastProgressLaps = player.laps;
      setText(this.lapEl, `LAP ${player.laps}`);
    }
    if (player.nextCheckpoint !== this.lastProgressCp) {
      this.lastProgressCp = player.nextCheckpoint;
      setText(this.cpEl, `CP ${player.nextCheckpoint}/${this.checkpointCount}`);
      // Scaling, not resizing, keeps the fill's 0.3s ease on the compositor
      // instead of forcing a layout on every frame of each checkpoint's animation.
      const fill = `scaleX(${Math.min(1, player.nextCheckpoint / this.checkpointCount)})`;
      if (fill !== this.checkpointFill) {
        this.checkpointFill = fill;
        this.checkpointBarFillEl.style.transform = fill;
      }
    }
    if (player.lastLapMs !== this.lastProgressLastMs) {
      this.lastProgressLastMs = player.lastLapMs;
      setText(this.lastLapEl, formatMs(player.lastLapMs));
    }
    if (player.bestLapMs !== this.lastProgressBestMs) {
      this.lastProgressBestMs = player.bestLapMs;
      setText(this.bestLapEl, formatMs(player.bestLapMs));
    }
  }
  setStandings(players: PlayerSnapshot[], id: string): void {
    const sorted = [...players].sort(
      (a, b) =>
        (a.bestLapMs ?? Infinity) - (b.bestLapMs ?? Infinity) || a.name.localeCompare(b.name),
    );
    const markup = sorted
      .map(
        (p, i) =>
          `<tr class="${p.id === id ? "me" : ""}"><td>${i + 1}</td><td>${escapeHtml(p.name)}</td><td class="st-time">${formatMs(p.bestLapMs)}</td><td class="st-time">L${p.laps}</td></tr>`,
      )
      .join("");
    if (markup === this.standings) return;
    this.standings = markup;
    this.standingsBodyEl.innerHTML = markup;
  }
  /** Show the Room's race as the driver `myId` sees it; null returns the HUD to free driving. */
  setRace(race: RaceState | null, myId: string): void {
    this.race = race;
    if (race?.phase !== "results") this.lastReturnSec = -1;
    const startable = !race || race.phase === "results";
    if (this.startRaceBtn.hidden !== !startable) this.startRaceBtn.hidden = !startable;
    if (this.startKnockoutBtn.hidden !== !startable) this.startKnockoutBtn.hidden = !startable;
    const hideStandings = race !== null;
    if (this.standingsEl.hidden !== hideStandings) this.standingsEl.hidden = hideStandings;
    // The results screen shows the same order, final.
    const hideRaceStandings = race === null || race.phase === "results";
    if (this.raceStandingsEl.hidden !== hideRaceStandings)
      this.raceStandingsEl.hidden = hideRaceStandings;
    this.raceResultsEl.classList.toggle("visible", race?.phase === "results");
    const index = race ? race.entrants.findIndex((e) => e.id === myId) : -1;
    const me = race && index >= 0 ? race.entrants[index] : null;
    const position =
      race && me?.status === "racing" ? `P${index + 1}/${race.entrants.length}` : null;
    if (this.racePositionEl.hidden !== (position === null))
      this.racePositionEl.hidden = position === null;
    if (position) setText(this.racePositionEl, position);
    this.raceLap = race && me ? `LAP ${Math.min(me.laps + 1, race.laps)}/${race.laps}` : null;
    if (this.raceLap) {
      this.lastProgressLaps = -1;
      setText(this.lapEl, this.raceLap);
    }
    if (race) this.setClassification(race, myId);
  }
  /** The race's order: live standings, and the results screen once it is over. */
  private setClassification(race: RaceState, myId: string): void {
    const title = race.format === "knockout" ? "KNOCKOUT" : "RACE";
    setText(this.raceStandingsTitleEl, title);
    const rows = race.entrants
      .map(
        (e, i) =>
          `<tr class="${entrantClass(e, myId)}"><td class="rs-pos">${i + 1}</td><td class="rs-name">${escapeHtml(e.name)}</td><td class="rs-status">${entrantStatus(e, race)}</td></tr>`,
      )
      .join("");
    if (rows !== this.raceRows) {
      this.raceRows = rows;
      this.raceStandingsBodyEl.innerHTML = rows;
    }
    if (race.phase !== "results") return;
    setText(this.raceResultsTitleEl, `${title} RESULTS`);
    const results = race.entrants
      .map(
        (e, i) =>
          `<li class="${entrantClass(e, myId)}"><span class="rr-pos">${i + 1}</span><span class="rr-name">${escapeHtml(e.name)}</span><span class="rr-time">${entrantStatus(e, race)}</span></li>`,
      )
      .join("");
    if (results !== this.resultRows) {
      this.resultRows = results;
      this.raceResultsListEl.innerHTML = results;
    }
  }
  /** Per frame: the countdown to GO, and the results screen's wait for free driving, at server time `serverNow`. */
  setRaceClock(serverNow: number): void {
    const race = this.race;
    if (!race) {
      if (this.lastCountdown !== null) {
        this.lastCountdown = null;
        this.raceCountdownEl.classList.remove("visible");
      }
      return;
    }
    const label = countdownLabel(race, serverNow);
    if (label !== this.lastCountdown) {
      this.lastCountdown = label;
      this.raceCountdownEl.classList.toggle("visible", label !== null);
      if (label !== null) this.raceCountdownEl.textContent = label;
    }
    if (race.phase === "results" && race.deadlineT !== undefined) {
      const sec = Math.max(0, Math.ceil((race.deadlineT - serverNow) / 1000));
      if (sec !== this.lastReturnSec) {
        this.lastReturnSec = sec;
        this.raceResultsReturnEl.textContent = `Free driving in ${sec}s`;
      }
    }
  }
  /** The Spectator banner, naming the car being watched; null hides it. */
  setSpectating(target: string | null): void {
    if (target === this.spectating) return;
    this.spectating = target;
    this.spectatorBannerEl.classList.toggle("visible", target !== null);
    if (target !== null) this.spectatorTargetEl.textContent = target;
  }
  /** Respawn is off while the car waits on the grid for GO, and for a Spectator. */
  setRespawnEnabled(enabled: boolean): void {
    if (enabled === this.respawnEnabled) return;
    this.respawnEnabled = enabled;
    if (this.respawnBtn) this.respawnBtn.disabled = !enabled;
  }
  showPacerChip(onDismiss: () => void, name = ""): void {
    this.pacerChipDismissBtn.onclick = onDismiss;
    setText(this.pacerChipNameEl, name);
    this.pacerChipEl.classList.add("visible");
  }
  hidePacerChip(): void {
    this.pacerChipEl.classList.remove("visible");
  }
  /** The Medal this board's persisted best earned (or an empty slot) and the next target. */
  setMedal(times: MedalTimes | null, bestMs: number | null): void {
    if (this.medalChipEl.hidden !== (times === null)) this.medalChipEl.hidden = times === null;
    if (!times) return;
    const earned = medalFor(times, bestMs),
      next = nextMedal(times, bestMs);
    const key = `${earned}:${next}:${next ? times[next] : bestMs}`;
    if (key === this.medalKey) return;
    this.medalKey = key;
    this.medalChipEl.dataset.medal = earned ?? "none";
    this.medalChipEl.dataset.next = next ?? "none";
    this.medalBadgeEl.innerHTML = earned
      ? medalBadge(earned)
      : next
        ? medalBadge(next, "", { empty: true })
        : "";
    setText(
      this.medalLabelEl,
      next ? `NEXT · ${MEDAL_LABELS[next].toUpperCase()}` : "AUTHOR EARNED",
    );
    setText(this.medalTimeEl, formatMs(next ? times[next] : bestMs));
  }
  /** Celebrate a better Medal; a later award replaces this one. */
  awardMedal(medal: Medal, lapMs: number, unlocked: readonly Variant[]): void {
    const award = medalAward(medal, lapMs, unlocked);
    this.medalAwardSlotEl.replaceChildren(award);
    this.later(AWARD_MS, () => award.remove());
  }
  /** Offer the next Rival as the Pacer until it times out, is replaced or is accepted. */
  showRivalPrompt(name: string, timeMs: number, onRace: () => void): void {
    this.hideRivalPrompt();
    const element = document.createElement("div");
    element.className = "toast rival-prompt";
    element.innerHTML = `<span>NEXT RIVAL · <b>${escapeHtml(name)}</b> · ${formatMs(timeMs)}</span><button type="button" class="rival-prompt-race">Race rival<kbd>N</kbd></button>`;
    const race = () => {
      this.hideRivalPrompt();
      onRace();
    };
    element.querySelector("button")!.onclick = race;
    this.toastsEl.append(element);
    this.rivalPrompt = {
      element,
      race,
      timer: this.later(RIVAL_PROMPT_MS, () => this.hideRivalPrompt()),
    };
  }
  /** The prompt's keyboard shortcut: race the offered Rival, if one is on offer. */
  acceptRivalPrompt(): void {
    this.rivalPrompt?.race();
  }
  hideRivalPrompt(): void {
    if (!this.rivalPrompt) return;
    clearTimeout(this.rivalPrompt.timer);
    this.timers.delete(this.rivalPrompt.timer);
    this.rivalPrompt.element.remove();
    this.rivalPrompt = null;
  }
  toast(message: string, record = false): void {
    const item = document.createElement("div");
    item.className = record ? "toast record" : "toast";
    item.textContent = message;
    this.toastsEl.append(item);
    this.later(3800, () => item.remove());
  }
  private later(ms: number, task: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      task();
    }, ms);
    this.timers.add(timer);
    return timer;
  }
  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    clearTimeout(this.penaltyTimer);
    this.root.remove();
  }
}
