export type EffectDisposer = () => void | Promise<void>;
export type EffectSetup = (signal: AbortSignal) => void | EffectDisposer | Promise<void | EffectDisposer>;

export interface EffectScopeOptions {
  name: string;
  signal?: AbortSignal;
  controller?: AbortController;
  /** Bounds waiting, not the cleanup work itself. Omit for unbounded waiting. */
  cleanupTimeoutMs?: number;
}

export interface EffectCleanupFailure {
  scope: string;
  label?: string;
  error: unknown;
}

export type EffectScopeState = 'open' | 'closing' | 'closed';

export class EffectScopeClosedError extends Error {
  constructor(readonly scope: string) {
    super(`Effect scope is no longer mutable: ${scope}`);
    this.name = 'EffectScopeClosedError';
  }
}

export class EffectScopeCleanupError extends AggregateError {
  readonly failures: readonly EffectCleanupFailure[];

  constructor(failures: readonly EffectCleanupFailure[]) {
    const scope = failures[0]?.scope ?? 'unknown';
    super(
      failures.map((failure) => failure.error),
      `Effect scope cleanup failed for ${scope}: ${failures.length} disposer failure${failures.length === 1 ? '' : 's'}`,
    );
    this.name = 'EffectScopeCleanupError';
    this.failures = failures;
  }
}

interface OwnedEffect {
  dispose: EffectDisposer;
  label?: string;
}

/** Owns context-registered effects for one runtime scope. */
export class EffectScope {
  readonly name: string;
  readonly signal: AbortSignal;

  readonly #controller: AbortController;
  readonly #children = new Set<EffectScope>();
  readonly #effects = new Set<OwnedEffect>();
  readonly #parentSignal?: AbortSignal;
  readonly #onParentAbort: () => void;
  readonly #cleanupTimeoutMs?: number;
  #owner?: EffectScope;
  #state: EffectScopeState = 'open';
  #closePromise?: Promise<void>;

  constructor(options: EffectScopeOptions | string) {
    const normalized = typeof options === 'string' ? { name: options } : options;
    if (normalized.cleanupTimeoutMs !== undefined && (!Number.isFinite(normalized.cleanupTimeoutMs) || normalized.cleanupTimeoutMs <= 0)) {
      throw new Error('cleanupTimeoutMs must be positive');
    }
    this.#cleanupTimeoutMs = normalized.cleanupTimeoutMs;
    this.name = normalized.name;
    this.#controller = normalized.controller ?? new AbortController();
    this.signal = this.#controller.signal;

    this.#parentSignal = normalized.signal;
    this.#onParentAbort = () => this.abort(normalized.signal?.reason);
    if (normalized.signal?.aborted) this.#onParentAbort();
    else normalized.signal?.addEventListener('abort', this.#onParentAbort, { once: true });
  }

  get state(): EffectScopeState {
    return this.#state;
  }

  get active(): boolean {
    return this.#state === 'open' && !this.signal.aborted;
  }

  get ownedEffectCount(): number {
    return this.#children.size + this.#effects.size;
  }

  abort(reason?: unknown): void {
    void this.close(reason).catch(() => undefined);
  }

  defer(dispose: EffectDisposer, label?: string): void {
    this.#assertMutable();
    this.#effects.add({ dispose, ...(label === undefined ? {} : { label }) });
  }

  effect(setup: (signal: AbortSignal) => void | EffectDisposer, label?: string): void;
  effect(setup: EffectSetup, label?: string): void | Promise<void>;
  effect(setup: EffectSetup, label?: string): void | Promise<void> {
    this.#assertMutable();
    const result = setup(this.signal);
    if (result && typeof result === 'object' && 'then' in result) {
      return Promise.resolve(result).then((dispose) => this.#acceptEffect(dispose, label));
    }
    return this.#acceptEffect(result, label);
  }

  #acceptEffect(dispose: void | EffectDisposer, label?: string): void | Promise<void> {
    if (dispose !== undefined && typeof dispose !== 'function') {
      throw new TypeError('Effect setup must return void or a cleanup function');
    }
    if (!this.active) {
      return this.#disposeLate(() => dispose?.(), label);
    }
    if (dispose) this.defer(dispose, label);
  }

  createChild(name: string): EffectScope {
    this.#assertMutable();
    return this.ownChild(new EffectScope({ name, signal: this.signal, cleanupTimeoutMs: this.#cleanupTimeoutMs }));
  }

  /** Host subclasses can add metadata without maintaining a second ownership tree. */
  protected ownChild<T extends EffectScope>(child: T): T {
    this.#assertMutable();
    if (child.#owner) throw new Error('EffectScope already has an owner');
    for (let ancestor: EffectScope | undefined = this; ancestor; ancestor = ancestor.#owner) {
      if (ancestor === child) throw new Error('EffectScope ownership must not contain a cycle');
    }
    child.#assertMutable();
    child.#owner = this;
    this.#children.add(child);
    return child;
  }

  async acquire<T>(
    acquire: (signal: AbortSignal) => T | Promise<T>,
    dispose: (resource: T) => void | Promise<void>,
    label?: string,
  ): Promise<T> {
    this.#assertMutable();
    const resource = await acquire(this.signal);

    if (!this.active) {
      return this.#disposeLate(() => dispose(resource), label);
    }

    this.#effects.add({
      dispose: () => dispose(resource),
      ...(label === undefined ? {} : { label }),
    });
    return resource;
  }

  async #disposeLate(dispose: EffectDisposer, label?: string): Promise<never> {
    try {
      await dispose();
    } catch (error) {
      this.#effects.add({ dispose, ...(label === undefined ? {} : { label }) });
      throw new EffectScopeCleanupError([{ scope: this.name, ...(label === undefined ? {} : { label }), error }]);
    }
    throw new EffectScopeClosedError(this.name);
  }

  close(reason?: unknown): Promise<void> {
    if (this.#closePromise) return this.#waitForCleanup();
    this.#state = 'closing';
    this.#closePromise = Promise.resolve().then(() => this.#runCleanup(false));
    this.#parentSignal?.removeEventListener('abort', this.#onParentAbort);
    this.#controller.abort(reason);
    return this.#waitForCleanup();
  }

  retryFailedCleanup(): Promise<void> {
    if (this.#state === 'open') throw new Error(`Cannot retry cleanup for an active scope: ${this.name}`);
    if (this.#state === 'closed') {
      this.#state = 'closing';
      this.#closePromise = Promise.resolve().then(() => this.#runCleanup(true));
    }
    return this.#waitForCleanup();
  }

  #waitForCleanup(): Promise<void> {
    const work = this.#closePromise!;
    if (this.#cleanupTimeoutMs === undefined) return work;
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Effect scope cleanup stuck after ${this.#cleanupTimeoutMs}ms: ${this.name}`)), this.#cleanupTimeoutMs);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  }

  async #runCleanup(retry: boolean): Promise<void> {
    const failures: EffectCleanupFailure[] = [];

    for (const child of [...this.#children].reverse()) {
      try {
        await (retry || child.state === 'closed' ? child.retryFailedCleanup() : child.close(this.signal.reason));
      } catch (error) {
        if (error instanceof EffectScopeCleanupError) failures.push(...error.failures);
        else failures.push({ scope: child.name, label: 'child-scope', error });
      }
    }

    for (const effect of [...this.#effects].reverse()) {
      try {
        await effect.dispose();
        this.#effects.delete(effect);
      } catch (error) {
        failures.push({
          scope: this.name,
          ...(effect.label === undefined ? {} : { label: effect.label }),
          error,
        });
      }
    }

    this.#state = 'closed';
    if (failures.length > 0) throw new EffectScopeCleanupError(failures);
    if (this.#owner) this.#owner.#children.delete(this);
    this.#owner = undefined;
  }

  #assertMutable(): void {
    if (!this.active) throw new EffectScopeClosedError(this.name);
  }
}
