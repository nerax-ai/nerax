import type { EventHandler, EventListenerOptions, EventMode, EventToken } from '../contract/event';

export interface EventOwner {
  readonly pluginId: string;
  readonly generation: number;
  readonly signal: AbortSignal;
  isActive(): boolean;
}

export interface EventAccessRequest {
  action: 'listen' | 'dispatch';
  eventId: string;
  requester: { readonly pluginId: string; readonly generation: number };
  /** The listener owner; absent for registration and dispatch-level checks. */
  provider?: { readonly pluginId: string; readonly generation: number };
}

export type EventAccessPolicy = (request: EventAccessRequest) => boolean;

export interface EventComposerOptions {
  authorize?: EventAccessPolicy;
}

export type EventComposerErrorCode =
  | 'access_denied'
  | 'owner_inactive'
  | 'cancelled'
  | 'mode_conflict'
  | 'duplicate_listener'
  | 'invalid_listener';

export class EventComposerError extends Error {
  constructor(
    readonly code: EventComposerErrorCode,
    readonly eventId: string,
    message: string,
  ) {
    super(message);
    this.name = 'EventComposerError';
  }
}

interface Listener {
  readonly owner: EventOwner;
  readonly id: string;
  readonly priority: number;
  readonly handler: EventHandler<unknown, unknown>;
  readonly controller: AbortController;
}

interface EventEntry {
  mode: EventMode;
  listeners: Map<string, Listener>;
}

/**
 * Host-owned, asynchronous composition. No global bus or synchronous `next`
 * middleware: signal notifies all, first bails on a defined value, pipeline transforms.
 * Cancellation stops awaiting results; cooperative handlers must honor their signal
 * to stop external work. Registrations can be staged, but only active owners run.
 */
export class EventComposer {
  readonly #events = new Map<string, EventEntry>();
  readonly #authorize: EventAccessPolicy | undefined;

  constructor(options: EventComposerOptions = {}) {
    this.#authorize = options.authorize;
  }

  on<Input, Output>(
    token: EventToken<Input, Output>,
    owner: EventOwner,
    handler: EventHandler<Input, Output>,
    options: EventListenerOptions,
  ): () => void {
    const captured = captureOwner(owner);
    if (captured.signal.aborted) throw cancelled(token.id);
    this.#checkAccess('listen', token.id, captured);
    const entry = this.#entry(token);
    if (!options.id.trim() || options.id !== options.id.trim() || !Number.isFinite(options.priority ?? 0)) {
      throw new EventComposerError(
        'invalid_listener',
        token.id,
        'Listener id must be non-empty and priority must be finite',
      );
    }
    const key = JSON.stringify([captured.pluginId, captured.generation, options.id]);
    if (entry.listeners.has(key))
      throw new EventComposerError('duplicate_listener', token.id, `Duplicate listener: ${options.id}`);
    const listener: Listener = {
      owner: captured,
      id: options.id,
      priority: options.priority ?? 0,
      handler: handler as EventHandler<unknown, unknown>,
      controller: new AbortController(),
    };
    entry.listeners.set(key, listener);
    const dispose = () => {
      if (listener.controller.signal.aborted) return;
      if (entry.listeners.get(key) === listener) entry.listeners.delete(key);
      captured.signal.removeEventListener('abort', dispose);
      listener.controller.abort();
    };
    captured.signal.addEventListener('abort', dispose, { once: true });
    if (captured.signal.aborted) dispose();
    return dispose;
  }

  async dispatch<Input, Output>(token: EventToken<Input, Output>, owner: EventOwner, input: Input): Promise<Output> {
    const requester = captureOwner(owner);
    assertActive(requester, token.id);
    this.#checkAccess('dispatch', token.id, requester);
    const entry = this.#entry(token);
    const listeners = [...entry.listeners.values()]
      .filter((listener) => this.#available(listener))
      .sort(
        (a, b) =>
          a.priority - b.priority ||
          compare(a.owner.pluginId, b.owner.pluginId) ||
          compare(a.id, b.id) ||
          a.owner.generation - b.owner.generation,
      );
    // Reject unauthorized fan-out before allowing any listener side effects.
    for (const listener of listeners) this.#checkAccess('dispatch', token.id, requester, listener.owner);

    if (entry.mode === 'signal') {
      const results = await Promise.allSettled(
        listeners.map((listener) => this.#invoke(token.id, requester, listener, input)),
      );
      assertActive(requester, token.id);
      this.#checkAccess('dispatch', token.id, requester);
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, `Event ${token.id} failed in ${errors.length} listener(s)`);
      return undefined as Output;
    }

    let value: unknown = input;
    for (const listener of listeners) {
      assertActive(requester, token.id);
      if (!this.#available(listener)) continue;
      const result = await this.#invoke(token.id, requester, listener, entry.mode === 'pipeline' ? value : input);
      assertActive(requester, token.id);
      assertActive(listener.owner, token.id);
      if (listener.controller.signal.aborted) throw cancelled(token.id);
      this.#checkAccess('dispatch', token.id, requester);
      this.#checkAccess('dispatch', token.id, requester, listener.owner);
      if (entry.mode === 'first' && result !== undefined) return result as Output;
      if (entry.mode === 'pipeline') value = result;
    }
    assertActive(requester, token.id);
    this.#checkAccess('dispatch', token.id, requester);
    return (entry.mode === 'pipeline' ? value : undefined) as Output;
  }

  #entry(token: { readonly id: string; readonly mode: EventMode }): EventEntry {
    if (!token.id.trim() || token.id !== token.id.trim() || !['signal', 'first', 'pipeline'].includes(token.mode)) {
      throw new EventComposerError('mode_conflict', token.id, 'Invalid event identity or mode');
    }
    const previous = this.#events.get(token.id);
    if (previous) {
      if (previous.mode !== token.mode)
        throw new EventComposerError('mode_conflict', token.id, `Event ${token.id} already uses ${previous.mode}`);
      return previous;
    }
    const entry: EventEntry = { mode: token.mode, listeners: new Map() };
    this.#events.set(token.id, entry);
    return entry;
  }

  #available(listener: Listener): boolean {
    return !listener.controller.signal.aborted && !listener.owner.signal.aborted && listener.owner.isActive();
  }

  #checkAccess(
    action: EventAccessRequest['action'],
    eventId: string,
    requester: EventOwner,
    provider?: EventOwner,
  ): void {
    const request: EventAccessRequest = {
      action,
      eventId,
      requester: { pluginId: requester.pluginId, generation: requester.generation },
      ...(provider ? { provider: { pluginId: provider.pluginId, generation: provider.generation } } : {}),
    };
    const allowed = this.#authorize ? this.#authorize(request) : !provider || requester.pluginId === provider.pluginId;
    if (!allowed)
      throw new EventComposerError(
        'access_denied',
        eventId,
        `Event ${action} denied for ${requester.pluginId}: ${eventId}`,
      );
  }

  async #invoke(eventId: string, requester: EventOwner, listener: Listener, input: unknown): Promise<unknown> {
    assertActive(requester, eventId);
    assertActive(listener.owner, eventId);
    this.#checkAccess('dispatch', eventId, requester, listener.owner);
    this.#checkAccess('listen', eventId, listener.owner);
    const combined = combineSignals([requester.signal, listener.owner.signal, listener.controller.signal]);
    try {
      const result = await waitForHandler(() => listener.handler(input, combined.signal), combined.signal, eventId);
      assertActive(requester, eventId);
      assertActive(listener.owner, eventId);
      if (listener.controller.signal.aborted) throw cancelled(eventId);
      this.#checkAccess('dispatch', eventId, requester, listener.owner);
      this.#checkAccess('listen', eventId, listener.owner);
      return result;
    } finally {
      combined.dispose();
    }
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function captureOwner(owner: EventOwner): EventOwner {
  return Object.freeze({
    pluginId: owner.pluginId,
    generation: owner.generation,
    signal: owner.signal,
    isActive: owner.isActive.bind(owner),
  });
}

function assertActive(owner: EventOwner, eventId: string): void {
  if (owner.signal.aborted) throw cancelled(eventId);
  if (!owner.isActive())
    throw new EventComposerError(
      'owner_inactive',
      eventId,
      `Event owner is inactive: ${owner.pluginId}@${owner.generation}`,
    );
}

function cancelled(eventId: string): EventComposerError {
  return new EventComposerError('cancelled', eventId, `Event execution cancelled: ${eventId}`);
}

function combineSignals(signals: AbortSignal[]): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const unique = [...new Set(signals)];
  for (const signal of unique) {
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => unique.forEach((signal) => signal.removeEventListener('abort', abort)),
  };
}

function waitForHandler(run: () => unknown, signal: AbortSignal, eventId: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelled(eventId));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    const cleanup = () => signal.removeEventListener('abort', abort);
    try {
      Promise.resolve(run()).then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error) => {
          cleanup();
          reject(error);
        },
      );
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
