/** Coalesces notifications; never re-enters a reconciliation already in flight. */
export class ReconcileScheduler {
  #running = false;
  #dirty = false;
  #closed = false;
  #failures = 0;
  #retry?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly reconcile: () => Promise<void>,
    private readonly onError?: (error: unknown) => void,
  ) {}

  request(): void {
    if (this.#closed) return;
    this.#dirty = true;
    if (this.#running || this.#retry) return;
    this.#failures = 0;
    this.#start();
  }

  #start(): void {
    if (this.#closed) return;
    this.#running = true;
    queueMicrotask(() => {
      void this.#drain();
    });
  }

  close(): void {
    this.#closed = true;
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = undefined;
  }

  async #drain(): Promise<void> {
    try {
      while (this.#dirty && !this.#closed) {
        this.#dirty = false;
        try {
          await this.reconcile();
          this.#failures = 0;
        } catch (error) {
          try {
            this.onError?.(error);
          } catch {
            /* Diagnostic sinks cannot prevent recovery. */
          }
          this.#dirty = true;
          if (!this.#closed && ++this.#failures <= 3) {
            const delay = 100 * 2 ** (this.#failures - 1) * (1 + Math.random() * 0.2);
            this.#retry = setTimeout(() => {
              this.#retry = undefined;
              this.#start();
            }, delay);
            this.#retry.unref?.();
          }
          // Exhaustion waits for a fresh request or the Manager recovery sweep.
          break;
        }
      }
    } finally {
      this.#running = false;
    }
  }
}
