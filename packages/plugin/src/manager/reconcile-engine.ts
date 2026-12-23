import type { ServiceGraph, ServiceScopeContext } from '../runtime/service-graph';
import type { EventComposer } from '../runtime/event-composer';
import type { DesiredPluginState, SupplyTerminalSummary } from '../supply/state-store';
import { HiddenCandidate, authorizeCandidate } from './candidate';
import { buildDependencyGraph, type DependencyGraph } from './dependency-graph';
import { dependencyAttemptFingerprint, desiredPluginFingerprint, stableSerialize } from './desired-state';
import { diagnosticFromError, sanitizeManagerValue, type ManagerDiagnostic } from './diagnostic';
import { replaceRuntimeClosure } from './replacement';
import { RuntimeRecord } from './runtime-record';
import { persistManagerDiagnostic, persistTerminalSummary } from './terminal-summary';
import type { ManagerEventDraft, PluginManagerOptions } from './types';

export interface ReconcileEngineOptions {
  events: EventComposer;
  manager: PluginManagerOptions;
  graph: ServiceGraph;
  rootScope: ServiceScopeContext;
  runtimes: Map<string, RuntimeRecord>;
  assertWriter(): void;
  emit(event: ManagerEventDraft): void;
}

export class ReconcileEngine {
  readonly #options: ReconcileEngineOptions;
  #lastDesiredRevision = 0;

  constructor(options: ReconcileEngineOptions) {
    this.#options = options;
  }

  get lastDesiredRevision(): number {
    return this.#lastDesiredRevision;
  }

  async reconcile(signal?: AbortSignal): Promise<void> {
    this.#options.assertWriter();
    throwIfAborted(signal);
    const snapshot = await this.#options.manager.store.read();
    this.#lastDesiredRevision = snapshot.revision;
    const desired = snapshot.plugins;
    const previousRecords = Object.fromEntries([...this.#options.runtimes].map(([id, record]) => [id, record.desired]));
    const previousGraph = buildDependencyGraph(previousRecords);
    const graph = buildDependencyGraph(desired);
    await this.#stopRemovedOrDisabled(desired, previousGraph);
    await this.#refreshFiberStates();
    this.#synchronizePassiveRecords(desired, graph);
    await this.#demotePolicyChanges(desired, graph, previousGraph);

    const handled = new Set<string>();
    for (const id of graph.activationOrder) {
      const current = desired[id];
      const runtime = this.#options.runtimes.get(id);
      if (
        !current?.enabled ||
        !runtime ||
        runtime.state !== 'active' ||
        runtime.desiredFingerprint === desiredPluginFingerprint(current) ||
        handled.has(id)
      ) {
        continue;
      }
      if (runtime.attemptFingerprint === this.#attemptFingerprint(current, graph)) continue;
      const closure = union(graph.closureForProviders([id]), previousGraph.closureForProviders([id]));
      for (const member of closure) handled.add(member);
      await replaceRuntimeClosure(this.#replacementHost(), closure, desired, graph, snapshot.revision, id, signal);
    }

    for (const id of graph.activationOrder) {
      const current = desired[id];
      const runtime = this.#options.runtimes.get(id);
      if (!current?.enabled || !runtime || runtime.state === 'active' || handled.has(id)) continue;
      if (runtime.cleanupBlocked) continue;
      if (
        (runtime.state === 'pending' || runtime.state === 'failed' || runtime.state === 'stuck') &&
        runtime.attemptFingerprint === this.#attemptFingerprint(current, graph)
      ) {
        continue;
      }
      await this.#activate(current, graph, snapshot.revision, signal);
    }
    this.#options.emit({
      kind: 'reconcile',
      desiredRevision: snapshot.revision,
      affectedPluginIds: Object.keys(snapshot.plugins).sort(),
      outcome: 'settled',
    });
  }

  async stopAll(reason: unknown): Promise<void> {
    const previous = buildDependencyGraph(
      Object.fromEntries([...this.#options.runtimes].map(([id, record]) => [id, record.desired])),
    );
    for (const id of [...previous.activationOrder].reverse()) await this.#stopRuntime(id, undefined, reason);
  }

  #synchronizePassiveRecords(desired: Record<string, DesiredPluginState>, graph: DependencyGraph): void {
    for (const current of Object.values(desired)) {
      let runtime = this.#options.runtimes.get(current.id);
      if (!runtime) {
        runtime = new RuntimeRecord(current);
        this.#options.runtimes.set(current.id, runtime);
      }
      if (!runtime.fiber) runtime.desired = current;
      if (runtime.cleanupBlocked) continue;
      if (!current.enabled && runtime.state !== 'active') {
        runtime.issue = undefined;
      }
      const node = graph.nodes.get(current.id);
      if (current.enabled && runtime.state !== 'active' && (node?.blockers.length || node?.cycle)) {
        runtime.issue = sanitizeManagerValue(
          {
            code: node.cycle ? 'dependency_cycle' : 'dependency_missing',
            message: node.cycle ? 'Dependency cycle prevents activation' : 'Required dependency is unavailable',
            retryable: true,
            details: node.cycle ?? node.blockers,
          },
          this.#options.manager.sanitize,
        );
        runtime.attemptFingerprint = this.#attemptFingerprint(current, graph);
      }
    }
  }

  async #activate(
    desired: DesiredPluginState,
    graph: DependencyGraph,
    revision: number,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const runtime = this.#options.runtimes.get(desired.id)!;
    const node = graph.nodes.get(desired.id);
    const attempt = this.#attemptFingerprint(desired, graph);
    const inactiveDependency = node?.edges.find((edge) => {
      const dependency = this.#options.runtimes.get(edge.to);
      const expected = graph.nodes.get(edge.to)?.desired;
      return (
        dependency?.state !== 'active' ||
        !expected ||
        dependency.desiredFingerprint !== desiredPluginFingerprint(expected)
      );
    });
    if (node?.blockers.length || node?.cycle || inactiveDependency) {
      runtime.attemptFingerprint = attempt;
      runtime.issue = sanitizeManagerValue(
        {
          code: node?.cycle ? 'dependency_cycle' : 'dependency_missing',
          message: node?.cycle ? 'Dependency cycle prevents activation' : 'Required dependency is not converged',
          retryable: true,
          details: node?.cycle ?? node?.blockers ?? inactiveDependency,
        },
        this.#options.manager.sanitize,
      );
      this.#emitState(runtime, revision);
      return;
    }

    runtime.generation = runtime.allocateGeneration();
    runtime.fiber = undefined;
    runtime.phase = 'activating';
    runtime.desired = desired;
    runtime.issue = undefined;
    this.#emitState(runtime, revision);
    let candidate: HiddenCandidate | undefined;
    try {
      const policyRevision = this.#policyRevision();
      const authorization = await authorizeCandidate(desired, this.#options.manager.authorizeCandidate);
      candidate = new HiddenCandidate(
        {
          desired,
          desiredRevision: revision,
          generation: runtime.generation,
          graph: this.#options.graph,
          events: this.#options.events,
          isCurrent: (owner) => this.#options.runtimes.get(owner.pluginId)?.fiber?.owner === owner,
          parentScope: this.#options.rootScope,
          publishScope: this.#options.rootScope,
          loadCandidate: this.#options.manager.candidateSource.loadCandidate.bind(
            this.#options.manager.candidateSource,
          ),
          operationTimeoutMs: this.#options.manager.operationTimeoutMs,
          cleanupGraceMs: this.#options.manager.cleanupGraceMs,
        },
        authorization.fingerprint,
      );
      runtime.fiber = candidate.fiber;
      linkAbort(signal, candidate);
      const result = await candidate.prepare();
      if (result.status !== 'ready') {
        await this.#candidateFailed(runtime, candidate, result, attempt, revision);
        return;
      }
      await this.#assertDesiredCurrent(revision, desired);
      if (this.#policyRevision() !== policyRevision) throw new Error('Policy changed before candidate publication');
      this.#options.assertWriter();
      await candidate.publish();
      runtime.publish(candidate.fiber, desired, attempt, policyRevision);
      this.#emitState(runtime, revision);
      await this.#persistTerminalSummary(desired, successSummary());
    } catch (error) {
      if (candidate) await candidate.stop(error).catch(() => undefined);
      await this.#recordFailure(runtime, error, attempt, revision, false);
    }
  }

  async #candidateFailed(
    runtime: RuntimeRecord,
    candidate: HiddenCandidate,
    result: Exclude<Awaited<ReturnType<HiddenCandidate['prepare']>>, { status: 'ready' }>,
    attempt: string,
    revision: number,
  ): Promise<void> {
    runtime.attemptFingerprint = attempt;
    runtime.phase = undefined;
    if (result.status === 'pending') {
      await candidate.stop('dependency-pending').catch(() => undefined);
      const denied = result.denied.some((entry) => entry.required);
      runtime.issue = sanitizeManagerValue(
        {
          code: denied ? 'authorization_denied' : 'dependency_missing',
          message: denied ? 'Required service access was denied' : 'Required service is unavailable',
          retryable: true,
          details: result,
        },
        this.#options.manager.sanitize,
      );
    } else {
      runtime.issue = sanitizeManagerValue(
        {
          code:
            result.status === 'stuck'
              ? 'operation_stuck'
              : result.status === 'cancelled'
                ? 'cancelled'
                : 'setup_failed',
          message: result.diagnostic.message,
          retryable: result.status === 'cancelled',
          details: result.diagnostic,
        },
        this.#options.manager.sanitize,
      );
    }
    if (!runtime.cleanupBlocked) runtime.fiber = undefined;
    this.#emitState(runtime, revision);
    await this.#persistDiagnostic(runtime.desired, runtime.diagnostic!);
  }

  async #recordFailure(
    runtime: RuntimeRecord,
    error: unknown,
    attempt: string,
    revision: number,
    preserveActive: boolean,
    terminalDesired: DesiredPluginState = runtime.desired,
  ): Promise<void> {
    const authorizationDenied = error instanceof Error && error.name === 'CandidateAuthorizationError';
    runtime.attemptFingerprint = attempt;
    runtime.degraded = preserveActive;
    runtime.phase = undefined;
    if (!preserveActive && !runtime.cleanupBlocked) runtime.fiber = undefined;
    runtime.issue = diagnosticFromError(
      runtime.cleanupOwners.size ? 'cleanup_degraded' : authorizationDenied ? 'authorization_denied' : 'setup_failed',
      error,
      {
        retryable: authorizationDenied && !runtime.cleanupBlocked,
        degraded: preserveActive,
        sanitizer: this.#options.manager.sanitize,
      },
    );
    this.#emitState(runtime, revision);
    await this.#persistDiagnostic(terminalDesired, runtime.diagnostic!);
  }

  async #stopRemovedOrDisabled(desired: Record<string, DesiredPluginState>, previous: DependencyGraph): Promise<void> {
    const roots = [...this.#options.runtimes]
      .filter(([id, runtime]) => !desired[id] || (!desired[id]!.enabled && runtime.state !== 'installed'))
      .map(([id]) => id);
    if (roots.length === 0) return;
    const closure = previous.closureForProviders(roots);
    for (const id of [...previous.activationOrder].reverse()) {
      if (closure.has(id)) await this.#stopRuntime(id, desired[id], 'desired-state');
    }
  }

  async #demotePolicyChanges(
    desired: Record<string, DesiredPluginState>,
    graph: DependencyGraph,
    activeGraph: DependencyGraph,
  ): Promise<void> {
    const revision = this.#policyRevision();
    const denied = new Set<string>();
    for (const [id, runtime] of this.#options.runtimes) {
      const current = desired[id];
      if (!current?.enabled || runtime.state !== 'active' || runtime.policyRevision === revision || !runtime.fiber) {
        continue;
      }
      try {
        await authorizeCandidate(runtime.desired, this.#options.manager.authorizeCandidate);
        const gate = this.#options.graph.gate(
          runtime.fiber.serviceScope,
          runtime.fiber.owner,
          runtime.desired.manifest.services,
        );
        if (!gate.ready) denied.add(id);
        else {
          runtime.policyRevision = revision;
          if (runtime.desiredFingerprint === desiredPluginFingerprint(current)) {
            runtime.attemptFingerprint = this.#attemptFingerprint(current, graph);
          }
        }
      } catch {
        denied.add(id);
      }
    }
    if (denied.size === 0) return;
    const closure = union(graph.closureForProviders(denied), activeGraph.closureForProviders(denied));
    for (const id of [...new Set([...graph.activationOrder, ...activeGraph.activationOrder])].reverse()) {
      if (!closure.has(id)) continue;
      await this.#stopRuntime(id, desired[id], 'policy-revoked');
      const runtime = this.#options.runtimes.get(id);
      if (!runtime) continue;
      if (runtime.cleanupBlocked) continue;
      runtime.attemptFingerprint = this.#attemptFingerprint(desired[id]!, graph);
      runtime.issue = {
        code: 'authorization_denied',
        message: 'Candidate or service grant was revoked',
        retryable: true,
      };
      this.#emitState(runtime, this.#lastDesiredRevision);
    }
  }

  async #stopRuntime(id: string, desired: DesiredPluginState | undefined, reason: unknown): Promise<void> {
    const runtime = this.#options.runtimes.get(id);
    if (!runtime) return;
    const closureScope = runtime.closureScope;
    runtime.phase = 'stopping';
    this.#emitState(runtime, this.#lastDesiredRevision);
    await runtime.fiber?.stop(reason);
    await runtime.stopRetained(reason);
    runtime.phase = undefined;
    if (runtime.cleanupBlocked) {
      runtime.degraded = true;
      if (runtime.desired.artifactKey) runtime.pinnedArtifacts.add(runtime.desired.artifactKey);
    } else if (!desired) {
      runtime.closureScope = undefined;
      this.#emitState(runtime, this.#lastDesiredRevision, 'absent');
      this.#options.runtimes.delete(id);
    } else {
      runtime.desired = desired;
      runtime.fiber = undefined;
      runtime.desiredFingerprint = undefined;
      runtime.attemptFingerprint = undefined;
      runtime.closureScope = undefined;
      runtime.issue = undefined;
    }
    if (this.#options.runtimes.has(id)) this.#emitState(runtime, this.#lastDesiredRevision);
    if (closureScope && !runtime.cleanupBlocked) {
      await this.#closeClosureScopeIfUnused(closureScope);
    }
  }

  async #refreshFiberStates(): Promise<void> {
    const scopes = new Set<ServiceScopeContext>();
    for (const runtime of this.#options.runtimes.values()) {
      await runtime.stopRetained('retained-cleanup');
      if (!runtime.desiredFingerprint || !runtime.fiber || runtime.fiber.state === 'active') continue;
      if (runtime.fiber.state === 'stopping') await runtime.fiber.stop();
      if (!runtime.cleanupBlocked) {
        runtime.fiber = undefined;
        runtime.issue = undefined;
        runtime.attemptFingerprint = undefined;
      }
      runtime.desiredFingerprint = undefined;
      if (!runtime.cleanupBlocked && runtime.closureScope) {
        scopes.add(runtime.closureScope);
        runtime.closureScope = undefined;
      }
      this.#emitState(runtime, this.#lastDesiredRevision);
    }
    for (const scope of scopes) await this.#closeClosureScopeIfUnused(scope);
  }

  #replacementHost() {
    return {
      serviceGraph: this.#options.graph,
      events: this.#options.events,
      rootScope: this.#options.rootScope,
      runtimes: this.#options.runtimes,
      loadCandidate: this.#options.manager.candidateSource.loadCandidate.bind(this.#options.manager.candidateSource),
      authorizeCandidate: this.#options.manager.authorizeCandidate,
      operationTimeoutMs: this.#options.manager.operationTimeoutMs,
      cleanupGraceMs: this.#options.manager.cleanupGraceMs,
      policyRevision: () => this.#policyRevision(),
      sanitize: this.#options.manager.sanitize,
      assertWriter: () => this.#options.assertWriter(),
      assertDesiredCurrent: (revision: number, ...desired: DesiredPluginState[]) =>
        this.#assertDesiredCurrent(revision, ...desired),
      attemptFingerprint: (desired: DesiredPluginState, graph: DependencyGraph) =>
        this.#attemptFingerprint(desired, graph),
      emitState: (runtime: RuntimeRecord, revision: number) => this.#emitState(runtime, revision),
      recordFailure: (
        runtime: RuntimeRecord,
        error: unknown,
        attempt: string,
        revision: number,
        preserveActive: boolean,
        terminalDesired?: DesiredPluginState,
      ) => this.#recordFailure(runtime, error, attempt, revision, preserveActive, terminalDesired),
      persistDiagnostic: (desired: DesiredPluginState, diagnostic: ManagerDiagnostic) =>
        this.#persistDiagnostic(desired, diagnostic),
      persistTerminalSummary: (desired: DesiredPluginState, summary: SupplyTerminalSummary) =>
        this.#persistTerminalSummary(desired, summary),
    };
  }

  #policyRevision(): string | number {
    const value = this.#options.manager.policyRevision;
    return typeof value === 'function' ? value() : (value ?? 0);
  }

  #attemptFingerprint(desired: DesiredPluginState, graph: DependencyGraph): string {
    const actual =
      graph.nodes.get(desired.id)?.edges.map((edge) => ({
        id: edge.to,
        state: this.#options.runtimes.get(edge.to)?.state,
        generation: this.#options.runtimes.get(edge.to)?.generation,
      })) ?? [];
    return dependencyAttemptFingerprint(
      desired,
      stableSerialize({ declared: graph.dependencyRevision(desired.id), actual }),
      this.#policyRevision(),
    );
  }

  #emitState(runtime: RuntimeRecord, revision: number, state = runtime.state): void {
    const diagnostic = state === 'absent' ? undefined : runtime.diagnostic;
    this.#options.emit({
      kind: diagnostic ? 'diagnostic' : 'state',
      desiredRevision: revision,
      pluginId: runtime.desired.id,
      generation: runtime.generation || undefined,
      state,
      diagnostic,
    });
  }

  async #assertDesiredCurrent(revision: number, ...expected: DesiredPluginState[]): Promise<void> {
    const current = await this.#options.manager.store.read();
    if (current.revision !== revision) throw new Error('Desired state changed before candidate publication');
    for (const desired of expected) {
      const stored = current.plugins[desired.id];
      if (!stored || desiredPluginFingerprint(stored) !== desiredPluginFingerprint(desired)) {
        throw new Error(`Desired plugin changed before candidate publication: ${desired.id}`);
      }
    }
  }

  async #closeClosureScopeIfUnused(scope: ServiceScopeContext): Promise<void> {
    if ([...this.#options.runtimes.values()].some((runtime) => runtime.closureScope === scope)) return;
    await this.#options.graph.closeScope(scope, 'generation-revoked').catch(() => undefined);
  }

  #persistDiagnostic(desired: DesiredPluginState, diagnostic: ManagerDiagnostic): Promise<void> {
    return persistManagerDiagnostic(this.#options.manager.store, desired, diagnostic, this.#options.assertWriter);
  }

  #persistTerminalSummary(desired: DesiredPluginState, summary: SupplyTerminalSummary): Promise<void> {
    return persistTerminalSummary(this.#options.manager.store, desired, summary, this.#options.assertWriter);
  }
}

function successSummary(): SupplyTerminalSummary {
  return { status: 'succeeded', code: 'active', at: new Date().toISOString() };
}

function union<T>(left: Set<T>, right: Set<T>): Set<T> {
  return new Set([...left, ...right]);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error('Operation aborted');
}

function linkAbort(signal: AbortSignal | undefined, candidate: HiddenCandidate): void {
  if (!signal) return;
  if (signal.aborted) void candidate.stop(signal.reason);
  else signal.addEventListener('abort', () => void candidate.stop(signal.reason), { once: true });
}
