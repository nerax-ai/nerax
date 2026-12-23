import { randomUUID } from 'crypto';
import { createContributionLease, type ContributionLease } from '../contract/contribution';
import { ServiceGraph, type ServiceScopeContext } from '../runtime/service-graph';
import type { DesiredPluginState, DesiredStateCommitResult } from '../supply/state-store';
import { manifestContributionDescriptors } from './candidate';
import { desiredPluginFingerprint, type ManagerDesiredMutation } from './desired-state';
import { diagnosticFromError, sanitizeManagerValue, type ManagerDiagnostic } from './diagnostic';
import { EventHub, type EventSubscription } from './events';
import { ManagerOperationStore, type ManagerOperationTarget } from './operation';
import { ReconcileEngine } from './reconcile-engine';
import { ReconcileScheduler } from './reconcile-scheduler';
import { EventComposer } from '../runtime/event-composer';
import type { RuntimeRecord } from './runtime-record';
import {
  applyCustomProjection,
  projectManagerSnapshot,
  projectSubscription,
  runtimeSnapshot,
  type ManagerPluginSnapshot,
  type ManagerSnapshot,
  type ObservationProjection,
} from './snapshot';
import {
  ManagerAuthorizationError,
  type ManagerEvent,
  type ManagerEventDraft,
  type ManagerMutationResult,
  type MutationPolicy,
  type ObservationRequest,
  type PluginManagerOptions,
} from './types';
import { acquireWriterLease, WriterLeaseLostError, type WriterLease } from './writer-lease';

export * from './types';
export type { ManagerOperationHandle, ManagerOperationResult, ManagerOperationStatus } from './operation';

/** Explicit control-plane facade for one persisted state namespace. */
export class PluginManager {
  readonly #options: PluginManagerOptions;
  readonly managerEpoch = randomUUID();
  readonly #graph: ServiceGraph;
  readonly #rootScope: ServiceScopeContext;
  readonly #events: EventHub<ManagerEvent>;
  readonly #runtimes = new Map<string, RuntimeRecord>();
  readonly #operations: ManagerOperationStore;
  readonly #engine: ReconcileEngine;
  readonly #shutdownController = new AbortController();
  #lease?: WriterLease;
  #interval?: ReturnType<typeof setInterval>;
  readonly #scheduler = new ReconcileScheduler(
    () => this.#queueReconcile(),
    (error) =>
      this.#emit({
        kind: 'diagnostic',
        desiredRevision: this.#engine.lastDesiredRevision,
        affectedPluginIds: [],
        outcome: 'failed',
        diagnostic: diagnosticFromError('reconcile_failed', error, {
          retryable: true,
          sanitizer: this.#options.sanitize,
        }),
      }),
  );
  readonly #unsubscribeServices: () => void;
  readonly #changedServices = new Set<string>();
  #serial: Promise<void> = Promise.resolve();
  #started = false;
  #closing = false;
  #unavailable?: Error;

  constructor(options: PluginManagerOptions) {
    if (!options.runtimeDomainId.trim()) throw new Error('runtimeDomainId is required');
    if (options.store.runtimeDomainId !== options.runtimeDomainId) {
      throw new Error('Supply store runtimeDomainId does not match Manager runtimeDomainId');
    }
    if (options.candidateSource.runtimeDomainId !== options.runtimeDomainId) {
      throw new Error('Candidate resources runtimeDomainId does not match Manager runtimeDomainId');
    }
    this.#options = options;
    this.#graph = new ServiceGraph({ authorize: options.authorizeService });
    this.#rootScope = this.#graph.createScope({
      id: `$manager:${options.runtimeDomainId}`,
      kind: 'application',
      owner: { pluginId: '$host', generation: 1 },
    });
    this.#events = new EventHub({
      capacity: options.eventCapacity,
      subscriberCapacity: options.subscriberCapacity,
    });
    this.#operations = new ManagerOperationStore({
      managerEpoch: this.managerEpoch,
      capacity: options.operationCapacity,
      authorizeObservation: (action, operationId, affectedPluginIds, context) =>
        this.#authorizeObservation({ action, operationId, affectedPluginIds, context }),
      authorizeCancel: async (operationId, affectedPluginIds, context) => {
        await this.#authorizeMutation({ action: 'cancel', operationId, affectedPluginIds, context });
      },
      observe: (pluginId) => this.#operationObservation(pluginId),
      onStart: (result) => {
        this.#emit({
          kind: 'operation',
          desiredRevision: result.desiredRevision,
          affectedPluginIds: result.affectedPluginIds,
          operationId: result.id,
          outcome: result.status,
        });
      },
      onFinish: (result) => {
        this.#emit({
          kind: 'operation',
          desiredRevision: result.desiredRevision,
          affectedPluginIds: result.affectedPluginIds,
          operationId: result.id,
          outcome: result.status,
          diagnostic: result.diagnostic,
        });
      },
    });
    this.#engine = new ReconcileEngine({
      manager: options,
      graph: this.#graph,
      events: new EventComposer({ authorize: options.authorizeEvent }),
      rootScope: this.#rootScope,
      runtimes: this.#runtimes,
      assertWriter: () => this.#assertWriter(),
      emit: (event) => this.#emit(event),
    });
    this.#unsubscribeServices = this.#graph.subscribe((event) => {
      if (event.scope !== this.#rootScope || this.#closing || !this.#started) return;
      for (const change of event.changes) this.#changedServices.add(change.tokenId);
      this.#scheduler.request();
    });
  }

  get isReconciling(): boolean {
    return !!this.#lease && !this.#closing && !this.#unavailable;
  }

  async listOperationIds(context?: unknown): Promise<string[]> {
    const snapshot = await this.snapshot(context);
    return Object.keys(snapshot.operations ?? {}).sort();
  }

  queryOperation(id: string, context?: unknown) {
    return this.#operations.query(id, context);
  }

  waitOperation(id: string, context?: unknown) {
    return this.#operations.wait(id, context);
  }

  cancelOperation(id: string, context?: unknown) {
    return this.#operations.cancel(id, context);
  }

  async start(): Promise<void> {
    if (this.#started) return;
    if (!this.#options.readOnly) {
      this.#lease = acquireWriterLease(
        this.#options.leaseRoot,
        this.#options.runtimeDomainId,
        this.#options.writerLeaseOptions,
      );
      this.#lease.signal.addEventListener('abort', () => this.#handleLeaseLoss(this.#lease?.signal.reason), {
        once: true,
      });
      const interval = this.#options.reconcileIntervalMs ?? 30_000;
      if (interval > 0) {
        this.#interval = setInterval(() => this.#scheduler.request(), interval);
      }
    }
    this.#started = true;
  }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    this.#scheduler.close();
    this.#unsubscribeServices();
    if (this.#interval) clearInterval(this.#interval);
    this.#shutdownController.abort(new Error('Manager shutdown'));
    this.#operations.cancelAll('Manager shutdown');
    await this.#serial.catch(() => undefined);
    await this.#engine.stopAll('shutdown');
    await this.#graph.closeScope(this.#rootScope, 'scope-closed').catch(() => undefined);
    this.#lease?.release();
    this.#lease = undefined;
  }

  reconcileOnce(): Promise<void> {
    this.#assertWriter();
    return this.#queueReconcile();
  }

  async mutate(mutation: ManagerDesiredMutation, context?: unknown): Promise<ManagerMutationResult> {
    this.#assertWriter();
    return this.#queueTask(async () => {
      this.#assertWriter();
      await this.#authorizeMutation({
        action: 'mutate',
        context,
        mutation: sanitizeManagerValue(mutation, this.#options.sanitize),
      });
      this.#assertWriter();
      this.#operations.assertCanCreate();
      const result = await this.#options.store.commit(mutation);
      if (!result.accepted) return this.#conflictResult(result, context);
      const operation = this.#operations.create(
        result.revision,
        this.#operationTargets(mutation, result.snapshot.plugins),
      );
      setTimeout(() => void this.#completeOperation(operation.id), 0);
      return {
        accepted: true,
        desiredRevision: result.revision,
        targetGenerations: operation.targetGenerations,
        operation,
      };
    });
  }

  async snapshot(context?: unknown): Promise<ManagerSnapshot> {
    const projection = await this.#authorizeObservation({ action: 'snapshot', context });
    const build = () =>
      this.#buildSnapshot().then((snapshot) =>
        applyCustomProjection(projectManagerSnapshot(snapshot, projection), projection),
      );
    return this.#lease && !this.#closing ? this.#queueTask(build) : build();
  }

  async subscribe(
    options: { afterCursor?: number; capacity?: number; context?: unknown } = {},
  ): Promise<EventSubscription<ManagerEvent>> {
    await this.#authorizeObservation({ action: 'subscribe', context: options.context });
    const source = this.#events.subscribe(options);
    return projectSubscription(source, async (delivery) => {
      if (delivery.type === 'gap') return delivery;
      let projection: ObservationProjection;
      try {
        projection = await this.#authorizeObservation({
          action: 'subscribe',
          context: options.context,
          affectedPluginIds: delivery.value.affectedPluginIds,
        });
      } catch (error) {
        await source.return();
        throw error;
      }
      const allowed = projection.pluginIds ? new Set(projection.pluginIds) : undefined;
      if (allowed && delivery.value.affectedPluginIds.every((pluginId) => !allowed.has(pluginId))) return undefined;
      const value = { ...delivery.value };
      value.affectedPluginIds = value.affectedPluginIds.filter((pluginId) => !allowed || allowed.has(pluginId));
      if (projection.fields && !projection.fields.includes('diagnostic')) delete value.diagnostic;
      if (projection.fields && !projection.fields.includes('generation')) delete value.generation;
      if (projection.fields && !projection.fields.includes('state')) delete value.state;
      return { ...delivery, value: applyCustomProjection(value, projection) };
    });
  }

  async resolveContribution(
    pluginId: string,
    type: string,
    contributionId: string,
    context?: unknown,
  ): Promise<ContributionLease> {
    const projection = await this.#authorizeObservation({ action: 'resolve', context, pluginId });
    if (projection.pluginIds && !projection.pluginIds.includes(pluginId)) {
      throw new ManagerAuthorizationError('resolve');
    }
    const runtime = this.#runtimes.get(pluginId);
    if (runtime?.state !== 'active' || !runtime.fiber) {
      throw new Error(`Contribution is unavailable: ${pluginId}/${contributionId}`);
    }
    const binding = runtime.bindings.find((entry) => entry.type === type && entry.id === contributionId);
    const descriptor = manifestContributionDescriptors(runtime.desired.manifest).find(
      (entry) => entry.type === type && entry.id === contributionId,
    );
    if (!binding || !descriptor) {
      throw new Error(`Contribution is unavailable: ${pluginId}/${contributionId}`);
    }
    const generation = runtime.generation;
    const signal = runtime.fiber.signal;
    return createContributionLease({
      pluginId,
      candidateFingerprint: runtime.desired.candidateFingerprint,
      descriptor,
      binding,
      generation,
      signal,
      isCurrent: () => {
        const current = this.#runtimes.get(pluginId);
        return (
          current?.state === 'active' &&
          current.generation === generation &&
          current.fiber?.signal === signal &&
          current.bindings.includes(binding)
        );
      },
    });
  }

  async authorizedRead<T>(
    request: ObservationRequest,
    build: (projection: ObservationProjection) => T | Promise<T>,
  ): Promise<T> {
    const projection = await this.#authorizeObservation(request);
    const value = sanitizeManagerValue(await build(projection), this.#options.sanitize);
    return applyCustomProjection(value, projection);
  }

  authorizeMutationIntent(context?: unknown): Promise<void> {
    this.#assertWriter();
    return this.#authorizeMutation({ action: 'mutate', context });
  }

  #queueReconcile(signal?: AbortSignal): Promise<void> {
    return this.#queueTask(async () => {
      for (const runtime of this.#runtimes.values()) {
        if (
          runtime.state === 'pending' &&
          runtime.desired.manifest.services?.required?.some((id) => this.#changedServices.has(id))
        ) {
          runtime.attemptFingerprint = undefined;
        }
      }
      this.#changedServices.clear();
      const signals = [
        this.#shutdownController.signal,
        ...(signal ? [signal] : []),
        ...(this.#lease ? [this.#lease.signal] : []),
      ];
      await this.#engine.reconcile(AbortSignal.any(signals));
      this.#operations.settleAll();
    });
  }

  #queueTask<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#serial.then(task);
    this.#serial = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #buildSnapshot(): Promise<ManagerSnapshot> {
    const desired = await this.#options.store.read();
    const plugins: Record<string, ManagerPluginSnapshot> = {};
    for (const current of Object.values(desired.plugins)) {
      const runtime = this.#runtimes.get(current.id);
      plugins[current.id] = runtime
        ? runtimeSnapshot(runtime, desired.revision)
        : {
            id: current.id,
            state: current.enabled ? 'pending' : 'installed',
            version: current.version,
            desiredRevision: desired.revision,
          };
    }
    // Removed intent does not erase a generation whose cleanup is still outstanding.
    for (const [id, runtime] of this.#runtimes) {
      if (!plugins[id]) plugins[id] = runtimeSnapshot(runtime, desired.revision);
    }
    const operations = this.#operations.snapshotResults();
    return sanitizeManagerValue(
      {
        managerEpoch: this.managerEpoch,
        desiredRevision: desired.revision,
        watermark: this.#events.watermark,
        plugins,
        ...(Object.keys(operations).length > 0 ? { operations } : {}),
      },
      this.#options.sanitize,
    );
  }

  async #authorizeObservation(request: ObservationRequest): Promise<ObservationProjection> {
    const decision = this.#options.authorizeObservation
      ? await this.#options.authorizeObservation(sanitizeManagerValue(request, this.#options.sanitize))
      : true;
    if (decision === false) throw new ManagerAuthorizationError(request.action);
    return decision === true ? {} : decision;
  }

  async #authorizeMutation(request: Parameters<MutationPolicy>[0]): Promise<void> {
    if (this.#options.authorizeMutation && (await this.#options.authorizeMutation(request)) !== true) {
      throw new ManagerAuthorizationError(request.action);
    }
  }

  #assertWriter(): void {
    if (this.#unavailable) throw this.#unavailable;
    if (!this.#started || !this.#lease || this.#closing) {
      throw new Error('Manager is not an active reconciliation writer');
    }
    this.#lease.assertOwned();
  }

  async #conflictResult(
    result: Extract<DesiredStateCommitResult, { accepted: false }>,
    context: unknown,
  ): Promise<ManagerMutationResult> {
    const projection = await this.#authorizeObservation({ action: 'snapshot', context });
    return {
      accepted: false,
      reason: result.reason,
      currentRevision: result.currentRevision,
      snapshot: applyCustomProjection(projectManagerSnapshot(await this.#buildSnapshot(), projection), projection),
    };
  }

  #operationTargets(
    mutation: ManagerDesiredMutation,
    plugins: Record<string, DesiredPluginState>,
  ): ManagerOperationTarget[] {
    const ids = new Set([...(mutation.upsert ?? []).map((entry) => entry.id), ...(mutation.remove ?? [])]);
    return [...ids].sort().map((pluginId) => {
      const desired = plugins[pluginId];
      const runtime = this.#runtimes.get(pluginId);
      if (!desired) return { pluginId, expectation: 'absent', generation: runtime?.generation ?? 0 };
      if (!desired.enabled) {
        return { pluginId, expectation: 'installed', generation: runtime?.generation ?? 0 };
      }
      const fingerprint = desiredPluginFingerprint(desired);
      const converged = runtime?.state === 'active' && runtime.desiredFingerprint === fingerprint;
      return {
        pluginId,
        expectation: 'active',
        generation: converged ? runtime.generation : (runtime?.generation ?? 0) + 1,
        desiredFingerprint: fingerprint,
      };
    });
  }

  async #completeOperation(id: string): Promise<void> {
    if (!this.#operations.isRunning(id)) return;
    try {
      await this.#queueReconcile(this.#operations.signal(id));
      this.#operations.settle(id);
    } catch (error) {
      this.#operations.finishById(
        id,
        'failed',
        diagnosticFromError('setup_failed', error, { sanitizer: this.#options.sanitize }),
      );
    }
  }

  #operationObservation(pluginId: string) {
    const runtime = this.#runtimes.get(pluginId);
    return runtime
      ? {
          state: runtime.state,
          generation: runtime.generation,
          desiredFingerprint: runtime.desiredFingerprint,
          diagnostic: runtime.diagnostic,
        }
      : undefined;
  }

  #emit(event: ManagerEventDraft): void {
    const affectedPluginIds = [...new Set(event.affectedPluginIds ?? (event.pluginId ? [event.pluginId] : []))].sort();
    this.#events.publish(
      sanitizeManagerValue(
        { ...event, managerEpoch: this.managerEpoch, affectedPluginIds } as ManagerEvent,
        this.#options.sanitize,
      ),
    );
  }

  #handleLeaseLoss(reason: unknown): void {
    if (this.#closing || this.#unavailable) return;
    this.#unavailable =
      reason instanceof Error
        ? reason
        : new WriterLeaseLostError(this.#options.runtimeDomainId, this.#lease?.path ?? 'unknown');
    this.#shutdownController.abort(this.#unavailable);
    this.#operations.cancelAll('Manager writer lease lost');
    this.#emit({
      kind: 'diagnostic',
      desiredRevision: 0,
      affectedPluginIds: [...this.#runtimes.keys()].sort(),
      outcome: 'writer_lease_lost',
      diagnostic: diagnosticFromError('authorization_denied', this.#unavailable, { sanitizer: this.#options.sanitize }),
    });
    void this.#queueTask(() => this.#engine.stopAll('writer-lease-lost')).catch(() => undefined);
  }
}
