import { VARIANT_LABELS, type Variant } from "@racing/shared";
import type { ModelLoadProgress } from "../game/models";
import type { SceneBundle } from "../game/scene";
import { IntroFlight } from "../game/intro-flight";
import { CHEAP_RENDER } from "../game/quality";

/** Holds the Lobby inert until the driver chooses the Garage or takes the wheel. */
export class LoadingScreen {
  private readonly element = document.createElement("section");
  private readonly status: HTMLElement;
  private readonly meter: HTMLProgressElement;
  private readonly amount: HTMLElement;
  private readonly lobby: HTMLElement | null;
  private readonly drive: HTMLButtonElement;
  private readonly garage: HTMLButtonElement;
  private flight: IntroFlight | null = null;
  private closed = false;
  private readonly motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");

  constructor(
    host: HTMLElement,
    private readonly onClose?: () => void,
  ) {
    this.lobby = host.querySelector(".lobby");
    if (this.lobby) this.lobby.inert = true;
    this.element.className = "game-loading";
    this.element.setAttribute("aria-label", "Loading Sunset Ridge");
    this.element.innerHTML = `
      <div class="intro-world" aria-hidden="true"></div>
      <div class="loading-landscape" aria-hidden="true"></div>
      <div class="loading-shade" aria-hidden="true"></div>
      <div class="intro-bug" aria-hidden="true"><img src="${import.meta.env.BASE_URL}favicon.svg" width="56" height="48" alt=""/></div>
      <div class="intro-copy">
        <h1 class="intro-title">Sunset<br>Ridge<span>Racing</span></h1>
        <div class="intro-actions" hidden>
          <button type="button" class="intro-drive" disabled><span>Drive now</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h17m-7-7 7 7-7 7"/></svg></button>
          <button type="button" class="intro-garage"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 21V7l10-4 10 4v14M6 21V10h12v11M6 14h12M6 18h12"/></svg> Garage</button>
        </div>
      </div>
      <div class="loading-footer">
        <div class="loading-activity">
          <div class="loading-status-row"><span class="loading-status" role="status" aria-live="polite">Loading your garage</span><span class="loading-amount" aria-hidden="true"></span></div>
          <progress class="loading-meter" aria-label="Garage model download"></progress>
          <div class="loading-error-actions" hidden><button type="button" data-loading-retry>Try again</button><button type="button" data-loading-continue>Continue without 3D</button></div>
        </div>
        <button type="button" class="intro-skip" hidden>Skip intro <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 5 10 7-10 7V5Zm14 0v14"/></svg></button>
        <div class="intro-setup" hidden><strong></strong> <span></span></div>
      </div>`;
    this.status = this.element.querySelector(".loading-status")!;
    this.meter = this.element.querySelector("progress")!;
    this.amount = this.element.querySelector(".loading-amount")!;
    this.drive = this.element.querySelector(".intro-drive")!;
    this.garage = this.element.querySelector(".intro-garage")!;
    this.garage.onclick = () => this.dismiss();
    this.element.querySelector<HTMLButtonElement>("[data-loading-retry]")!.onclick = () =>
      location.reload();
    this.element.querySelector<HTMLButtonElement>("[data-loading-continue]")!.onclick = () =>
      this.dismiss();
    host.append(this.element);
  }

  update(progress: ModelLoadProgress): void {
    if (this.closed) return;
    if (progress.phase === "error") {
      this.fail("The garage could not download. Check your connection and try again.");
      return;
    }
    this.status.textContent =
      progress.phase === "loading" ? "Loading your garage" : "Opening the garage";
    if (progress.phase === "loading" && progress.total > 0) {
      this.meter.max = progress.total;
      this.meter.value = progress.loaded;
      this.amount.textContent = `${Math.min(100, Math.floor((progress.loaded / progress.total) * 100))}%`;
    } else {
      this.meter.removeAttribute("value");
      this.amount.textContent = "";
    }
  }

  fail(message: string): void {
    this.status.textContent = message;
    this.element.dataset.state = "error";
    this.meter.hidden = true;
    this.amount.textContent = "";
    this.element.querySelector<HTMLElement>(".loading-error-actions")!.hidden = false;
  }

  play(variant: Variant, drive: () => void): void {
    if (CHEAP_RENDER || !this.motion || this.motion.matches || this.closed) {
      this.dismiss();
      return;
    }
    const skip = this.element.querySelector<HTMLButtonElement>(".intro-skip")!;
    const setup = this.element.querySelector<HTMLElement>(".intro-setup")!;
    const land = () => {
      const focused = document.activeElement === skip;
      skip.hidden = true;
      this.element.dataset.state = "grid";
      this.element.querySelector<HTMLElement>(".intro-actions")!.hidden = false;
      setup.hidden = false;
      setup.querySelector("strong")!.textContent = VARIANT_LABELS[variant];
      setup.querySelector("span")!.textContent = "Sunset Ridge Circuit";
      if (focused) (this.drive.disabled ? this.garage : this.drive).focus();
    };
    try {
      this.flight = new IntroFlight(
        this.element.querySelector(".intro-world")!,
        variant,
        land,
        () => this.dismiss(),
      );
    } catch (error) {
      console.warn("Circuit flyover unavailable", error);
      this.dismiss();
      return;
    }
    this.element.setAttribute("aria-label", "Sunset Ridge Racing");
    this.element.dataset.state = "flying";
    this.element.querySelector<HTMLElement>(".loading-activity")!.hidden = true;
    skip.hidden = false;
    skip.onclick = () => this.flight?.skip();
    this.drive.onclick = drive;
    window.addEventListener("keydown", this.key);
    this.motion.addEventListener("change", this.reducedMotion);
  }

  setConnection(connected: boolean, joining: boolean): void {
    this.garage.disabled = joining;
    this.drive.disabled = !connected || joining;
    this.drive.querySelector("span")!.textContent = joining
      ? "Joining…"
      : connected
        ? "Drive now"
        : "Offline";
  }

  private key = (event: KeyboardEvent): void => {
    if (event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      if (this.element.dataset.state === "flying") this.flight?.skip();
      else this.garage.click();
    } else if (
      (event.key === "Enter" || event.key === " ") &&
      !(event.target instanceof HTMLButtonElement)
    ) {
      event.preventDefault();
      if (this.element.dataset.state === "flying") this.flight?.skip();
      else this.drive.click();
    }
  };

  private reducedMotion = (event: MediaQueryListEvent): void => {
    if (event.matches && this.element.dataset.state === "flying") this.flight?.skip();
  };

  /** Transfer the live circuit only after the server accepts the new Room. */
  takeWorld(): SceneBundle | undefined {
    if (!this.flight) return undefined;
    const world = this.flight.takeWorld();
    this.flight = null;
    this.dismiss();
    return world;
  }

  dismiss(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
    window.removeEventListener("keydown", this.key);
    this.motion?.removeEventListener("change", this.reducedMotion);
    if (!this.flight && this.lobby) this.lobby.inert = false;
    this.element.setAttribute("aria-hidden", "true");
    this.element.inert = true;
    this.element.classList.add("is-ready");
    // A timeout also removes the overlay when transitions are disabled.
    window.setTimeout(() => {
      this.flight?.dispose();
      if (this.flight && this.lobby) this.lobby.inert = false;
      this.element.remove();
    }, 320);
  }
}
