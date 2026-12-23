import type { AnyContributionBinding } from '../contract/contribution';
import type { RuntimeOwner, ServiceScopeContext } from '../runtime/service-graph';
import type { DesiredPluginState } from '../supply/state-store';
import type { HiddenCandidate } from './candidate';
import { sanitizeManagerValue, type ManagerDiagnostic } from './diagnostic';
import { desiredPluginFingerprint } from './desired-state';
import type { ManagerActualState } from './snapshot';

/** Manager-owned facts; lifecycle state and bindings belong to the attached Fiber. */
export class RuntimeRecord {
  desiredFingerprint?: string;
  attemptFingerprint?: string;
  generation = 0;
  lastAttemptGeneration = 0;
  phase?: 'activating' | 'replacing' | 'stopping';
  fiber?: HiddenCandidate['fiber'];
  issue?: ManagerDiagnostic;
  degraded = false;
  pinnedArtifacts = new Set<string>();
  readonly cleanupOwners = new Map<HiddenCandidate['fiber'], string | undefined>();
  closureScope?: ServiceScopeContext;
  policyRevision?: string | number;

  constructor(public desired: DesiredPluginState) {}

  allocateGeneration(): number {
    return (this.lastAttemptGeneration = Math.max(this.lastAttemptGeneration, this.generation) + 1);
  }

  publish(
    fiber: HiddenCandidate['fiber'],
    desired: DesiredPluginState,
    attempt: string,
    policyRevision: string | number,
    closureScope?: ServiceScopeContext,
  ): void {
    this.fiber = fiber;
    this.generation = fiber.generation;
    this.lastAttemptGeneration = Math.max(this.lastAttemptGeneration, fiber.generation);
    this.desired = desired;
    this.desiredFingerprint = desiredPluginFingerprint(desired);
    this.attemptFingerprint = attempt;
    this.policyRevision = policyRevision;
    this.closureScope = closureScope;
    this.phase = undefined;
    this.issue = undefined;
    this.degraded = false;
  }

  retainCleanup(fiber: HiddenCandidate['fiber'] | undefined, artifactKey?: string): void {
    if (!fiber || !fiberCleanupBlocked(fiber)) return;
    this.cleanupOwners.set(fiber, artifactKey);
    if (artifactKey) this.pinnedArtifacts.add(artifactKey);
    this.degraded = true;
  }

  async stopRetained(reason: unknown): Promise<void> {
    for (const [fiber, artifact] of this.cleanupOwners) {
      await fiber.stop(reason);
      if (fiberCleanupBlocked(fiber)) continue;
      this.cleanupOwners.delete(fiber);
      if (artifact) this.pinnedArtifacts.delete(artifact);
    }
  }

  get state(): ManagerActualState {
    const state = this.fiber?.state;
    // An outstanding runtime failure cannot be hidden by intent or orchestration.
    if (state === 'stuck') return state;
    if (fiberCleanupBlocked(this.fiber) || state === 'failed') return 'failed';
    if (state === 'stopping') return state;
    if (this.phase) return this.phase;
    if (state === 'active' || state === 'activating') return state;
    if (this.cleanupBlocked) return 'failed';
    if (!this.desired.enabled) return 'installed';
    switch (this.issue?.code) {
      case 'operation_stuck':
        return 'stuck';
      case 'setup_failed':
      case 'reconcile_failed':
      case 'cleanup_degraded':
        return 'failed';
      default:
        return 'pending';
    }
  }

  get diagnostic(): ManagerDiagnostic | undefined {
    const terminal = this.fiber?.terminalDiagnostic;
    if (terminal && (fiberCleanupBlocked(this.fiber) || this.fiber?.state === 'failed')) {
      return sanitizeManagerValue({
        code:
          this.fiber?.state === 'stuck' ? 'operation_stuck' : this.cleanupBlocked ? 'cleanup_degraded' : 'setup_failed',
        message: terminal.message,
        retryable: false,
        ...(this.cleanupBlocked ? { degraded: true } : {}),
        details: terminal,
      });
    }
    return this.issue;
  }

  get bindings(): readonly AnyContributionBinding[] {
    return this.state === 'active' || this.state === 'replacing' ? (this.fiber?.publishedBindings ?? []) : [];
  }

  /** Retain ownership until cleanup is settled; retry intent alone cannot release resources. */
  get cleanupBlocked(): boolean {
    return fiberCleanupBlocked(this.fiber) || this.cleanupOwners.size > 0;
  }
}

export function cloneRuntimeRecord(record: RuntimeRecord): RuntimeRecord {
  return Object.assign(new RuntimeRecord(record.desired), record, {
    pinnedArtifacts: new Set(record.pinnedArtifacts),
    cleanupOwners: new Map(record.cleanupOwners),
  });
}

function fiberCleanupBlocked(fiber: HiddenCandidate['fiber'] | undefined): boolean {
  return (
    fiber?.state === 'stuck' ||
    fiber?.terminalDiagnostic?.kind === 'cleanup-failed' ||
    !!fiber?.terminalDiagnostic?.cleanupFailures?.length
  );
}

export function sameRuntimeOwner(left: RuntimeOwner, right: RuntimeOwner): boolean {
  return left.pluginId === right.pluginId && left.generation === right.generation;
}
