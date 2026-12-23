import { normalizeContributionDescriptors, type ContributionDescriptor } from '../contract/contribution';
import type { PluginManifest } from '../contract/manifest';
import { isJsonValue } from '../contract/schema';
import { Fiber, type FiberSetup, type FiberStartResult } from '../runtime/fiber';
import type { RuntimeOwner, ServiceGraph, ServiceScopeContext } from '../runtime/service-graph';
import type { EventComposer } from '../runtime/event-composer';
import type { DesiredPluginState } from '../supply/state-store';
import { candidateAuthorizationFingerprint, stableSerialize } from './desired-state';

export interface LoadedPluginCandidate {
  setup: FiberSetup;
  contributionDescriptors?: readonly ContributionDescriptor[];
}

export interface CandidateLoadContext {
  desiredRevision: number;
  generation: number;
}

export type CandidateLoader = (
  desired: DesiredPluginState,
  signal: AbortSignal,
  context: CandidateLoadContext,
) => LoadedPluginCandidate | Promise<LoadedPluginCandidate>;

export type ExternalCandidateLoaderWrapper = (ambientLoader: CandidateLoader) => CandidateLoader;

export interface CandidateSource {
  readonly runtimeDomainId: string;
  loadCandidate(
    desired: DesiredPluginState,
    signal: AbortSignal,
    context: CandidateLoadContext,
  ): LoadedPluginCandidate | Promise<LoadedPluginCandidate>;
}

export interface CandidateAuthorizationRequest {
  pluginId: string;
  fingerprint: string;
  source: DesiredPluginState['source'];
  integrity: DesiredPluginState['integrity'];
  manifest: PluginManifest;
}

export type CandidateAuthorizationDecision = boolean | { allowed: boolean; reason?: string };
export type CandidateAuthorizationPolicy = (
  request: CandidateAuthorizationRequest,
) => CandidateAuthorizationDecision | Promise<CandidateAuthorizationDecision>;

export interface CandidateOptions {
  events?: EventComposer;
  isCurrent?: (owner: RuntimeOwner) => boolean;
  desired: DesiredPluginState;
  desiredRevision: number;
  generation: number;
  graph: ServiceGraph;
  parentScope: ServiceScopeContext;
  publishScope: ServiceScopeContext;
  loadCandidate: CandidateLoader;
  operationTimeoutMs?: number;
  cleanupGraceMs?: number;
}

export class CandidateAuthorizationError extends Error {
  constructor(
    readonly request: CandidateAuthorizationRequest,
    message = `Candidate denied: ${request.pluginId}`,
  ) {
    super(message);
    this.name = 'CandidateAuthorizationError';
  }
}

export function candidateAuthorizationRequest(desired: DesiredPluginState): CandidateAuthorizationRequest {
  return {
    pluginId: desired.id,
    fingerprint: candidateAuthorizationFingerprint(desired),
    source: desired.source,
    integrity: desired.integrity,
    manifest: desired.manifest,
  };
}

export async function authorizeCandidate(
  desired: DesiredPluginState,
  policy: CandidateAuthorizationPolicy | undefined,
): Promise<CandidateAuthorizationRequest> {
  const request = candidateAuthorizationRequest(desired);
  if (!policy) return request;
  const decision = await policy(request);
  const allowed = decision === true || (typeof decision === 'object' && decision.allowed === true);
  if (!allowed) {
    const reason = typeof decision === 'object' ? decision.reason : undefined;
    throw new CandidateAuthorizationError(request, reason ?? `Candidate denied: ${desired.id}`);
  }
  return request;
}

export class HiddenCandidate {
  readonly desired: DesiredPluginState;
  readonly fiber: Fiber;
  readonly authorizationFingerprint: string;
  readonly #loadCandidate: CandidateLoader;

  constructor(options: CandidateOptions, authorizationFingerprint: string) {
    this.desired = options.desired;
    this.authorizationFingerprint = authorizationFingerprint;
    this.#loadCandidate = options.loadCandidate;
    this.fiber = new Fiber({
      pluginId: options.desired.id,
      desiredRevision: options.desiredRevision,
      generation: options.generation,
      graph: options.graph,
      events: options.events,
      isCurrent: options.isCurrent,
      parentScope: options.parentScope,
      publishScope: options.publishScope,
      services: options.desired.manifest.services,
      contributionDescriptors: manifestContributionDescriptors(options.desired.manifest),
      operationTimeoutMs: options.operationTimeoutMs,
      cleanupGraceMs: options.cleanupGraceMs,
    });
  }

  async prepare(): Promise<FiberStartResult> {
    return this.fiber.start(async (context) => {
      const loaded = await this.#loadCandidate(this.desired, context.signal, {
        desiredRevision: this.fiber.desiredRevision,
        generation: this.fiber.generation,
      });
      context.signal.throwIfAborted();
      const declared = manifestContributionDescriptors(this.desired.manifest);
      if (loaded.contributionDescriptors) assertDescriptorsMatch(declared, loaded.contributionDescriptors);
      return loaded.setup(context);
    });
  }

  publish(): Promise<void> {
    return this.fiber.publish();
  }

  stop(reason?: unknown): Promise<void> {
    return this.fiber.stop(reason);
  }
}

export function manifestContributionDescriptors(manifest: PluginManifest): ContributionDescriptor[] {
  const result = normalizeContributionDescriptors(manifest.contributes ?? {});
  if (!result.ok || !result.descriptors) throw new AggregateError(result.issues, 'Invalid contribution declarations');
  return result.descriptors;
}

function assertDescriptorsMatch(
  declared: readonly ContributionDescriptor[],
  supplied: readonly ContributionDescriptor[],
): void {
  if (!isJsonValue(supplied)) throw new Error('Candidate contribution declarations must be JSON-serializable');
  const canonical = (entries: readonly ContributionDescriptor[]) =>
    [...entries]
      .map((entry) => structuredClone(entry))
      .sort((left, right) => left.type.localeCompare(right.type) || left.id.localeCompare(right.id));
  if (stableSerialize(canonical(declared)) !== stableSerialize(canonical(supplied))) {
    throw new Error('Candidate contribution declarations drifted');
  }
}
