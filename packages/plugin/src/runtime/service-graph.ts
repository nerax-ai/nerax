import { normalizeServiceId, type ServiceDeclarations, type ServiceToken } from '../contract/service-token';
import {
  ServiceGraphError,
  type CreateServiceScopeOptions,
  type ReplacementService,
  type RuntimeOwner,
  type ServiceAccessPolicy,
  type ServiceAccessRequest,
  type ServiceBinding,
  type ServiceDependencyObservation,
  type ServiceGateDenial,
  type ServiceGateResult,
  type ServiceGraphErrorCode,
  type ServiceGraphOptions,
  type ServiceRevocationEvent,
  type ServiceRevocationReason,
  type ServiceScopeContext,
  type ServiceTopologyEvent,
  type StagedService,
} from './service-graph-types';
import { ServiceTopology } from './service-topology';

export * from './service-graph-types';

interface ScopeRecord {
  context: ServiceScopeContext;
  children: Set<ServiceScopeContext>;
  bindings: Map<string, ServiceBinding>;
  closed: boolean;
  closePromise?: Promise<void>;
  resolveClosed: () => void;
  closedPromise: Promise<void>;
}

interface DependencyObserver {
  scope: ServiceScopeContext;
  consumer: RuntimeOwner;
  bindings: Set<ServiceBinding>;
  active: boolean;
  revoke: (event: ServiceRevocationEvent) => void | Promise<void>;
}

/** Owns scoped service visibility, provider identity, and dependency revocation. */
export class ServiceGraph {
  readonly #authorize?: ServiceAccessPolicy;
  readonly #scopes = new WeakMap<ServiceScopeContext, ScopeRecord>();
  readonly #bindings = new Set<ServiceBinding>();
  readonly #observersByBinding = new Map<ServiceBinding, Set<DependencyObserver>>();
  readonly #observersByScope = new Map<ServiceScopeContext, Set<DependencyObserver>>();
  readonly #topology = new ServiceTopology();

  constructor(options: ServiceGraphOptions = {}) {
    this.#authorize = options.authorize;
  }

  /** Observes committed changes. Listener failures never fail a graph write. */
  subscribe(listener: (event: ServiceTopologyEvent) => void): () => void {
    return this.#topology.subscribe(listener);
  }

  createScope(options: CreateServiceScopeOptions): ServiceScopeContext {
    if (options.parent) this.#openRecord(options.parent);
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const context = Object.freeze({
      id: options.id,
      kind: options.kind,
      owner: Object.freeze({ ...options.owner }),
      ...(options.parent === undefined ? {} : { parent: options.parent }),
    }) as ServiceScopeContext;
    const record: ScopeRecord = {
      context,
      children: new Set(),
      bindings: new Map(),
      closed: false,
      resolveClosed,
      closedPromise,
    };
    this.#scopes.set(context, record);
    if (options.parent) this.#record(options.parent).children.add(context);

    if (options.signal?.aborted) void this.closeScope(context, 'scope-aborted').catch(() => undefined);
    else {
      options.signal?.addEventListener(
        'abort',
        () => void this.closeScope(context, 'scope-aborted').catch(() => undefined),
        { once: true },
      );
    }
    return context;
  }

  provide<T>(
    scope: ServiceScopeContext,
    token: ServiceToken<T> | string,
    value: T,
    owner: RuntimeOwner = scope.owner,
  ): ServiceBinding<T> {
    return this.provideMany(scope, [{ token, value }], owner)[0] as ServiceBinding<T>;
  }

  provideMany(
    scope: ServiceScopeContext,
    staged: readonly StagedService[],
    owner: RuntimeOwner = scope.owner,
  ): ServiceBinding[] {
    const record = this.#openRecord(scope);
    const prepared = staged.map((entry) => ({ tokenId: tokenId(entry.token), value: entry.value }));
    const ids = new Set<string>();
    for (const entry of prepared) {
      if (ids.has(entry.tokenId)) {
        throw graphError(
          'duplicate_staged_provider',
          entry.tokenId,
          scope,
          `Duplicate staged provider: ${entry.tokenId}`,
        );
      }
      ids.add(entry.tokenId);
      if (record.bindings.has(entry.tokenId)) {
        throw graphError(
          'provider_conflict',
          entry.tokenId,
          scope,
          `Service already has a provider in scope ${scope.id}: ${entry.tokenId}`,
        );
      }
      const parentBinding = scope.parent ? this.#nearestBinding(scope.parent, entry.tokenId) : undefined;
      if (
        parentBinding &&
        !this.#allowed(
          { action: 'shadow', tokenId: entry.tokenId, scope, requester: owner, provider: parentBinding.owner },
          false,
        )
      ) {
        throw graphError(
          'parent_shadow_denied',
          entry.tokenId,
          scope,
          `Cannot shadow parent service: ${entry.tokenId}`,
        );
      }
      if (
        !this.#allowed(
          { action: 'provide', tokenId: entry.tokenId, scope, requester: owner },
          sameOwner(owner, scope.owner),
        )
      ) {
        throw graphError(
          'provide_denied',
          entry.tokenId,
          scope,
          `Provider cannot publish into scope ${scope.id}: ${entry.tokenId}`,
        );
      }
    }

    const bindings = prepared.map((entry) => {
      const binding = Object.freeze({
        tokenId: entry.tokenId,
        value: entry.value,
        owner: Object.freeze({ ...owner }),
        scope,
      });
      record.bindings.set(entry.tokenId, binding);
      this.#bindings.add(binding);
      return binding;
    });
    this.#topology.publish(scope, [], bindings);
    return bindings;
  }

  /** Atomically swaps a manager-validated provider closure without notifying stale consumers mid-barrier. */
  replaceMany(
    scope: ServiceScopeContext,
    removeOwners: readonly RuntimeOwner[],
    staged: readonly ReplacementService[],
  ): ServiceBinding[] {
    const record = this.#openRecord(scope);
    const removable = new Set(
      [...record.bindings.values()]
        .filter((binding) => removeOwners.some((owner) => sameOwner(owner, binding.owner)))
        .map((binding) => binding.tokenId),
    );
    const ids = new Set<string>();
    const prepared = staged.map((entry) => ({ tokenId: tokenId(entry.token), value: entry.value, owner: entry.owner }));
    for (const entry of prepared) {
      if (ids.has(entry.tokenId))
        throw graphError(
          'duplicate_staged_provider',
          entry.tokenId,
          scope,
          `Duplicate staged provider: ${entry.tokenId}`,
        );
      ids.add(entry.tokenId);
      if (record.bindings.has(entry.tokenId) && !removable.has(entry.tokenId)) {
        throw graphError(
          'provider_conflict',
          entry.tokenId,
          scope,
          `Service already has a provider in scope ${scope.id}: ${entry.tokenId}`,
        );
      }
      if (
        !this.#allowed(
          { action: 'provide', tokenId: entry.tokenId, scope, requester: entry.owner },
          sameOwner(entry.owner, scope.owner),
        )
      ) {
        throw graphError(
          'provide_denied',
          entry.tokenId,
          scope,
          `Provider cannot publish into scope ${scope.id}: ${entry.tokenId}`,
        );
      }
    }
    const previous: ServiceBinding[] = [];
    for (const tokenId of removable) {
      const binding = record.bindings.get(tokenId);
      if (binding) {
        previous.push(binding);
        this.#bindings.delete(binding);
      }
      record.bindings.delete(tokenId);
    }
    const bindings = prepared.map((entry) => {
      const binding = Object.freeze({
        tokenId: entry.tokenId,
        value: entry.value,
        owner: Object.freeze({ ...entry.owner }),
        scope,
      });
      record.bindings.set(entry.tokenId, binding);
      this.#bindings.add(binding);
      return binding;
    });
    this.#topology.publish(scope, previous, bindings);
    return bindings;
  }

  resolve<T>(
    scope: ServiceScopeContext,
    token: ServiceToken<T> | string,
    consumer: RuntimeOwner = scope.owner,
  ): ServiceBinding<T> {
    return this.#resolveBinding(scope, tokenId(token), consumer) as ServiceBinding<T>;
  }

  optional<T>(
    scope: ServiceScopeContext,
    token: ServiceToken<T> | string,
    consumer: RuntimeOwner = scope.owner,
  ): ServiceBinding<T> | undefined {
    try {
      return this.resolve(scope, token, consumer);
    } catch (error) {
      if (error instanceof ServiceGraphError && error.code === 'service_missing') return undefined;
      throw error;
    }
  }

  gate(scope: ServiceScopeContext, consumer: RuntimeOwner, declarations: ServiceDeclarations = {}): ServiceGateResult {
    this.#openRecord(scope);
    const required = new Map<string, ServiceBinding>();
    const optional = new Map<string, ServiceBinding | undefined>();
    const missingRequired: string[] = [];
    const denied: ServiceGateDenial[] = [];

    for (const id of declarations.required ?? []) {
      this.#collectGateBinding(scope, consumer, id, true, required, missingRequired, denied);
    }
    for (const id of declarations.optional ?? []) {
      try {
        optional.set(id, this.#resolveBinding(scope, id, consumer));
      } catch (error) {
        if (error instanceof ServiceGraphError && error.code === 'service_missing') optional.set(id, undefined);
        else if (error instanceof ServiceGraphError) {
          optional.set(id, undefined);
          denied.push({ tokenId: id, required: false, error });
        } else throw error;
      }
    }
    return {
      ready: missingRequired.length === 0 && !denied.some((entry) => entry.required),
      required,
      optional,
      missingRequired: missingRequired.sort(),
      denied,
    };
  }

  observeRequired(
    scope: ServiceScopeContext,
    consumer: RuntimeOwner,
    declarations: readonly string[] | ServiceDeclarations,
    revoke: (event: ServiceRevocationEvent) => void | Promise<void>,
  ): ServiceDependencyObservation {
    const normalized: ServiceDeclarations = Array.isArray(declarations)
      ? { required: [...declarations] }
      : (declarations as ServiceDeclarations);
    const gate = this.gate(scope, consumer, normalized);
    if (!gate.ready) return { gate, dispose() {} };
    const observer: DependencyObserver = {
      scope,
      consumer,
      bindings: new Set(gate.required.values()),
      active: true,
      revoke,
    };
    for (const binding of observer.bindings) {
      mapSet(this.#observersByBinding, binding).add(observer);
    }
    mapSet(this.#observersByScope, scope).add(observer);
    return { gate, dispose: () => this.#removeObserver(observer) };
  }

  async withdraw(binding: ServiceBinding, reason: ServiceRevocationReason = 'token-withdrawn'): Promise<boolean> {
    if (!this.#bindings.delete(binding)) return false;
    const record = this.#record(binding.scope);
    if (record.bindings.get(binding.tokenId) === binding) record.bindings.delete(binding.tokenId);
    const observers = [...(this.#observersByBinding.get(binding) ?? [])];
    const failures: unknown[] = [];
    try {
      for (const observer of observers) {
        if (!observer.active) continue;
        this.#removeObserver(observer);
        try {
          await observer.revoke({
            tokenId: binding.tokenId,
            provider: binding.owner,
            consumer: observer.consumer,
            reason,
          });
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, `Service revocation failed: ${binding.tokenId}`);
      return true;
    } finally {
      this.#topology.publish(binding.scope, [binding], []);
    }
  }

  async withdrawOwner(owner: RuntimeOwner, reason: ServiceRevocationReason = 'provider-terminated'): Promise<void> {
    const owned = [...this.#bindings].filter((binding) => sameOwner(binding.owner, owner));
    const results = await Promise.allSettled(owned.map((binding) => this.withdraw(binding, reason)));
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (failures.length > 0)
      throw new AggregateError(failures, `Provider revocation failed: ${owner.pluginId}@${owner.generation}`);
  }

  closeScope(scope: ServiceScopeContext, reason: ServiceRevocationReason = 'scope-closed'): Promise<void> {
    const record = this.#record(scope);
    if (record.closePromise) return record.closePromise;
    record.closed = true;
    record.closePromise = Promise.resolve().then(() => this.#closeRecord(record, reason));
    return record.closePromise;
  }

  whenScopeClosed(scope: ServiceScopeContext): Promise<void> {
    return this.#record(scope).closedPromise;
  }

  async #closeRecord(record: ScopeRecord, reason: ServiceRevocationReason): Promise<void> {
    const failures: unknown[] = [];
    for (const binding of [...record.bindings.values()].reverse()) {
      try {
        await this.withdraw(binding, reason);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const child of [...record.children].reverse()) {
      try {
        await this.closeScope(child, reason);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const observer of [...(this.#observersByScope.get(record.context) ?? [])]) this.#removeObserver(observer);
    if (record.context.parent) this.#record(record.context.parent).children.delete(record.context);
    record.resolveClosed();
    if (failures.length > 0) throw new AggregateError(failures, `Service scope cleanup failed: ${record.context.id}`);
  }

  #collectGateBinding(
    scope: ServiceScopeContext,
    consumer: RuntimeOwner,
    id: string,
    requiredEdge: boolean,
    values: Map<string, ServiceBinding>,
    missing: string[],
    denied: ServiceGateDenial[],
  ): void {
    try {
      values.set(id, this.#resolveBinding(scope, id, consumer));
    } catch (error) {
      if (error instanceof ServiceGraphError && error.code === 'service_missing') missing.push(id);
      else if (error instanceof ServiceGraphError) denied.push({ tokenId: id, required: requiredEdge, error });
      else throw error;
    }
  }

  #resolveBinding(scope: ServiceScopeContext, id: string, consumer: RuntimeOwner): ServiceBinding {
    this.#openRecord(scope);
    const binding = this.#nearestBinding(scope, normalizeServiceId(id));
    if (!binding) throw graphError('service_missing', id, scope, `Service is unavailable: ${id}`);
    if (
      !this.#allowed(
        { action: 'consume', tokenId: id, scope, requester: consumer, provider: binding.owner },
        sameOwner(consumer, binding.owner),
      )
    ) {
      throw graphError('cross_plugin_denied', id, scope, `Consumer cannot access service provider: ${id}`);
    }
    return binding;
  }

  #nearestBinding(scope: ServiceScopeContext, id: string): ServiceBinding | undefined {
    let cursor: ServiceScopeContext | undefined = scope;
    while (cursor) {
      const record = this.#record(cursor);
      const binding = record.bindings.get(id);
      if (binding) return binding;
      cursor = cursor.parent;
    }
    return undefined;
  }

  #removeObserver(observer: DependencyObserver): void {
    if (!observer.active) return;
    observer.active = false;
    for (const binding of observer.bindings) {
      const observers = this.#observersByBinding.get(binding);
      observers?.delete(observer);
      if (observers?.size === 0) this.#observersByBinding.delete(binding);
    }
    const scoped = this.#observersByScope.get(observer.scope);
    scoped?.delete(observer);
    if (scoped?.size === 0) this.#observersByScope.delete(observer.scope);
  }

  #allowed(request: ServiceAccessRequest, defaultDecision: boolean): boolean {
    return this.#authorize ? this.#authorize(request) === true : defaultDecision;
  }

  #openRecord(scope: ServiceScopeContext): ScopeRecord {
    const record = this.#record(scope);
    if (record.closed) throw graphError('scope_closed', '', scope, `Service scope is closed: ${scope.id}`);
    return record;
  }

  #record(scope: ServiceScopeContext): ScopeRecord {
    const record = this.#scopes.get(scope);
    if (!record) throw graphError('unknown_scope', '', scope, `Unknown service scope: ${scope.id}`);
    return record;
  }
}

function sameOwner(left: RuntimeOwner, right: RuntimeOwner): boolean {
  return left.pluginId === right.pluginId && left.generation === right.generation;
}

function tokenId(token: { readonly id: string } | string): string {
  return normalizeServiceId(typeof token === 'string' ? token : token.id);
}

function graphError(
  code: ServiceGraphErrorCode,
  id: string,
  scope: ServiceScopeContext,
  message: string,
): ServiceGraphError {
  return new ServiceGraphError(code, message, { ...(id ? { tokenId: id } : {}), scopeId: scope.id });
}

function mapSet<K, V>(map: Map<K, Set<V>>, key: K): Set<V> {
  let values = map.get(key);
  if (!values) {
    values = new Set();
    map.set(key, values);
  }
  return values;
}
