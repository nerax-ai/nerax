import { randomUUID } from 'crypto';
import type { EventComposer } from '../runtime/event-composer';
import type { ServiceGraph, ServiceScopeContext } from '../runtime/service-graph';
import type { DesiredPluginState, SupplyTerminalSummary } from '../supply/state-store';
import {
  HiddenCandidate,
  authorizeCandidate,
  type CandidateAuthorizationPolicy,
  type CandidateLoader,
} from './candidate';
import type { DependencyGraph } from './dependency-graph';
import { desiredPluginFingerprint } from './desired-state';
import { diagnosticFromError, type ManagerDiagnostic, type ManagerSanitizer } from './diagnostic';
import { cloneRuntimeRecord, sameRuntimeOwner, type RuntimeRecord } from './runtime-record';

export interface ReplacementHost {
  events?: EventComposer;
  serviceGraph: ServiceGraph;
  rootScope: ServiceScopeContext;
  runtimes: Map<string, RuntimeRecord>;
  loadCandidate: CandidateLoader;
  authorizeCandidate?: CandidateAuthorizationPolicy;
  operationTimeoutMs?: number;
  cleanupGraceMs?: number;
  policyRevision(): string | number;
  sanitize?: ManagerSanitizer;
  assertWriter(): void;
  assertDesiredCurrent(revision: number, ...desired: DesiredPluginState[]): Promise<void>;
  attemptFingerprint(desired: DesiredPluginState, graph: DependencyGraph): string;
  emitState(runtime: RuntimeRecord, revision: number): void;
  recordFailure(
    runtime: RuntimeRecord,
    error: unknown,
    attempt: string,
    revision: number,
    preserveActive: boolean,
    terminalDesired?: DesiredPluginState,
  ): Promise<void>;
  persistDiagnostic(desired: DesiredPluginState, diagnostic: ManagerDiagnostic): Promise<void>;
  persistTerminalSummary(desired: DesiredPluginState, summary: SupplyTerminalSummary): Promise<void>;
}

export async function replaceRuntimeClosure(
  host: ReplacementHost,
  closure: Set<string>,
  desired: Record<string, DesiredPluginState>,
  graph: DependencyGraph,
  revision: number,
  rootId: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const members = graph.activationOrder.filter((id) => closure.has(id) && desired[id]?.enabled);
  if (members.length === 0) return;
  if (await rejectUnreadyClosure(host, members, closure, desired, graph, revision, rootId)) return;

  const previous = new Map(members.map((id) => [id, cloneRuntimeRecord(host.runtimes.get(id)!)]));
  for (const id of members) {
    const runtime = host.runtimes.get(id)!;
    runtime.phase = previous.get(id)!.state === 'active' ? 'replacing' : 'activating';
    runtime.issue = undefined;
    host.emitState(runtime, revision);
  }

  const hidden = host.serviceGraph.createScope({
    id: `$candidate:${rootId}:${randomUUID()}`,
    kind: 'candidate',
    owner: { pluginId: '$host', generation: revision },
    parent: host.rootScope,
  });
  const candidates = new Map<string, HiddenCandidate>();
  let failingId = rootId;
  let cutoverApplied = false;
  const policyRevision = host.policyRevision();
  try {
    for (const id of members) {
      failingId = id;
      const current = desired[id]!;
      const runtime = previous.get(id)!;
      const authorization = await authorizeCandidate(current, host.authorizeCandidate);
      const candidate = new HiddenCandidate(
        {
          desired: current,
          desiredRevision: revision,
          generation: runtime.allocateGeneration(),
          graph: host.serviceGraph,
          events: host.events,
          isCurrent: (owner) => host.runtimes.get(owner.pluginId)?.fiber?.owner === owner,
          parentScope: hidden,
          publishScope: hidden,
          loadCandidate: host.loadCandidate,
          operationTimeoutMs: host.operationTimeoutMs,
          cleanupGraceMs: host.cleanupGraceMs,
        },
        authorization.fingerprint,
      );
      linkAbort(signal, candidate);
      candidates.set(id, candidate);
      const result = await candidate.prepare();
      if (result.status !== 'ready') {
        throw new Error('diagnostic' in result ? result.diagnostic.message : 'Replacement dependency is unavailable');
      }
      await candidate.publish();
    }
    await host.assertDesiredCurrent(revision, ...members.map((id) => desired[id]!));
    if (host.policyRevision() !== policyRevision) throw new Error('Policy changed before candidate publication');
    host.assertWriter();
  } catch (error) {
    await rollbackCandidates(
      host,
      members,
      candidates,
      hidden,
      previous,
      desired,
      graph,
      revision,
      rootId,
      failingId,
      error,
    );
    return;
  }

  try {
    const additions = [...candidates.values()].flatMap((candidate) =>
      candidate.fiber.publishedServices.map((binding) => ({
        token: binding.tokenId,
        value: binding.value,
        owner: binding.owner,
      })),
    );
    const cutoverBindings = host.serviceGraph.replaceMany(
      host.rootScope,
      [...previous.values()].flatMap((record) => (record.fiber ? [record.fiber.owner] : [])),
      additions,
    );
    cutoverApplied = true;
    for (const candidate of candidates.values()) {
      candidate.fiber.adoptPublishedServices(
        cutoverBindings.filter((binding) => sameRuntimeOwner(binding.owner, candidate.fiber.owner)),
      );
    }

    // Publish every runtime record without awaiting persistence so the process
    // never exposes a mixed old/new generation after the service barrier.
    for (const id of members) {
      const candidate = candidates.get(id)!;
      const runtime = host.runtimes.get(id)!;
      const current = desired[id]!;
      runtime.publish(candidate.fiber, current, host.attemptFingerprint(current, graph), policyRevision, hidden);
      host.emitState(runtime, revision);
    }
  } catch (error) {
    if (cutoverApplied) {
      try {
        const restored = host.serviceGraph.replaceMany(
          host.rootScope,
          [...candidates.values()].map((candidate) => candidate.fiber.owner),
          [...previous.values()].flatMap((record) =>
            record.fiber
              ? record.fiber.publishedServices.map((binding) => ({
                  token: binding.tokenId,
                  value: binding.value,
                  owner: record.fiber!.owner,
                }))
              : [],
          ),
        );
        for (const record of previous.values()) {
          if (!record.fiber) continue;
          const bindings = restored.filter((binding) => sameRuntimeOwner(binding.owner, record.fiber!.owner));
          record.fiber.adoptPublishedServices(bindings);
        }
      } catch (restoreError) {
        error = new AggregateError([error, restoreError], 'Replacement cutover rollback failed');
      }
    }
    await rollbackCandidates(
      host,
      members,
      candidates,
      hidden,
      previous,
      desired,
      graph,
      revision,
      rootId,
      rootId,
      error,
    );
    return;
  }

  const oldScopes = new Set<ServiceScopeContext>();
  for (const id of [...members].reverse()) {
    const oldRuntime = previous.get(id)!;
    if (oldRuntime.closureScope) oldScopes.add(oldRuntime.closureScope);
    let cleanupError: unknown;
    try {
      await oldRuntime.fiber?.stop('replaced');
      if (oldRuntime.fiber && (oldRuntime.fiber.state === 'failed' || oldRuntime.fiber.state === 'stuck')) {
        cleanupError = oldRuntime.fiber.terminalDiagnostic ?? 'Old runtime cleanup degraded';
      }
    } catch (error) {
      cleanupError = error;
    }
    if (cleanupError) await markReplacementDegraded(host, id, oldRuntime, cleanupError);
  }
  for (const scope of oldScopes) {
    if ([...host.runtimes.values()].some((runtime) => runtime.closureScope === scope)) continue;
    try {
      await host.serviceGraph.closeScope(scope, 'generation-revoked');
    } catch (error) {
      for (const id of members) {
        if (previous.get(id)?.closureScope === scope) await markReplacementDegraded(host, id, previous.get(id)!, error);
      }
    }
  }
  for (const id of members) {
    const current = host.runtimes.get(id)!;
    try {
      await host.persistTerminalSummary(current.desired, terminalSuccess());
    } catch (error) {
      await markReplacementDegraded(host, id, previous.get(id)!, error);
    }
  }
}

async function markReplacementDegraded(
  host: ReplacementHost,
  id: string,
  previous: RuntimeRecord,
  error: unknown,
): Promise<void> {
  const current = host.runtimes.get(id)!;
  current.degraded = true;
  current.retainCleanup(previous.fiber, previous.desired.artifactKey);
  if (previous.desired.artifactKey) current.pinnedArtifacts.add(previous.desired.artifactKey);
  current.issue = diagnosticFromError('cleanup_degraded', error, {
    degraded: true,
    retryable: true,
    sanitizer: host.sanitize,
  });
  await host.persistDiagnostic(current.desired, current.diagnostic!).catch(() => undefined);
}

async function rejectUnreadyClosure(
  host: ReplacementHost,
  members: string[],
  closure: Set<string>,
  desired: Record<string, DesiredPluginState>,
  graph: DependencyGraph,
  revision: number,
  rootId: string,
): Promise<boolean> {
  for (const id of members) {
    const node = graph.nodes.get(id);
    const cleanupBlocked = host.runtimes.get(id)?.cleanupBlocked;
    const externalDependency = node?.edges.find((edge) => {
      if (closure.has(edge.to)) return false;
      const dependency = host.runtimes.get(edge.to);
      const expected = desired[edge.to];
      return (
        dependency?.state !== 'active' ||
        !expected ||
        dependency.desiredFingerprint !== desiredPluginFingerprint(expected)
      );
    });
    if (!cleanupBlocked && !node?.blockers.length && !node?.cycle && !externalDependency) continue;
    await host.recordFailure(
      host.runtimes.get(rootId)!,
      new Error(
        cleanupBlocked
          ? `Replacement closure cleanup is unresolved: ${id}`
          : 'Replacement closure dependencies are not ready',
      ),
      host.attemptFingerprint(desired[rootId]!, graph),
      revision,
      true,
      desired[rootId],
    );
    return true;
  }
  return false;
}

async function rollbackCandidates(
  host: ReplacementHost,
  members: string[],
  candidates: Map<string, HiddenCandidate>,
  hidden: ServiceScopeContext,
  previous: Map<string, RuntimeRecord>,
  desired: Record<string, DesiredPluginState>,
  graph: DependencyGraph,
  revision: number,
  rootId: string,
  failingId: string,
  error: unknown,
): Promise<void> {
  for (const id of [...members].reverse())
    await candidates
      .get(id)
      ?.stop(error)
      .catch(() => undefined);
  await host.serviceGraph.closeScope(hidden, 'generation-revoked').catch(() => undefined);
  for (const [id, runtime] of previous) {
    const candidate = candidates.get(id);
    runtime.retainCleanup(candidate?.fiber, candidate?.desired.artifactKey);
    host.runtimes.set(id, runtime);
    if (id !== rootId && id !== failingId) host.emitState(runtime, revision);
  }
  await host.recordFailure(
    host.runtimes.get(rootId)!,
    error,
    host.attemptFingerprint(desired[rootId]!, graph),
    revision,
    previous.get(rootId)?.state === 'active',
    desired[rootId],
  );
  if (failingId !== rootId && previous.get(failingId)?.state !== 'active') {
    await host.recordFailure(
      host.runtimes.get(failingId)!,
      error,
      host.attemptFingerprint(desired[failingId]!, graph),
      revision,
      false,
      desired[failingId],
    );
  }
}

function terminalSuccess(): SupplyTerminalSummary {
  return { status: 'succeeded', code: 'active', at: new Date().toISOString() };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error('Operation aborted');
}

function linkAbort(signal: AbortSignal | undefined, candidate: HiddenCandidate): void {
  if (!signal) return;
  if (signal.aborted) void candidate.stop(signal.reason);
  else signal.addEventListener('abort', () => void candidate.stop(signal.reason), { once: true });
}
