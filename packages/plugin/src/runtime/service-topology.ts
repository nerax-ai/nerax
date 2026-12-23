import type {
  ServiceBinding,
  ServiceScopeContext,
  ServiceTopologyChange,
  ServiceTopologyEvent,
} from './service-graph-types';

/** Post-commit notifications cannot veto writes; subscriber failures are deliberately isolated. */
export class ServiceTopology {
  readonly #listeners = new Set<(event: ServiceTopologyEvent) => void>();

  subscribe(listener: (event: ServiceTopologyEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  publish(scope: ServiceScopeContext, previous: readonly ServiceBinding[], current: readonly ServiceBinding[]): void {
    if (this.#listeners.size === 0) return;
    const changes = new Map<string, ServiceTopologyChange>();
    for (const binding of previous) changes.set(binding.tokenId, { tokenId: binding.tokenId, previous: binding });
    for (const binding of current) {
      const prior = changes.get(binding.tokenId);
      if (prior?.previous === binding) changes.delete(binding.tokenId);
      else changes.set(binding.tokenId, { ...prior, tokenId: binding.tokenId, current: binding });
    }
    if (changes.size === 0) return;
    const event = Object.freeze({
      scope,
      changes: Object.freeze([...changes.values()].map((change) => Object.freeze(change))),
    });
    for (const listener of [...this.#listeners]) {
      if (!this.#listeners.has(listener)) continue;
      try {
        // Async callbacks are allowed by TypeScript's void return rule; isolate rejection as well.
        void Promise.resolve(listener(event)).catch(() => undefined);
      } catch {
        // The graph is already committed, and every remaining subscriber must still be notified.
      }
    }
  }
}
