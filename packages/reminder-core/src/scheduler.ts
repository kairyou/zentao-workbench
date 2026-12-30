export interface SchedulerClock {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

const SYSTEM_CLOCK: SchedulerClock = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
};

export class RefreshScheduler {
  readonly #run: () => Promise<void>;
  readonly #clock: SchedulerClock;
  #intervalMs: number;
  #timer?: ReturnType<typeof setTimeout>;
  #focusTimer?: ReturnType<typeof setTimeout>;
  #running = false;
  #pending = false;
  #disposed = false;

  constructor(
    run: () => Promise<void>,
    intervalMinutes = 60,
    clock: SchedulerClock = SYSTEM_CLOCK,
  ) {
    this.#run = run;
    this.#clock = clock;
    this.#intervalMs = normalizeInterval(intervalMinutes);
  }

  start(): void {
    if (this.#disposed) return;
    void this.trigger();
  }

  updateInterval(intervalMinutes: number): void {
    this.#intervalMs = normalizeInterval(intervalMinutes);
    this.#scheduleNext();
  }

  onFocus(): void {
    if (this.#disposed) return;
    if (this.#focusTimer) this.#clock.clearTimeout(this.#focusTimer);
    this.#focusTimer = this.#clock.setTimeout(() => {
      this.#focusTimer = undefined;
      void this.trigger();
    }, 1_000);
  }

  async trigger(): Promise<void> {
    if (this.#disposed) return;
    if (this.#running) {
      this.#pending = true;
      return;
    }
    this.#running = true;
    if (this.#timer) {
      this.#clock.clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    try {
      await this.#run();
    } finally {
      this.#running = false;
      if (this.#pending) {
        this.#pending = false;
        await this.trigger();
      } else {
        this.#scheduleNext();
      }
    }
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer) this.#clock.clearTimeout(this.#timer);
    if (this.#focusTimer) this.#clock.clearTimeout(this.#focusTimer);
    this.#timer = undefined;
    this.#focusTimer = undefined;
  }

  #scheduleNext(): void {
    if (this.#disposed || this.#running) return;
    if (this.#timer) this.#clock.clearTimeout(this.#timer);
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = undefined;
      void this.trigger();
    }, this.#intervalMs);
  }
}

function normalizeInterval(intervalMinutes: number): number {
  return Math.max(15, Number.isFinite(intervalMinutes) ? intervalMinutes : 60) * 60_000;
}
