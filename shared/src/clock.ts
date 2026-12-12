/** How long a message stays a candidate for the least-delayed one. */
const WINDOW_MS = 5_000;
/** Bounds memory against a sender whose clock runs backwards (power of two for masking). */
const MAX_CANDIDATES = 256;
const CAPACITY_MASK = MAX_CANDIDATES - 1;

/**
 * Relates a sender's clock to the receiver's from one-way timestamped messages.
 * Each message's `receivedAt − sentAt` is the clock difference plus its transit
 * delay. The smallest over a sliding window is the least-delayed message, so
 * delay spikes and bunched deliveries never leak in, while the window lets the
 * estimate follow clock drift and route changes. What remains is a constant
 * bias, the minimum transit delay, which a fixed interpolation delay absorbs.
 */
export class ClockOffset {
  /** Ring buffer of window-minimum candidates: in arrival order, offsets strictly rising. */
  private readonly at = new Float64Array(MAX_CANDIDATES);
  private readonly offsets = new Float64Array(MAX_CANDIDATES);
  private head = 0;
  private count = 0;

  observe(sentAt: number, receivedAt: number): void {
    const offset = receivedAt - sentAt;
    const at = this.at;
    const offsets = this.offsets;
    let head = this.head;
    let count = this.count;

    // A later message at least as fast outlasts an earlier one in the window,
    // so the earlier one can never be the minimum again.
    while (count > 0 && offsets[(head + count - 1) & CAPACITY_MASK] >= offset) {
      count--;
    }

    if (count === MAX_CANDIDATES) {
      head = (head + 1) & CAPACITY_MASK;
      count--;
    }

    const tail = (head + count) & CAPACITY_MASK;
    at[tail] = receivedAt;
    offsets[tail] = offset;
    count++;

    const cutoff = receivedAt - WINDOW_MS;
    while (count > 0 && at[head] <= cutoff) {
      head = (head + 1) & CAPACITY_MASK;
      count--;
    }

    this.head = head;
    this.count = count;
  }

  /**
   * Receiver clock minus sender clock, including the least transit delay; null
   * before any message. A sender timestamp plus this is never after its arrival.
   */
  get offset(): number | null {
    return this.count > 0 ? this.offsets[this.head] : null;
  }
}
